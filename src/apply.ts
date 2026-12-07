import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertCommandsStopped } from "./command-records.ts";
import { editJsonStringArray, setJsonKey } from "./json-edit.ts";
import { approvedNow, loadApprovals, saveApprovals, type Approval } from "./approvals.ts";
import { configHarnessesForRoot, insideRoot, isPluginSlug, missingPlainly, packFilesRoot, pluginSlug, reachedThroughLink, routeLeaf, type RouteWatch, skillLinkName } from "./paths.ts";
import { byName, commandSkill, MANIFESTS, declareIn, eachEntry, filesSource, folderSource, SOURCE_LIMITS, gateFrontMatter, packParts, readPayload, targetEntry, unexpectedPayload, type Inventory, type Payload, type Target, type TextFile } from "./plugin-parts.ts";
import { listSkillFiles } from "./skills.ts";
import { CommandStillRunning, PackdeckError, loadPacks, loadProfiles, loadSettings, loadState, loadSwitches, profileSkills, removeTree, saveState } from "./store.ts";
import { assignmentValue, removeAssignment, skillsConfigValue, tableExists, tableIsEmpty, tomlTableHeaders, upsertSkillsConfig, upsertTable } from "./toml-edit.ts";
import type { AgentId, ApplyReport, Clash, CommandResult, CommandRunner, FileJournal, HarnessId, Homes, PackRecord, Profile, SkillRecord, SkillSwitch, StateFile } from "./types.ts";

export const EFFECTS = [
  "Claude Code: run /reload-plugins",
  "Codex: start a new session",
  "Antigravity: start a new conversation",
  "Grok Build: profiles and settings stay untouched; installed skills toggle by moving folders",
];

const writes = Symbol("agent settings writes");
// confirm is the check the write passed just before it, run again before the write is undone, so rollback writes a
// file only where the write itself would have.
type SettingsWrite = { file: string; before: string | null; after: string | null; confirm?: () => void };

export interface ApplyOptions {
  [writes]?: SettingsWrite[];
  homes: Homes;
  allowRoots: string[];
  beforeWrite?: (file: string) => void;
  registerWithCli?: boolean;
  runner?: CommandRunner;
  // False when agy would change an Antigravity home other than the one Packdeck checks; unset means it does not.
  agyOpensCheckedHome?: boolean;
}

export function clashes(home: string, profiles = loadProfiles(home)): Clash[] {
  const packs = loadPacks(home);
  const names = new Map<string, string[]>();
  for (const profile of profiles.filter((item) => item.on)) {
    for (const skill of profileSkills(profile, packs)) {
      const holders = names.get(skill.name) ?? [];
      if (!holders.includes(profile.name)) holders.push(profile.name);
      names.set(skill.name, holders);
    }
  }
  return [...names.entries()]
    .filter(([, holders]) => holders.length > 1)
    .map(([name, profiles]) => ({ name, profiles }));
}

export function apply(
  home: string,
  options: ApplyOptions,
  pending?: { profiles?: Profile[]; switches?: SkillSwitch[]; previousProfiles?: Profile[]; previousSingleSkillSwitch?: boolean; approvals?: Approval[] },
): ApplyReport {
  assertCommandsStopped(home);
  const profiles = pending?.profiles ?? loadProfiles(home);
  const switches = pending?.switches ?? loadSwitches(home);
  const packs = loadPacks(home);
  const state = loadState(home);
  assertGrokSettingsProtected(options, [
    path.join(options.homes.claude, "settings.json"),
    path.join(options.homes.codex, "config.toml"),
    path.join(options.homes.gemini, "config.json"),
    path.join(options.homes.gemini, "skills.json"),
  ]);
  rememberHomes(state, options.homes);
  assertCodexCopiesOwned(options, state, bookKey(path.join(options.homes.codex, "config.toml")), profiles);
  // The yeses to write with are passed here by a switch, which has already saved them: a yes given is on record before
  // an agent can run its part, and a yes taken back is withdrawn before any plugin leaves it.
  const approvals = pending?.approvals ?? loadApprovals(home);
  const inventory: Inventory = new Map();
  const singleSkillSwitch = loadSettings(home).singleSkillSwitch === "on";
  let released: ReturnType<typeof releasePlugins>;
  let codexPlace = "";
  let marketplace: string;
  let notices: string[];
  // An Antigravity copy Packdeck did not install is left as it is: neither installed over nor switched on or off. It
  // is checked again right before each change to it or its setting, since the steps before take time and the copy may
  // be replaced meanwhile; one found foreign stays so for the rest of the switch.
  const foreignNotices: string[] = [];
  const foreign = new Set<string>();
  // The Antigravity home's place as the switch starts: every check, command and record of its copies is for it.
  const gemini = placeKey(options.homes.gemini);
  const mayChange = (slug: string) => {
    if (foreign.has(slug)) return false;
    const refusal = foreignAntigravityCopy(options.homes.gemini, gemini, state, slug);
    if (refusal) {
      foreign.add(slug);
      foreignNotices.push(refusal);
    }
    return refusal === null;
  };
  for (const profile of profiles) mayChange(pluginSlug(profile.name));
  try {
    // Inside the rollback: when one plugin or the settings cannot be written, every plugin is written again from the
    // saved profiles and yeses.
    marketplace = writeMarketplace(home, profiles, packs);
    notices = profiles.flatMap((profile) => writeProfilePlugin(home, profile, packs, approvals, inventory));
    released = settingsTransaction(home, options, (writeOptions) => {
      state.takeovers = discoverTakeovers(options.homes, packs);
      const released = pending?.previousProfiles || pending?.previousSingleSkillSwitch
        ? releasePlugins(home, writeOptions, state, pending.previousProfiles ?? profiles, profiles, state.takeovers, pending.previousSingleSkillSwitch ?? singleSkillSwitch, singleSkillSwitch, mayChange)
        : [];
      codexPlace = writeAgentSettings(home, writeOptions, state, profiles, packs, marketplace, state.takeovers, switches, singleSkillSwitch, mayChange);
      rememberHomes(state, options.homes);
      saveState(home, state);
      return released;
    });
  } catch (error) {
    try {
      const saved = loadProfiles(home);
      writeMarketplace(home, saved, packs);
      for (const profile of saved) writeProfilePlugin(home, profile, packs, loadApprovals(home));
    } catch (rebuildError) {
      throw new AggregateError([error, rebuildError], `Could not restore generated profiles: ${errorMessage(error)}; ${errorMessage(rebuildError)}`);
    }
    throw error;
  }
  const commands =
    options.registerWithCli && options.runner
      ? [
          ...registerCodex(home, codexPlace, state, options.runner, profiles, singleSkillSwitch, notices, options.allowRoots, marketplace),
          ...registerWithAgents(options.runner, marketplace, profiles, state.takeovers, singleSkillSwitch, {
            mayChange,
            // One Packdeck has just installed is recorded as its own, and saved at once, whatever the commands after do.
            installed: (slug) => {
              const checked = checkedCopy(options.homes.gemini, gemini, slug);
              if ("fault" in checked) {
                const where = path.join(gemini, "plugins", slug);
                foreignNotices.push(checked.absent ? missingAfterInstall(where) : uncheckedAfterInstall(where, checked.fault));
                return;
              }
              const copy = checked.copy;
              const left = antigravityCopy(copy);
              if (left) {
                state.antigravityCopies = { ...state.antigravityCopies, [copyKey(copy)]: left };
                saveState(home, state);
              } else foreignNotices.push(`Antigravity's copy at ${copy} could not be read after its install, so Packdeck does not count it as its own; it may still run hooks or tool servers`);
            },
          }),
          ...released.flatMap(({ command, id, enabled }) =>
            command === "agy" && !mayChange(id) ? [] : [runAgentCommand(options.runner!, command, ["plugin", enabled ? "enable" : "disable", id])],
          ),
        ]
      : [];
  // The commands above record each Antigravity copy Packdeck installed, the only kind a later switch or restore installs over.
  if (options.runner && options.registerWithCli) {
    rememberHomes(state, options.homes);
    saveState(home, state);
  }
  return { clashes: clashes(home, profiles), effects: [...EFFECTS, ...notices, ...foreignNotices, ...stillActive(home, options.homes, approvals, inventory, profiles)], commands };
}

// Notices naming each agent copy that still holds a hook or tool server without a current yes.
// A switch, removal or deny has already taken effect when this runs, so an audit that fails is named beside that
// result rather than hiding it.
// unverified names generated plugins Restore left at their names because it could not verify them: what they hold is
// named, never with advice to remove or reinstall them.
export function stillActive(home: string, homes: Homes, approvals: Approval[], inventory: Inventory = new Map(), profiles?: Profile[], verified?: Verified[], unverified: string[] = []): string[] {
  try {
    const items = activeCopies(home, homes, approvals, inventory, profiles);
    if (verified === undefined) return items.map(activeLine);
    // Restore passes the copies it verified a plugin for. Each is checked again here, after the audit, and only a copy
    // the audit found still holding a part, with its plugin still the clean one, is told to be reinstalled; a location
    // the audit could not check is only said to be unchecked, and any other copy is only said to be left.
    const inside = (item: { where: string; copy?: string }, folder: string) => (item.copy !== undefined && path.resolve(item.copy) === path.resolve(folder)) || path.resolve(item.where) === path.resolve(folder) || path.resolve(item.where).startsWith(path.resolve(folder) + path.sep);
    // A copy is told to be reinstalled, by the command or in general, only when its plugin and home still check out and
    // every row the audit found for it was read; for any other the rows are only named.
    const ready = verified.filter((entry) => entry.ok());
    const whole = ready.filter((entry) => entry.native).filter((entry) => items.filter((item) => inside(item, entry.copy)).every((item) => !item.unverified));
    const advice = whole.flatMap((entry) => (entry.advice !== undefined && items.some((item) => inside(item, entry.copy)) ? [entry.advice] : []));
    // A copy with a row that could not be read is not told to be removed on the strength of its readable rows; rows
    // belong to the copy the audit found them in.
    const groupOf = (item: { where: string; copy?: string }) => item.copy ?? item.where;
    const unreadable = new Set(items.filter((item) => item.unverified).map(groupOf));
    const lines = items.map((item) => {
      if (item.unverified) return `${item.id} at ${item.where} could not be checked, so Packdeck does not know what it holds`;
      if (item.kept) return keptLine(item);
      if (unverified.some((folder) => inside(item, folder))) return `${item.id} is still in ${item.where}; Packdeck left that generated plugin as it is, since it could not verify it as the plugin Packdeck published there`;
      if (whole.some((entry) => inside(item, entry.copy))) return activeLine(item);
      if (verified.some((entry) => inside(item, entry.copy))) return `${item.id} is still in ${item.where}`;
      return unreadable.has(groupOf(item)) ? `${item.id} is still in ${item.where}` : bareLine(item);
    });
    return [...advice, ...lines];
  } catch (error) {
    return [`the agents' copies could not be checked: ${errorMessage(error)}`];
  }
}

const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

// Copies a file in chunks and takes its digest from those bytes as they are written, so nothing is read a second time.
// What a plugin's copied files add up to is charged to budget, and past the verification limit the file is still copied
// but is given a digest no real file has, so Restore refuses a plugin it could not verify under its own limit.
// exact, when given, receives the file's real digest and length whatever the limit. create, when given, opens the copy
// in place of the default open, which writes over a file already there.
export function copyDigest(from: string, to: string, budget: { bytes: number }, beforeOpen?: () => void, exact?: { sum: string; len: number }, create?: () => number): string {
  const hash = createHash("sha256");
  const whole = createHash("sha256");
  let length = 0;
  const chunk = Buffer.alloc(1 << 16);
  let over = false;
  const named = fs.lstatSync(from, { bigint: true });
  if (!named.isFile()) throw new PackdeckError(`${from} is not a plain file, so Packdeck did not copy it`);
  const input = fs.openSync(from, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(input, { bigint: true });
    if (!opened.isFile() || opened.ino !== named.ino || opened.dev !== named.dev) throw new PackdeckError(`${from} changed while it was opened, so Packdeck did not copy it`);
    beforeOpen?.();
    const output = create ? create() : fs.openSync(to, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0), 0o666);
    try {
      fs.fchmodSync(output, fs.fstatSync(input).mode & 0o7777);
      for (let n = fs.readSync(input, chunk, 0, chunk.length, null); n > 0; n = fs.readSync(input, chunk, 0, chunk.length, null)) {
        for (let done = 0; done < n; ) done += fs.writeSync(output, chunk, done, n - done);
        budget.bytes += n;
        length += n;
        if (exact) whole.update(chunk.subarray(0, n));
        if (budget.bytes > SOURCE_LIMITS.bytes) over = true;
        else hash.update(chunk.subarray(0, n));
      }
    } finally {
      fs.closeSync(output);
    }
  } finally {
    fs.closeSync(input);
  }
  if (exact) {
    exact.sum = whole.digest("hex");
    exact.len = length;
  }
  return over ? "over the verification limit" : hash.digest("hex");
}

// A copy restore verified a plugin for, and whether that plugin is still the clean one Packdeck wrote.
type Verified = { copy: string; ok: () => boolean; native: boolean; advice?: string };

// A copy restore verified no plugin to replace it with is not told to be reinstalled.
// What is at a name a write sets a generated plugin aside or builds it under is no copy agents load, so no one is told to
// remove it; it is named by that name alone, since Packdeck does not look at what it is. One Packdeck could not compare
// with the writer's spelling may be such a name, and is said to be one it could not check; that mark is apart from the
// unverified one of a copy the audit could not read, so it never holds a yes back or changes Restore's advice.
const keptLine = ({ id, where, unchecked }: { id: string; where: string; unchecked?: true }) =>
  unchecked
    ? `${where} may be ${id}, which Packdeck could not check; Packdeck kept what is there as it is and did not check it, so it may still hold hooks or tool servers`
    : `${where} is ${id}; Packdeck kept what is there as it is and did not check it, so it may still hold hooks or tool servers`;

const bareLine = (item: { id: string; where: string; kept?: true; unchecked?: true }) => item.kept ? keptLine(item) : `${item.id} is still in ${item.where}; Packdeck has no verified plugin to replace that copy with, so remove it to take it out`;

export const activeLine = (item: { id: string; where: string; kept?: true; unchecked?: true }) => item.kept ? keptLine(item) : `${item.id} is still in ${item.where}; remove that copy or reinstall the plugin there to take it out`;

// Returns notices for agent copies that still hold a hook or tool server.
export function restore(home: string, options: ApplyOptions): string[] {
  assertCommandsStopped(home);
  const state = loadState(home);
  // Packdeck's home as it resolves before the writer publishes anything: the plugin is written, read and handed to agy by
  // this route, and a home that leads elsewhere by then is no source.
  const homePlace = placeKey(home);
  // Every yes is withdrawn on record first, so a failure on the way can never bring a part back with a later switch;
  // Claude Code loads Packdeck's plugins where they are, so every hook and tool server leaves them next. Both touch
  // only Packdeck's own home, so they come before the Grok refusals, which stop only the agents' settings and copies.
  saveApprovals(home, []);
  const inventory: Inventory = new Map();
  const kept = new Map<string, Map<string, Buffer | string>>();
  const verified: Verified[] = [];
  // Generated plugins left at their names because Packdeck could not verify them as the plugins it published; the audits
  // name what they still hold without telling anyone to remove them.
  const unverified: string[] = [];
  const unrouted: string[] = [];
  // Filled by cleanAll as it goes, so a later failure still carries what it had already observed.
  const cleaned: string[] = [];
  try {
    // Nothing is written through a link or a home that moved: the generated plugins would be changed where they are not.
    const plugins = path.join(homePlace, "generated", "marketplace", "plugins");
    // Each plugin and staging folder the writer makes or replaces, checked where the writer uses it.
    // null when the route is plain; otherwise the cause restore names: a moved home, or a link or an unreadable route.
    // seen receives the staging folder each time a walk that accepted a route passed it: its own walk and that of a
    // place inside it, found there or found missing.
    const allows = (slug: string, place?: string, seen?: StagingSeen): RouteCause | null => {
      const now = resolvedPlace(home);
      if (now === null) return "unchecked";
      if (now !== homePlace) return "moved";
      const stage = `${path.join(plugins, slug)}.next`;
      const watch: RouteWatch | undefined = seen && ((where, stat) => {
        const one = stat ?? "absent";
        if (where === stage) seen.looks.push(one);
        const list = seen.places?.get(where);
        if (list) list.push(one);
        else seen.places?.set(where, [one]);
      });
      const plain = (target: string) => missingPlainly(target, homePlace, watch) || routeLeaf(target, homePlace, watch) !== null;
      return [path.join(plugins, slug), stage, ...(place === undefined ? [] : [place])].every(plain) ? null : "link";
    };
    const absent = (slug: string) => resolvedPlace(home) === homePlace && missingPlainly(path.join(plugins, slug), homePlace);
    const skipped: string[] = [];
    const left: string[] = [];
    try {
      writeProfilePlugins(homePlace, [], inventory, kept, { allows, absent, skipped, left, unverified });
    } finally {
      // Kept through a failing rewrite too, so no exit says the generated plugins are clean after a skipped one.
      if (skipped.length > 0) unrouted.push(`Packdeck's generated plugins ${skipped.join(", ")} were left as they are: Packdeck did not rewrite them; every yes was taken back, but they may still hold hooks or tool servers`);
      unrouted.push(...left);
    }
    if (Object.values(state.files).some((journal) => journal.entries.some((entry) => entry.pointer.startsWith("tarray:")))) {
      throw new PackdeckError(`Grok settings restore is unavailable until it can protect concurrent edits; no settings were restored, while every yes was taken back${unrouted.length > 0 ? `; ${unrouted.join("; ")}` : " and Packdeck's generated plugins hold no hooks or tool servers"}`);
    }
    // Only the settings files restore will write are checked against Grok's: one it leaves alone, such as one behind
    // a link that leads nowhere, is named by restore.
    assertGrokSettingsProtected(options, Object.values(state.files).map((journal) => journal.path).filter((file) => restoreTrouble(file, options.allowRoots) === null));
    return [...unrouted, ...cleanAll(home, homePlace, options, state, inventory, kept, verified, cleaned, unverified)];
  } catch (error) {
    const left = stillActive(home, options.homes, [], new Map(), undefined, verified, unverified);
    const said = error instanceof Error ? [...unrouted, ...cleaned].filter((line) => !error.message.includes(line)) : [];
    if (said.length + left.length > 0 && error instanceof Error) error.message += `; ${[...said, ...left].join("; ")}`;
    throw error;
  }
}

