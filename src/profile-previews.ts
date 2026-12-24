// Which profiles a person confirmed in a preview, and the exact contents each had then. The tray switches a profile
// without the window only on this record, so it covers file bytes, where the window's own memory covers members alone.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { packFilesRoot, readPlain, resolveInstalledCommandFile, routeLeaf } from "./paths.ts";
import { SOURCE_LIMITS } from "./plugin-parts.ts";
import { writeDigest } from "./plugin-writes.ts";
import { profileOwnFile } from "./quarantine.ts";
import { isLink, skillTextFile } from "./skills.ts";
import { loadPacks, loadProfiles, PackdeckError, packStorage } from "./store.ts";
import { atomicWrite } from "./transaction.ts";
import type { Homes, SkillRecord } from "./types.ts";

export const PROFILE_PREVIEWS_FILE = "profile-previews.json";

// What a switch of this profile can put in front of an agent. A pack Packdeck copied counts whole, so a hook or tool
// server added anywhere in it changes the scope; an installed skill counts by its own folder and, when its SKILL.md is a
// link, by the text that link leads to; an installed subagent counts by its file, wherever a switch has moved it; an
// installed slash command counts by its file.
export function profileScope(home: string, name: string, homes: Homes, allowRoots: string[]): string {
  const profile = loadProfiles(home).find((item) => item.name === name);
  if (!profile) throw new PackdeckError(`no profile ${name}`);
  const packs = new Map(loadPacks(home).map((pack) => [pack.id, pack]));
  const members = profile.members.map((m) => JSON.stringify([m.kind ?? "skill", m.packId, m.skillName ?? null, m.relativePath ?? null, m.memberId ?? null, m.memberName ?? null])).sort();
  // An installed subagent's or command's pack is left aside: it lists every skill in that agent's folder, which holding
  // the subagent or command does not publish, and there is none until Packdeck has scanned the folder.
  const installedSubagents = profile.members.filter(({ kind, packId }) => kind === "agent" && packId.startsWith("installed:"));
  const installedCommands = profile.members.filter(({ kind, packId }) => kind === "command" && packId.startsWith("installed:"));
  const contents = [...new Set(profile.members.filter((member) => !installedSubagents.includes(member) && !installedCommands.includes(member)).map((member) => member.packId))].sort().map((id) => {
    const pack = packs.get(id);
    if (!pack) throw new PackdeckError(`profile ${name} names a pack that is not in the library: ${id}`);
    const skills = pack.skills.map((skill) => [skill.name, skill.relativePath ?? null]);
    if (packStorage(home, pack) === "copy") return [id, skills, writeDigest(packFilesRoot(home, id))];
    // An installed skill can be a link to its folder; the digest of a link is only where it points.
    return [id, skills, pack.skills.flatMap((skill) => [writeDigest(fs.realpathSync.native(skill.directory)), ...linkedText(skill)])];
  });
  const subagents = installedSubagents.flatMap(({ packId, relativePath }) => relativePath
    ? [JSON.stringify([packId, relativePath, subagentText(home, homes, packId, relativePath, allowRoots)])] : []).sort();
  const commands = installedCommands.flatMap(({ packId, relativePath }) => relativePath
    ? [JSON.stringify([packId, relativePath, commandText(homes, packId, relativePath, allowRoots)])] : []).sort();
  // Each is added only when present, so a confirmation saved before it was counted still holds for other profiles.
  return createHash("sha256").update(JSON.stringify([
    members,
    contents,
    ...(subagents.length > 0 ? [subagents] : []),
    ...(commands.length > 0 ? [["commands", commands]] : []),
  ])).digest("hex");
}

// A switch leaves out a subagent it finds no plain file for, finds too large or cannot read, and names it. Failing here
// instead would bring up the preview at every press, also after the person confirmed one that names it.
function subagentText(home: string, homes: Homes, packId: string, relativePath: string, allowRoots: string[]): string {
  const found = profileOwnFile("agent", home, homes, packId, relativePath, allowRoots);
  if (!("file" in found)) return "left out";
  try {
    const stat = fs.lstatSync(found.file);
    return stat.isFile() && stat.size <= SOURCE_LIMITS.bytes ? writeDigest(found.file) : "left out";
  } catch {
    return "left out";
  }
}

// A switch leaves out a command it finds no plain file for, finds too large or cannot read, and names it. Failing here
// instead would bring up the preview at every press, also after the person confirmed one that names it.
function commandText(homes: Homes, packId: string, relativePath: string, allowRoots: string[]): string {
  const found = resolveInstalledCommandFile(homes, packId, relativePath, allowRoots);
  if (!found) return "left out";
  try {
    const leaf = routeLeaf(found.file, found.root);
    if (!leaf || !leaf.isFile() || leaf.size > BigInt(SOURCE_LIMITS.bytes)) return "left out";
    const bytes = readPlain(found.file, found.root, leaf, (fd) => fs.readFileSync(fd));
    return `f:${createHash("sha256").update(bytes).digest("hex")}`;
  } catch {
    return "left out";
  }
}

// Nothing for a plain SKILL.md, which its folder's digest covers, so a confirmation saved before linked texts were counted
// still holds where the agent's folder has no such link. A linked file that cannot be read counts by its error: the scope
// covers every skill in the agent's folder, so failing here would bring up the preview at each press of every profile that
// holds one of them. The link of a switched-off skill can come to lead to a folder, whose contents no agent gets, or to a
// pipe, where a read would wait for a writer.
function linkedText(skill: SkillRecord): string[] {
  if (!isLink(path.join(skill.directory, "SKILL.md"))) return [];
  try {
    const file = skillTextFile(skill);
    return [fs.statSync(file).isFile() ? `f:${createHash("sha256").update(fs.readFileSync(file)).digest("hex")}` : "not a file"];
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (!code) throw error;
    return [code];
  }
}

function load(home: string): Record<string, string> {
  try {
    const saved: unknown = JSON.parse(fs.readFileSync(path.join(home, PROFILE_PREVIEWS_FILE), "utf8"));
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
    return Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    // An unreadable record confirms nothing, so every profile previews again.
    return {};
  }
}

function save(home: string, scopes: Record<string, string>): void {
  atomicWrite(path.join(home, PROFILE_PREVIEWS_FILE), JSON.stringify(scopes, null, 2) + "\n");
}

export function markPreviewed(home: string, name: string, scope: string): void {
  if (!/^[0-9a-f]{64}$/.test(scope)) throw new PackdeckError("a confirmed preview needs the scope it was shown with");
  const names = new Set(loadProfiles(home).map((profile) => profile.name));
  if (!names.has(name)) throw new PackdeckError(`no profile ${name}`);
  save(home, { ...Object.fromEntries(Object.entries(load(home)).filter(([known]) => names.has(known))), [name]: scope });
}

// A later profile given the same name is a new one.
export function forgetPreviewed(home: string, name: string): void {
  const { [name]: gone, ...rest } = load(home);
  if (gone !== undefined) save(home, rest);
}

export function previewedUnchanged(home: string, name: string, homes: Homes, allowRoots: string[]): boolean {
  const saved = load(home);
  return Object.hasOwn(saved, name) && saved[name] === profileScope(home, name, homes, allowRoots);
}
