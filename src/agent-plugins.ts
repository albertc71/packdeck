import { HARNESSES, type HarnessSpec } from "./harnesses.ts";
import { manifestParents, manifestRootId, manifestUnopenedRoot, parseManifest, resolveManifest, type Manifest } from "./agent-manifest.ts";
import { checkedLogo, fetchLogo, logoHash, readLogo } from "./agent-logo.ts";
import type { NetworkOptions } from "./net-guard.ts";
import type { ChangeSet, Plugin } from "./plugins.ts";
import { PackdeckError } from "./store.ts";
import type { Homes } from "./types.ts";

export function manifestPlugin(manifest: Manifest): Plugin {
  const { logo, ...folders } = manifest;
  const image = checkedLogo(logo);
  return {
    id: `agent:${manifest.id}`, name: manifest.name, origin: "manifest", kind: "agent", enabled: true, locked: false,
    detail: `${manifest.skills.length} skill folder${manifest.skills.length === 1 ? "" : "s"} · ${manifest.reload}`,
    manifest: folders, settings: image ? { logo: logoHash(image) } : {},
  };
}

export function storedAgent(item: Record<string, unknown>): Plugin {
  const plugin = manifestPlugin(parseManifest(item.manifest));
  if (item.id !== plugin.id) throw new PackdeckError("saved Agent id differs from its manifest");
  const hash = (item.settings as { logo?: unknown } | undefined)?.logo;
  plugin.settings = typeof hash === "string" ? { logo: hash } : {};
  plugin.enabled = item.enabled === true;
  return plugin;
}

function agentSpec(home: string, spec: HarnessSpec, plugin?: Plugin): HarnessSpec {
  const hash = plugin?.settings.logo;
  return hash ? { ...spec, mark: undefined, logo: readLogo(home, spec.id, hash) } : spec;
}

// Keep the complete set of safe destinations for Restore even while scanning an Agent is paused.
export function agentRegistry(base: Homes, plugins: Plugin[], images = false, cache = new Map<Manifest, ReturnType<typeof resolveManifest>>()) {
  const records = new Map(plugins.filter((plugin) => plugin.kind === "agent").map((plugin) => [plugin.id.slice(6), plugin]));
  const inactive = new Set([...records].filter(([, plugin]) => !plugin.enabled).map(([id]) => id));
  const roots = new Map(base.skillRoots.map((root) => [root.id, root]));
  const unavailable = new Map<string, string[]>();
  const unresolvedParents: string[] = [];
  const unavailableManifests = new Map<string, Manifest>();
  const specs = HARNESSES.filter((spec) => spec.id !== "custom" && !records.get(spec.id)?.removed);
  for (const [id, plugin] of records) {
    if (!plugin.manifest) continue;
    try {
      const resolved = cache.get(plugin.manifest) ?? resolveManifest(plugin.manifest, base, [...roots.values()]);
      cache.set(plugin.manifest, resolved);
      specs.push(resolved.spec);
      for (const root of resolved.roots) {
        const shared = roots.get(root.id);
        roots.set(root.id, shared ? { ...shared, harnesses: [...(shared.harnesses ?? []), resolved.spec.id] } : root);
      }
    } catch (error) {
      // Keep names for collision checks and removal, never paths for scanning or Restore.
      unavailable.set(plugin.id, plugin.manifest.skills.map((_, index) => manifestRootId(id, index)));
      unresolvedParents.push(...manifestParents(plugin.manifest, base));
      if (plugin.enabled) unavailableManifests.set(id, plugin.manifest);
      plugin.detail = error instanceof Error ? error.message : String(error);
    }
  }
  const unopenedAgentRoot = unavailableManifests.size
    ? (rootId: string) => {
        for (const [id, manifest] of unavailableManifests) {
          const prefix = `agent-${id}-`;
          if (!rootId.startsWith(prefix)) continue;
          const rest = rootId.slice(prefix.length);
          if (!/^\d+$/.test(rest)) continue;
          const index = Number(rest);
          if (index >= manifest.skills.length) continue;
          return manifestUnopenedRoot(manifest, index, base);
        }
        return undefined;
      }
    : undefined;
  const all = [...roots.values()];
  const active = (id: string) => !inactive.has(id);
  const skillRoots = all.flatMap((root) => {
    if (!root.harnesses?.some((id) => inactive.has(id))) return [root];
    const harnesses = root.harnesses.filter(active);
    return harnesses.length ? [{ ...root, harnesses, configHarnesses: root.configHarnesses?.filter(active) }] : [];
  });
  const agentNames = new Map(specs.map((spec) => [spec.id, spec.short]));
  const homes = { ...base, skillRoots, inactiveAgents: [...inactive], agentNames, unresolvedParents, ...(unopenedAgentRoot ? { unopenedAgentRoot } : {}) };
  const reserved = new Set([...roots.keys(), ...[...unavailable.values()].flat()]);
  return { homes, all, unavailable, reserved, resolved: cache, specs: images ? specs.map((spec) => agentSpec(base.packdeck, spec, records.get(spec.id))) : specs };
}

// The desktop applies the reviewed bytes; the CLI prepares the file anew and can pin the review digest.
// A chosen file carries only its bytes, never a path supplied by a proposal.
export async function prepareLogos(set: ChangeSet, network?: NetworkOptions, signal?: AbortSignal): Promise<ChangeSet> {
  const links = new Map<string, string | null>();
  for (const op of set.operations) {
    if (!("id" in op) || !op.id.startsWith("agent:")) continue;
    const value = op.op === "add" ? op.manifest?.logo : op.op === "set" && op.key === "logo" ? op.value : null;
    if (!value || !/^https:/i.test(value)) continue;
    if (!links.has(value)) {
      if (links.size >= 8) throw new PackdeckError("review at most eight different Agent logo links in one set", "REFUSED");
      links.set(value, await fetchLogo(value, network, signal));
    }
    const logo = links.get(value) ?? null;
    if (op.op === "add" && op.manifest) op.manifest.logo = logo;
    if (op.op === "set") op.value = logo;
  }
  return set;
}
