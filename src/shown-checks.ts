import { createHash } from "node:crypto";
import path from "node:path";
import { UNREAD_SKILL, type ProfileOutcome } from "./apply.ts";
import { couldNotOpen, leftOutAt, type ClosedFolder } from "./closed-folders.ts";
import { agentName } from "./harness-registry.ts";
import type { AgentStep, Checked, Operation } from "./plugins.ts";
import { LEFT_OUT } from "./profile-previews.ts";
import { isSkillMember, type HeldNames } from "./store.ts";
import type { Clash, Profile, ProfileMember } from "./types.ts";

// Everything a change set's check binds. Apply works it out again and refuses when any of it is no longer the same.
export interface Bound {
  operations: Operation[];
  title: string;
  steps: string[];
  touchesSettings: boolean;
  destinations: (Checked["destinations"][number] & { grokCopies: string[] })[];
  agents: AgentStep[];
  withdrawals: { pack: string; parts: string[] }[];
  drafts: { id: string; stamp: string }[];
  restores: string[][];
  // As saved, before the set.
  profiles: Profile[];
  packs: { id: string; stamp: string; yeses: string[] }[];
  kept: HeldNames[];
  // As the set would leave them. Absent from a set that is refused or writes no agent's settings.
  outcome?: ProfileOutcome;
  // The clashes the preview named, which are those the whole set would leave.
  clashes: Clash[];
  // Where each agent's settings, installed packs, matched member skills, and removed pack skills live when checked;
  // used only to explain a refusal when a folder closes between Check and Apply, never part of the bound digest.
  shownHomes?: Record<string, string>;
  shownPacks?: Record<string, string>;
  shownMembers?: Record<string, string[][]>;
  shownRemovals?: Record<string, { paths: string[]; stamp: string }[]>;
}

const DIAGNOSTIC_KEYS = new Set(["shownAt", "shownTargets", "ambiguousSkills", "shownHomes", "shownPacks", "shownMembers", "shownRemovals"]);

export function boundDigest(bound: Bound): string {
  // Folder labels and closed-folder metadata explain a refusal without making an unrelated change refuse Apply.
  return createHash("sha256").update(JSON.stringify(bound, (key, value) => (DIAGNOSTIC_KEYS.has(key) ? undefined : value))).digest("hex");
}

const KEPT = 50;
const NAMED = 4;

export type ShownChecks = ReturnType<typeof createShownChecks>;

// What this process's latest checks bound, so a refusal can say what changed since. A check another process made, or one
// from before a restart, is not here, and its refusal says only that something changed.
export function createShownChecks() {
  const kept = new Map<string, Bound>();
  return {
    keep(digest: string, bound: Bound): void {
      kept.delete(digest);
      kept.set(digest, bound);
      if (kept.size > KEPT) kept.delete(kept.keys().next().value!);
    },
    checkedOf(digest: string): { packs?: Record<string, string>; members?: Record<string, string[][]>; removals?: Record<string, { paths: string[]; stamp: string }[]> } | undefined {
      const bound = kept.get(digest);
      return bound ? { packs: bound.shownPacks, members: bound.shownMembers, removals: bound.shownRemovals } : undefined;
    },
    changesSince(digest: string, now: Bound): string {
      const shown = kept.get(digest);
      const changes = shown ? [...new Set(changesBetween(shown, now))] : [];
      const more = changes.length - NAMED;
      return [...changes.slice(0, NAMED), ...(more > 0 ? [`${more} more change${more === 1 ? "" : "s"}`] : [])].join("; ");
    },
  };
}

const list = new Intl.ListFormat("en-GB");
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const memberName = (member: ProfileMember) => {
  const name = member.skillName ?? member.memberName ?? member.memberId;
  return name === undefined ? `all of ${member.packId}` : `${name} from ${member.packId}`;
};

type NoteClosed = (folder: ClosedFolder | undefined) => boolean;

