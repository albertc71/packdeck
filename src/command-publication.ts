import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse, type TomlTable } from "smol-toml";
import { codexVersion } from "./dedupe.ts";
import { grokCustodyOf, type ProfileFilePreview, publishedCommandName, publishedPluginReader, sameCustody } from "./apply.ts";
import { grokSelectors } from "./native-plugins.ts";
import { installedCommandRoots, missingPlainly, pluginSlug, readPlain, realPath, resolveHarnessHomes, routeLeaf } from "./paths.ts";
import { COMMANDS_RECORD, commandSkillName, SOURCE_LIMITS } from "./plugin-parts.ts";
import { isWholePackMember } from "./store.ts";
import type { Homes, PackRecord, Profile } from "./types.ts";

const recipients = ["claude", "codex", "grok"] as const;
type Recipient = typeof recipients[number];
type ReadFile = (file: string) => Buffer | undefined;
export type ProfileCommand = { id: string; packId: string; name: string; file: string; commandHash: string; bytes: Buffer };
type RetainedSource = (id: string, command: string) => string | undefined;
type Receive = (agent: Recipient, command: ProfileCommand) => void;
type Unverified = (agent: Recipient, id?: string) => void;

function readUnder(base: string, file: string, limit: number): Buffer | undefined {
  const leaf = routeLeaf(file, base);
  if (!leaf && missingPlainly(file, base)) return undefined;
  if (!leaf?.isFile() || leaf.size > BigInt(limit)) throw new Error("Not a readable plain file");
  return readPlain(file, base, leaf, (fd) => fs.readFileSync(fd));
}

function table(value: unknown): TomlTable {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value) || value instanceof Date) throw new Error("Expected plugin settings");
  return value as TomlTable;
}

// A selector naming a variable can match any plugin, because Grok's terminal environment is not ours to read.
function unlessDynamic({ dynamic }: { dynamic: boolean }, on: boolean): boolean {
  if (dynamic) throw new Error("Unresolved plugin selectors");
  return on;
}

const decoder = new TextDecoder("utf-8", { fatal: true });

function grokId(folder: string, slug: string): string {
  const hash = createHash("sha256").update(realPath(folder)).digest("hex").slice(0, 8);
  return `user/${hash}/${slug}`;
}

// A switch writes through a link at an agent's own folder, so its settings and copies are read where that link leads.
// readUnder still refuses a link below it.
const ownFolder = (homes: Homes, agent: Recipient) => realPath(homes[agent]);

function enabledFor(homes: Homes, home: string, agent: Recipient): (slug: string) => boolean {
  if (homes.inactiveAgents?.includes(agent)) return () => false;
  const base = ownFolder(homes, agent);
  const settings = path.join(base, agent === "claude" ? "settings.json" : "config.toml");
  const text = decoder.decode(readUnder(base, settings, 8 << 20));
  const marketplace = path.join(home, "generated", "marketplace");
  if (agent === "claude") {
    const config = JSON.parse(text || "{}");
    const source = config.extraKnownMarketplaces?.packdeck?.source;
    return (slug) => config.enabledPlugins?.[`${slug}@packdeck`] === true && source?.source === "directory" && source.path === marketplace;
  }
  const config = parse(text);
  const plugins = table(config.plugins);
  if (agent === "codex") {
    const source = table(table(config.marketplaces).packdeck);
    const ours = source.source_type === "local" && source.source === path.resolve(marketplace).replaceAll("\\", "/");
    return (slug) => ours && table(plugins[`${slug}@packdeck`]).enabled === true;
  }
  const enabled = grokSelectors(plugins.enabled), disabled = grokSelectors(plugins.disabled);
  const imported = table(config.claude_compat).imported;
  if (imported !== undefined && typeof imported !== "boolean") throw new Error("Unresolved Claude import");
  let fallback: TomlTable | undefined;
  return (slug) => {
    const folder = path.join(base, "plugins", slug);
    if (missingPlainly(folder, base)) return false;
    if (!routeLeaf(folder, base)?.isDirectory()) throw new Error("Unverified Grok plugin folder");
    const id = grokId(folder, slug);
    if (disabled.entries.has(slug) || disabled.entries.has(id)) return false;
    if (enabled.entries.has(slug)) return unlessDynamic(disabled, true);
    // Only an explicit name suppresses Claude inheritance. A full ID still loses to an inherited disable.
    if (!imported) {
      const claude = realPath(path.join(resolveHarnessHomes(homes).userHome, ".claude"));
      fallback ??= table(JSON.parse(decoder.decode(readUnder(claude, path.join(claude, "settings.json"), 8 << 20)) || "{}").enabledPlugins);
      const matches = Object.entries(fallback).filter(([key]) => key.split("@")[0] === slug).map(([, value]) => value);
      if (matches.includes(false)) return unlessDynamic(enabled, false);
      if (matches.includes(true)) return unlessDynamic(disabled, true);
    }
    return enabled.entries.has(id) ? unlessDynamic(disabled, true) : unlessDynamic(enabled, false);
  };
}