function cleanAll(home: string, homePlace: string, options: ApplyOptions, state: StateFile, inventory: Inventory, written: Map<string, Map<string, Buffer | string>>, verified: Verified[], notices: string[], unverified: string[] = []): string[] {
  // What the writer just kept on purpose, a named reference to a server declared elsewhere, is read from the files it
  // wrote and not from the disk after; a copy holding exactly that is clean, and a copy holding anything else, a
  // changed or moved reference included, is not. No entry from the writer, or one that cannot be read, is no verified
  // source: it excuses nothing, the copy is still checked, and Antigravity is not sent to install from it.
  const baseline = new Map<string, { expected: Payload; problem: string | null }>();
  const keptFor = (slug: string) => {
    let kept = baseline.get(slug);
    if (!kept) {
      const files = written.get(slug);
      const read = files ? readPayload(filesSource(new Map([...files].filter((entry): entry is [string, Buffer] => Buffer.isBuffer(entry[1]))))) : null;
      const problem = !read ? `Packdeck wrote no plugin ${slug} to replace it with` : read.unreadable.length > 0 ? `Packdeck could not read ${read.unreadable.map((item) => item.file).join(", ")} as it wrote ${slug}` : null;
      const references = read && !problem ? read.declarations.filter((item) => item.reference) : [];
      kept = { expected: { declarations: references, files: new Map(), unreadable: [] }, problem };
      baseline.set(slug, kept);
    }
    return kept;
  };
  const holding = (copy: string, slug: string) => unexpectedPayload(readPayload(folderSource(copy)), keptFor(slug).expected, true);
  // Each copy is looked at, replaced and recorded under the one place the Antigravity home has as restore starts.
  const gemini = placeKey(options.homes.gemini);
  for (const profile of loadProfiles(home)) {
    const slug = pluginSlug(profile.name);
    // A copy is read only on a route checked to hold no link; one that cannot be checked is named unread. The guard
    // comes after that read, just before agy installs into the home it opens.
    const copy = plainCopy(options.homes.gemini, gemini, slug);
    const present = copy === null ? [] : holding(copy, slug);
    if (copy !== null && present.length === 0) continue;
    // The plugin agy would install from is read as it is now and held to everything the writer wrote: each file there
    // as written, none missing and none more, in one walk under one reading budget. It is read before the ownership
    // check, which comes next because that scan can outlast the read, and once more after it, so agy is sent only a
    // plugin read just now. The copy is stamped before the first read and after the last, so a copy edited in place
    // while the plugin is read is not installed over either.
    // The plugin is read only on the route the writer wrote it by: Packdeck's home still where it was when restore began
    // and nothing from there down to the plugin a link. The folder is stamped before and after each walk, so a file
    // changed while it was read is no clean source, and the route is checked again after the last stamp.
    const publication = path.join(homePlace, "generated", "marketplace", "plugins", slug);
    const published = publication;
    // One look at the plugin's route, which also gives the identity of the folder that very look accepted: null with no
    // refusal when the leaf has no identity to compare.
    const publicationLook = (): { why: string | null; identity: string | null } => {
      const now = resolvedPlace(home);
      const refused = (why: string) => ({ why: `Packdeck's plugin ${slug} was not read: ${why}`, identity: null });
      if (now === null) return refused("its home could not be resolved");
      if (now !== homePlace) return refused("its home has moved");
      const leaf = routeLeaf(publication, homePlace);
      if (leaf === null) return refused("it is reached through a link or its route could not be checked");
      return { why: null, identity: identityOfStat(leaf) };
    };
    const publicationLink = (): string | null => publicationLook().why;
    let sourceRoot: string | null = null;
    const sourceProblem = (): string | null => {
      const kept = keptFor(slug);
      if (kept.problem) return kept.problem;
      const linked = publicationLink();
      if (linked) return linked;
      const before = copyStamp(published);
      sourceRoot = before === null ? null : rootOfStamp(before);
      const found = sourceFindings();
      const after = copyStamp(published);
      return found ?? publicationLink() ?? (before !== null && before === after ? null : `Packdeck's plugin ${slug} changed or could not be listed whole while it was read`);
    };
    const sourceFindings = (): string | null => {
      const want = written.get(slug)!;
      const fresh = folderSource(published);
      const seen = new Set<string>();
      const found: string[] = [];
      const walk = (relative: string): boolean => {
        const names = fresh.list(relative);
        if (names === null || names === "unreadable") return false;
        for (const { name, folder } of names) {
          const file = relative === "." ? name : `${relative}/${name}`;
          if (folder) {
            if (!walk(file)) found.push(`${file} cannot be read`);
            continue;
          }
          seen.add(file);
          const expected = want.get(file);
          const now = fresh.read(file);
          if (expected === undefined) found.push(`${file} is not a file Packdeck wrote`);
          else if (!Buffer.isBuffer(now)) found.push(`${file} cannot be read`);
          else if (Buffer.isBuffer(expected) ? !now.equals(expected) : digest(now) !== expected) found.push(`${file} is not as Packdeck wrote it`);
        }
        return true;
      };
      if (!walk(".")) found.push("the plugin folder cannot be read");
      for (const file of want.keys()) if (!seen.has(file)) found.push(`${file} is missing`);
      return found.length > 0 ? `Packdeck's plugin ${slug} is not the clean plugin Packdeck wrote where agy would install it from: ${found.join(", ")}` : null;
    };
    const stamped = copy === null ? null : copyStamp(copy);
    let problem = copy === null ? null : sourceProblem();
    const refusal = foreignAntigravityCopy(options.homes.gemini, gemini, state, slug);
    if (refusal) notices.push(refusal);
    if (copy === null || refusal) continue;
    // A copy that has gone since it was read has nothing to replace.
    if (!fs.existsSync(copy) && missingPlainly(copy, path.join(gemini, "plugins"))) continue;
    problem ??= sourceProblem();
    // The last observation of each side comes just before the handoff, the copy's after the source read it follows, as one
    // stamp of its folders and files rather than a scan that would leave the source read stale: a copy gone by then is
    // finished cleanup, one changed since it was checked is left as it is, and so is one whose home no longer leads
    // where it was checked. What happens between this look and the native install command cannot be observed from here.
    // The route is checked before the copy is listed, so nothing is listed through a redirected ancestor, and again after.
    // A copy that is not there is told apart from one whose route cannot be checked: only the second is left unchecked.
    // What the last unchecked look observed, for the notice that names it.
    let fault = "";
    const route = (): "plain" | "absent" | "unchecked" => {
      const checked = checkedCopy(options.homes.gemini, gemini, slug);
      if ("copy" in checked) return "plain";
      if (checked.absent) return "absent";
      fault = checked.fault;
      return "unchecked";
    };
    // One observation: the route, then the parent as it resolves and the leaf identity, then the route again, so what
    // dispatch, the ownership record and the advice rest on is one plain route seen on both sides of it. The key is built
    // from the parent that was resolved, never from a lexical fallback, and the parent must resolve to the same place after.
    const observe = (): { state: "plain"; identity: string; key: string } | { state: "absent" | "unchecked" | "unreadable" | "changed" } => {
      const first = route();
      if (first !== "plain") return { state: first };
      const parent = resolvedPlace(path.dirname(copy));
      const identity = rootIdentity(copy);
      const second = route();
      if (second !== "plain") return { state: second };
      // The leaf is read again after the last route look, so a different plain folder that arrived under the same key
      // between them is not taken for the one first seen.
      const later = rootIdentity(copy);
      const parentLater = resolvedPlace(path.dirname(copy));
      if (parent === null || parentLater === null || identity === null) return { state: "unreadable" };
      if (later === null) return { state: route() === "absent" ? "absent" : "unreadable" };
      return later === identity && parentLater === parent ? { state: "plain", identity: later, key: path.join(parent, path.basename(copy)) } : { state: "changed" };
    };
    const before = route();
    const last = before === "plain" ? copyStamp(copy) : null;
    const after = route();
    if (before === "unchecked" || after === "unchecked") {
      notices.push(`Antigravity's copy at ${copy} could not be checked, since ${fault}, so Packdeck left it as it is; it may still run hooks or tool servers`);
      continue;
    }
    // Seen absent on a route that is plain after the copy was looked at: finished cleanup.
    if (after === "absent") continue;
    if (stamped === null || last === null) {
      notices.push(`Antigravity's copy at ${copy} could not be read to confirm it is the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`);
      continue;
    }
    if (last !== stamped) {
      notices.push(`Antigravity's copy at ${copy} is not the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`);
      continue;
    }
    // The copy and the plugin are each still the very folder that was stamped, and the plugin's route is looked at once more:
    // by lstat alone, so no plugin read follows the last stamp.
    const look = observe();
    if (look.state === "absent") continue;
    if (look.state !== "plain" || look.identity !== rootOfStamp(last)) {
      notices.push(look.state === "unchecked"
        ? `Antigravity's copy at ${copy} could not be checked, since ${fault}, so Packdeck left it as it is; it may still run hooks or tool servers`
        : look.state === "unreadable"
          ? `Antigravity's copy at ${copy} could not be read, so Packdeck left it as it is; it may still run hooks or tool servers`
          : `Antigravity's copy at ${copy} is not the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`);
      continue;
    }
    const key = look.key;
    const pinnedSource = sourceRoot;
    // Read only when nothing refused the source before: one look at its route that also gives the identity of the folder
    // that look accepted, which is compared with the one stamped.
    const sourceIdentityProblem = (): string | null => {
      const look = publicationLook();
      if (look.why) return look.why;
      const nowRoot = look.identity;
      if (nowRoot === null || sourceRoot === null) return `Packdeck's plugin ${slug} could not be read to confirm it is the one that was read`;
      return nowRoot === sourceRoot ? null : `Packdeck's plugin ${slug} was replaced after it was read`;
    };
    problem ??= sourceIdentityProblem();
    if (problem) {
      notices.push(`Antigravity's copy at ${copy} still holds ${present.map((item) => item.file).join(", ")}, and was not replaced: ${problem}`);
      continue;
    }
    const target = publication;
    // Still the clean plugin, still where it was checked, and the copy still the one stamped at the handoff (or after
    // the install that replaced it): anything else withdraws the advice.
    // The stamp of the copy with the route before and after it and the folder identity and key it was recorded under: null
    // unless every one of them held, so advice and the ownership record rest on the same observation.
    const closing = (): string | null => {
      const opening = observe();
      if (opening.state !== "plain") return null;
      const stamp = copyStamp(copy);
      const ending = observe();
      return ending.state === "plain" && stamp !== null && opening.identity === rootOfStamp(stamp) && ending.identity === opening.identity && opening.key === key && ending.key === key ? stamp : null;
    };
    let seen: string | null = last;
    const native = options.agyOpensCheckedHome !== false;
    // The route and the folder identity from one look, so a different plain folder at the closing look is refused.
    const sourceStill = (pinned: string): boolean => {
      const look = publicationLook();
      return look.why === null && look.identity === pinned;
    };
    const entry: Verified = { copy, native, ok: () => seen !== null && sourceProblem() === null && closing() === seen && pinnedSource !== null && sourceStill(pinnedSource) };
    verified.push(entry);
    if (!options.registerWithCli || !options.runner) {
      // Said after the audit, when the plugin and the home are checked once more. agy changes the Antigravity home under the
      // account's home folder; when Packdeck looks at another, it names the copy and gives no command.
      if (!native) notices.push(`Antigravity's copy at ${copy} still holds hooks or tool servers; agy would change the Antigravity home under your home folder, not ${gemini}, which Packdeck checked, so Packdeck gives no install command for it`);
      else entry.advice = `Antigravity's copy at ${copy} still holds hooks or tool servers; run agy plugin install ${target} to replace it`;
    } else {
      // Only a copy this install is recorded as Packdeck's, below, is one the advice may name; any other the install
      // left, a copy that appeared, an install that threw, and every exit before the record, is only reported.
      seen = null;
      const result = runAgentCommand(options.runner, "agy", ["plugin", "install", target]);
      // The copy counts as cleaned only when what it now holds carries no hook, tool server or part file, read on the
      // route checked before the install, still free of links.
      const afterInstall = checkedCopy(options.homes.gemini, gemini, slug);
      // An install that failed is said beside whatever the copy is found to be, never lost behind it.
      const installFailure = result.code !== 0 ? `Antigravity did not replace its copy at ${copy}: ${(result.stderr || result.stdout).trim() || `exit ${result.code}`}` : null;
      if ("fault" in afterInstall) {
        if (installFailure !== null) notices.push(installFailure);
        notices.push(afterInstall.absent ? missingAfterInstall(copy) : uncheckedAfterInstall(copy, afterInstall.fault));
        continue;
      }
      // What the copy holds, who it is recorded as, and the stamp the advice relies on are taken from one stable look:
      // stamped before and after them, and a copy that changed between is not counted as Packdeck's.
      // Nothing is read from a copy whose first closing look already refuses it.
      const first = closing();
      const left = first === null ? [] : holding(copy, slug);
      const now = first === null ? null : antigravityCopy(copy);
      const second = first === null ? null : closing();
      if (first === null || first !== second) {
        if (installFailure !== null) notices.push(installFailure);
        notices.push(`Antigravity's copy at ${copy} changed or could not be listed whole while it was checked after its install, so Packdeck does not count it as its own; it may still run hooks or tool servers`);
        continue;
      }
      if (installFailure !== null) notices.push(installFailure);
      else if (left.length > 0) notices.push(`Antigravity did not replace its copy at ${copy}: it still holds ${left.map((item) => item.file).join(", ")}`);
      // Saved at once: the copy is replaced whatever happens to the settings after, and a retry must know it as Packdeck's.
      if (result.code === 0 && now) {
        state.antigravityCopies = { ...state.antigravityCopies, [key]: now };
        saveState(home, state);
        seen = second;
      }
    }
  }
  settingsTransaction(home, options, (writeOptions) => {
    const moved: StateFile["files"] = {};
    for (const [key, journal] of Object.entries(state.files)) {
      const trouble = restoreTrouble(journal.path, options.allowRoots);
      if (trouble) {
        notices.push(trouble);
        moved[key] = journal;
        continue;
      }
      const deferred = journal.codexInstalls?.length ? restoreCodex(home, writeOptions, state, journal, notices) : [];
      // An install whose copy could not be checked stays on record, with the settings entries kept for it, so a later
      // restore can finish once its route is plain again.
      const retry = journal.codexInstalls?.length ? journal : null;
      const left: typeof journal.entries = [];
      if (!fs.existsSync(journal.path)) {
        if (retry) moved[key] = { ...retry, entries: [] };
        continue;
      }
      // A journal holding Codex installs is Codex's by its own verified record, whatever the Codex home leads to now.
      const codexJournal = journal.codexInstalls !== undefined || sameFile(journal.path, path.join(options.homes.codex, "config.toml"));
      const kept = codexJournal ? keptCodexTables(path.dirname(journal.path), journal, deferred) : [];
      const read = fs.readFileSync(journal.path, "utf8");
      let next = read;
      const undone: string[] = [];
      for (const entry of [...journal.entries].reverse()) {
        if (kept.some((header) => entry.pointer === `toml-present:${header}` || entry.pointer.startsWith(`toml-key:${header}/`))) {
          left.unshift(entry);
          continue;
        }
        // Antigravity's own setting for a copy Packdeck did not install is left as it is, like the copy, in whichever
        // Antigravity home the setting is, checked as it is about to change.
        const plugin = /^json:plugins\/([^/]+)$/.exec(entry.pointer)?.[1];
        const refusal = plugin && path.basename(journal.path) === "config.json" ? foreignAntigravityCopy(path.dirname(journal.path), path.dirname(journal.path), state, plugin) : null;
        if (refusal) {
          notices.push(refusal);
          continue;
        }
        if (plugin && path.basename(journal.path) === "config.json") undone.push(plugin);
        next = undoEntry(next, entry.pointer, entry.before, entry.wrote);
      }
      if (journal.backup && fs.existsSync(journal.backup)) {
        const original = fs.readFileSync(journal.backup, "utf8");
        // Edits can add a missing final line ending; restore the backup bytes if only trailing endings differ.
        if (next.replace(/(?:\r?\n)+$/, "") === original.replace(/(?:\r?\n)+$/, "")) next = original;
      }
      commitWrite(journal.path, journal.path, next, writeOptions, read, () => confirmAntigravity(path.dirname(journal.path), state, undone));
      if (journal.created && (jsonFileEmpty(next) || (sameFile(journal.path, path.join(options.homes.codex, "config.toml")) && !next.trim()))) {
        // Removed only while it is still at its place and holds what was just written, so an edit made since is kept as
        // a write's is.
        samePlace(journal.path, journal.path, writeOptions);
        const now = fs.existsSync(journal.path) ? fs.readFileSync(journal.path, "utf8") : null;
        if (now !== next) throw new PackdeckError(`${path.basename(journal.path)} changed while Packdeck was reading it; ${path.basename(journal.path)} was not removed`);
        fs.rmSync(journal.path, { force: true });
        writeOptions[writes]?.push({ file: journal.path, before: next, after: null, confirm: () => confirmAntigravity(path.dirname(journal.path), state, undone) });
      }
      if (retry) moved[key] = { ...retry, entries: left };
    }
    state.files = moved;
    saveState(home, state);
  });
  // A copy named above also appears among the still active ones; each line is said once.
  return [...new Set([...notices, ...stillActive(home, options.homes, [], inventory, undefined, verified, unverified)])];
}

// Why restore writes nothing at the place Packdeck recorded for a settings file, or null when it can write there. A
// file reached now through a link that was not there when Packdeck wrote it, or that is now a link itself, is another
// file; one still in place but outside the agent homes Packdeck uses now needs its home given again. Either way the
// journal is kept for a later restore.
function restoreTrouble(file: string, roots: string[]): string | null {
  if (placeIf(file, roots) === file) return null;
  if (placeIf(file, [file]) === file) return `${file} is not in an agent home Packdeck uses now, so Packdeck restored nothing there; run restore again with ${path.dirname(file)} set as that agent's home`;
  return `${file} is no longer where Packdeck wrote it, so Packdeck restored nothing there; put it back and run restore again`;
}

