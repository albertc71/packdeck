import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { insideSource, libraryRoot, packFilesRoot, pluginSlug, reachedThroughLink, sameFolderSpelledPlainly, skillLinkName } from "./paths.ts";
import { assertUniqueNames, INSTALLED_AUTHOR, loadPacks, loadProfiles, PackdeckError, profileSkills, saveProfiles } from "./store.ts";
import { atomicWrite } from "./transaction.ts";
import { cleanExpiredDrafts, DRAFT_LIFETIME_MS, withSend } from "./draft-lifecycle.ts";
import type { Homes, PackRecord, ProfileMember, SkillRecord } from "./types.ts";
import { attachReview, buildReport, clashFindings, Collector, containedInventory, describeBlockers, LIMITS, scanTree, type CheckReport, type Finding } from "./checks.ts";
import { compatibilityFor } from "./compatibility.ts";
import { pluginEffects } from "./plugins.ts";
import { promptVersions } from "./prompts.ts";

interface MixDraft {
  kind: "mix";
  id: string;
  name: string;
  expires: number;
  revision: string;
  choices: { code: string; member: ProfileMember }[];
  selection: string[] | null;
  prompts: Record<string, number>;
  checks: CheckReport | null;
  // One record per applied Send, as the engine builds it.
  sends?: unknown[];
}

type Roots = Homes["skillRoots"];

// The folder a pack's skills must stay inside, reached through no link: the configured harness skill root for
// skills already on this computer, and the library for every other pack. A pack counts as already on this
// computer by how it was registered, never by its name or where its skills sit alone: a folder import can name a saved
// pack installed:something, and a configured root can be that pack's own files folder. scanInstalled marks what it
// registers. A record it saved before the mark existed carries the fields it always writes (the author
// "already on this computer", no commit, no branch), but a copied pack can carry them too, since its author comes
// from plugin metadata. A scan records the folder it registered as the source, as configured, relative or not, so
// its skills sit under that source even when the source is the record's own files folder or a folder above it; a
// copy's source is a link or a folder that cannot hold the library, and its skills sit in its own files folder,
// reached plainly, though the library may be opened under another spelling of the same folder. A labelled record
// that is not plainly a copy is held to the agent skills folder, so a doubtful record fails closed.
// Each pack's boundary is worked out once per loaded set of packs, since every skill of the pack asks for it.
// An installed pack whose root is no longer configured, or is configured blank (an empty environment override),
// gets a blank boundary, which holds nothing: the library would still admit a skill registered under it, and a
// blank path would resolve to the working folder.
function boundaryFor(home: string, roots: Roots, packs: PackRecord[]): (packId: string) => string {
  const known = new Map<string, string>();
  return (packId) => {
    const cached = known.get(packId);
    if (cached !== undefined) return cached;
    const pack = packs.find((item) => item.id === packId);
    const legacy = pack !== undefined && packId.startsWith("installed:") && pack.author === INSTALLED_AUTHOR && pack.commit === null && pack.branch === null;
    const files = packFilesRoot(home, packId);
    const copied = legacy && !pack.skills.some((skill) => insideSource(skill.directory, pack.source)) && pack.skills.every((skill) => !reachedThroughLink(skill.directory, files));
    const scanned = pack?.origin === "installed" || (legacy && !copied);
    const boundary = scanned ? roots.find((root) => `installed:${root.id}` === packId && root.path.trim())?.path ?? "" : libraryRoot(home);
    known.set(packId, boundary);
    return boundary;
  };
}