// Codex may still be running an older install. An unreadable cache is not evidence of an absent install.
function installedCodexReader(base: string, slug: string): ReadFile | undefined {
  const cache = path.join(base, "plugins", "cache", "packdeck", slug);
  if (missingPlainly(cache, base)) return undefined;
  if (!routeLeaf(cache, base)?.isDirectory()) throw new Error("Unverified Codex cache");
  const entries = fs.readdirSync(cache, { withFileTypes: true });
  const version = codexVersion(entries);
  if (!version && entries.some((entry) => entry.isSymbolicLink())) throw new Error("Unverified Codex version");
  if (!version) return undefined;
  const folder = path.join(cache, version);
  return (file) => {
    const bytes = readUnder(base, path.join(folder, file), SOURCE_LIMITS.bytes);
    if (file === COMMANDS_RECORD && !bytes && ["commands", "command-skills"].every((name) => missingPlainly(path.join(folder, name), base))) {
      // A plugin with no commands has no index. Its manifest must not promise translations either.
      const definition = readUnder(base, path.join(folder, ".codex-plugin/plugin.json"), SOURCE_LIMITS.bytes);
      const manifest = definition && JSON.parse(definition.toString("utf8"));
      if (manifest?.name === slug && ![manifest.skills].flat().includes("./command-skills/")) return undefined;
    }
    if (!bytes) throw new Error("Incomplete Codex installation");
    return bytes;
  };
}

function grokReader(homes: Homes, home: string, slug: string): ReadFile {
  const base = ownFolder(homes, "grok");
  const folder = path.join(base, "plugins", slug);
  const { custody, recorded } = grokCustodyOf(home, folder);
  if (!sameCustody(custody, recorded)) throw new Error("Unverified Grok publication");
  return (file) => readUnder(base, path.join(folder, file), SOURCE_LIMITS.bytes);
}

// Only the publisher's record binds a command to the pack or individual member that won its name.
// In particular, two selected commands can have identical names and bytes but only one record.
function commandRows(profile: Profile, bytes: Buffer, unverified: Unverified, retained?: RetainedSource) {
  const { commands } = JSON.parse(bytes.toString("utf8")) as {
    commands: { id: string; file: string; sha256: string; skillFile?: string; skillSha256?: string }[];
  };
  if (!Array.isArray(commands)) throw new Error("Unverified command record");
  return commands.flatMap((row) => {
    if (typeof row?.id !== "string" || !row.id || typeof row.file !== "string" || !row.file.startsWith("commands/") || !/\.md$/i.test(row.file)
        || row.file.includes("\0") || row.file.split(/[\\/]/).some((part) => !part || part === "." || part === "..")) {
      throw new Error("Invalid command record");
    }
    if (retained) {
      const packId = retained(row.id, row.file.slice("commands/".length));
      if (!packId) unverified("codex", row.id);
      return packId ? [{ ...row, packId }] : [];
    }
    const member = profile.members.find((m) => {
      if (m.kind === "command" && m.memberId) return m.memberId === row.id;
      if (!row.id.startsWith(`library:${m.packId}:`)) return false;
      return isWholePackMember(m) || (m.kind === "command" && m.memberName?.toLowerCase() === row.file.slice("commands/".length, -3).toLowerCase());
    });
    return member ? [{ ...row, packId: member.packId }] : [];
  });
}