const own = <T,>(record: Record<string, T> | undefined, key: string): T | undefined =>
  record && Object.hasOwn(record, key) ? record[key] : undefined;

const closedIn = (...targets: (string | undefined)[]): ClosedFolder | undefined => {
  for (const target of targets) {
    const folder = target ? leftOutAt(target) : undefined;
    if (folder) return folder;
  }
  return undefined;
};

const skillFolder = (skill: { packId: string; shownAt: string; shownTargets?: string[] }, packs?: Record<string, string>): ClosedFolder | undefined =>
  closedIn(skill.shownAt, ...(skill.shownTargets ?? []), own(packs, skill.packId));

// Each value only in now, then each only in was, in words.
function comings<T, L>(was: T[], now: T[], came: (item: T) => L, went: (item: T) => L, keyOf: (item: T) => string = (item) => JSON.stringify(item)): L[] {
  const [before, after] = [new Set(was.map(keyOf)), new Set(now.map(keyOf))];
  return [...now.filter((item) => !before.has(keyOf(item))).map(came), ...was.filter((item) => !after.has(keyOf(item))).map(went)];
}

function profileChanges(was: Bound, now: Bound): string[] {
  const before = new Map(was.profiles.map((profile) => [profile.name, profile]));
  const names = (bound: Bound) => bound.profiles.map(({ name }) => name);
  return [
    // A check binds every profile when the set writes settings, and otherwise only those the set names.
    ...(was.touchesSettings === now.touchesSettings ? comings(names(was), names(now), (name) => `the profile ${name} was added`, (name) => `the profile ${name} was removed`) : []),
    ...now.profiles.flatMap((profile) => {
      const old = before.get(profile.name);
      if (!old || same(old, profile)) return [];
      const lines = comings(old.members, profile.members, (member) => `${profile.name} now holds ${memberName(member)}`, (member) => `${profile.name} no longer holds ${memberName(member)}`);
      if (old.on !== profile.on) lines.push(`${profile.name} was switched ${profile.on ? "on" : "off"}`);
      return lines.length ? lines : [`the profile ${profile.name} changed`];
    }),
  ];
}

type Held = ProfileOutcome["skills"][number]["skills"][number];

// By name, since the plugin holds each skill under it. A profile that is off can hold one name twice.
function byName(skills: Held[]): Map<string, Held> {
  const found = new Map<string, Held>();
  for (const skill of skills) {
    let key = `${skill.packId}\0${skill.name}`;
    while (found.has(key)) key += "\0";
    found.set(key, skill);
  }
  return found;
}

const heldBy = (bound: Bound, profile: string) => bound.outcome?.skills.find((item) => item.profile === profile);

function skillChanges(was: Bound, now: Bound, noteClosed: NoteClosed): string[] {
  const troubles: string[] = [];
  const told = new Map<string, { name: string; profiles: string[]; what: string }>();
  const named = (bound: Bound, name: string, skill: Held) => {
    const profile = bound.profiles.find((item) => item.name === name);
    return !profile || profile.members.some((member) => isSkillMember(member) && member.packId === skill.packId && (member.skillName === undefined || member.skillName === skill.name));
  };
  // A skill that came or went with a saved member is told as that member. One the set itself adds is in neither list.
  const toldAsMember = (name: string, skill: Held) => named(was, name, skill) !== named(now, name, skill);
  for (const { profile, skills, ambiguousSkills, trouble } of now.outcome?.skills ?? []) {
    const old = heldBy(was, profile);
    if (!old) continue;
    if (trouble !== old.trouble) {
      troubles.push(trouble ? `${profile}: ${trouble}` : `Packdeck can tell again which skills ${profile} holds`);
      continue;
    }
    const say = ({ name, shownAt }: Held, what: string) => {
      const key = `${shownAt}\0${what}`;
      told.set(key, { name, what, profiles: [...(told.get(key)?.profiles ?? []), profile] });
    };
    const [before, after] = [byName(old.skills), byName(skills)];
    for (const [key, skill] of before) {
      if (after.has(key) || toldAsMember(profile, skill)) continue;
      if (noteClosed(skillFolder(skill, was.shownPacks))) continue;
      const choice = ambiguousSkills?.find(({ name, packId }) => name === skill.name && packId === skill.packId);
      if (choice) troubles.push(`${profile}: ${skill.name} is in ${choice.folders.join(" and ")} with different text`);
      else say(skill, `is no longer in ${path.dirname(skill.shownAt)}`);
    }
    for (const [key, skill] of after) {
      const last = before.get(key);
      if (!last) { if (!toldAsMember(profile, skill)) say(skill, `is now in ${path.dirname(skill.shownAt)}`); }
      else if (last.files === skill.files) continue;
      else if (skill.files === UNREAD_SKILL) {
        if (!noteClosed(skillFolder(last, was.shownPacks) ?? skillFolder(skill, was.shownPacks))) say(skill, "can no longer be read");
      }
      else if (last.files === UNREAD_SKILL) say(skill, "can be read again");
      else say(skill, last.shownAt === skill.shownAt ? "has other text, files or file permissions now" : `now comes from ${skill.shownAt}`);
    }
  }
  return [...troubles, ...[...told.values()].map(({ name, profiles, what }) => `the skill ${name} in ${list.format(profiles)} ${what}`)];
}