// Mix findings belong to library skills. Each choice covers the skills profileSkills would switch on for it,
// and every scan shares one collector, so the whole mix has one warning budget. A folder registered by two packs is
// scanned once for each, since each pack's own boundary decides what it may read there.
function runChecks(home: string, roots: Roots, draft: MixDraft): CheckReport {
  const packs = loadPacks(home);
  const within = boundaryFor(home, roots, packs);
  const covered = new Map<string, string[]>();
  const out = new Collector();
  const keys = new Map<string, { key: string; name: string }>();
  const unusable: Finding[] = [];
  const keyOf = (skill: SkillRecord) => {
    const directory = path.resolve(skill.directory);
    const known = keys.get(`${skill.packId}\0${directory}`);
    if (known) return known.key;
    const taken = new Set([...keys.values()].map((item) => item.key));
    let key = `${skill.packId}:${skill.name}`;
    for (let copy = 2; taken.has(key); copy++) key = `${skill.packId}:${skill.name}#${copy}`;
    keys.set(`${skill.packId}\0${directory}`, { key, name: skill.name });
    // A skill at the top of its pack's files has no folder of its own to match, under any plain spelling of it.
    const filesRoot = path.resolve(packFilesRoot(home, skill.packId));
    const folderName = directory === filesRoot || sameFolderSpelledPlainly(directory, filesRoot) ? null : path.basename(directory);
    scanTree(skill.directory, [{ key, folder: "", folderName }], { out, prefix: `${key}/`, within: within(skill.packId) });
    return key;
  };
  for (const choice of draft.choices) {
    let skills: SkillRecord[];
    try {
      skills = profileSkills({ name: draft.name, members: [choice.member], on: false }, packs, within);
    } catch (error) {
      if (!(error instanceof PackdeckError)) throw error;
      // A choice the profile could not switch on: validate refuses it, and the report says so first.
      const key = `choice:${choice.code}`;
      covered.set(choice.code, [key]);
      unusable.push({ rule: "unusable-choice", severity: "blocker", file: null, line: null, message: error.message, skill: key });
      continue;
    }
    covered.set(choice.code, skills.map(keyOf));
  }
  const keysFor = (codes: string[]) => [...new Set(codes.flatMap((code) => covered.get(code) ?? []))];
  const scanned = [...keys.values()];
  return buildReport({
    scan: { findings: out.findings, truncated: out.truncated, switchOnBlocked: out.switchOnBlocked, parts: [...out.parts] },
    extra: [...unusable, ...clashFindings(scanned.map((item) => ({ code: item.key, name: item.name })), [])],
    selection: draft.selection ? keysFor(draft.selection) : null,
    allSkills: keysFor(draft.choices.map((choice) => choice.code)),
    kept: new Set(),
    compatibility: compatibilityFor([...(scanned.length > 0 ? ["skills"] : []), ...out.parts]),
    prompts: draft.prompts ?? {},
    previous: draft.checks,
  });
}

function revision(home: string, roots: Roots, choices: MixDraft["choices"]): string {
  const hash = createHash("sha256");
  const profiles = path.join(home, "profiles.json");
  hash.update(fs.existsSync(profiles) ? fs.readFileSync(profiles) : "");
  const packs = loadPacks(home);
  const within = boundaryFor(home, roots, packs);
  const selectedPacks = new Set(choices.map((choice) => choice.member.packId));
  for (const pack of packs.filter((item) => selectedPacks.has(item.id))) {
    hash.update(JSON.stringify(pack));
    for (const skill of pack.skills) {
      if (!fs.existsSync(skill.directory)) throw new PackdeckError("a source skill is missing");
      // The same contained inventory the checks scan: a linked skill or file is fingerprinted by its place only,
      // and a file over the read limit by its size and time, so nothing outside the pack's boundary is read.
      const inventory = containedInventory(skill.directory, within(pack.id));
      if (inventory === null) {
        hash.update(`link\0${skill.directory}\0`);
        continue;
      }
      if (!inventory.some((file) => file.relative === "SKILL.md")) throw new PackdeckError("a source skill is missing");
      for (const file of inventory) {
        if (file.link || file.size > LIMITS.fileBytes) {
          hash.update(`${file.relative}\0${file.link ? "link" : `${file.size}\0${fs.lstatSync(file.absolute).mtimeMs}`}\0`);
          continue;
        }
        const contents = fs.readFileSync(file.absolute);
        hash.update(`${file.relative}\0${contents.length}\0`);
        hash.update(contents);
      }
    }
  }
  return hash.digest("hex");
}

function draftPath(home: string, id: string): string {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new PackdeckError("invalid draft id");
  return path.join(home, "drafts", `${id}.json`);
}

function read(home: string, id: string): MixDraft {
  try {
    return JSON.parse(fs.readFileSync(draftPath(home, id), "utf8")) as MixDraft;
  } catch {
    throw new PackdeckError("no such draft");
  }
}

function save(home: string, draft: MixDraft): void {
  fs.mkdirSync(path.join(home, "drafts"), { recursive: true });
  atomicWrite(draftPath(home, draft.id), JSON.stringify(draft));
}

export function stageMix(home: string, roots: Roots, name: string, sources: string[]) {
  cleanExpiredDrafts(home);
  if (!name.trim() || sources.length === 0) throw new PackdeckError("mix needs a name and source profiles");
  const profiles = loadProfiles(home);
  const choices: MixDraft["choices"] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const profile = profiles.find((item) => item.name === source);
    if (!profile) throw new PackdeckError(`no profile ${source}`);
    for (const member of profile.members) {
      const candidates: ProfileMember[] = [member];
      if (!member.skillName) {
        const packs = loadPacks(home);
        const skills = profileSkills({ name: profile.name, members: [member], on: false }, packs, boundaryFor(home, roots, packs));
        candidates.push(...skills.map((skill) => ({ packId: member.packId, skillName: skill.name })));
      }
      for (const candidate of candidates) {
        const key = JSON.stringify([candidate.packId, candidate.skillName ?? null]);
        if (seen.has(key)) continue;
        seen.add(key);
        choices.push({ code: `S${choices.length + 1}`, member: candidate });
      }
    }
  }
  if (choices.length > 500) throw new PackdeckError("too many mix choices");
  const draft: MixDraft = { kind: "mix", id: randomUUID(), name, expires: Date.now() + DRAFT_LIFETIME_MS, revision: revision(home, roots, choices), choices, selection: null, prompts: promptVersions(["mix"], pluginEffects(home).prompts), checks: null };
  draft.checks = runChecks(home, roots, draft);
  save(home, draft);
  return draft;
}