function copies(profile: Profile, agent: Recipient, read: ReadFile, receive: Receive, unverified: Unverified, retained?: RetainedSource): void {
  const record = read(COMMANDS_RECORD);
  if (!record) return;
  const rows = commandRows(profile, record, unverified, retained);
  if (!rows.length) return;
  const manifest = agent === "grok" ? "plugin.json" : `.${agent}-plugin/plugin.json`;
  const definition = read(manifest);
  if (!definition) return unverified(agent);
  const { name, skills } = JSON.parse(definition.toString("utf8"));
  if (name !== pluginSlug(profile.name)) return unverified(agent);
  const roots = Array.isArray(skills) ? skills : [skills];
  // Two paths can flatten to the same skill name. Do not use one translation as evidence for both.
  const bindings = new Map<string, number>();
  const targets = rows.flatMap((row) => {
    const command = row.file.slice("commands/".length);
    if (agent !== "codex") return [{ row, name: command, file: row.file, sum: row.sha256 }];
    const file = row.skillFile;
    if (file === undefined || file.startsWith("antigravity-skills/")) return [];
    const name = commandSkillName(command);
    if (!name || (file !== `command-skills/${name}/SKILL.md` && file !== `codex-skills/${name}/SKILL.md`)
        || !roots.includes(`./${file.split("/")[0]}/`) || !row.skillSha256) {
      unverified(agent, row.id);
      return [];
    }
    bindings.set(file, (bindings.get(file) ?? 0) + 1);
    return [{ row, name, file, sum: row.skillSha256 }];
  });
  for (const { row, name, file, sum } of targets) {
    if (agent === "codex" && bindings.get(file) !== 1) {
      unverified(agent, row.id);
      continue;
    }
    let bytes: Buffer | undefined;
    try { bytes = read(file); } catch { bytes = undefined; }
    if (!bytes || createHash("sha256").update(bytes).digest("hex") !== sum) {
      unverified(agent, row.id);
      continue;
    }
    receive(agent, { id: row.id, packId: row.packId, name, file, commandHash: row.sha256, bytes });
  }
}

export function commandPublications(homes: Homes, home: string, packs: PackRecord[]) {
  const sources = installedCommandRoots(homes);
  // A failed reinstall leaves Codex on the old version, even after the last command member was removed.
  const retained: RetainedSource = (id, command) => {
    if (id.startsWith("library:")) {
      const pack = packs.find((item) => id.startsWith(`library:${item.id}:`));
      if (!pack) return undefined;
      // A manifest may name a file or its containing folder. Only the prefix above that folder can disappear.
      const relative = id.slice(`library:${pack.id}:`.length);
      const separator = relative.indexOf(":");
      const file = relative.slice(separator + 1);
      return separator > 0 && (file === command || file.endsWith(`/${command}`)) ? pack.id : undefined;
    }
    const source = sources.find((item) => id.startsWith(`${item.rootId}:command:`));
    if (!source) return undefined;
    const file = id.slice(`${source.rootId}:command:`.length);
    return /\.md$/i.test(file) && publishedCommandName(file) === command ? source.packId : undefined;
  };
  const settings = new Map<Recipient, (slug: string) => boolean>();
  return (profile: Profile, receive: Receive, unverified: Unverified) => {
    if (!profile.on) return;
    const selected = profile.members.some((m) => m.kind === "command" || isWholePackMember(m));
    const slug = pluginSlug(profile.name);
    let market: ReadFile | undefined;
    for (const agent of recipients) {
      if (!selected && agent !== "codex") continue;
      try {
        let enabled = settings.get(agent);
        if (!enabled) {
          enabled = enabledFor(homes, home, agent);
          settings.set(agent, enabled);
        }
        if (!enabled(slug)) continue;
        const own = agent === "grok" ? grokReader(homes, home, slug) : agent === "codex" ? installedCodexReader(ownFolder(homes, "codex"), slug) : undefined;
        if (!selected && !own) continue;
        copies(profile, agent, own ?? (market ??= publishedPluginReader(home, slug)), receive, unverified, agent === "codex" && own ? retained : undefined);
      } catch {
        unverified(agent);
      }
    }
  };
}

export function projectedCommands(homes: Homes, profile: Profile, preview: ProfileFilePreview, receive: Receive): void {
  for (const agent of recipients) {
    if (!preview.enabled(agent)) continue;
    if (agent === "grok") {
      // The switch enables the name and removes its name disable, but never edits a full user ID.
      const slug = pluginSlug(profile.name);
      const base = ownFolder(homes, "grok");
      const text = readUnder(base, path.join(base, "config.toml"), 8 << 20);
      const disabled = grokSelectors(table(parse(decoder.decode(text)).plugins).disabled);
      if (disabled.entries.has(grokId(path.join(base, "plugins", slug), slug))) continue;
      unlessDynamic(disabled, true);
    }
    copies(profile, agent, (file) => preview.files.get(file), receive, () => { throw new Error("Incomplete command preview"); });
  }
}