// One of the person's own subagents or commands comes and goes only with its saved member, which is told as that.
function ownFileChanges(was: Bound, now: Bound, noteClosed: NoteClosed): string[] {
  const told = new Map<string, { what: string; profiles: string[]; change: string }>();
  for (const { profile, own } of now.outcome?.skills ?? []) for (const { files, shownAt, shownTargets, ...item } of own) {
    const last = heldBy(was, profile)?.own.find(({ files: _, shownAt: __, shownTargets: ___, ...old }) => same(old, item));
    if (!last || last.files === files) continue;
    if (files === LEFT_OUT && noteClosed(closedIn(shownAt, ...(shownTargets ?? []), last.shownAt, ...(last.shownTargets ?? [])))) continue;
    const change = files === LEFT_OUT ? "would now be left out" : last.files === LEFT_OUT ? "would no longer be left out" : "has other text now";
    const key = JSON.stringify([item, change]);
    told.set(key, { what: `${item.kind} ${item.name}`, profiles: [...(told.get(key)?.profiles ?? []), profile], change });
  }
  return [...told.values()].map(({ what, profiles, change }) => `the ${what} in ${list.format(profiles)} ${change}`);
}

const withoutShown = <T extends { shownAt?: string; shownTargets?: string[] }>({ shownAt: _, shownTargets: __, ...rest }: T) => JSON.stringify(rest);

function copyChanges(was: Bound, now: Bound, agents: { was: Set<string>; now: Set<string> }, noteClosed: NoteClosed): string[] {
  const files = (bound: Bound, profile: string, name: string) => heldBy(bound, profile)?.skills.find((skill) => skill.name === name)?.files;
  // An agent that came or went, or a held skill or subagent that changed, takes its copies with it and is already told.
  const unlessTold = ({ profile, agent, kind, name }: ProfileOutcome["omitted"][number], line: string) =>
    agents.was.has(agent) !== agents.now.has(agent) || files(was, profile, name) !== files(now, profile, name)
      || (kind === "agent" && !same(heldBy(was, profile)?.own, heldBy(now, profile)?.own)) ? [] : [line];
  const omissions = comings(was.outcome?.omitted ?? [], now.outcome?.omitted ?? [],
    (item) => unlessTold(item, `${agentName(item.agent)} now loads its own copy of ${item.name}, so ${item.profile} leaves it out there`),
    (item) => (noteClosed(closedIn(item.shownAt, ...(item.shownTargets ?? []))) ? [] : unlessTold(item, `${agentName(item.agent)} no longer loads its own copy of ${item.name}, so ${item.profile} brings it there`)),
    withoutShown).flat();
  const inBoth = ({ agent }: { agent: string }) => agents.was.has(agent) === agents.now.has(agent);
  const standby = comings((was.outcome?.standby ?? []).filter(inBoth), (now.outcome?.standby ?? []).filter(inBoth),
    ({ profile, agent }) => [`a hook in ${profile} would now run only if ${agentName(agent)} cannot find its program`],
    (item) => (noteClosed(closedIn(item.shownAt, ...(item.shownTargets ?? []))) ? [] : [`a hook in ${item.profile} would no longer be on standby in ${agentName(item.agent)}`]),
    withoutShown).flat();
  return [...omissions, ...standby];
}