function assertCurrent(home: string, roots: Roots, draft: MixDraft): void {
  if (Date.now() > draft.expires) throw new PackdeckError("preview expired; stage again");
  if (draft.revision !== revision(home, roots, draft.choices)) throw new PackdeckError("preview changed; stage again");
}

// The checks validate makes before it reads a reply, for a caller about to ask an AI for one.
export function assertMixCurrent(home: string, roots: Roots, id: string): void {
  assertCurrent(home, roots, read(home, id));
}

export function inspectMix(home: string, id: string) {
  return read(home, id);
}

// A Send's record, when given, is saved in the same write as the selection it applied, so a reply is never
// applied without its record.
export function validateMix(home: string, roots: Roots, id: string, value: unknown, send?: unknown) {
  const draft = read(home, id);
  assertCurrent(home, roots, draft);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PackdeckError("invalid draft");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => key !== "selection" && key !== "name") || !Array.isArray(input.selection) || input.selection.length > 500 || input.selection.some((code) => typeof code !== "string") || (input.name !== undefined && (typeof input.name !== "string" || input.name.length > 100))) throw new PackdeckError("invalid draft");
  const selection = [...new Set(input.selection as string[])];
  if (typeof input.name === "string") draft.name = input.name;
  if (selection.some((code) => !draft.choices.some((choice) => choice.code === code))) throw new PackdeckError("invalid selection");
  const chosen = draft.choices.filter((choice) => selection.includes(choice.code));
  const wholePacks = new Set(chosen.filter((choice) => !choice.member.skillName).map((choice) => choice.member.packId));
  const normalized = chosen.filter((choice) => !choice.member.skillName || !wholePacks.has(choice.member.packId));
  const members = normalized.map((choice) => choice.member);
  const profiles = loadProfiles(home);
  if (!draft.name.trim() || draft.name.length > 100 || /[\u0000-\u001f\u007f]/.test(draft.name)) throw new PackdeckError("invalid profile name");
  if (profiles.some((profile) => profile.name === draft.name || pluginSlug(profile.name) === pluginSlug(draft.name))) throw new PackdeckError("profile name is already used");
  const packs = loadPacks(home);
  const skills = profileSkills({ name: draft.name, members, on: false }, packs, boundaryFor(home, roots, packs));
  assertUniqueNames(skills, draft.name);
  const links = skills.map((skill) => skillLinkName(skill.name).toLowerCase());
  if (new Set(links).size !== links.length) throw new PackdeckError("selected skills have conflicting names");
  draft.selection = normalized.map((choice) => choice.code);
  draft.checks = runChecks(home, roots, draft);
  Object.assign(draft, withSend(draft, send));
  save(home, draft);
  return draft;
}

export function checkMix(home: string, roots: Roots, id: string, review?: { kind: "security" | "compatibility"; reply: unknown }) {
  const draft = read(home, id);
  assertCurrent(home, roots, draft);
  let checks = runChecks(home, roots, draft);
  if (review) checks = attachReview(checks, review.kind, review.reply, pluginEffects(home).prompts);
  draft.checks = checks;
  save(home, draft);
  return { id, kind: "mix" as const, selection: draft.selection, ...checks };
}

export function confirmMix(home: string, roots: Roots, id: string) {
  const draft = read(home, id);
  if (!draft.selection) throw new PackdeckError("validate the draft first");
  const valid = validateMix(home, roots, id, { selection: draft.selection });
  if (valid.checks!.blocked) throw new PackdeckError(`fix or drop the blockers first: ${describeBlockers(valid.checks!)}`);
  const profile = { name: valid.name, members: valid.choices.filter((choice) => valid.selection!.includes(choice.code)).map((choice) => choice.member), on: false };
  const profiles = loadProfiles(home);
  profiles.push(profile);
  saveProfiles(home, profiles);
  try {
    fs.rmSync(draftPath(home, id));
    return profile;
  } catch {
    return { ...profile, cleanupWarning: `Saved; cancel draft ${id} to remove its scratch` };
  }
}

export function cancelMix(home: string, id: string) {
  fs.rmSync(draftPath(home, id), { force: true });
  return { cancelled: true };
}
