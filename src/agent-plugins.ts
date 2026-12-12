import { HARNESSES, type HarnessSpec } from "./harnesses.ts";
import { parseManifest, resolveManifest, type Manifest } from "./agent-manifest.ts";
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
export function agentRegistry(base: Homes, plugins: Plugin[], images = false) {
  const records = new Map(plugins.filter((plugin) => plugin.kind === "agent").map((plugin) => [plugin.id.slice(6), plugin]));
  const inactive = new Set([...records].filter(([, plugin]) => !plugin.enabled).map(([id]) => id));
  const roots = new Map(base.skillRoots.map((root) => [root.id, root]));
  const specs = HARNESSES.filter((spec) => spec.id !== "custom" && !records.get(spec.id)?.removed);
  for (const plugin of records.values()) {
    if (!plugin.manifest) continue;
    try {
      const resolved = resolveManifest(plugin.manifest, base, [...roots.values()]);
      specs.push(resolved.spec);
      for (const root of resolved.roots) roots.set(root.id, root);
    } catch (error) {
      // A moved or linked folder must never be scanned. Its Agent stays visible for removal or repair.
      plugin.detail = error instanceof Error ? error.message : String(error);
    }
  }
  const all = [...roots.values()];
  const active = (id: string) => !inactive.has(id);
  const skillRoots = all.flatMap((root) => {
    if (!root.harnesses?.some((id) => inactive.has(id))) return [root];
    const harnesses = root.harnesses.filter(active);
    return harnesses.length ? [{ ...root, harnesses, configHarnesses: root.configHarnesses?.filter(active) }] : [];
  });
  const agentNames = new Map(specs.map((spec) => [spec.id, spec.short]));
  const homes = { ...base, skillRoots, inactiveAgents: [...inactive], agentNames };
  return { homes, all, specs: images ? specs.map((spec) => agentSpec(base.packdeck, spec, records.get(spec.id))) : specs };
}

// Network work finishes before the lock. Review returns the actual sanitized bytes so Apply never requests a
// mutable URL again. A file chosen in the desktop carries only its bytes, never a path supplied by a proposal.
export async function prepareLogos(set: ChangeSet, network?: NetworkOptions): Promise<ChangeSet> {
  const links = new Map<string, string | null>();
  for (const op of set.operations) {
    if (!("id" in op) || !op.id.startsWith("agent:")) continue;
    const value = op.op === "add" ? op.manifest?.logo : op.op === "set" && op.key === "logo" ? op.value : null;
    if (!value || !/^https:/i.test(value)) continue;
    if (!links.has(value)) {
      if (links.size >= 8) throw new PackdeckError("review at most eight different Agent logo links in one set");
      links.set(value, await fetchLogo(value, network));
    }
    const logo = links.get(value) ?? null;
    if (op.op === "add" && op.manifest) op.manifest.logo = logo;
    if (op.op === "set") op.value = logo;
  }
  return set;
}