function settingsChanges(was: Bound, now: Bound, agents: { was: Set<string>; now: Set<string> }, noteClosed: NoteClosed): string[] {
  const byAgent = comings([...agents.was], [...agents.now],
    (id) => `${agentName(id)}'s settings would now be written too`,
    (id) => {
      noteClosed(closedIn(own(was.shownHomes, id)));
      return `${agentName(id)}'s settings would no longer be written`;
    });
  const files = (bound: Bound, key: "files" | "grokCopies") => [...new Set(bound.destinations.flatMap((item) => item[key]))];
  const byFile = byAgent.length ? [] : (["files", "grokCopies"] as const).flatMap((key) =>
    comings(files(was, key), files(now, key),
      (file) => `${file} would now be written too`,
      (file) => {
        noteClosed(closedIn(file));
        return `${file} would no longer be written`;
      }));
  const bySwitch = comings(was.outcome?.switched ?? [], now.outcome?.switched ?? [], ({ file }) => file, ({ file }) => file)
    .filter((file) => !noteClosed(closedIn(file)));
  return [...byAgent, ...byFile, ...bySwitch.map((file) => `the skills you switched on or off now change ${file} in another way`)];
}

// Explains a removed installed pack's stamp change when every dropped or changed entry (including a linked SKILL.md
// retained as unreadable, or an inventory retained empty while an off profile still holds it on disk) points into a
// closed folder and no open entry changed independently.
function closedRemovalOnly(was: Bound, now: Bound, id: string, noteClosed: NoteClosed): boolean {
  const before = own(was.shownRemovals, id);
  if (!before?.length) return false;
  const after = own(now.shownRemovals, id) ?? [];
  const beforeByDir = new Map(before.map((entry) => [entry.paths[0], entry]));
  const afterByDir = new Map(after.map((entry) => [entry.paths[0], entry]));
  let closedAny = false;
  let unexplained = false;
  for (const [dir, entry] of beforeByDir) {
    const current = afterByDir.get(dir);
    if (current?.stamp === entry.stamp) continue;
    if (noteClosed(closedIn(...entry.paths))) closedAny = true;
    else unexplained = true;
  }
  for (const dir of afterByDir.keys()) {
    if (!beforeByDir.has(dir)) unexplained = true;
  }
  return closedAny && !unexplained;
}

function packChanges(was: Bound, now: Bound, noteClosed: NoteClosed): string[] {
  const before = new Map(was.packs.map((pack) => [pack.id, pack]));
  return now.packs.flatMap(({ id, stamp, yeses }) => {
    const old = before.get(id);
    if (!old) return [];
    return [
      ...(old.stamp === stamp || noteClosed(closedIn(own(was.shownPacks, id))) || closedRemovalOnly(was, now, id, noteClosed) ? [] : [`the pack ${id} changed`]),
      ...comings(old.yeses, yeses, (part) => `${part} was given a yes`, (part) => `the yes for ${part} was taken back`),
    ];
  });
}

