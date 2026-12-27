import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { grokCustodyOf, marketplaceAsWritten, publishedPluginReader, sameCustody } from "./apply.ts";
import { missingPlainly, pluginSlug, readPlain, routeLeaf } from "./paths.ts";
import { COMMANDS_RECORD, SOURCE_LIMITS } from "./plugin-parts.ts";
import { isWholePackMember } from "./store.ts";
import { readTomlTableBooleans, tomlStringArrayItems } from "./toml-edit.ts";
import type { Homes, Profile } from "./types.ts";

const recipients = ["claude", "codex", "grok"] as const;
type Recipient = typeof recipients[number];
type ReadFile = (file: string) => Buffer | undefined;
export type ProfileCommand = { id: string; packId: string; name: string; file: string; bytes: Buffer };
type Receive = (agent: Recipient, command: ProfileCommand) => void;
type Unverified = (agent: Recipient, id?: string) => void;

function readUnder(base: string, file: string, limit: number): Buffer | undefined {
  const leaf = routeLeaf(file, base);
  if (!leaf && missingPlainly(file, base)) return undefined;
  if (!leaf?.isFile() || leaf.size > BigInt(limit)) throw new Error("Not a readable plain file");
  return readPlain(file, base, leaf, (fd) => fs.readFileSync(fd));
}

function enabledFor(homes: Homes, home: string, agent: Recipient): (slug: string) => boolean {
  if (homes.inactiveAgents?.includes(agent)) return () => false;
  const base = homes[agent];
  const settings = path.join(base, agent === "claude" ? "settings.json" : "config.toml");
  const text = readUnder(base, settings, 8 << 20)?.toString("utf8");
  if (text === undefined) return () => false;
  const marketplace = path.join(home, "generated", "marketplace");
  if (agent === "claude") {
    const config = JSON.parse(text);
    const source = config.extraKnownMarketplaces?.packdeck?.source;
    return (slug) => config.enabledPlugins?.[`${slug}@packdeck`] === true && source?.source === "directory" && source.path === marketplace;
  }
  if (agent === "codex") {
    const ours = marketplaceAsWritten(text, marketplace);
    return (slug) => ours && readTomlTableBooleans(text, ["plugins", `${slug}@packdeck`]).enabled === true;
  }
  const list = (key: string) => new Set(tomlStringArrayItems(text, "plugins", key).map((item) => item.value));
  const enabled = list("enabled"), disabled = list("disabled");
  return (slug) => {
    const setting = readTomlTableBooleans(text, ["plugins", slug]).enabled;
    return !disabled.has(slug) && setting !== false && (enabled.has(slug) || setting === true);
  };
}

function grokReader(homes: Homes, home: string, slug: string): ReadFile | undefined {
  const folder = path.join(homes.grok, "plugins", slug);
  if (missingPlainly(folder, homes.grok)) return undefined;
  if (!routeLeaf(folder, homes.grok)?.isDirectory()) throw new Error("Unverified Grok plugin folder");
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
  if (!read(manifest)) return unverified(agent);
  for (const row of rows) {
    const skill = agent === "codex";
    if (skill && !row.skillFile?.match(/^(command-skills|codex-skills)\/[a-z0-9-]+\/SKILL\.md$/)) continue;
    const file = skill ? row.skillFile! : row.file;
    const sum = skill ? row.skillSha256 : row.sha256;
    let bytes: Buffer | undefined;
    try { bytes = read(file); } catch { bytes = undefined; }
    if (!bytes || createHash("sha256").update(bytes).digest("hex") !== sum) {
      unverified(agent, row.id);
      continue;
    }
    receive(agent, { id: row.id, packId: row.packId, name: row.file.slice("commands/".length), file, bytes });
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
        const read = agent === "grok" ? grokReader(homes, home, slug) : market ??= publishedPluginReader(home, slug);
        if (read) copies(profile, agent, read, receive, unverified);
      } catch {
        unverified(agent);
      }
    }
  };
}

export function projectedCommands(profile: Profile, files: Map<string, Buffer>, receive: Receive): void {
  for (const agent of recipients) copies(profile, agent, (file) => files.get(file), receive, () => { throw new Error("Incomplete command preview"); });
}