function assertGrokSettingsProtected(options: ApplyOptions, files: string[]): void {
  const identity = (file: string): string => {
    let current = path.resolve(file);
    const rest: string[] = [];
    while (true) {
      try {
        const resolved = path.join(fs.realpathSync(current), ...rest);
        return process.platform === "win32" ? resolved.toLowerCase() : resolved;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        let existing: fs.Stats | undefined;
        try {
          existing = fs.lstatSync(current);
        } catch (linkError) {
          if ((linkError as NodeJS.ErrnoException).code !== "ENOENT") throw linkError;
        }
        if (existing?.isSymbolicLink()) throw new PackdeckError("Grok settings are protected; an agent settings link cannot be resolved");
        if (existing || path.dirname(current) === current) throw error;
        rest.unshift(path.basename(current));
        current = path.dirname(current);
      }
    }
  };
  const grokFile = path.join(options.homes.grok, "config.toml");
  const grok = identity(grokFile);
  const stat = (file: string) => {
    try {
      return fs.statSync(file, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  };
  const grokStat = stat(grokFile);
  if (files.some((file) => {
    if (identity(file) === grok) return true;
    const other = stat(file);
    if (!grokStat || !other) return false;
    if (grokStat.ino === 0n || other.ino === 0n) throw new PackdeckError("Cannot verify Grok settings file identity");
    return grokStat.dev === other.dev && grokStat.ino === other.ino;
  })) {
    throw new PackdeckError("Grok settings are protected; another agent uses the same settings file");
  }
}

function settingsTransaction<T>(home: string, options: ApplyOptions, action: (writeOptions: ApplyOptions) => T): T {
  const journal = path.join(home, "state.json");
  const previousState = fs.existsSync(journal) ? fs.readFileSync(journal, "utf8") : null;
  const transaction: SettingsWrite[] = [];
  try {
    return action({ ...options, [writes]: transaction });
  } catch (error) {
    const failures: unknown[] = [];
    const left: string[] = [];
    // A command still running may write its agent's files during the rollback, so those files stay as they are.
    // Written places are resolved, so the command's home is compared as it resolves too.
    const busy = error instanceof CommandStillRunning ? placeKey(error.home) : null;
    for (const write of transaction.reverse()) {
      if (busy && insideRoot(write.file, [busy])) {
        if (!left.includes(write.file)) left.push(write.file);
        continue;
      }
      try {
        samePlace(write.file, write.file, options);
        write.confirm?.();
        const current = fs.existsSync(write.file) ? fs.readFileSync(write.file, "utf8") : null;
        if (current !== write.after) throw new PackdeckError(`${path.basename(write.file)} changed before rollback`);
        if (write.before === null) fs.rmSync(write.file);
        else fs.writeFileSync(write.file, write.before);
      } catch (rollbackError) {
        failures.push(rollbackError);
      }
    }
    if (failures.length) {
      throw new AggregateError([error, ...failures], `Agent settings could not be fully rolled back: ${[error, ...failures].map(errorMessage).join("; ")}`);
    }
    if (previousState === null) fs.rmSync(journal, { force: true });
    else {
      // A Codex plugin restore already removed, or found gone, stays no longer Packdeck's: a copy in Codex's cache
      // later is not one Packdeck installed.
      const now = loadState(home);
      const restored = JSON.parse(previousState) as StateFile;
      for (const [file, book] of Object.entries(restored.files)) {
        if (book.codexInstalls) book.codexInstalls = book.codexInstalls.filter((id) => now.files[file]?.codexInstalls?.includes(id));
        if (book.codexCopies) book.codexCopies = Object.fromEntries((book.codexInstalls ?? []).flatMap((id) => (now.files[file]?.codexCopies?.[id] ? [[id, now.files[file].codexCopies![id]]] : [])));
      }
      saveState(home, restored);
    }
    if (left.length) error.message += `; Packdeck did not roll back ${left.join(", ")}`;
    throw error;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function writeMarketplace(home: string, profiles: Profile[], packs: PackRecord[]): string {
  const directory = path.join(home, "generated", "marketplace");
  fs.mkdirSync(path.join(directory, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(directory, ".agents", "plugins"), { recursive: true });
  const plugins = profiles.map((profile) => ({
    name: pluginSlug(profile.name),
    description: describe(profile, packs),
  }));
  fs.writeFileSync(
    path.join(directory, ".claude-plugin", "marketplace.json"),
    JSON.stringify(
      {
        name: "packdeck",
        owner: { name: "Packdeck" },
        plugins: plugins.map((item) => ({ name: item.name, source: `./plugins/${item.name}`, description: item.description })),
      },
      null,
      2,
    ) + "\n",
  );
  fs.writeFileSync(
    path.join(directory, ".agents", "plugins", "marketplace.json"),
    JSON.stringify(
      {
        name: "packdeck",
        interface: { displayName: "Packdeck" },
        plugins: plugins.map((item) => ({
          name: item.name,
          source: { source: "local", path: `./plugins/${item.name}` },
          policy: { installation: "AVAILABLE", authentication: "ON_INSTALL", products: ["CODEX"] },
          category: "Developer Tools",
        })),
      },
      null,
      2,
    ) + "\n",
  );
  return directory;
}

// Lists each hook and tool server written into a generated plugin, so an agent's copy of it can be checked later.
export const PARTS_RECORD = ".packdeck-parts.json";
// Codex's own hook and tool server files in a generated plugin, which its manifest names so Codex never reads
// hooks/hooks.json or .mcp.json, which hold the Claude Code forms.
const CODEX_HOOKS = "hooks/codex-hooks.json";
const CODEX_SERVERS = "codex-mcp.json";

// One folder serves every agent, and each reads its own manifest and the folders it knows: Claude Code reads
// .claude-plugin/plugin.json with commands/, agents/, hooks/hooks.json and .mcp.json; Codex reads
// .codex-plugin/plugin.json, whose skills list adds command-skills/, whose hooks entry names hooks/codex-hooks.json and
// whose mcpServers entry names codex-mcp.json; Antigravity reads plugin.json, agents/, hooks.json and mcp_config.json,
// and turns commands/ into skills when it installs the plugin. Returns notices for parts left out.
// With dry given, nothing is written to disk: the files that declare hooks and tool servers, and the part files, are put
// in dry by their place in the plugin instead, which is what a copy of this plugin may hold.
function writeProfilePlugin(home: string, profile: Profile, packs: PackRecord[], approvals: Approval[], inventory: Inventory = new Map(), dry?: Map<string, Buffer>, kept?: Map<string, Buffer | string>, route?: (place?: string, seen?: StagingSeen) => RouteCause | null, left?: string[]): string[] {
  const name = pluginSlug(profile.name);
  const directory = path.join(home, "generated", "marketplace", "plugins", name);
  // The plugin is built beside the one agents load and put in its place only once whole, so a failure on the way
  // leaves the earlier plugin as it was; under a route, a refusal at the swap itself leaves it whole beside its name
  // when it cannot be put back, and says so.
  const staging = `${directory}.next`;
  // Under a route, where the plugin agents load is moved while the staged one takes its name, and removed from once that
  // is done. aside is the moved folder's identity as the accepted look before the move saw it.
  const previous = `${directory}.previous`;
  let aside: string | null = null;
  // Packdeck's record of the plugin it published at the name, as read when that plugin was held to be moved aside.
  let earlier: Staged | null = null;
  let published = false;
  // With a route given, the way to the plugin and its staging folder is checked again before each thing written or removed.
  // The place itself is checked too, so a nested folder turned into a link is caught where it is written, and the staging
  // folder must still be the very directory this call made: a plain replacement is not written into or removed.
  let made: string | null = null;
  // Set once this call's own mkdir of the staging folder succeeded, whether or not its identity could then be taken.
  let created = false;
  // The staging folder made and the plugin moved aside are held open until this call is done with them, and the number
  // relied on is read from the open folder itself, so no folder made at either name later can be given it; see holdFolder.
  const holds: number[] = [];
  const release = () => {
    for (const held of holds.splice(0)) {
      try {
        fs.closeSync(held);
      } catch {
        // A handle that cannot be closed holds nothing this call still relies on.
      }
    }
  };
  // The staging folder as seen by the very route look that was accepted, so no separate lookup can see another folder.
  const look = (place?: string): StagingSeen => {
    const seen: StagingSeen = { looks: [], places: new Map() };
    const cause = route!(place, seen);
    if (cause !== null) throw new RouteChanged(name, cause);
    return seen;
  };
  // A place as the same accepted look saw it: absent, one usable folder's identity, or null.
  const at = (seen: StagingSeen, place: string) => stagingOf(seen.places?.get(place) ?? []);
  // Gone only when every walk of the check found the name missing; one walk seeing a folder there and another finding none
  // is its own outcome, since a folder was observed at the name and is left as it is.
  const stateOf = (looks: StagingSeen["looks"]): "same" | "replaced" | "gone" | "mixed" => {
    const now = stagingOf(looks);
    if (now === "absent") return "gone";
    if (looks.includes("absent")) return "mixed";
    return now === made ? "same" : "replaced";
  };
  const routed = (place?: string): StagingSeen | undefined => {
    if (!route) return;
    const seen = look(place);
    if (made !== null) {
      const state = stateOf(seen.looks);
      if (state !== "same") throw new RouteChanged(name, state);
    }
    return seen;
  };
  // The new staging folder is this call's when it is held open as the folder an accepted look saw, the accepted looks just
  // after the hold and after one bounded look inside it see that held folder, and that bounded look finds it empty, as a
  // folder just made is. A failed look inside it is classified by the last route look: gone, or not confirmed; either
  // refuses this profile alone and leaves the folder as it is. An empty folder put at the name within one tick of the
  // volume's clock, between this call's mkdir and its hold, still passes: Node has no call that makes a folder and opens
  // that very folder, so nothing here can show who made it. Such a folder is taken as the staging folder: filled and
  // published, or emptied of what this write made in it and removed when nothing else is there.
  const confirmStaging = (): string => {
    const seen = look(staging).looks;
    if (stagingOf(seen) === "absent") throw new RouteChanged(name, "gone");
    const held = stagingOf(seen) === null ? null : holdFolder(staging, seen[0]);
    if (held === null) throw new RouteChanged(name, "unconfirmed");
    holds.push(held.handle);
    const identity = held.identity;
    const first = stagingOf(look(staging).looks);
    if (first === "absent") throw new RouteChanged(name, "gone");
    if (first !== identity) throw new RouteChanged(name, "unconfirmed");
    let empty = false;
    try {
      const listing = fs.opendirSync(staging);
      try {
        empty = listing.readSync() === null;
      } finally {
        listing.closeSync();
      }
    } catch {
      empty = false;
    }
    const second = stagingOf(look(staging).looks);
    if (second === "absent") throw new RouteChanged(name, "gone");
    if (!empty || second !== identity) throw new RouteChanged(name, "unconfirmed");
    return identity;
  };
  // What the writer wrote under a route, to check the staged tree against before it is published.
  const staged: Staged = { files: new Map(), dirs: new Set(["skills"]) };
  // Whether a folder holds exactly what Packdeck's own record says it published under this plugin's name: every file with
  // the length and bytes recorded, every folder recorded, empty ones included, and nothing more, read under the given check
  // and bounded by the record. The record is kept apart from the plugin, so a folder cannot vouch for itself; a plugin with
  // no readable record, such as one written before Packdeck kept them, is a no. A route change still refuses the write.
  const ownPlugin = (folder: string, check: (place: string) => unknown, record: Staged | null): boolean => {
    if (record === null) return false;
    try {
      contentHash(folder, check, record, false);
      return true;
    } catch (error) {
      if (error instanceof RouteChanged) throw error;
      return false;
    }
  };
  // What this write itself made in its staging folder under a route, apart from what it means to publish: each file it
  // created, with what it wrote there once the write finished, and each folder it created. Only these are removed when a
  // write stops.
  const madeFiles = new Map<string, { sum: string; len: number }>();
  const madeDirs = new Set<string>();
  // The folders a file goes in are made one level at a time, so each folder this write made is known; one already there
  // that this write did not make is someone else's, and the write stops rather than writing into it.
  const folderFor = (relative: string) => {
    let at = "";
    for (const piece of relative === "" ? [] : relative.split("/")) {
      at = at === "" ? piece : `${at}/${piece}`;
      if (madeDirs.has(at)) continue;
      const place = path.join(staging, ...at.split("/"));
      routed(place);
      try {
        fs.mkdirSync(place);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new RouteChanged(name, "crowded");
        throw error;
      }
      madeDirs.add(at);
    }
  };
  // A file is only ever created, never opened over one already there, which is someone else's; it counts as this write's
  // from the moment the create succeeds, with no content it can show until the write finishes.
  const createFile = (relative: string, place: string, mode: number): number => {
    let fd: number;
    try {
      fd = fs.openSync(place, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), mode);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new RouteChanged(name, "crowded");
      throw error;
    }
    madeFiles.set(relative, { sum: "", len: -1 });
    return fd;
  };
  const writeCreated = (relative: string, place: string, bytes: Buffer | string, entry: { sum: string; len: number }, mode = 0o666) => {
    // Flag wx creates the file or fails on anything already at the name, a link included.
    madeFiles.set(relative, { sum: "", len: -1 });
    try {
      fs.writeFileSync(place, bytes, { mode, flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        madeFiles.delete(relative);
        throw new RouteChanged(name, "crowded");
      }
      throw error;
    }
    madeFiles.set(relative, entry);
  };
  // What a failed write leaves in its staging folder is removed piece by piece: each file this write created that still
  // holds what it wrote, then each folder it created once that is empty, deepest first, and the staging folder last.
  // Whatever else is there stays with the folder and is said; a file the failure cut short is among them. A file is
  // removed only while it is held open and the name, checked after the route, still leads to that held file; a swap in
  // the moment between that check and the removal is not seen, since this is not a lock.
  const clearStaging = (): string | undefined => {
    let others = false;
    for (const [relative, wrote] of madeFiles) {
      const place = path.join(staging, ...relative.split("/"));
      const held = openIfHolds(place, wrote, routed);
      if (held === "absent") continue;
      if (held === null) {
        others = true;
        continue;
      }
      try {
        routed(place);
        const now = fs.lstatSync(place, { bigint: true });
        if (now.isFile() && now.dev === held.dev && now.ino === held.ino) fs.unlinkSync(place);
        else others = true;
      } finally {
        fs.closeSync(held.fd);
      }
    }
    const folders = [...madeDirs].map((relative) => path.join(staging, ...relative.split("/"))).sort((one, other) => other.length - one.length);
    for (const place of [...folders, staging]) {
      routed(place);
      try {
        fs.rmdirSync(place);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" && place !== staging) continue;
        if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
        others = true;
      }
    }
    return others ? `${LEFT} with what is in it, since it holds what this write did not write there or what it could not show it wrote` : undefined;
  };
  const notices: string[] = [];
  try {
    // Setup is under the same reporting as the writes: a failure here leaves staging as this call can vouch for it, and says so.
    if (!dry) {
      routed(staging);
      // With a route, a folder already at the name is never removed: it may be one an earlier attempt of this write refused
      // as not its own, and nothing now shows who made it. Without one, an earlier attempt's leftover is cleared as before.
      if (!route) removeTree(staging, true);
      // Not recursive, so a folder that already holds the name is refused rather than taken: the staging folder is this
      // call's own only when this call made it; only the plugins folder above it is made when missing.
      // The route is looked at again after the removal and before each creation, and once more before the new folder's
      // identity is taken, so that identity is only taken from a folder reached on a checked route.
      routed(path.dirname(staging));
      fs.mkdirSync(path.dirname(staging), { recursive: true });
      routed(staging);
      try {
        fs.mkdirSync(staging);
        created = true;
      } catch (error) {
        if (route && (error as NodeJS.ErrnoException).code === "EEXIST") throw new RouteChanged(name, "occupied");
        throw error;
      }
      if (route) {
        made = confirmStaging();
        folderFor("skills");
      } else fs.mkdirSync(path.join(staging, "skills"));
    }
    const wrote = new Set<string>();
    const write = (relative: string, bytes: Buffer | string, mode = 0o644) => {
      wrote.add(relative);
      const entry = { sum: digest(bytes), len: Buffer.byteLength(bytes) };
      if (!dry) recordStaged(staged, relative, entry);
      // What restore holds a replacement to: the manifests, which say where an agent is sent, and the commands, subagents
      // and skills, which a restore keeps with the references in them, by their text; any other file by its digest.
      if (MANIFESTS.includes(relative) || /^(?:commands|agents|command-skills)\//.test(relative)) kept?.set(relative, Buffer.from(bytes));
      else kept?.set(relative, digest(bytes));
      if (dry) {
        dry.set(relative, Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
        return;
      }
      const target = path.join(staging, ...relative.split("/"));
      if (route) {
        folderFor(relative.includes("/") ? relative.slice(0, relative.lastIndexOf("/")) : "");
        routed(target);
        writeCreated(relative, target, bytes, entry, mode);
      } else {
        routed(path.dirname(target));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        routed(target);
        fs.writeFileSync(target, bytes, { mode });
      }
      routed(target);
      fs.chmodSync(target, mode);
    };
    const taken = { command: new Map<string, string>(), agent: new Map<string, string>(), commandSkill: new Map<string, string>(), server: new Map<string, string>() };
    // Maps keep source-given event and server names as plain keys, never an object's inherited ones.
    const hooks = new Map<string, unknown[]>();
    const codexHooks = new Map<string, unknown[]>();
    const servers = new Map<string, unknown>();
    const codexServers = new Map<string, unknown>();
    const antigravityHooks = new Map<string, unknown>();
    const antigravityServers = new Map<string, unknown>();
    // What each command, subagent or skill file gets back of the hooks and tool servers its front matter declares,
    // by the file's full path.
    const inText = new Map<string, { hooks: Map<string, unknown[]>; servers: Map<string, unknown> }>();
    const written: { id: string; hash: string }[] = [];
    // Each part file to write, with the bytes read and hashed in this pass, never a later read of the pack. A file
    // several parts bring is written once, executable when any of them starts it directly.
    const partFiles = new Map<string, { bytes: Buffer; executable: boolean }>();
    const walked = new WeakSet<Map<string, Buffer>>();
    const addGroup = (into: Map<string, unknown[]>, event: string, group: unknown) => {
      const list = into.get(event);
      if (list) list.push(group);
      else into.set(event, [group]);
    };
    const group = (written: { entry: Record<string, unknown>; matcher?: string }) => ({ ...(written.matcher !== undefined ? { matcher: written.matcher } : {}), hooks: [written.entry] });
    // Parts come with a whole pack only: a profile that picks single skills from a pack picks only those skills.
    const whole = [...new Set(profile.members.filter((member) => member.skillName === undefined).map((member) => member.packId))]
      .map((packId) => packs.find((pack) => pack.id === packId)!)
      .map((pack) => ({ pack, roots: packParts(packFilesRoot(home, pack.id), pack, inventory) }));
    for (const { pack, roots } of whole) {
      for (const parts of roots) {
        for (const part of [...parts.hooks, ...parts.servers]) {
          if (!approvedNow(approvals, part)) continue;
          if (part.kind === "server" && !part.inText) {
            const holder = taken.server.get(part.key.toLowerCase());
            if (holder !== undefined) {
              notices.push(`${profile.name}: left out the tool server ${part.key} from ${pack.id}; ${holder} already has that name`);
              continue;
            }
            taken.server.set(part.key.toLowerCase(), pack.id);
          }
          // Parts from one root share their files, so each set of them is walked once and later parts only mark what
          // they start directly.
          if (!walked.has(part.support)) {
            walked.add(part.support);
            for (const [file, bytes] of part.support) {
              const key = `parts/${part.alias}/${file}`;
              if (!partFiles.has(key)) partFiles.set(key, { bytes, executable: false });
            }
          }
          for (const file of part.entryPoints) partFiles.get(`parts/${part.alias}/${file}`)!.executable = true;
          written.push({ id: part.id, hash: part.hash });
          const forAgent = (target: Target, into: (entry: { entry: Record<string, unknown>; matcher?: string }) => void) => {
            const result = targetEntry(part, target);
            if ("reason" in result) {
              if (!part.inText || target === "claude") notices.push(`${target === "claude" ? "Claude Code" : target === "codex" ? "Codex" : "Antigravity"}: left out the ${part.label} from ${pack.id}; ${result.reason}`);
            } else into(result);
          };
          if (part.inText) {
            const file = path.resolve(parts.root, part.config);
            const held = inText.get(file) ?? { hooks: new Map(), servers: new Map() };
            inText.set(file, held);
            forAgent("claude", (result) => (part.kind === "server" ? held.servers.set(part.key, result.entry) : addGroup(held.hooks, part.event!, group(result))));
            continue;
          }
          if (part.kind === "server") {
            forAgent("claude", (result) => servers.set(part.key, result.entry));
            forAgent("codex", (result) => codexServers.set(part.key, result.entry));
            forAgent("antigravity", (result) => antigravityServers.set(part.key, result.entry));
            continue;
          }
          forAgent("claude", (result) => addGroup(hooks, part.event!, group(result)));
          forAgent("codex", (result) => addGroup(codexHooks, part.event!, group(result)));
          forAgent("antigravity", (result) => {
            const grouped = part.event === "PreToolUse" || part.event === "PostToolUse";
            antigravityHooks.set(part.id, { [part.event!]: grouped ? [group(result)] : [result.entry] });
          });
        }
      }
    }
    for (const [file, { bytes, executable }] of partFiles) write(file, bytes, executable ? 0o755 : 0o644);
    // A command, subagent or skill file is written without the hooks and tool servers its front matter declares, and
    // with each of them that has a current yes put back in the same file; a file Packdeck cannot read that way is left
    // out whole, since it could declare parts Packdeck cannot see.
    const textFor = (text: TextFile | null, root: string | null, bytes: Buffer, what: string, from: string): Buffer | null => {
      const checked = text ?? (() => {
        const gated = gateFrontMatter(bytes);
        if (gated && gated.removed.length > 0) notices.push(`${profile.name}: left out the ${gated.removed.join(" and ")} that ${what} from ${from} declares in its front matter; they come only with the whole pack`);
        return gated && { written: gated.bytes, embedded: gated.removed, unreadable: [], references: [], serverList: false, file: "" };
      })();
      if (!checked?.written) {
        notices.push(`${profile.name}: left out ${what} from ${from}; its front matter is in a form Packdeck does not read, so it could declare hooks or tool servers Packdeck cannot see`);
        return null;
      }
      if (checked.unreadable.length > 0) notices.push(`${profile.name}: left out the ${checked.unreadable.join(" and ")} that ${what} from ${from} declares in its front matter, in a form Packdeck does not read`);
      const held = text && root ? inText.get(path.resolve(root, text.file)) : undefined;
      const declarations: Record<string, unknown> = {};
      if (held && held.hooks.size > 0) declarations.hooks = Object.fromEntries(held.hooks);
      if (checked.serverList && (checked.references.length > 0 || (held && held.servers.size > 0))) {
        declarations.mcpServers = [...checked.references, ...[...(held?.servers ?? new Map<string, unknown>())].map(([key, entry]) => ({ [key]: entry }))];
      } else if (held && held.servers.size > 0) declarations.mcpServers = Object.fromEntries(held.servers);
      const result = declareIn(checked.written, declarations);
      if (!result) {
        notices.push(`${profile.name}: left out the hooks and tool servers ${what} from ${from} declares; Packdeck could not write them back so it reads them the same way`);
        return checked.written;
      }
      return result;
    };
    // Each skill file is matched to its pack's reading of it, by full path.
    const skillTexts = new Map<string, { text: TextFile; root: string }>();
    for (const { roots } of whole) for (const parts of roots) for (const text of parts.skills) skillTexts.set(path.resolve(parts.root, text.file), { text, root: parts.root });
    const skills = profileSkills(profile, packs).flatMap((skill) => {
      const file = path.join(skill.directory, "SKILL.md");
      if (!fs.existsSync(file)) return [{ skill, text: null }];
      const known = skillTexts.get(path.resolve(file));
      const text = textFor(known?.text ?? null, known?.root ?? null, fs.readFileSync(file), `the skill ${skill.name}`, skill.packId);
      return text ? [{ skill, text }] : [];
    });
    // Agent installers and skill discovery can skip junctions, even when the source directory is readable.
    const captured = { bytes: 0 };
    for (const { skill, text } of skills) {
      const folder = skillLinkName(skill.name);
      if (dry) {
        if (text) dry.set(`skills/${folder}/SKILL.md`, text);
        continue;
      }
      if (text) kept?.set(`skills/${folder}/SKILL.md`, text);
      for (const file of listSkillFiles(skill.directory)) {
        const target = path.join(staging, "skills", folder, file);
        const relativeName = `skills/${folder}/${file.split(path.sep).join("/")}`;
        if (route) folderFor(relativeName.slice(0, relativeName.lastIndexOf("/")));
        else {
          routed(path.dirname(target));
          fs.mkdirSync(path.dirname(target), { recursive: true });
        }
        routed(target);
        if (file === "SKILL.md" && text) {
          const entry = { sum: digest(text), len: Buffer.byteLength(text) };
          if (route) writeCreated(relativeName, target, text, entry);
          else fs.writeFileSync(target, text);
          recordStaged(staged, relativeName, entry);
        } else {
          // The record holds the file's true digest and length; the copy audit's own limit only shapes what is kept.
          const exact = { sum: "", len: 0 };
          const sum = copyDigest(path.join(skill.directory, file), target, captured, () => routed(target), exact, route ? () => createFile(relativeName, target, 0o666) : undefined);
          if (kept) kept.set(relativeName, sum);
          if (route) madeFiles.set(relativeName, { ...exact });
          recordStaged(staged, relativeName, exact);
        }
      }
    }
    const skillNames = new Set(skills.map(({ skill }) => skillLinkName(skill.name).toLowerCase()));
    for (const { pack, roots } of whole) {
      for (const parts of roots) {
        const claim = (kind: keyof typeof taken, key: string, what: string): boolean => {
          const holder = taken[kind].get(key.toLowerCase());
          if (holder !== undefined) {
            notices.push(`${profile.name}: left out ${what} from ${pack.id}; ${holder} already has that name`);
            return false;
          }
          taken[kind].set(key.toLowerCase(), pack.id);
          return true;
        };
        for (const found of parts.commands) {
          const bytes = textFor(found, parts.root, found.bytes, `the command ${found.name}`, pack.id);
          if (!bytes) continue;
          if (claim("command", found.name, `the command ${found.name}`)) write(`commands/${found.name}`, bytes);
          // Codex reads no hooks or tool servers from a skill's front matter, so its command skill has none.
          const offered = commandSkill({ ...found, bytes: found.written! });
          if (!offered) notices.push(`Codex: left out the command ${found.name} from ${pack.id}; its name cannot be a skill name`);
          else if (skillNames.has(offered.name)) notices.push(`Codex: left out the command ${found.name} from ${pack.id}; a skill in ${profile.name} has the name ${offered.name}`);
          else if (claim("commandSkill", offered.name, `the command skill ${offered.name}`)) write(`command-skills/${offered.name}/SKILL.md`, offered.text);
        }
        for (const part of parts.agents) {
          const bytes = textFor(part, parts.root, part.bytes, `the subagent ${part.name}`, pack.id);
          if (bytes && claim("agent", part.name, `the subagent ${part.name}`)) write(`agents/${part.name}`, bytes);
        }
      }
    }
    if (hooks.size > 0) write("hooks/hooks.json", JSON.stringify({ hooks: Object.fromEntries(hooks) }, null, 2) + "\n");
    if (servers.size > 0) write(".mcp.json", JSON.stringify({ mcpServers: Object.fromEntries(servers) }, null, 2) + "\n");
    // Codex would read hooks/hooks.json and .mcp.json without its manifest naming its own files, where it substitutes no
    // plugin root in a server and takes an SSE address as streamable HTTP; its own files hold each part in the form it
    // runs. Its manifest names a file whenever Claude Code's exists, so Codex never falls back to Claude Code's.
    if (hooks.size > 0) write(CODEX_HOOKS, JSON.stringify({ hooks: Object.fromEntries(codexHooks) }, null, 2) + "\n");
    if (servers.size > 0) write(CODEX_SERVERS, JSON.stringify({ mcpServers: Object.fromEntries(codexServers) }, null, 2) + "\n");
    if (antigravityHooks.size > 0) write("hooks.json", JSON.stringify(Object.fromEntries(antigravityHooks), null, 2) + "\n");
    if (antigravityServers.size > 0) write("mcp_config.json", JSON.stringify({ mcpServers: Object.fromEntries(antigravityServers) }, null, 2) + "\n");
    if (written.length > 0) write(PARTS_RECORD, JSON.stringify({ parts: written }, null, 2) + "\n");
    const manifest = { name, version: "0.0.0", description: describe(profile, packs), skills: "./skills/" };
    const text = JSON.stringify(manifest, null, 2) + "\n";
    write(".claude-plugin/plugin.json", text);
    write("plugin.json", text);
    // Codex keeps its own copy of a plugin and replaces it only for a new version, so the version follows the content.
    const codexSkills = taken.commandSkill.size > 0 ? ["./skills/", "./command-skills/"] : "./skills/";
    // A dry render compares routes, not versions, so it needs no content hash; the hash walks staging, so staging is checked first.
    if (!dry) routed(staging);
    // Under a route, a version that cannot be read from checked output skips this plugin alone, like any other refused route.
    const versionOf = (version = true) => {
      try {
        return contentHash(staging, routed, route ? staged : undefined, version);
      } catch (error) {
        if (!route || error instanceof RouteChanged) throw error;
        throw new RouteChanged(name, "unverified");
      }
    };
    const codexManifest = { ...manifest, version: dry ? manifest.version : `0.0.0-h${versionOf().slice(0, 12)}`, skills: codexSkills, ...(hooks.size > 0 ? { hooks: `./${CODEX_HOOKS}` } : {}), ...(servers.size > 0 ? { mcpServers: `./${CODEX_SERVERS}` } : {}) };
    const codexText = JSON.stringify(codexManifest, null, 2) + "\n";
    write(".codex-plugin/plugin.json", codexText);
    if (dry) return notices;
    if (!route) {
      removeTree(directory, true);
      fs.renameSync(staging, directory);
    } else {
      // The plugin agents load is moved aside, not removed, before the staged one takes its name, so a check refused
      // between the two leaves it whole. Each name is taken only when the accepted look before it saw it free, and the
      // folder moved is the one that look saw and this call holds open.
      const sight = routed(directory)!.places?.get(path.resolve(directory)) ?? [];
      const original = stagingOf(sight);
      if (original === null) throw new RouteChanged(name, "held");
      const held = original === "absent" ? null : holdFolder(directory, sight[0]);
      if (original !== "absent" && held === null) throw new RouteChanged(name, "held");
      if (held !== null) {
        holds.push(held.handle);
        // Which folder is held cannot settle whose it is: one put at the name within a tick of the volume's clock can match
        // what the look saw. So the held folder is moved, and later removed, only when it holds exactly what Packdeck's
        // record says it published there; anything else is left at the name, and this profile is not rewritten.
        earlier = loadPublished(home, name);
        if (!ownPlugin(directory, (place) => routed(place), earlier)) throw new RouteChanged(name, "foreign");
      }
      // What is published is what the writer wrote: the staged tree, with the manifest written last, is checked against that
      // under the same route checks, bounded by it, after the earlier plugin's own check, so both checks are the latest
      // before the names are taken. Not a lock.
      versionOf(false);
      if (held !== null) {
        // The look that accepts the aside name sees the plugin's name too: the folder moved is the one held open.
        const before = routed(previous)!;
        if (at(before, path.resolve(directory)) !== held.identity || at(before, path.resolve(previous)) !== "absent") throw new RouteChanged(name, "held");
        fs.renameSync(directory, previous);
        aside = held.identity;
      }
      if (at(routed(directory)!, path.resolve(directory)) !== "absent") throw new RouteChanged(name, "held");
      fs.renameSync(staging, directory);
    }
    published = true;
  } catch (error) {
    // The earlier plugin goes back first, as it is what agents load: only when an accepted look sees the very folder moved
    // at the aside name and the plugin's name free.
    let back: string | undefined;
    if (aside !== null && !published) {
      const moved = `its earlier plugin was moved aside to ${path.basename(previous)}`;
      try {
        const seen = look(previous);
        if (at(seen, path.resolve(previous)) !== aside) back = `${moved}, and the folder there now is not the one moved, so nothing was put back or removed`;
        else if (at(seen, path.resolve(directory)) !== "absent") back = `${moved} and left there whole, since another folder now holds the plugin's name`;
        else fs.renameSync(previous, directory);
      } catch (failed) {
        back = `${moved} and left there whole, since ${failed instanceof RouteChanged ? ROUTE_CAUSES[failed.cause] : errorMessage(failed)}`;
      }
    }
    // What became of the staging folder, kept beside the primary error, which stays the reason whatever the cleanup does.
    let cleanup: string | undefined;
    let now: RouteCause | null;
    try {
      if (!dry) {
        const seen: StagingSeen = { looks: [] };
        if (!route) removeTree(staging, true);
        else if ((now = route(undefined, seen)) !== null) {
          // That the folder was left is always said; its cause only when it differs from the refusal, which already names it.
          cleanup = error instanceof RouteChanged && error.cause === now ? LEFT : `${LEFT}, since ${ROUTE_CAUSES[now]}`;
        } else if (made === null) {
          // A folder this write made but could not confirm stays, and is said; one under the name it did not make is someone
          // else's and stays; none there is only said.
          if (stagingOf(seen.looks) === "absent") cleanup = created ? "its staging folder was made but is no longer there" : "its staging folder was not made";
          else if (created) cleanup = "its staging folder was made but could not be confirmed as the one made, so it was left as it is";
          else if (!(error instanceof RouteChanged && error.cause === "occupied")) cleanup = "its staging folder was left as it is, since it was not confirmed to be the one this write made";
        } else {
          const state = stateOf(seen.looks);
          if (state === "same") cleanup = clearStaging();
          else if (error instanceof RouteChanged && error.cause === state) cleanup = state === "gone" ? undefined : LEFT;
          else cleanup = state === "replaced" ? `${LEFT}, since it was replaced` : state === "mixed" ? `${LEFT}, since it was seen and also found missing while it was checked` : "its staging folder was already gone";
        }
      }
    } catch (failed) {
      // A check refused during the cleanup stops it where it is, so the folder is left with whatever it still holds.
      if (failed instanceof RouteChanged) cleanup = error instanceof RouteChanged && error.cause === failed.cause ? LEFT : `${LEFT}, since ${ROUTE_CAUSES[failed.cause]}`;
      else cleanup = `its staging folder could not be cleaned: ${errorMessage(failed)}`;
    }
    release();
    const outcome = [back, cleanup].filter((line) => line !== undefined).join("; ") || undefined;
    if (error instanceof RouteChanged) {
      error.cleanup = outcome;
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new PackdeckError(`${name} was not written: ${message}${outcome === undefined ? "" : `; ${outcome}`}`);
  }
  const said = (line: string) => (left ?? notices).push(`Packdeck's generated plugin ${name}: ${line}`);
  try {
    if (aside !== null) {
      // Published: the earlier plugin moved aside is removed only when an accepted look sees the very folder moved, and is
      // otherwise left and said, beside restore's other results when the caller keeps them.
      try {
        const gone = `the folder at ${path.basename(previous)}, where its earlier plugin was moved aside, is no longer the one moved there, so it was not removed`;
        // It is held to the record it was moved under again, as anything may have been put in it since; the look after
        // that check sees the very folder checked, which is still held open.
        if (at(look(previous), path.resolve(previous)) !== aside) said(gone);
        else if (!ownPlugin(previous, (place) => look(place), earlier)) said(`the folder at ${path.basename(previous)}, where its earlier plugin was moved aside, no longer holds exactly what Packdeck's record says it published, so it was not removed; it may still hold hooks or tool servers`);
        else if (at(look(previous), path.resolve(previous)) === aside) removeTree(previous, true);
        else said(gone);
      } catch (error) {
        if (!(error instanceof RouteChanged)) throw new PackdeckError(`${name} was written, but its earlier plugin, moved aside to ${path.basename(previous)}, could not be removed: ${errorMessage(error)}`);
        said(`its earlier plugin, moved aside to ${path.basename(previous)}, was left there, since ${ROUTE_CAUSES[error.cause]}; it may still hold hooks or tool servers`);
      }
    }
  } finally {
    release();
  }
  // The record of what was published comes last, after the earlier plugin was held to its own record. Without it, a later
  // Restore leaves this plugin as it is, which is said.
  try {
    savePublished(home, name, staged);
  } catch (error) {
    said(`Packdeck could not keep its record of what it published there (${errorMessage(error)}), so a later Restore will leave this plugin as it is`);
  }
  return notices;
}

const LEFT = "its staging folder was left as it is";

// The staging folder as each walk of one accepted route check saw it, or absent where a walk found it missing; places,
// when asked for, holds the same for every place those walks looked at.
type StagingSeen = { looks: (fs.BigIntStats | "absent")[]; places?: Map<string, (fs.BigIntStats | "absent")[]> };

// What one route check saw at the staging name: absent when every walk found it missing, the identity when every walk saw
// the same usable folder, and null otherwise, so a walk that saw another folder is never outweighed by one that did not.
function stagingOf(looks: StagingSeen["looks"]): "absent" | string | null {
  if (looks.length > 0 && looks.every((one) => one === "absent")) return "absent";
  const identities = looks.map((one) => (one !== "absent" && one.isDirectory() && one.ino !== 0n ? `${one.dev}:${one.ino}` : null));
  return identities.length > 0 && identities.every((one) => one !== null && one === identities[0]) ? identities[0] : null;
}

// A folder's number tells it apart from a folder made later only while the folder is held open: some volumes give a folder
// made just after one is deleted the deleted folder's number, but a folder still open keeps its number. So the number
// relied on is read here from the open handle, which the caller keeps and must see again at the name in an accepted look
// before trusting it. A folder swapped in between the caller's look and this open can carry the look's number too, so its
// creation and change times must also be the ones that look saw: a folder made since then has later ones, unless both
// fall within one tick of the volume's clock, which no check short of a lock can tell apart. null when it cannot be opened
// or does not match, so the caller leaves the name as it is. Nonblocking and not following a link, so a FIFO or link put at
// the name is refused rather than waited on or followed.
function holdFolder(place: string, saw: fs.BigIntStats | "absent" | undefined): { handle: number; identity: string } | null {
  if (saw === undefined || saw === "absent") return null;
  let handle: number;
  try {
    handle = fs.openSync(place, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  } catch {
    return null;
  }
  try {
    const seen = fs.fstatSync(handle, { bigint: true });
    if (seen.isDirectory() && seen.ino !== 0n && seen.dev === saw.dev && seen.ino === saw.ino && seen.birthtimeNs === saw.birthtimeNs && seen.ctimeNs === saw.ctimeNs) return { handle, identity: `${seen.dev}:${seen.ino}` };
  } catch {
    // Not checked, so not held.
  }
  fs.closeSync(handle);
  return null;
}

// A generated plugin whose way from Packdeck's home turned out to be a link, or whose home moved, while it was being written.
type RouteCause = "link" | "moved" | "unchecked" | "replaced" | "gone" | "mixed" | "unverified" | "occupied" | "unconfirmed" | "held" | "foreign" | "crowded";
const ROUTE_CAUSES: Record<RouteCause, string> = {
  link: "reached through a link or its route could not be checked",
  moved: "Packdeck's home has moved",
  unchecked: "Packdeck's home could not be resolved",
  unverified: "its staging output could not be listed and read as checked files",
  occupied: "its staging name is held by a folder this write did not make",
  held: "a name it is published under or its earlier plugin is moved aside to is held by something this write cannot confirm as that plugin",
  unconfirmed: "its new staging folder could not be confirmed as empty and made by this write",
  foreign: "the folder at its name does not match Packdeck's record of the plugin it published there",
  crowded: "something this write did not write appeared in its staging folder",
  replaced: "its staging folder was replaced while it was written",
  gone: "its staging folder disappeared while it was written",
  mixed: "its staging folder was seen at one look and found missing at another while it was written",
};
class RouteChanged extends PackdeckError {
  readonly slug: string;
  readonly cause: RouteCause;
  cleanup?: string;
  constructor(slug: string, cause: RouteCause = "link") {
    super(`${slug} was not written: ${ROUTE_CAUSES[cause]}`);
    this.slug = slug;
    this.cause = cause;
  }
}

// Rewrites each generated plugin already written with these yeses, without touching agent settings.
// kept, which only restore asks for, receives per plugin name every file the plugin was written with: the text of its
// manifests, commands, subagents and skill instructions, and the digest of every other file.
// With route given, a plugin whose route is not plain is skipped and its name put in skipped; the others are still written.
export function writeProfilePlugins(home: string, approvals: Approval[], inventory: Inventory = new Map(), kept?: Map<string, Map<string, Buffer | string>>, route?: { allows: (slug: string, place?: string, seen?: StagingSeen) => RouteCause | null; absent: (slug: string) => boolean; skipped: string[]; left?: string[]; unverified?: string[] }): string[] {
  const packs = loadPacks(home);
  // Under a route, only a plugin confirmed absent on a plain route is left out: a dangling link, an unreadable path or
  // a missing leaf below a link is checked, and skipped by name when it is not plain, never taken for a plugin that was
  // never written.
  // A plugin absent from its place while something is under the name an earlier write moves it aside to is named, never
  // put back or removed, since nothing shows what that folder holds now.
  return loadProfiles(home)
    .filter((profile) => {
      const slug = pluginSlug(profile.name);
      if (!route) return fs.existsSync(path.join(home, "generated", "marketplace", "plugins", slug));
      if (!route.absent(slug)) return true;
      if (!route.absent(`${slug}.previous`)) {
        // absent says no both for something seen there and for a name it could not check, so the aside's own look on an
        // accepted route says which; one that finds it gone by then says nothing, as for a plugin never written.
        const aside = path.resolve(home, "generated", "marketplace", "plugins", `${slug}.previous`);
        const seen: StagingSeen = { looks: [], places: new Map() };
        const cause = route.allows(slug, aside, seen);
        const sights = seen.places?.get(aside) ?? [];
        const gone = cause === null && sights.length > 0 && sights.every((one) => one === "absent");
        const there = cause === null && sights.some((one) => one !== "absent") ? `something is at ${slug}.previous` : `Packdeck could not check ${slug}.previous (${ROUTE_CAUSES[cause ?? "link"]})`;
        if (!gone) (route.left ?? route.skipped).push(`Packdeck's generated plugin ${slug} is not in its place, and ${there}, where a write that did not finish leaves the plugin it was replacing; Packdeck neither put it back nor removed it, and it may hold hooks or tool servers`);
      }
      return false;
    })
    .flatMap((profile) => {
      const slug = pluginSlug(profile.name);
      const refused = route?.allows(slug) ?? null;
      if (route && refused !== null) {
        route.unverified?.push(path.join(home, "generated", "marketplace", "plugins", slug));
        route.skipped.push(`${slug} (${ROUTE_CAUSES[refused]})`);
        return [];
      }
      const files = kept ? new Map<string, Buffer | string>() : undefined;
      if (files) kept?.set(slug, files);
      try {
        return writeProfilePlugin(home, profile, packs, approvals, inventory, undefined, files, route && ((place, seen) => route.allows(slug, place, seen)), route?.left);
      } catch (error) {
        if (!(route && error instanceof RouteChanged)) throw error;
        kept?.delete(slug);
        route.unverified?.push(path.join(home, "generated", "marketplace", "plugins", slug));
        route.skipped.push(`${slug} (${ROUTE_CAUSES[error.cause]}${error.cleanup === undefined ? "" : `; ${error.cleanup}`})`);
        return [];
      }
    });
}

// Each copy of a generated plugin an agent may load that holds a hook or tool server beyond what Packdeck writes for
// its profile now - one without a current yes for the part as the pack holds it today, which also covers a part whose
// files changed since, or one in another place or more times than Packdeck writes it - or whose list of parts cannot be
// read: Packdeck's own folder, Codex's cached versions and Antigravity's installed copy. Copies are looked for under
// every name Packdeck has used, not only the plugins written now, and a place that cannot be read is named.
// Each copy holding a hook or tool server without a current yes, and each that cannot be checked, marked unverified.
// written holds the profiles a switch has just written when they are not saved yet.
export function activeCopies(home: string, homes: Homes, approvals: Approval[], inventory: Inventory = new Map(), written?: Profile[]): { id: string; where: string; copy?: string; unverified?: true; kept?: true; unchecked?: true; slug?: string }[] {
  const found: { id: string; where: string; unverified?: true; kept?: true; unchecked?: true; slug?: string }[] = [];
  // A folder of copies reached through a link from its agent's home is not followed, as no copy in it is, and one
  // missing counts as holding none only when the folders on the way to it were seen plainly.
  const linked = (folder: string, within: string) => {
    if (missingPlainly(folder, within)) return false;
    if (!reachedThroughLink(folder, within)) return false;
    found.push({ id: fs.existsSync(folder) ? "copies Packdeck does not follow, since they are reached through a link" : "copies Packdeck cannot check, since a folder on the way to them is a link or cannot be read", where: folder, unverified: true });
    return true;
  };
  // A generated plugin's aside and staging names are named as kept, never audited as copies agents load.
  const SET_ASIDE: Record<string, string> = {
    ".previous": "the name a write moves the generated plugin it replaces aside to",
    ".next": "the name a write builds a generated plugin under before putting it in place",
  };
  const reserved = (spelling: string) => {
    const suffix = Object.keys(SET_ASIDE).find((end) => spelling.endsWith(end) && isPluginSlug(spelling.slice(0, -end.length)));
    return suffix === undefined ? undefined : { suffix, slug: spelling.slice(0, -suffix.length) };
  };
  // The writer reaches these names by their lowercase spelling, so an entry spelled otherwise is one of them when that
  // spelling leads to the very same entry, as on a volume that treats letter case as the same name; another entry, or
  // none, at the lowercase spelling means it is not. Only an entry the listing of a checked folder gave is compared, and
  // a comparison that fails, or one between looks that give no file identity (an inode of 0), is answered as unchecked,
  // so such a name is never audited as a copy.
  const asideOf = (folder: string, name: string): { suffix: string; slug: string; unchecked?: true } | undefined => {
    const literal = reserved(name);
    if (literal !== undefined || name.toLowerCase() === name) return literal;
    const folded = reserved(name.toLowerCase());
    if (folded === undefined) return undefined;
    try {
      const entry = fs.lstatSync(path.join(folder, name), { bigint: true });
      const written = fs.lstatSync(path.join(folder, name.toLowerCase()), { bigint: true, throwIfNoEntry: false });
      if (written === undefined) return undefined;
      if (entry.ino === 0n || written.ino === 0n) return { ...folded, unchecked: true };
      return entry.dev === written.dev && entry.ino === written.ino ? folded : undefined;
    } catch {
      return { ...folded, unchecked: true };
    }
  };
  // keep, given for the generated folder only, takes those names out of the listing as kept rows.
  const children = (folder: string, within: string, keep = false) => {
    if (linked(folder, within)) return [];
    try {
      const entries: fs.Dirent[] = [];
      // Read under the same limit as a copy, so a folder of copies cannot make the audit read without end.
      if (!eachEntry(folder, (entry) => entries.push(entry) <= SOURCE_LIMITS.files)) {
        found.push({ id: `copies Packdeck does not list, since there are more than ${SOURCE_LIMITS.files}`, where: folder, unverified: true });
        return [];
      }
      entries.sort(byName);
      if (keep) {
        const named = entries.map((entry) => ({ entry, aside: asideOf(folder, entry.name) }));
        for (const { entry, aside } of named) {
          if (aside !== undefined) found.push({ id: SET_ASIDE[aside.suffix], where: path.join(folder, entry.name), kept: true, slug: aside.slug, ...(aside.unchecked ? { unchecked: true as const } : {}) });
        }
        entries.splice(0, entries.length, ...named.filter(({ aside }) => aside === undefined).map(({ entry }) => entry));
      }
      for (const entry of entries) if (!entry.isDirectory() && !entry.isFile()) found.push({ id: "a copy Packdeck does not follow, since it is a link", where: path.join(folder, entry.name), unverified: true });
      return entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(folder, entry.name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") found.push({ id: "copies Packdeck cannot list", where: folder, unverified: true });
      return [];
    }
  };
  const there = (folder: string, within: string) => {
    if (linked(folder, within)) return false;
    try {
      fs.lstatSync(folder);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") found.push({ id: "copies Packdeck cannot list", where: folder, unverified: true });
      return false;
    }
  };
  const generated = path.join(home, "generated", "marketplace", "plugins");
  const profiles = written ?? loadProfiles(home);
  const state = loadState(home);
  // Every Codex and Antigravity home a plugin went to, since the library may be opened with other homes later. The
  // earlier ones are the places they were when written to, taken as they are rather than looked up again.
  const known = (now: string, before: string[] = []) => {
    const kept = new Map<string, string>([[placeKey(now), placeKey(now)]]);
    for (const item of before) {
      if (kept.has(item)) continue;
      // A saved home now reached through a link that was not on its way then is another place: what is there is named,
      // not read as that home's copies.
      if (resolvedPlace(item) !== item) {
        found.push({ id: "copies Packdeck cannot check, since a folder on the way to this agent home Packdeck wrote to is now a link or cannot be read", where: item, unverified: true });
        continue;
      }
      kept.set(item, item);
    }
    return [...kept.values()];
  };
  const codexHomes = known(homes.codex, state.agentHomes?.codex);
  const geminiHomes = known(homes.gemini, state.agentHomes?.gemini);
  const caches = codexHomes.map((codexHome) => ({ codexHome, cache: path.join(codexHome, "plugins", "cache", "packdeck") }));
  // Only the plain folders the checked listing of the generated plugins gave are read there under a name of the aside or
  // staging form; another place may hold that name, as an agent's cache does, without the generated folder being looked at.
  const listedGenerated = new Set(children(generated, home, true).map((folder) => path.basename(folder)));
  const slugs = new Set([
    ...listedGenerated,
    ...profiles.map((profile) => pluginSlug(profile.name)),
    ...Object.keys(state.antigravityCopies ?? {}).map((copy) => path.basename(copy)),
    ...caches.flatMap(({ codexHome, cache }) => children(cache, codexHome).map((folder) => path.basename(folder))),
  ]);
  const packs = loadPacks(home);
  const eligible = new Set<string>();
  for (const pack of packs) {
    for (const parts of packParts(packFilesRoot(home, pack.id), pack, inventory)) {
      for (const part of [...parts.hooks, ...parts.servers]) if (approvedNow(approvals, part)) eligible.add(`${part.id}\0${part.hash}`);
    }
  }
  for (const slug of [...slugs].sort()) {
    const profile = profiles.find((item) => pluginSlug(item.name) === slug);
    // When what Packdeck writes cannot be worked out, a copy may hold nothing at all, so everything in it is named.
    const files = new Map<string, Buffer>();
    try {
      if (profile) writeProfilePlugin(home, profile, packs, approvals, inventory, files);
    } catch (error) {
      files.clear();
      found.push({ id: `what Packdeck writes for ${profile!.name}, which it cannot work out (${error instanceof Error ? error.message : String(error)})`, where: path.join(generated, slug), unverified: true });
    }
    const expected = readPayload(filesSource(files));
    const folders: { folder: string; moved: boolean }[] = [];
    if ((reserved(slug.toLowerCase()) === undefined || listedGenerated.has(slug)) && there(path.join(generated, slug), home)) folders.push({ folder: path.join(generated, slug), moved: false });
    for (const { codexHome, cache } of caches) for (const folder of children(path.join(cache, slug), codexHome)) folders.push({ folder, moved: false });
    // Antigravity's install turns commands into skills, so its copy's front matter is matched by text alone.
    for (const geminiHome of geminiHomes) if (there(path.join(geminiHome, "plugins", slug), geminiHome)) folders.push({ folder: path.join(geminiHome, "plugins", slug), moved: true });
    for (const { folder, moved } of folders) {
      // What the copy holds is checked whatever its list says, since an agent runs the files, not the list.
      const source = folderSource(folder);
      const copy = readPayload(source);
      const unreadable = new Set(copy.unreadable.map((item) => `${item.what}\0${item.file}`));
      for (const { what, file } of unexpectedPayload(copy, expected, moved)) found.push({ id: what, where: path.join(folder, file), copy: folder, ...(unreadable.has(`${what}\0${file}`) ? { unverified: true as const } : {}) });
      const record = source.read(PARTS_RECORD);
      if (record === null) continue;
      let parts: unknown;
      try {
        parts = record === "unreadable" ? null : (JSON.parse(record.toString("utf8")) as { parts?: unknown }).parts;
      } catch {
        parts = null;
      }
      if (!Array.isArray(parts) || !parts.every((part) => part && typeof part.id === "string" && typeof part.hash === "string")) {
        found.push({ id: "unreadable list of hooks and tool servers", where: folder, copy: folder, unverified: true });
        continue;
      }
      for (const part of parts as { id: string; hash: string }[]) if (!eligible.has(`${part.id}\0${part.hash}`)) found.push({ id: part.id, where: folder, copy: folder });
    }
  }
  return found;
}

// What the writer put in a staged plugin: each file's digest and length, and every folder those files and the skills folder
// sit in, so a folder the writer did not make is as unexpected as a file it did not write.
type Staged = { files: Map<string, { sum: string; len: number }>; dirs: Set<string> };

const OPEN_PLAIN = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

// The plain file at a place, opened and found to hold exactly what the writer wrote there, still open with its identity
// as the open handle gives it; "absent" when nothing is at the name, and null for anything else there: a link, or a file of
// other length or bytes. check runs before the file is opened and again before its bytes are read. The caller closes it.
function openIfHolds(place: string, wrote: { sum: string; len: number }, check: (place: string) => unknown): { fd: number; dev: bigint; ino: bigint } | "absent" | null {
  check(place);
  let fd: number;
  try {
    fd = fs.openSync(place, OPEN_PLAIN);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : null;
  }
  let holds = false;
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (stat.isFile() && wrote.len >= 0 && stat.size === BigInt(wrote.len)) {
      check(place);
      const each = createHash("sha256");
      const chunk = Buffer.alloc(1 << 16);
      let got = 0;
      for (let n = fs.readSync(fd, chunk, 0, chunk.length, got); n > 0 && got <= wrote.len; n = fs.readSync(fd, chunk, 0, chunk.length, got)) {
        each.update(chunk.subarray(0, n));
        got += n;
      }
      holds = got === wrote.len && each.digest("hex") === wrote.sum;
    }
    if (holds) return { fd, dev: stat.dev, ino: stat.ino };
    return null;
  } finally {
    if (!holds) fs.closeSync(fd);
  }
}

// Packdeck's record of what it published under a generated plugin's name: every file with its length and digest, and every
// folder, empty ones included. It is kept apart from the plugins, in Packdeck's home, so that a folder at a plugin's name is
// taken as the plugin Packdeck published only when it agrees with this record, never on its own word.
const publishedRecord = (home: string, slug: string) => path.join(home, "generated", "published", `${slug}.json`);
const RECORD_LIMIT = 16 << 20;

function savePublished(home: string, slug: string, staged: Staged): void {
  const place = publishedRecord(home, slug);
  fs.mkdirSync(path.dirname(place), { recursive: true });
  const text = JSON.stringify({ files: [...staged.files].sort(([one], [other]) => (one < other ? -1 : one > other ? 1 : 0)), dirs: [...staged.dirs].sort() }) + "\n";
  // Written whole under another name first, so a record is never read half written.
  const next = `${place}.${process.pid}.next`;
  fs.writeFileSync(next, text);
  fs.renameSync(next, place);
}

// null when there is no record, or it cannot be read as one, so nothing is taken as published.
function loadPublished(home: string, slug: string): Staged | null {
  let text: string;
  try {
    const fd = fs.openSync(publishedRecord(home, slug), OPEN_PLAIN);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > RECORD_LIMIT) return null;
      text = fs.readFileSync(fd, "utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  try {
    const record = JSON.parse(text) as { files?: unknown; dirs?: unknown };
    if (!Array.isArray(record.files) || !Array.isArray(record.dirs)) return null;
    const files = new Map<string, { sum: string; len: number }>();
    for (const entry of record.files as unknown[]) {
      if (!Array.isArray(entry) || typeof entry[0] !== "string") return null;
      const { sum, len } = (entry[1] ?? {}) as { sum?: unknown; len?: unknown };
      if (typeof sum !== "string" || typeof len !== "number" || !Number.isSafeInteger(len) || len < 0) return null;
      files.set(entry[0], { sum, len });
    }
    if (!(record.dirs as unknown[]).every((dir) => typeof dir === "string")) return null;
    return { files, dirs: new Set(record.dirs as string[]) };
  } catch {
    return null;
  }
}

function recordStaged(staged: Staged, relative: string, entry: { sum: string; len: number }): void {
  staged.files.set(relative, entry);
  for (let slash = relative.lastIndexOf("/"); slash > 0; slash = relative.lastIndexOf("/", slash - 1)) staged.dirs.add(relative.slice(0, slash));
}

// The version of a staged plugin: every file by its relative name and bytes, listed and read under the route check. A link,
// an entry that is neither plain file nor folder, a listing that fails or a read that does not find the very file listed
// is refused, never skipped, so the version cannot name a plugin that holds something it did not hash.
// Given what the writer wrote, the walk streams each folder's entries and refuses a file or folder the writer did not make,
// a missing file, and one whose length or digest differs, stopping once the entries seen pass what the writer made; each
// file is read in fixed-size chunks and no more than the writer wrote of it, so the work and the memory are bounded by that.
// version false only verifies, and hashes nothing.
function contentHash(directory: string, check?: (place: string) => unknown, staged?: Staged, version = true): string {
  const hash = createHash("sha256");
  const files: { name: string; identity: string }[] = [];
  const limit = staged ? staged.files.size + staged.dirs.size : Infinity;
  let seen = 0;
  let folders = 0;
  const list = (folder: string, relative: string) => {
    check?.(folder);
    const stream = fs.opendirSync(folder);
    try {
      for (let entry = stream.readSync(); entry !== null; entry = stream.readSync()) {
        if (!staged && (entry.name === ".git" || entry.name === "node_modules")) continue;
        const place = path.join(folder, entry.name);
        if (++seen > limit) throw new PackdeckError(`${folder} holds more than Packdeck wrote there, so the plugin's version was not read`);
        check?.(place);
        const stat = fs.lstatSync(place, { bigint: true });
        const name = relative === "" ? entry.name : `${relative}/${entry.name}`;
        if (stat.isDirectory()) {
          if (staged && !staged.dirs.has(name)) throw new PackdeckError(`${place} is not a folder Packdeck made there, so the plugin's version was not read`);
          folders += 1;
          list(place, name);
        } else if (stat.isFile()) {
          if (staged && !staged.files.has(name)) throw new PackdeckError(`${place} is not a file Packdeck wrote there, so the plugin's version was not read`);
          files.push({ name, identity: `${stat.dev}:${stat.ino}` });
        } else throw new PackdeckError(`${place} is a link or not a plain file, so the plugin's version was not read`);
      }
    } finally {
      stream.closeSync();
    }
  };
  list(directory, "");
  if (staged && folders !== staged.dirs.size) throw new PackdeckError(`${directory} lacks a folder Packdeck made there, so the plugin's version was not read`);
  if (staged && files.length !== staged.files.size) throw new PackdeckError(`${directory} lacks a file Packdeck wrote there, so the plugin's version was not read`);
  const chunk = Buffer.alloc(1 << 16);
  for (const { name, identity } of files.sort((one, other) => (one.name < other.name ? -1 : one.name > other.name ? 1 : 0))) {
    const place = path.join(directory, ...name.split("/"));
    check?.(place);
    // The identity is the one seen when the file was listed, so a different plain file put in its place is refused.
    const same = (stat: fs.BigIntStats) => stat.isFile() && `${stat.dev}:${stat.ino}` === identity;
    // Nonblocking and no-follow where supported, so a pipe or link put in the file's place is refused at the open.
    const fd = fs.openSync(place, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!same(opened)) throw new PackdeckError(`${place} is not the file that was listed, so the plugin's version was not read`);
      const wrote = staged?.files.get(name);
      if (wrote && opened.size !== BigInt(wrote.len)) throw new PackdeckError(`${place} is not the length Packdeck wrote, so the plugin's version was not read`);
      check?.(place);
      const counted = version && !/(?:^|\/)(?:\.git|node_modules)\//.test(name);
      if (wrote) {
        // The length is the writer's, already matched to the opened file, so the version's header can come before the bytes.
        if (counted) hash.update(`${name}\0${wrote.len}\0`);
        const each = createHash("sha256");
        let got = 0;
        for (let n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, wrote.len + 1 - got), got); n > 0; n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, wrote.len + 1 - got), got)) {
          each.update(chunk.subarray(0, n));
          if (counted) hash.update(chunk.subarray(0, n));
          got += n;
          if (got > wrote.len) break;
        }
        if (got !== wrote.len || each.digest("hex") !== wrote.sum) throw new PackdeckError(`${place} differs from what Packdeck wrote, so the plugin's version was not read`);
      } else {
        const bytes = fs.readFileSync(fd);
        if (counted) hash.update(`${name}\0${bytes.length}\0`).update(bytes);
      }
      check?.(place);
      if (!same(fs.lstatSync(place, { bigint: true }))) throw new PackdeckError(`${place} changed while it was read, so the plugin's version was not read`);
    } finally {
      fs.closeSync(fd);
    }
  }
  return hash.digest("hex");
}

function releasePlugins(
  home: string,
  options: ApplyOptions,
  state: StateFile,
  previousProfiles: Profile[],
  profiles: Profile[],
  takeovers: StateFile["takeovers"],
  previousSingleSkillSwitch: boolean,
  singleSkillSwitch: boolean,
  mayChange: (slug: string) => boolean,
): { command: string; id: string; enabled: boolean }[] {
  const commands: { command: string; id: string; enabled: boolean }[] = [];
  for (const taken of takeovers) {
    const before = desiredPlugins(taken.agent, previousProfiles, takeovers, previousSingleSkillSwitch);
    const after = desiredPlugins(taken.agent, profiles, takeovers, singleSkillSwitch);
    if (!before.has(taken.pluginId) || after.has(taken.pluginId)) continue;
    const file = taken.agent === "claude" ? path.join(options.homes.claude, "settings.json")
      : taken.agent === "codex" ? path.join(options.homes.codex, "config.toml")
      : taken.agent === "antigravity" ? path.join(options.homes.gemini, "config.json") : null;
    if (!file) continue;
    const id = taken.agent === "antigravity" ? taken.pluginId.split("@")[0] : taken.pluginId;
    if (taken.agent === "antigravity" && !mayChange(id)) continue;
    const pointer = taken.agent === "claude" ? `json:enabledPlugins/${id}`
      : taken.agent === "codex" ? `toml-key:[plugins."${id}"]/enabled` : `json:plugins/${id}`;
    const book = state.files[bookKey(file)];
    const entry = book?.entries.find((item) => item.pointer === pointer);
    if (!entry) continue;
    let restored = false;
    editOwned(home, state, file, options, (text, place) => {
      // The entry undone is the one recorded for the file about to be written.
      if (place !== book.path) return text;
      if (pointer.startsWith("json:") && entry.wrote !== undefined) {
        const parts = pointer.slice(5).split("/");
        const key = parts.pop()!;
        if (jsonBefore(text, parts, key) !== entry.wrote) return text;
      }
      restored = true;
      return undoEntry(text, entry.pointer, entry.before, entry.wrote);
    }, taken.agent === "antigravity" ? (place) => confirmAntigravity(path.dirname(place), state, [id]) : undefined);
    if (!restored) continue;
    book.entries = book.entries.filter((item) => item !== entry);
    if (taken.agent === "codex") {
      const table = book.entries.find((item) => item.pointer === `toml-present:[plugins."${id}"]`);
      if (table && table.before === "absent") {
        editOwned(home, state, file, options, (text, place) => (place === book.path ? undoEntry(text, table.pointer, table.before) : text));
        book.entries = book.entries.filter((item) => item !== table);
      }
    }
    if (taken.agent !== "codex" && entry.before !== "absent") {
      const value = JSON.parse(entry.before) as boolean | { enabled?: boolean };
      const enabled = typeof value === "boolean" ? value : value.enabled;
      if (typeof enabled === "boolean") commands.push({ command: taken.agent === "claude" ? "claude" : "agy", id, enabled });
    }
  }
  return commands;
}

function writeAgentSettings(
  home: string,
  options: ApplyOptions,
  state: StateFile,
  profiles: Profile[],
  packs: PackRecord[],
  marketplace: string,
  takeovers: StateFile["takeovers"],
  switches: SkillSwitch[],
  singleSkillSwitch: boolean,
  mayChange: (slug: string) => boolean,
): string {
  const claudeSettings = path.join(options.homes.claude, "settings.json");
  const codex = path.join(options.homes.codex, "config.toml");
  const gemini = path.join(options.homes.gemini, "config.json");
  const geminiSkills = path.join(options.homes.gemini, "skills.json");
  const routed = routeSwitches(switches, packs);

  editOwned(home, state, claudeSettings, options, (text, place) => {
    let next = text;
    next = rememberJsonKey(state, place, next, ["extraKnownMarketplaces"], "packdeck", {
      source: { source: "directory", path: marketplace },
    });
    for (const [id, enabled] of desiredPlugins("claude", profiles, takeovers, singleSkillSwitch)) {
      next = rememberJsonKey(state, place, next, ["enabledPlugins"], id, enabled);
    }
    for (const name of routed.claude.off) next = rememberJsonKey(state, place, next, ["skillOverrides"], name, "off");
    for (const name of routed.claude.on) next = restoreClaudeOverride(state, place, next, name);
    return next;
  });

  const codexPlace = editOwned(home, state, codex, options, (text, place) => {
    let next = rememberTomlTable(state, place, text, CODEX_MARKETPLACE, codexMarketplace(marketplace));
    for (const [id, enabled] of desiredPlugins("codex", profiles, takeovers, singleSkillSwitch)) {
      next = rememberTomlTable(state, place, next, `[plugins."${id}"]`, { enabled: enabled ? "true" : "false" });
    }
    for (const { skillMd, enabled } of routed.codex) {
      if (!enabled) {
        next = rememberSkillsConfig(state, place, next, skillMd, false);
      } else {
        next = restoreCodexSkillConfig(state, place, next, skillMd);
      }
    }
    return next;
  }, (place) => assertCodexCopiesOwned(options, state, place, profiles));

  const changed: string[] = [];
  editOwned(home, state, gemini, options, (text, place) => {
    let next = text.trim() === "" ? "{}\n" : text;
    for (const [id, enabled] of desiredPlugins("antigravity", profiles, takeovers, singleSkillSwitch)) {
      const slug = id.split("@")[0];
      if (!mayChange(slug)) continue;
      changed.push(slug);
      next = rememberJsonKey(state, place, next, ["plugins"], slug, { enabled });
    }
    return next;
  }, (place) => confirmAntigravity(path.dirname(place), state, changed));

  if (routed.antigravity.off.length > 0 || routed.antigravity.on.length > 0) {
    editOwned(home, state, geminiSkills, options, (text, place) => {
      let next = text.trim() === "" ? "{}\n" : text;
      if (text.trim() === "") markCreated(state, place);
      next = rememberJsonArray(state, place, next, [], "exclude", routed.antigravity.off, routed.antigravity.on);
      for (const folder of routed.antigravity.on) {
        const book = state.files[place];
        if (book) {
          book.entries = book.entries.filter((entry) => !(entry.pointer === `jarray:exclude/${folder}` && entry.before === "absent"));
        }
      }
      if (routed.antigravity.off.length === 0 && jsonArray(next, [], "exclude").length === 0) {
        const book = state.files[place];
        const excludeEntry = book?.entries.find((entry) => entry.pointer === "json:exclude");
        if (excludeEntry?.before === "absent") {
          next = setJsonKey(next, [], "exclude", undefined);
          book!.entries = book!.entries.filter((entry) => entry !== excludeEntry);
        }
      }
      return next;
    });
  }
  return codexPlace;
}

// The pack a profile holds whole when that is all it holds, however many times it is listed.
function onlyWholePack(profile: Profile): string | null {
  const members = new Set(profile.members.map((member) => `${member.packId}\0${member.skillName ?? ""}`));
  const [first] = profile.members;
  return members.size === 1 && first.skillName === undefined ? first.packId : null;
}

function desiredPlugins(
  agent: AgentId,
  profiles: Profile[],
  takeovers: StateFile["takeovers"],
  singleSkillSwitch: boolean,
): Map<string, boolean> {
  const desired = new Map<string, boolean>();
  const qualified = (slug: string) => (agent === "antigravity" ? slug : `${slug}@packdeck`);
  const wholeOn = new Set(profiles.filter((profile) => profile.on).map(onlyWholePack).filter((packId) => packId !== null));
  for (const profile of profiles) {
    const generated = qualified(pluginSlug(profile.name));
    const whole = onlyWholePack(profile);
    const takeover = whole !== null ? takeovers.find((item) => item.agent === agent && item.packId === whole) : undefined;
    desired.set(generated, profile.on && !takeover);
  }
  // single-skill-switch chooses this. Off, the default, switches an installed plugin only for a whole-pack member. On, any skill from that pack does, and the plugin stays off unless a whole-pack profile is on.
  const switchedPackIds = new Set(
    profiles.flatMap((profile) =>
      profile.members
        .filter((member) => singleSkillSwitch || member.skillName === undefined)
        .map((member) => member.packId),
    ),
  );
  for (const taken of takeovers) {
    if (taken.agent !== agent || !switchedPackIds.has(taken.packId)) continue;
    desired.set(taken.pluginId, wholeOn.has(taken.packId));
  }
  return desired;
}

export function discoverTakeovers(homes: Homes, packs: PackRecord[]): StateFile["takeovers"] {
  const found: StateFile["takeovers"] = [];
  const add = (agent: AgentId, pluginId: string) => {
    const name = pluginId.split("@")[0];
    const matches = packs.filter((item) => !item.id.startsWith("installed:") && pluginMatches(item, pluginId));
    // A pack whose id is the plugin name wins over a repository that merely contains that plugin.
    const pack = matches.find((item) => item.id === name || item.id.endsWith(`/${name}`)) ?? matches[0];
    if (!pack || found.some((item) => item.agent === agent && item.pluginId === pluginId)) return;
    found.push({ agent, pluginId, packId: pack.id });
  };
  const settings = readIf(path.join(homes.claude, "settings.json"));
  if (settings.trim()) {
    const parsed = JSON.parse(settings) as { enabledPlugins?: Record<string, boolean> };
    for (const id of Object.keys(parsed.enabledPlugins ?? {})) add("claude", id);
  }
  const installed = readIf(path.join(homes.claude, "plugins", "installed_plugins.json"));
  if (installed.trim()) {
    const parsed = JSON.parse(installed) as { plugins?: Record<string, unknown> };
    for (const id of Object.keys(parsed.plugins ?? {})) add("claude", id);
  }
  for (const header of tomlTableHeaders(readIf(path.join(homes.codex, "config.toml")))) {
    const match = /^\[plugins\."([^"]+)"\]$/.exec(header);
    if (match) add("codex", match[1]);
  }
  const gemini = readIf(path.join(homes.gemini, "config.json"));
  if (gemini.trim()) {
    const parsed = JSON.parse(gemini) as { plugins?: Record<string, unknown> };
    for (const id of Object.keys(parsed.plugins ?? {})) add("antigravity", id);
  }
  return found;
}

function pluginMatches(pack: PackRecord, pluginId: string): boolean {
  const name = pluginId.split("@")[0];
  return pack.installedPluginNames.includes(name) || pack.id === name || pack.id.endsWith(`/${name}`);
}

function editOwned(
  home: string,
  state: StateFile,
  file: string,
  options: ApplyOptions,
  mutate: (text: string, place: string) => string,
  confirm?: (place: string) => void,
): string {
  // mutate and confirm are given the place read here, so the journal it records to and the Antigravity copies it
  // checks belong to the file written, not to the home's spelling.
  const place = settingsPlace(file, options.allowRoots);
  fs.mkdirSync(path.dirname(place), { recursive: true });
  const existed = fs.existsSync(place);
  const first = existed ? fs.readFileSync(place, "utf8") : "";
  let next: string;
  try {
    next = mutate(first, place);
  } catch (error) {
    if (error instanceof PackdeckError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new PackdeckError(`${path.basename(file)} was not written: ${message}`);
  }
  // Restore removes a file Packdeck created once nothing but Packdeck's entries was in it, so a file that was not
  // there before is marked created rather than backed up.
  if (existed) backupFirst(home, state, place, first, options);
  else markCreated(state, place);
  commitWrite(file, place, next, options, existed ? first : null, confirm && (() => confirm(place)));
  saveState(home, state);
  return place;
}

// A settings file's journal is kept under the place the file system gives it when Packdeck writes it, so a switch
// through another spelling of its home, such as another letter case or a link, adds to the one journal holding what
// the file was before Packdeck. Saved places are never looked up again: a link later pointed elsewhere neither sends
// restore to another file nor lends one file's record to another.
const bookKey = (file: string): string => copyKey(file);

// Where a settings write lands: the file's folder as the file system resolves it, and its own name. It must be inside
// one of Packdeck's homes as they resolve, and the file there must not itself be a link, so the place checked is the
// place written, whatever spelling led to it.
function settingsPlace(file: string, roots: string[]): string {
  const folder = resolvedPlace(path.dirname(file));
  if (folder === null) throw new PackdeckError(`${file} cannot be reached, since a folder on the way to it is a link that leads nowhere or cannot be read`);
  const place = path.join(folder, path.basename(file));
  if (!insideRoot(place, roots.map(placeKey))) throw new PackdeckError(`refusing to write outside Packdeck's homes: ${file}`);
  let link = false;
  try {
    link = fs.lstatSync(place).isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (link) throw new PackdeckError(`${place} is a link, and Packdeck writes no agent settings through a link`);
  return place;
}

function placeIf(file: string, roots: string[]): string | null {
  try {
    return settingsPlace(file, roots);
  } catch {
    return null;
  }
}

// Checked again just before each write, removal and undo, after the work since the place was first found.
function samePlace(file: string, place: string, options: ApplyOptions): void {
  if (placeIf(file, options.allowRoots) !== place) throw new PackdeckError(`${path.basename(place)} is no longer at ${path.dirname(place)}; nothing was written there`);
}

function backupFirst(home: string, state: StateFile, given: string, original: string, options: ApplyOptions): void {
  const file = bookKey(given);
  const journal = state.files[file] ?? { path: file, backup: null, created: false, entries: [] };
  if (!journal.backup) {
    const backup = path.join(home, "backups", `${path.basename(file)}.${createHash("sha256").update(file).digest("hex")}`);
    if (!insideRoot(backup, options.allowRoots)) throw new PackdeckError(`refusing to write outside Packdeck's homes: ${backup}`);
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    if (!fs.existsSync(backup)) fs.writeFileSync(backup, original);
    journal.backup = backup;
  }
  state.files[file] = journal;
}

// Every settings write goes through here, to place, the settings place read was taken from. confirm checks again what
// the write depends on, after all the work before it; then file must still land at place and is read once more just
// before it is written, so an edit made since read was taken, by a person or another program, even during that check,
// stops the write rather than being lost, and so does a link that now leads elsewhere.
function commitWrite(file: string, place: string, text: string, options: ApplyOptions, read: string | null, confirm?: () => void): void {
  options.beforeWrite?.(file);
  samePlace(file, place, options);
  confirm?.();
  samePlace(file, place, options);
  fs.mkdirSync(path.dirname(place), { recursive: true });
  const before = fs.existsSync(place) ? fs.readFileSync(place, "utf8") : null;
  if (before !== read) throw new PackdeckError(`${path.basename(file)} changed while Packdeck was reading it; ${path.basename(file)} was not written`);
  if (before !== text) {
    fs.writeFileSync(place, text);
    options[writes]?.push({ file: place, before, after: text, confirm });
  }
}

function markCreated(state: StateFile, given: string): void {
  const file = bookKey(given);
  const journal = state.files[file] ?? { path: file, backup: null, created: true, entries: [] };
  journal.created = true;
  state.files[file] = journal;
}

function journal(state: StateFile, given: string): StateFile["files"][string] {
  const file = bookKey(given);
  const current = state.files[file] ?? { path: file, backup: null, created: false, entries: [] };
  state.files[file] = current;
  return current;
}

function remember(state: StateFile, file: string, pointer: string, before: string, wrote?: string): string {
  const book = journal(state, file);
  const existing = book.entries.find((entry) => entry.pointer === pointer);
  if (!existing) {
    book.entries.push({ pointer, before, wrote });
    return before;
  }
  // The first value is the one from before Packdeck. Later switches only replace what Packdeck last wrote.
  if (wrote !== undefined) existing.wrote = wrote;
  return existing.before;
}

function rememberJsonKey(
  state: StateFile,
  file: string,
  text: string,
  keyPath: string[],
  key: string,
  value: unknown,
): string {
  let next = text.trim() === "" ? "{}\n" : text;
  const built: string[] = [];
  for (const segment of keyPath) {
    if (jsonBefore(next, built, segment) === "absent") {
      remember(state, file, `json:${[...built, segment].join("/")}`, "absent", "{}");
      next = setJsonKey(next, built, segment, {});
    }
    built.push(segment);
  }
  const before = jsonBefore(next, keyPath, key);
  remember(state, file, `json:${[...keyPath, key].join("/")}`, before, value === undefined ? undefined : JSON.stringify(value));
  return setJsonKey(next, keyPath, key, value);
}

function rememberJsonArray(
  state: StateFile,
  file: string,
  text: string,
  keyPath: string[],
  key: string,
  add: string[],
  remove: string[],
): string {
  let next = text.trim() === "" ? "{}\n" : text;
  const built: string[] = [];
  for (const segment of keyPath) {
    if (jsonBefore(next, built, segment) === "absent") {
      remember(state, file, `json:${[...built, segment].join("/")}`, "absent", "{}");
      next = setJsonKey(next, built, segment, {});
    }
    built.push(segment);
  }
  if (jsonBefore(next, keyPath, key) === "absent") {
    remember(state, file, `json:${[...keyPath, key].join("/")}`, "absent", "[]");
    next = setJsonKey(next, keyPath, key, []);
  }
  const current = jsonArray(next, keyPath, key);
  for (const item of [...add, ...remove]) {
    remember(state, file, `jarray:${[...keyPath, key].join("/")}/${item}`, current.includes(item) ? "present" : "absent");
  }
  return editJsonStringArray(next, keyPath, key, add, remove);
}

function rememberTomlTable(
  state: StateFile,
  file: string,
  text: string,
  header: string,
  assignments: Record<string, string>,
): string {
  const present = tableExists(text, header);
  remember(state, file, `toml-present:${header}`, present ? "present" : "absent");
  for (const key of Object.keys(assignments)) {
    remember(state, file, `toml-key:${header}/${key}`, present ? assignmentValue(text, header, key) : "absent");
  }
  return upsertTable(text, header, assignments);
}

function rememberSkillsConfig(state: StateFile, file: string, text: string, skillPath: string, enabled: boolean): string {
  remember(state, file, `skill:${skillPath}`, skillsConfigValue(text, skillPath));
  return upsertSkillsConfig(text, skillPath, enabled);
}

function undoEntry(text: string, pointer: string, before: string, wrote?: string): string {
  if (pointer.startsWith("toml-present:")) {
    const header = pointer.slice("toml-present:".length);
    if (before === "absent" && tableIsEmpty(text, header)) return upsertTable(text, header, null);
    return text;
  }
  if (pointer.startsWith("toml-key:")) {
    const body = pointer.slice("toml-key:".length);
    const slash = body.lastIndexOf("/");
    const header = body.slice(0, slash);
    const key = body.slice(slash + 1);
    if (before === "absent") return removeAssignment(text, header, key);
    return upsertTable(text, header, { [key]: before });
  }
  if (pointer.startsWith("toml:")) {
    const header = pointer.slice("toml:".length);
    if (before === "absent") return upsertTable(text, header, null);
    return upsertTable(text, header, { enabled: before });
  }
  if (pointer.startsWith("skill:")) {
    const skillPath = pointer.slice("skill:".length);
    if (before === "absent") return upsertSkillsConfig(text, skillPath, null);
    return upsertSkillsConfig(text, skillPath, before === "true");
  }
  if (pointer.startsWith("jarray:")) {
    const body = pointer.slice("jarray:".length);
    const slash = body.lastIndexOf("/");
    const parts = body.slice(0, slash).split("/");
    const item = body.slice(slash + 1);
    const key = parts.pop() as string;
    if (before === "absent") return editJsonStringArray(text, parts, key, [], [item]);
    return editJsonStringArray(text, parts, key, [item], []);
  }
  if (pointer.startsWith("json:")) {
    const parts = pointer.slice("json:".length).split("/").filter(Boolean);
    const key = parts.pop() as string;
    if (before === "absent") return undoAbsentJson(text, parts, key, wrote);
    return setJsonKey(text, parts, key, JSON.parse(before) as unknown);
  }
  return text;
}

function jsonBefore(text: string, keyPath: string[], key: string): string {
  if (text.trim() === "") return "absent";
  try {
    let cursor: unknown = JSON.parse(text);
    for (const segment of keyPath) {
      if (!cursor || typeof cursor !== "object" || !(segment in (cursor as object))) return "absent";
      cursor = (cursor as Record<string, unknown>)[segment];
    }
    if (!cursor || typeof cursor !== "object" || !(key in (cursor as object))) return "absent";
    return JSON.stringify((cursor as Record<string, unknown>)[key]);
  } catch {
    return "absent";
  }
}

function jsonArray(text: string, keyPath: string[], key: string): string[] {
  const raw = jsonBefore(text, keyPath, key);
  if (raw === "absent") return [];
  const value = JSON.parse(raw) as unknown;
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

// A copy Packdeck cannot check is never absent: it counts as there, and as not Packdeck's.
function hasCodexVersion(home: string, slug: string): boolean {
  return codexVersions(home, slug) !== "";
}

// A Codex plugin from Packdeck's marketplace that restore leaves in Codex's cache, because it is not Packdeck's, stays
// installed only with its own settings table and the marketplace it came from, so restore keeps both as they are now.
// deferred names the installs restore left on record because their copy could not be checked: their settings are kept
// by that one decision, never by looking at the copy again.
function keptCodexTables(codex: string, book: FileJournal, deferred: string[]): string[] {
  const plugins = book.entries
    .map((entry) => /^toml-present:(\[plugins\."([^"@]+)@packdeck"\])$/.exec(entry.pointer))
    .filter((match): match is RegExpExecArray => Boolean(match) && (deferred.includes(`${match![2]}@packdeck`) || hasCodexVersion(codex, match![2])))
    .map((match) => match[1]);
  return plugins.length ? [...plugins, "[marketplaces.packdeck]"] : [];
}

// Names each version directory Codex keeps for a plugin with the identity of the directory itself, so a copy put back
// under the same name after the original was deleted does not read as the original. A file system that reports no
// inode or no birth time cannot tell a new directory from the original, so such a copy has no identity (null) and is
// never Packdeck's. The cache is read only on a route Packdeck can check, by the copy audit's rule: home, a Codex
// home's place, must still be that place, and nothing from it down to each version folder may be a link. Otherwise
// the copy is UNCHECKED, which is neither absent nor Packdeck's, and keeps an install on record for a later retry.
// Codex may leave the profile directory after removing its version directory, so a folder without one is absent; only
// a profile folder missing on a plain route is absent too. One that is there but cannot be listed, such as a file in
// its place, and a version entry that is not a plain folder when looked at itself, are unchecked.
const UNCHECKED = Symbol("unchecked");
function codexVersions(home: string, slug: string): string | null | typeof UNCHECKED {
  const cache = path.join(home, "plugins", "cache", "packdeck", slug);
  if (resolvedPlace(home) !== home) return UNCHECKED;
  if (missingPlainly(cache, home)) return "";
  if (reachedThroughLink(cache, home)) return UNCHECKED;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(cache, { withFileTypes: true });
  } catch {
    return UNCHECKED;
  }
  if (entries.some((entry) => !entry.isDirectory() && !entry.isFile())) return UNCHECKED;
  const versions: string[] = [];
  for (const entry of entries.filter((item) => item.isDirectory())) {
    let stat: fs.BigIntStats;
    try {
      stat = fs.lstatSync(path.join(cache, entry.name), { bigint: true });
    } catch {
      return UNCHECKED;
    }
    if (!stat.isDirectory()) return UNCHECKED;
    if (stat.ino === 0n || stat.birthtimeNs === 0n) return null;
    versions.push(`${entry.name}/${stat.dev}/${stat.ino}/${stat.birthtimeNs}`);
  }
  return versions.sort().join(",");
}

// An Antigravity copy as Packdeck's install left it: the folder's own identity and its content, or null when the
// volume gives no identity. A copy put back by hand with the same bytes is another folder, so it is not Packdeck's.
function antigravityCopy(copy: string): { identity: string; hash: string } | null {
  try {
    const stat = fs.lstatSync(copy, { bigint: true });
    if (!stat.isDirectory() || stat.ino === 0n || stat.birthtimeNs === 0n) return null;
    const hash = wholeCopyHash(copy);
    return hash === null ? null : { identity: `${stat.dev}/${stat.ino}/${stat.birthtimeNs}`, hash };
  } catch {
    return null;
  }
}

// Every folder and file in a copy, read as the copy audit reads it, or null when any of it is a link, is not a plain
// file or folder, cannot be read or goes past the audit's limits: such a copy cannot be shown to be unchanged.
function wholeCopyHash(copy: string): string | null {
  const source = folderSource(copy);
  const hash = createHash("sha256");
  const visit = (relative: string): boolean => {
    const entries = source.list(relative);
    if (!Array.isArray(entries)) return false;
    for (const entry of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const child = relative === "." ? entry.name : `${relative}/${entry.name}`;
      if (entry.folder) {
        hash.update(`${child}/\0`);
        if (!visit(child)) return false;
        continue;
      }
      const bytes = source.read(child);
      if (bytes === null || bytes === "unreadable") return false;
      hash.update(`${child}\0${bytes.length}\0`).update(bytes);
    }
    return true;
  };
  return visit(".") ? hash.digest("hex") : null;
}

// Records the Codex and Antigravity homes this switch writes to, so later audits look there too.
// The place target names, as the file system spells it, so two spellings of one folder, such as another letter case on
// a volume that ignores it or a path through a link, are one key. A place not made yet is named under the nearest
// folder that is there, resolved, so a link on the way to it is followed now rather than recorded and followed again
// later. null when something on the way is there but cannot be resolved, such as a link that leads nowhere.
function resolvedPlace(target: string): string | null {
  const rest: string[] = [];
  const missing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
  for (let current = path.resolve(target); ; current = path.dirname(current)) {
    try {
      return path.join(fs.realpathSync.native(current), ...rest);
    } catch (error) {
      if (!missing(error) || path.dirname(current) === current) return null;
      try {
        fs.lstatSync(current);
        return null;
      } catch (entryError) {
        if (!missing(entryError)) return null;
      }
      rest.unshift(path.basename(current));
    }
  }
}

const placeKey = (target: string): string => resolvedPlace(target) ?? path.resolve(target);

// A copy is keyed by its Antigravity home's place and its own name, so the key is the same however the home is spelled
// and whether or not the copy is there.
const copyKey = (copy: string) => path.join(placeKey(path.dirname(copy)), path.basename(copy));

// Each home is kept as the place it is once it is there, so a link later pointed elsewhere still leaves its copies
// audited; one not made yet is recorded by a later call, after the writes and commands that make it.
function rememberHomes(state: StateFile, homes: Homes): void {
  const add = (list: string[] = [], item: string) => (!fs.existsSync(item) || list.includes(placeKey(item)) ? list : [...list, placeKey(item)]);
  state.agentHomes = { codex: add(state.agentHomes?.codex, homes.codex), gemini: add(state.agentHomes?.gemini, homes.gemini) };
}

// Two spellings of one file, such as a relative and an absolute path, by the identity the file system gives it.
function sameFile(a: string, b: string): boolean {
  try {
    const first = fs.statSync(a, { bigint: true });
    const second = fs.statSync(b, { bigint: true });
    if (first.ino === 0n) return path.resolve(a) === path.resolve(b);
    return first.dev === second.dev && first.ino === second.ino;
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

// Antigravity's install replaces its copy whole, so Packdeck installs over a copy only while it is still the very
// folder Packdeck's own install left; anything else there, including a copy from before Packdeck kept that record, is
// left as it is and named.
// Every name a generated plugin can have is guarded, however a change to it is reached: a native plugin a profile takes
// over is switched as Packdeck always has, unless its name is one a generated plugin could have, since then it is in
// the same folder. A takeover matched by name never lifts the guard.
// Ownership is kept for each copy's own folder, so installing a profile in one Antigravity home leaves the record of
// its copy in another as it was.
// home is the Antigravity home's place, found once by the caller, so every check of one switch or restore is of the
// same copy. configured is the home as agy and the settings reach it; once it no longer leads to home, as when its link
// was pointed elsewhere or a folder above it became a link, the copy agy or a settings write would change is not the
// one checked, so nothing is changed.
function foreignAntigravityCopy(configured: string, home: string, state: StateFile, slug: string): string | null {
  // The copy is looked at from the home's place down, by the rule the audit reads copies by: a link on the way, even
  // one leading to a copy Packdeck installed, leaves it unchecked. The home itself is checked for every name, a native
  // plugin's too, so a takeover or release never switches a plugin in another home; only the ownership rule below is
  // for names a profile plugin can have.
  const copy = path.join(home, "plugins", slug);
  const homeFault = antigravityHomeFault(configured, home);
  if (homeFault !== null) return `Antigravity's copy at ${copy} could not be checked, since ${homeFault}, so Packdeck left it as it is; it may still run hooks or tool servers`;
  if (!isPluginSlug(slug)) return null;
  try {
    fs.lstatSync(copy);
  } catch (error) {
    // No copy, so nothing to leave alone, only when the plugins folder on the way was seen plainly.
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && missingPlainly(copy, path.join(home, "plugins"))) return null;
    return `Antigravity's copy at ${copy} could not be checked (${errorMessage(error)}), so Packdeck left it as it is; it may still run hooks or tool servers`;
  }
  if (reachedThroughLink(copy, home)) return `Antigravity's copy at ${copy} could not be checked, since a folder on the way to it is a link or could not be checked, so Packdeck left it as it is; it may still run hooks or tool servers`;
  const recorded = state.antigravityCopies?.[copyKey(copy)];
  if (recorded && typeof recorded === "object") {
    const now = antigravityCopy(copy);
    if (now === null) return `Antigravity's copy at ${copy} could not be read to confirm it is the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`;
    const { identity, hash } = recorded as { identity?: unknown; hash?: unknown };
    if (now.identity === identity && now.hash === hash) return null;
  }
  return `Antigravity's copy at ${copy} is not the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`;
}

// A copy's folders and files as one string, by identity, size and change time, without opening any file; null when it
// cannot be listed whole, holds a link or a file that is neither plain file nor folder, or is not there.
// A folder's identity by lstat, the same plain folder while it is equal.
function identityOfStat(entry: fs.BigIntStats): string | null {
  // No inode or birth time gives no identity to compare, as the ownership read holds too.
  return entry.isDirectory() && entry.ino !== 0n && entry.birthtimeNs !== 0n ? `${entry.dev}:${entry.ino}:${entry.birthtimeNs}` : null;
}

function rootIdentity(target: string): string | null {
  try {
    const entry = fs.lstatSync(target, { bigint: true });
    // No inode or birth time gives no identity to compare, as the ownership read holds too.
    return identityOfStat(entry);
  } catch {
    return null;
  }
}

// The identity of the folder a stamp begins with, in rootIdentity's form.
const rootOfStamp = (stamp: string | null): string | null => {
  const fields = stamp?.split("\n")[0].split("\0");
  return fields && fields.length > 4 ? `${fields[2]}:${fields[3]}:${fields[4]}` : null;
};

function copyStamp(copy: string): string | null {
  const lines: string[] = [];
  const stat = (target: string, name: string): boolean => {
    const entry = fs.lstatSync(target, { bigint: true });
    if (!entry.isFile() && !entry.isDirectory()) return false;
    lines.push(`${name}\0${entry.isDirectory() ? "d" : "f"}\0${entry.dev}\0${entry.ino}\0${entry.birthtimeNs}\0${entry.mtimeNs}\0${entry.ctimeNs}\0${entry.size}`);
    return lines.length <= SOURCE_LIMITS.files;
  };
  const walk = (folder: string, relative: string): boolean => {
    const names: { name: string; folder: boolean }[] = [];
    if (!eachEntry(folder, (entry) => names.push({ name: entry.name, folder: entry.isDirectory() }) <= SOURCE_LIMITS.files)) return false;
    for (const { name, folder: isFolder } of names.sort((one, other) => (one.name < other.name ? -1 : 1))) {
      const target = path.join(folder, name);
      const label = relative === "" ? name : `${relative}/${name}`;
      if (!stat(target, label) || (isFolder && !walk(target, label))) return false;
    }
    return true;
  };
  try {
    return stat(copy, ".") && walk(copy, "") ? lines.join("\n") : null;
  } catch {
    return null;
  }
}

// The copy of slug under place, the Antigravity home's place found as the step began, while geminiHome still leads
// there and nothing from place down to the copy is a link; null otherwise, and when the copy is not there.
function plainCopy(geminiHome: string, place: string, slug: string): string | null {
  const checked = checkedCopy(geminiHome, place, slug);
  return "copy" in checked ? checked.copy : null;
}

// The same look as plainCopy, keeping what it observed when the copy cannot be taken as plain: the home could not be
// resolved, it leads elsewhere, or a folder on the way is a link or could not be checked.
// absent says the same look saw the copy missing on a plain route.
function checkedCopy(geminiHome: string, place: string, slug: string): { copy: string } | { fault: string; absent: boolean } {
  const copy = path.join(place, "plugins", slug);
  const fault = antigravityHomeFault(geminiHome, place);
  if (fault !== null) return { fault, absent: false };
  return reachedThroughLink(copy, place) ? { fault: "a folder on the way to it is a link or could not be checked", absent: missingPlainly(copy, path.join(place, "plugins")) } : { copy };
}

// What was observed of the Antigravity home when it does not resolve to the place found as the step began.
function antigravityHomeFault(configured: string, place: string): string | null {
  const now = resolvedPlace(configured);
  if (now === null) return "the way to the Antigravity home could not be resolved";
  return now === place ? null : "the Antigravity home now leads elsewhere";
}

const missingAfterInstall = (copy: string) => `Antigravity's copy at ${copy} is not there after its install, so Packdeck records none as its own`;

const uncheckedAfterInstall = (copy: string, fault: string) => `Antigravity's copy at ${copy} could not be checked after its install, since ${fault}, so Packdeck does not count it as its own; it may still run hooks or tool servers`;

// Checks each copy whose setting is about to be written once more, after the work since it was first checked, so a
// copy replaced meanwhile keeps its setting as it is: nothing in the file is written. geminiHome is the settings
// file's own folder, already checked to be the place written.
function confirmAntigravity(geminiHome: string, state: StateFile, slugs: string[]): void {
  const refusal = slugs.map((slug) => foreignAntigravityCopy(geminiHome, geminiHome, state, slug)).find((item) => item !== null);
  if (refusal) throw new PackdeckError(`${refusal}; Antigravity's settings were not written`);
}

function ownsAntigravityCopy(recorded: unknown, copy: string): boolean {
  if (!recorded || typeof recorded !== "object") return false;
  const now = antigravityCopy(copy);
  const { identity, hash } = recorded as { identity?: unknown; hash?: unknown };
  return Boolean(now && now.identity === identity && now.hash === hash);
}

// A Codex plugin is Packdeck's only while Codex's cache holds the very copy it held when Codex reported Packdeck's own
// install succeeded. A copy removed and installed again by hand under the same name, or one Packdeck never saw, is
// not one Packdeck can verify it installed, and is left alone.
// With agent commands on, a switch changes nothing while the Codex home holds a copy of a profile's plugin this library
// cannot verify it installed. place is a Codex settings file's place: checked as a switch starts, and again at the
// place Codex's settings are about to be written, which is where Codex then runs, should the home lead elsewhere by then.
function assertCodexCopiesOwned(options: ApplyOptions, state: StateFile, place: string, profiles: Profile[]): void {
  if (!options.registerWithCli || !options.runner) return;
  const codex = path.dirname(place);
  for (const profile of profiles) {
    const slug = pluginSlug(profile.name);
    const id = `${slug}@packdeck`;
    if (foreignCodexCopy(state.files[place], codex, id)) {
      throw new PackdeckError(
        `Codex plugin ${id} is installed, but this Packdeck library cannot verify it installed that copy, so Packdeck switches nothing with agent commands on while it stays; ${codexChoices(codex, id)}`,
      );
    }
  }
}

// A copy is there and not the one Packdeck's install left, from one reading of the cache: a copy Packdeck cannot check
// is there and not Packdeck's.
function foreignCodexCopy(book: FileJournal | undefined, codex: string, id: string): boolean {
  const copy = codexVersions(codex, id.split("@")[0]);
  if (copy === "") return false;
  const recorded = book?.codexCopies?.[id];
  return !(book?.codexInstalls?.includes(id) && recorded && copy === recorded);
}

const CODEX_MARKETPLACE = "[marketplaces.packdeck]";
const codexMarketplace = (marketplace: string) => ({
  source_type: '"local"',
  source: JSON.stringify(path.resolve(marketplace).replaceAll("\\", "/")),
});

// Codex installs a plugin from the marketplace its settings name, so add is sent only while Packdeck's marketplace table
// is exactly as the switch wrote it: one table, only its two assignments, no tables under it. Other settings may change.
function marketplaceAsWritten(text: string, marketplace: string): boolean {
  const headers = [...tomlTableHeaders(text)];
  if (headers.filter((header) => header === CODEX_MARKETPLACE).length !== 1) return false;
  if (headers.some((header) => header.startsWith("[marketplaces.packdeck.") || header.startsWith("[[marketplaces.packdeck"))) return false;
  let rest = text;
  for (const [key, value] of Object.entries(codexMarketplace(marketplace))) {
    if (assignmentValue(rest, CODEX_MARKETPLACE, key) !== value) return false;
    rest = removeAssignment(rest, CODEX_MARKETPLACE, key);
  }
  return tableIsEmpty(rest, CODEX_MARKETPLACE);
}

// Codex's settings as one reading found them: the text, and the file and version it was read from, so a later look at
// the place can tell that file still there unchanged without reading it again.
interface CodexSettings {
  text: string;
  version: string | null;
}

// Which file a settings place holds and its version: an edit changes the size or a time, and a file put in its place,
// even with the same bytes, is another file.
function settingsVersion(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

// The settings place, confirmed, and the version of the plain file it holds now, or null when nothing is there.
function codexSettingsVersion(place: string, roots: string[]): string | null {
  if (placeIf(place, roots) !== place) throw new PackdeckError(`${path.basename(place)} is no longer at ${path.dirname(place)}; nothing was read there`);
  let named: fs.BigIntStats;
  try {
    named = fs.lstatSync(place, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!named.isFile()) throw new PackdeckError(`${place} is not a plain file; nothing was read there`);
  return settingsVersion(named);
}

// Codex's settings are opened only once their place is confirmed and only as a plain file, and the text is read from
// the file actually opened, which must be the plain file the place held when it was looked at; a file moved in or
// linked there in between is refused, not read. The version is taken from the opened file before it is read, so a
// write while it is read shows as a later version. The open neither follows a link nor waits on a pipe where the
// system offers those flags.
function readCodexSettings(place: string, roots: string[]): CodexSettings {
  const found = codexSettingsVersion(place, roots);
  if (found === null) return { text: "", version: null };
  const descriptor = fs.openSync(place, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(descriptor, { bigint: true });
    const version = settingsVersion(opened);
    if (!opened.isFile() || version.split(":").slice(0, 2).join(":") !== found.split(":").slice(0, 2).join(":")) throw new PackdeckError(`${place} was replaced as Packdeck opened it; nothing was read there`);
    return { text: fs.readFileSync(descriptor, "utf8"), version };
  } finally {
    fs.closeSync(descriptor);
  }
}

// place is where this switch wrote Codex's settings: Codex runs there, and its copies there are checked and recorded,
// however the Codex home is spelled or leads by now.
function registerCodex(
  home: string,
  place: string,
  state: StateFile,
  runner: CommandRunner,
  profiles: Profile[],
  singleSkillSwitch: boolean,
  notices: string[],
  roots: string[],
  marketplace: string,
): ApplyReport["commands"] {
  const desired = desiredPlugins("codex", profiles, state.takeovers, singleSkillSwitch);
  const book = state.files[place] ?? (state.files[place] = { path: place, backup: null, created: false, entries: [] });
  const verified = path.dirname(place);
  const commands: ApplyReport["commands"] = [];
  for (const profile of profiles) {
    const slug = pluginSlug(profile.name);
    const id = `${slug}@packdeck`;
    // Codex enables a plugin on install. Off profiles use the settings switch without reinstalling.
    if (desired.get(id) !== true) continue;
    // The settings are read, the cache is checked, and the settings are read again: they must still name Packdeck's
    // marketplace as written, while other settings may change before that last reading. The cache is checked once more
    // after it, so a copy put there during any reading is not installed over, and last the settings place must still
    // hold the very file and version that last reading read, so the marketplace add uses is the one checked. A change
    // after that, before Codex reads its settings, is outside what Packdeck can see. The settings were already written
    // by now, so settings Packdeck cannot read stop only this install, never the switch.
    const reading = () => {
      try {
        return readCodexSettings(place, roots);
      } catch {
        return null;
      }
    };
    const first = reading();
    const asWritten = first !== null && marketplaceAsWritten(first.text, marketplace);
    if (foreignCodexCopy(book, verified, id)) {
      notices.push(`Codex plugin ${id} is installed, but this Packdeck library cannot verify it installed that copy, so Packdeck did not install over it; ${codexChoices(verified, id)}`);
      continue;
    }
    const last = reading();
    if (foreignCodexCopy(book, verified, id)) {
      notices.push(`Codex plugin ${id} is installed, but this Packdeck library cannot verify it installed that copy, so Packdeck did not install over it; ${codexChoices(verified, id)}`);
      continue;
    }
    let unchanged = last !== null && marketplaceAsWritten(last.text, marketplace);
    try {
      unchanged &&= codexSettingsVersion(place, roots) === last!.version;
    } catch {
      unchanged = false;
    }
    if (placeIf(place, roots) !== place) {
      notices.push(`Codex: did not install ${id}, since Codex's settings file is no longer at ${place} as Packdeck wrote it`);
      continue;
    }
    if (!asWritten) {
      notices.push(`Codex: did not install ${id}, since Packdeck's marketplace settings in ${place} could not be read or changed after Packdeck wrote them; switch to the profile again to write them anew`);
      continue;
    }
    if (!unchanged) {
      notices.push(`Codex: did not install ${id}, since Packdeck's marketplace settings in ${place} changed while Packdeck was checking its copy; switch to the profile again`);
      continue;
    }
    const args = ["plugin", "add", id];
    const result = runner.run("codex", args, verified);
    commands.push({ command: ["codex", ...args].join(" "), ...result });
    // An install is Packdeck's only once Codex reports it succeeded. One whose outcome Packdeck did not see, because
    // the command failed, timed out or could not be confirmed stopped, or Packdeck itself was stopped, may have put
    // the plugin in Codex's cache, but so may an install by hand from the same marketplace, and nothing in the copy
    // tells them apart. Such a plugin is left alone, and a later switch refuses it as a copy Packdeck cannot verify.
    if (result.code === 0) {
      const copy = codexVersions(verified, slug);
      if (typeof copy === "string" && copy) {
        if (!book.codexInstalls?.includes(id)) book.codexInstalls = [...(book.codexInstalls ?? []), id];
        book.codexCopies = { ...book.codexCopies, [id]: copy };
        saveState(home, state);
      } else {
        if (copy !== UNCHECKED && book.codexInstalls?.includes(id)) retireCodexInstall(home, state, book, id);
        // An empty listing means Codex left no cached copy at all, which a later switch does not refuse; null means a
        // copy is there but this file system gives it no lasting identity, and UNCHECKED that Packdeck could not read it,
        // both of which a later switch refuses.
        const why =
          copy === null
            ? "this file system gives it no lasting identity"
            : "Packdeck could not check it, since the Codex home now leads elsewhere, a folder on the way to it is a link, or its folder in Codex's cache cannot be read";
        notices.push(
          copy !== ""
            ? `Codex: installed ${id}, but Packdeck has no way to recognise that copy later, since ${why}, so Packdeck does not manage it and switches nothing with agent commands on while it stays; ${codexChoices(verified, id)}`
            : `Codex: reported installing ${id}, but Packdeck found no copy of it in the Codex home ${verified}, so Packdeck does not manage it and packdeck restore will not uninstall it`,
        );
      }
    }
  }
  return commands;
}

// A codex command run by hand uses the terminal's own CODEX_HOME or Codex's default, which need not be the home
// Packdeck manages through PACKDECK_CODEX_HOME, so the advice names the home Packdeck used. Restore, which the refusal
// does not block, is the way to undo Packdeck's other changes while keeping the copy.
function codexChoices(codex: string, id: string): string {
  return `packdeck restore puts back Packdeck's other changes and leaves the copy installed, or, to let Packdeck switch again, you can remove it with codex plugin remove ${id} run with CODEX_HOME set to ${path.resolve(codex)}`;
}

// Each install's copy is looked at once, and that one reading decides it. Returns the installs left on record because
// their copy could not be checked, each named in notices, so their settings are kept for a later restore.
function restoreCodex(home: string, options: ApplyOptions, state: StateFile, book: StateFile["files"][string], notices: string[]): string[] {
  if (placeIf(book.path, options.allowRoots) !== book.path || book.path !== copyKey(path.join(options.homes.codex, "config.toml"))) {
    throw new PackdeckError("restore needs the Codex home Packdeck installed into");
  }
  const codex = path.dirname(book.path);
  const deferred: string[] = [];
  for (const id of book.codexInstalls ?? []) {
    const slug = id.split("@")[0];
    const copy = codexVersions(codex, slug);
    if (copy === UNCHECKED) {
      deferred.push(id);
      notices.push(`Codex's copy of ${id} could not be checked, since the Codex home now leads elsewhere, a folder on the way to it is a link, or its folder in Codex's cache cannot be read, so Packdeck left it and its Codex settings as they are; a later packdeck restore removes it only once Packdeck can read it in the Codex home ${codex} and it is still the copy Packdeck installed`);
      continue;
    }
    const original = book.codexCopies?.[id];
    if (original && copy === original) {
      if (!options.registerWithCli || !options.runner) {
        throw new PackdeckError("restore needs plugin commands to remove installed Codex plugins");
      }
      const header = `[plugins."${id}"]`;
      const current = readCodexSettings(book.path, options.allowRoots).text;
      const childPrefix = `${header.slice(0, -1)}.`;
      const hasChildTable = [...tomlTableHeaders(current)].some((name) => name.startsWith(childPrefix) || name.startsWith(`[${childPrefix}`));
      // Codex's uninstall removes the entire plugin table, not just Packdeck's enabled flag.
      if (hasChildTable || !tableIsEmpty(removeAssignment(current, header, "enabled"), header)) {
        throw new PackdeckError(`restore would remove other Codex settings for ${id}`);
      }
      // Packdeck gives up the install before Codex may delete it: if Packdeck stops or fails before it sees the
      // outcome, a copy found later may be one installed by hand, so it is left alone. Only a removal never sent, or
      // one that failed and left every version directory of the original copy in place, gives the install back.
      const giveBack = () => {
        book.codexInstalls = [...(book.codexInstalls ?? []), id];
        book.codexCopies = { ...book.codexCopies, [id]: original };
        saveState(home, state);
      };
      retireCodexInstall(home, state, book, id);
      // Checked again after the record is saved, just before Codex is sent the removal: the settings are read again and
      // their text must be the text that decided, so an edit made since is not removed with the plugin; the copy is then
      // looked at, after that reading, and last the settings place must still hold the very file and version that
      // reading read, at the place Codex runs from. A change meanwhile sends nothing and keeps the install for a later
      // restore; a change after these checks, before Codex acts, is outside what Packdeck can see.
      try {
        const last = readCodexSettings(book.path, options.allowRoots);
        if (last.text !== current) throw new PackdeckError(`config.toml changed while Packdeck was reading it; Codex's copy of ${id} was not removed`);
        if (codexVersions(codex, slug) !== original) throw new PackdeckError(`Codex's copy of ${id} changed while Packdeck was checking it; it was not removed`);
        if (codexSettingsVersion(book.path, options.allowRoots) !== last.version) throw new PackdeckError(`config.toml changed while Packdeck was reading it; Codex's copy of ${id} was not removed`);
        samePlace(book.path, book.path, options);
      } catch (error) {
        giveBack();
        throw error;
      }
      const result = options.runner.run("codex", ["plugin", "remove", id], codex);
      const after = fs.existsSync(book.path) ? fs.readFileSync(book.path, "utf8") : null;
      if (after !== current) options[writes]?.push({ file: book.path, before: current, after });
      if (result.code !== 0) {
        if (codexVersions(codex, slug) === original) giveBack();
        throw new PackdeckError(`Codex could not remove ${id}: ${result.stderr || result.stdout}`);
      }
    // Gone, or not the copy Packdeck's install left: no longer Packdeck's, and any copy there is left alone.
    } else retireCodexInstall(home, state, book, id);
  }
  return deferred;
}

function retireCodexInstall(home: string, state: StateFile, book: StateFile["files"][string], id: string): void {
  book.codexInstalls = book.codexInstalls?.filter((item) => item !== id);
  if (book.codexCopies) delete book.codexCopies[id];
  saveState(home, state);
}

function registerWithAgents(
  runner: CommandRunner,
  marketplace: string,
  profiles: Profile[],
  takeovers: StateFile["takeovers"],
  singleSkillSwitch: boolean,
  antigravity: { mayChange: (slug: string) => boolean; installed: (slug: string) => void },
): Array<CommandResult & { command: string }> {
  // guarded names an Antigravity copy, checked just before the command by the same guard as its setting, so a name a
  // generated plugin can have is never switched unless Packdeck installed that copy, and any other name is.
  const calls: Array<{ command: string; args: string[]; guarded?: string }> = [{ command: "claude", args: ["plugin", "marketplace", "add", marketplace, "--scope", "user"] }];
  for (const profile of profiles) {
    const name = pluginSlug(profile.name);
    const directory = path.join(marketplace, "plugins", name);
    calls.push({ command: "claude", args: ["plugin", "install", name, "--marketplace", marketplace, "--scope", "user", "-y"] });
    calls.push({ command: "agy", args: ["plugin", "install", directory], guarded: name });
  }
  const commands: Array<[string, AgentId]> = [
    ["claude", "claude"],
    ["agy", "antigravity"],
  ];
  for (const [command, agent] of commands) {
    for (const [id, enabled] of desiredPlugins(agent, profiles, takeovers, singleSkillSwitch)) {
      calls.push({ command, args: ["plugin", enabled ? "enable" : "disable", id], ...(agent === "antigravity" ? { guarded: id } : {}) });
    }
  }
  const results: Array<CommandResult & { command: string }> = [];
  for (const { command, args, guarded } of calls) {
    if (guarded !== undefined && !antigravity.mayChange(guarded)) continue;
    const result = runAgentCommand(runner, command, args);
    if (guarded !== undefined && args[1] === "install" && result.code === 0) antigravity.installed(guarded);
    results.push(result);
  }
  return results;
}

function runAgentCommand(runner: CommandRunner, agent: string, args: string[]): ApplyReport["commands"][number] {
  const result = { command: [agent, ...args].join(" "), ...runner.run(agent, args) };
  const [resource, action, id] = args;
  if (agent === "claude" && resource === "plugin" && result.code === 1 && (action === "enable" || action === "disable")) {
    const message = `Plugin ${JSON.stringify(id)} is already ${action}d`;
    const detailed = `Failed to ${action} plugin ${JSON.stringify(id)}: ${message}`;
    const diagnostic = (result.stderr || result.stdout).trim().replace(/^[^\p{L}\p{N}]*/u, "");
    // Claude exits 1 when the settings write immediately before this command already set the requested state.
    if (diagnostic === message || diagnostic === detailed) result.code = 0;
  }
  return result;
}

function routeSwitches(switches: SkillSwitch[], packs: PackRecord[]): {
  claude: { off: string[]; on: string[] };
  codex: Array<{ skillMd: string; enabled: boolean }>;
  antigravity: { off: string[]; on: string[] };
} {
  const claudeStates = new Map<string, boolean>();
  const codexMap = new Map<string, boolean>();
  const agyStates = new Map<string, boolean>();

  for (const sw of switches) {
    const allowed = configHarnessesForRoot(sw.packId);
    const targets: HarnessId[] = sw.harness ? (allowed.includes(sw.harness) ? [sw.harness] : []) : allowed;
    const records: SkillRecord[] = packs
      .filter((pack) => pack.id === sw.packId)
      .flatMap((pack) => pack.skills)
      .filter((item) => item.name === sw.name && (!sw.relativePath || item.relativePath === sw.relativePath));

    if (targets.includes("claude")) {
      const prev = claudeStates.get(sw.name);
      claudeStates.set(sw.name, prev === undefined ? sw.enabled : prev && sw.enabled);
    }

    if (targets.includes("codex")) {
      for (const record of records) {
        const skillMd = path.join(record.directory, "SKILL.md");
        const prev = codexMap.get(skillMd);
        codexMap.set(skillMd, prev === undefined ? sw.enabled : prev && sw.enabled);
      }
    }

    if (targets.includes("antigravity")) {
      for (const record of records) {
        const folder = record.folderName ?? path.basename(record.directory);
        const prev = agyStates.get(folder);
        agyStates.set(folder, prev === undefined ? sw.enabled : prev && sw.enabled);
      }
    }
  }

  return {
    claude: {
      off: [...claudeStates.entries()].filter(([, enabled]) => !enabled).map(([name]) => name),
      on: [...claudeStates.entries()].filter(([, enabled]) => enabled).map(([name]) => name),
    },
    codex: [...codexMap.entries()].map(([skillMd, enabled]) => ({ skillMd, enabled })),
    antigravity: {
      off: [...agyStates.entries()].filter(([, enabled]) => !enabled).map(([folder]) => folder),
      on: [...agyStates.entries()].filter(([, enabled]) => enabled).map(([folder]) => folder),
    },
  };
}

function restoreClaudeOverride(state: StateFile, file: string, text: string, name: string): string {
  const book = state.files[file];
  const pointer = `json:skillOverrides/${name}`;
  const entry = book?.entries.find((item) => item.pointer === pointer);
  let next = text;
  if (entry) {
    if (entry.before === '"off"') {
      return setJsonKey(next, ["skillOverrides"], name, undefined);
    }
    if (entry.before === "absent") {
      next = undoAbsentJson(next, ["skillOverrides"], name, entry.wrote);
    } else {
      next = setJsonKey(next, ["skillOverrides"], name, JSON.parse(entry.before) as unknown);
    }
    book!.entries = book!.entries.filter((item) => item !== entry);
    const parent = book!.entries.find((item) => item.pointer === "json:skillOverrides");
    if (parent?.before === "absent" && jsonAbsentCanDelete(next, [], "skillOverrides")) {
      next = setJsonKey(next, [], "skillOverrides", undefined);
      book!.entries = book!.entries.filter((item) => item !== parent);
    }
    return next;
  }
  if (jsonValue(next, ["skillOverrides"], name) === "off") {
    return rememberJsonKey(state, file, next, ["skillOverrides"], name, undefined);
  }
  return next;
}

function restoreCodexSkillConfig(state: StateFile, file: string, text: string, skillMd: string): string {
  const book = state.files[file];
  const pointer = `skill:${skillMd}`;
  const entry = book?.entries.find((item) => item.pointer === pointer);
  if (entry) {
    if (entry.before === "false") {
      return upsertSkillsConfig(text, skillMd, null);
    }
    const next = entry.before === "absent" ? upsertSkillsConfig(text, skillMd, null) : upsertSkillsConfig(text, skillMd, entry.before === "true");
    book!.entries = book!.entries.filter((item) => item !== entry);
    return next;
  }
  const current = skillsConfigValue(text, skillMd);
  if (current !== "absent") {
    remember(state, file, pointer, current);
    return upsertSkillsConfig(text, skillMd, null);
  }
  return text;
}

function undoAbsentJson(text: string, keyPath: string[], key: string, wrote?: string): string {
  if (wrote === undefined) {
    if (!jsonAbsentCanDelete(text, keyPath, key)) return text;
    return setJsonKey(text, keyPath, key, undefined);
  }
  const current = jsonValue(text, keyPath, key);
  if (current === undefined) return text;
  const expected = JSON.parse(wrote) as unknown;
  if (sameJson(current, expected)) return setJsonKey(text, keyPath, key, undefined);
  if (isRecord(current) && isRecord(expected)) {
    let next = text;
    for (const child of Object.keys(expected)) {
      if (sameJson(current[child], expected[child])) next = setJsonKey(next, [...keyPath, key], child, undefined);
    }
    if (jsonAbsentCanDelete(next, keyPath, key)) return setJsonKey(next, keyPath, key, undefined);
    return next;
  }
  return text;
}

function jsonValue(text: string, keyPath: string[], key: string): unknown {
  if (text.trim() === "") return undefined;
  let cursor: unknown = JSON.parse(text);
  for (const segment of keyPath) {
    if (!isRecord(cursor) || !(segment in cursor)) return undefined;
    cursor = cursor[segment];
  }
  if (!isRecord(cursor) || !(key in cursor)) return undefined;
  return cursor[key];
}

function jsonFileEmpty(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) && Object.keys(parsed).length === 0;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function jsonAbsentCanDelete(text: string, keyPath: string[], key: string): boolean {
  if (text.trim() === "") return true;
  try {
    let cursor: unknown = JSON.parse(text);
    for (const segment of keyPath) {
      if (!cursor || typeof cursor !== "object" || !(segment in (cursor as object))) return true;
      cursor = (cursor as Record<string, unknown>)[segment];
    }
    if (!cursor || typeof cursor !== "object" || !(key in (cursor as object))) return true;
    const value = (cursor as Record<string, unknown>)[key];
    if (Array.isArray(value)) return value.length === 0;
    if (value && typeof value === "object") return Object.keys(value).length === 0;
    return true;
  } catch {
    return false;
  }
}

function describe(profile: Profile, packs: PackRecord[]): string {
  return `Packdeck profile ${profile.name}: ${profileSkills(profile, packs).map((skill) => skill.name).join(", ")}`;
}

function readIf(file: string): string {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}