// Whether profile lost a skill matching clashes()'s exact skill name into a folder left out now, so a skill clash that
// shrank or vanished because of it is not reported as the skill going away.
function closedClashSkill(was: Bound, now: Bound, profile: string, name: string): ClosedFolder | undefined {
  const after = heldBy(now, profile)?.skills ?? [];
  for (const skill of heldBy(was, profile)?.skills ?? []) {
    if (skill.name !== name) continue;
    const stillReadable = after.some((item) => item.packId === skill.packId && item.name === name && item.files !== UNREAD_SKILL);
    if (stillReadable) continue;
    const folder = skillFolder(skill, was.shownPacks);
    if (folder) return folder;
  }
  return undefined;
}

const isSkillClash = (clash: Clash) => clash.kind === undefined || clash.kind === "skill";

// A library skill's own switch can add or end a clash, and no other line here names that switch.
function clashChanges(was: Bound, now: Bound, noteClosed: NoteClosed): string[] {
  const still = (clash: Clash) => now.clashes.some((item) => item.name === clash.name && item.kind === clash.kind);
  return comings(was.clashes, now.clashes,
    (clash) => {
      const prior = was.clashes.find((item) => item.name === clash.name && item.kind === clash.kind);
      if (isSkillClash(clash) && prior && clash.profiles.every((profile) => prior.profiles.includes(profile))) {
        const dropped = prior.profiles.filter((profile) => !clash.profiles.includes(profile));
        const closed = dropped.map((profile) => closedClashSkill(was, now, profile, clash.name));
        if (dropped.length > 0 && closed.every(Boolean)) {
          for (const folder of closed) noteClosed(folder);
          return [];
        }
      }
      return [`${list.format(clash.profiles)} would now ${clash.profiles.length === 2 ? "both" : "all"} have ${clash.name}`];
    },
    (clash) => {
      if (still(clash)) return [];
      if (isSkillClash(clash)) {
        const closed = clash.profiles.map((profile) => closedClashSkill(was, now, profile, clash.name)).filter((folder): folder is ClosedFolder => folder !== undefined);
        if (closed.length > 0) {
          for (const folder of closed) noteClosed(folder);
          if (clash.profiles.length - closed.length <= 1) return [];
        }
      }
      return [`${list.format(clash.profiles)} would no longer ${clash.profiles.length === 2 ? "both" : "all"} have ${clash.name}`];
    }).flat();
}

function changesBetween(was: Bound, now: Bound): string[] {
  if (!same([was.title, was.operations], [now.title, now.operations])) return ["this is another set than the one shown"];
  const agentsOf = (bound: Bound) => new Set(bound.destinations.flatMap((item) => item.agents));
  const agents = { was: agentsOf(was), now: agentsOf(now) };
  const closed = new Set<string>();
  const noteClosed: NoteClosed = (folder) => {
    if (!folder) return false;
    closed.add(couldNotOpen(folder));
    return true;
  };
  // An operation someone already did writes no settings and names no clash, and who did it is told as the profile's or pack's change.
  const sameWrites = same(was.destinations.map(({ n }) => n), now.destinations.map(({ n }) => n));
  const details = [
    ...profileChanges(was, now),
    ...skillChanges(was, now, noteClosed),
    ...ownFileChanges(was, now, noteClosed),
    ...packChanges(was, now, noteClosed),
    ...(sameWrites ? [...clashChanges(was, now, noteClosed), ...settingsChanges(was, now, agents, noteClosed), ...copyChanges(was, now, agents, noteClosed)] : []),
    ...now.agents.flatMap((agent, index) => (same(was.agents[index], agent) ? [] : [`the settings, folders or skills of ${agent.record.name} changed`])),
    ...now.drafts.flatMap(({ id, stamp }) => (was.drafts.some((item) => item.id === id && item.stamp === stamp) ? [] : [`the import draft ${id} changed`])),
    ...(same(was.restores, now.restores) ? [] : ["the quarantined skills that would go back changed"]),
    ...(same(was.kept, now.kept) ? [] : ["the kept skill names that would be freed changed"]),
  ];
  const changes = [...closed, ...details];
  return changes.length ? changes : comings(was.steps, now.steps, (step) => `it would now: ${step}`, () => "").filter(Boolean);
}
