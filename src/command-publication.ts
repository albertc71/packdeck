import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse, type TomlTable } from "smol-toml";
import { codexVersion } from "./dedupe.ts";
import { grokCustodyOf, marketplaceAsWritten, publishedPluginReader, sameCustody } from "./apply.ts";
import { missingPlainly, pluginSlug, readPlain, resolveHarnessHomes, routeLeaf } from "./paths.ts";
import { COMMANDS_RECORD, SOURCE_LIMITS } from "./plugin-parts.ts";
import { isWholePackMember } from "./store.ts";
import type { Homes, Profile } from "./types.ts";

const recipients = ["claude", "codex", "grok"] as const;
type Recipient = typeof recipients[number];
type ReadFile = (file: string) => Buffer | undefined;
export type ProfileCommand = { id: string; packId: string; name: string; file: string; commandHash: string; bytes: Buffer };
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

function selectors(value: unknown): Set<string> {
  if (value === undefined) return new Set();
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.includes("${"))) throw new Error("Unresolved plugin selectors");
  return new Set(value);
}

function enabledFor(homes: Homes, home: string, agent: Recipient): (slug: string) => boolean {
  if (homes.inactiveAgents?.includes(agent)) return () => false;
  const base = homes[agent];
  const settings = path.join(base, agent === "claude" ? "settings.json" : "config.toml");
  const decoder = new TextDecoder("utf-8", { fatal: true });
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
    const ours = marketplaceAsWritten(text, marketplace);
    return (slug) => ours && table(plugins[`${slug}@packdeck`]).enabled === true;
  }
  const enabled = selectors(plugins.enabled), disabled = selectors(plugins.disabled);
  const imported = table(config.claude_compat).imported;
  if (imported !== undefined && typeof imported !== "boolean") throw new Error("Unresolved Claude import");
  let fallback: TomlTable | undefined;
  return (slug) => {
    const folder = path.join(base, "plugins", slug);
    if (missingPlainly(folder, base)) return false;
    if (!routeLeaf(folder, base)?.isDirectory()) throw new Error("Unverified Grok plugin folder");
    const hash = createHash("sha256").update(fs.realpathSync.native(folder)).digest("hex").slice(0, 8);
    const id = `user/${hash}/${slug}`;
    if (disabled.has(slug) || disabled.has(id)) return false;
    if (enabled.has(slug)) return true;
    // Only an explicit name suppresses Claude inheritance. A full ID still loses to an inherited disable.
    if (!imported) {
      const { userHome } = resolveHarnessHomes(homes);
      const file = path.join(userHome, ".claude", "settings.json");
      fallback ??= table(JSON.parse(decoder.decode(readUnder(userHome, file, 8 << 20)) || "{}").enabledPlugins);
      const matches = Object.entries(fallback).filter(([key]) => key.split("@")[0] === slug).map(([, value]) => value);
      if (matches.includes(false)) return false;
      if (matches.includes(true)) return true;
    }
    return enabled.has(id);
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
    if (!bytes) throw new Error("Incomplete Codex installation");
    return bytes;
  };
}

function grokReader(homes: Homes, home: string, slug: string): ReadFile {
  const folder = path.join(homes.grok, "plugins", slug);
  const { custody, recorded } = grokCustodyOf(home, folder);
  if (!sameCustody(custody, recorded)) throw new Error("Unverified Grok publication");
  return (file) => readUnder(homes.grok, path.join(folder, file), SOURCE_LIMITS.bytes);
}

// Only the publisher's record binds a command to the pack or individual member that won its name.
// In particular, two selected commands can have identical names and bytes but only one record.
function commandRows(profile: Profile, bytes: Buffer) {
  const { commands } = JSON.parse(bytes.toString("utf8")) as {
    commands: { id: string; file: string; sha256: string; skillFile?: string; skillSha256?: string }[];
  };
  if (!Array.isArray(commands)) throw new Error("Unverified command record");
  return commands.flatMap((row) => {
    if (typeof row?.id !== "string" || !row.id || typeof row.file !== "string" || !row.file.startsWith("commands/") || !/\.md$/i.test(row.file)
        || row.file.includes("\0") || row.file.split(/[\\/]/).some((part) => !part || part === "." || part === "..")) {
      throw new Error("Invalid command record");
    }
    const member = profile.members.find((m) => {
      if (m.kind === "command" && m.memberId) return m.memberId === row.id;
      if (!row.id.startsWith(`library:${m.packId}:`)) return false;
      return isWholePackMember(m) || (m.kind === "command" && m.memberName?.toLowerCase() === row.file.slice("commands/".length, -3).toLowerCase());
    });
    return member ? [{ ...row, packId: member.packId }] : [];
  });
}

function copies(profile: Profile, agent: Recipient, read: ReadFile, receive: Receive, unverified: Unverified): void {
  const record = read(COMMANDS_RECORD);
  if (!record) return;
  const rows = commandRows(profile, record);
  if (!rows.length) return;
  const manifest = agent === "grok" ? "plugin.json" : `.${agent}-plugin/plugin.json`;
  const definition = read(manifest);
  if (!definition) return unverified(agent);
  const { name, skills } = JSON.parse(definition.toString("utf8"));
  if (name !== pluginSlug(profile.name)) return unverified(agent);
  const roots = Array.isArray(skills) ? skills : [skills];
  for (const row of rows) {
    const skill = agent === "codex";
    if (skill && !row.skillFile?.match(/^(command-skills|codex-skills)\/[a-z0-9-]+\/SKILL\.md$/)) continue;
    const file = skill ? row.skillFile! : row.file;
    if (skill && !roots.includes(`./${file.split("/")[0]}/`)) {
      unverified(agent, row.id);
      continue;
    }
    const sum = skill ? row.skillSha256 : row.sha256;
    let bytes: Buffer | undefined;
    try { bytes = read(file); } catch { bytes = undefined; }
    if (!bytes || createHash("sha256").update(bytes).digest("hex") !== sum) {
      unverified(agent, row.id);
      continue;
    }
    receive(agent, { id: row.id, packId: row.packId, name: row.file.slice("commands/".length), file, commandHash: row.sha256, bytes });
  }
}

export function commandPublications(homes: Homes, home: string) {
  const settings = new Map<Recipient, (slug: string) => boolean>();
  return (profile: Profile, receive: Receive, unverified: Unverified) => {
    if (!profile.on || !profile.members.some((m) => m.kind === "command" || isWholePackMember(m))) return;
    const slug = pluginSlug(profile.name);
    let market: ReadFile | undefined;
    for (const agent of recipients) {
      try {
        let enabled = settings.get(agent);
        if (!enabled) {
          enabled = enabledFor(homes, home, agent);
          settings.set(agent, enabled);
        }
        if (!enabled(slug)) continue;
        const own = agent === "grok" ? grokReader(homes, home, slug) : agent === "codex" ? installedCodexReader(homes.codex, slug) : undefined;
        copies(profile, agent, own ?? (market ??= publishedPluginReader(home, slug)), receive, unverified);
      } catch {
        unverified(agent);
      }
    }
  };
}

export function projectedCommands(profile: Profile, files: Map<string, Buffer>, receive: Receive): void {
  for (const agent of recipients) copies(profile, agent, (file) => files.get(file), receive, () => { throw new Error("Incomplete command preview"); });
}
