import path from "node:path";
import { readHead } from "./blind-spots.ts";
import { tokens } from "./doctor.ts";
import { frontMatterText, readFrontMatter, SKILL_MD_BYTES } from "./front-matter.ts";
import { HARNESSES } from "./harness-registry.ts";
import { CODEX_OMITS_DESCRIPTIONS, codexPluginSkillName, readClaudeOverrides } from "./harness-state.ts";
import { computeLoadout, entryTextFile, type LoadoutEntry } from "./loadout.ts";
import { insideSource } from "./paths.ts";
import { PackdeckError } from "./store.ts";
import type { HarnessId, Homes } from "./types.ts";

// Estimates, with no model, which skill each agent would pick for a request, by comparing the request's words with the
// skill metadata the agent shows its model (names and locations for Codex by default, unless its settings enable descriptions).

export interface TriggerSkill {
  // As the agent lists it, such as pd-release:changelog for a profile's skill in Codex.
  name: string;
  // The part of the name that is compared, when not all of it says what the skill is for.
  comparedName?: string;
  description: string;
  // Extra location words the agent shows its model beside the name (for Codex, the skill's folder path under its skill root).
  location?: string;
  // False when the skill's own settings keep the agent from picking it; call says whether typing its name still runs it.
  automatic: boolean;
  // What a person types to run it, such as /name; null when its agent documents no such call or the skill refuses one.
  call: string | null;
}

export interface TriggerMatch {
  skill: string;
  // Cosine similarity of the two texts' words, rarer words weighing more, from 0 to 1.
  score: number;
  matched: string[];
}

export interface TriggerRoute {
  outcome: "routed" | "tied" | "none";
  // The route when outcome is routed; every skill level at the top when tied; empty when none.
  skills: string[];
  // The request names the skill as a command, such as /name.
  named: boolean;
  closest: TriggerMatch[];
}

export interface TriggerAgent extends TriggerRoute {
  harness: HarnessId;
  display: string;
  considered: number;
  // True when the agent omits skill descriptions from its initial list (Codex unless [features] omit_skill_descriptions = false).
  descriptionsOmitted?: true;
  // Skills or skill folders of this agent that could not be read, so its route may be another one.
  unread: string[];
  // The same for folders found empty though Packdeck changed something in them.
  emptied?: string[];
}

export interface TriggerExpectation {
  skill: string;
  passed: boolean;
  reasons: string[];
}

export interface TriggerReport {
  readOnly: true;
  method: string;
  request: string;
  agents: TriggerAgent[];
  expected?: TriggerExpectation;
  warnings: string[];
}

export const TRIGGER_METHOD = "Offline estimate from the words each agent is shown for its skills; no model was asked, and an agent's model may choose differently.";

const CLOSEST = 3;
// A match needs two of the request's words, or this share of their weight, so one common word is not a route.
const ENOUGH_SHARE = 0.25;
const REQUEST_FILLER = new Set("do me my we he so no up us am please want need help make get let how what why could would our im".split(" "));

// Joins the forms of one word (review, reviews, reviewing, reviewed). It only has to be the same on both sides.
function stem(word: string): string {
  if (!/^[a-z]{4,}$/.test(word)) return word;
  const cut = word.replace(/(?:ing|ed|es|(?<!s)s)$/, "");
  const base = cut.length >= 3 ? cut : word;
  return base.replace(/([b-df-hj-np-tv-z])\1$/, "$1").replace(/(?<=..)e$/, "").replace(/(?<=..)(?:y|i)$/, "i");
}

function stems(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const word of tokens(text, 2)) if (!REQUEST_FILLER.has(word) && !out.has(stem(word))) out.set(stem(word), word);
  return out;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

function calledAt(request: string, call: string | null): number {
  if (call === null) return -1;
  return request.search(new RegExp(`(?<!\\S)${call.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_:/-])`, "iu"));
}

// The result does not depend on the order skills are given in: equal scores are a tie, never first come.
export function routeRequest(request: string, skills: readonly TriggerSkill[]): TriggerRoute {
  const automatic = skills.filter((skill) => skill.automatic);
  const wanted = stems(request);
  const documents = automatic.map((skill) => ({ skill, words: stems(`${skill.comparedName ?? skill.name} ${skill.location ?? ""} ${skill.description}`) }));
  const frequency = new Map<string, number>();
  for (const { words } of documents) for (const word of words.keys()) frequency.set(word, (frequency.get(word) ?? 0) + 1);
  const weight = (word: string): number => Math.log(1 + documents.length / (frequency.get(word) ?? 1));
  // Summed in one fixed order, so rounding cannot depend on the order words were met.
  const sum = (words: Iterable<string>, power: number): number => [...words].map((word) => weight(word) ** power).sort((a, b) => a - b).reduce((total, value) => total + value, 0);
  const best = new Map<string, TriggerMatch>();
  for (const { skill, words } of documents) {
    const shared = [...wanted.keys()].filter((word) => words.has(word));
    if (shared.length === 0 || (shared.length < 2 && sum(shared, 1) / sum(wanted.keys(), 1) < ENOUGH_SHARE)) continue;
    const score = Math.round((sum(shared, 2) / Math.sqrt(sum(wanted.keys(), 2) * sum(words.keys(), 2))) * 1000) / 1000;
    const key = skill.name.toLowerCase();
    const earlier = best.get(key);
    if (!earlier || score > earlier.score || (score === earlier.score && cmp(skill.name, earlier.skill) < 0)) best.set(key, { skill: skill.name, score, matched: shared.map((word) => wanted.get(word)!) });
  }
  const ranked = [...best.values()].sort((a, b) => b.score - a.score || cmp(a.skill, b.skill));
  const closest = ranked.slice(0, CLOSEST);

  const called = skills.map((skill) => ({ name: skill.name, at: calledAt(request, skill.call) })).filter(({ at }) => at >= 0).sort((a, b) => a.at - b.at || cmp(a.name, b.name));
  if (called.length > 0) return { outcome: "routed", skills: [called[0].name], named: true, closest };
  if (ranked.length === 0) return { outcome: "none", skills: [], named: false, closest };
  const top = ranked.filter((match) => match.score === ranked[0].score).map((match) => match.skill);
  return { outcome: top.length === 1 ? "routed" : "tied", skills: top, named: false, closest };
}

// What each agent's own skill list says of the expected skill, with the route the request took there.
export interface ExpectationInput {
  display: string;
  route: Pick<TriggerRoute, "outcome" | "skills">;
  // Null when the agent has no skill of that name; otherwise the names it lists it by, whether it can pick it, and why not.
  has: { loaded: boolean; names: string[]; automatic: boolean; call: string | null; detail?: string } | null;
  // Skills or skill folders this agent reads that could not be read, or were found empty, so what it would pick is not known.
  unread: string[];
  emptied?: string[];
}

// What kept some of an agent's skills from being compared.
const notCompared = ({ unread, emptied = [] }: Pick<ExpectationInput, "unread" | "emptied">): string[] => [
  ...(unread.length ? [`${unread.join(", ")} could not be read`] : []),
  ...(emptied.length ? [`${emptied.join(", ")} ${emptied.length > 1 ? "are" : "is"} empty`] : []),
];

// Passes when at least one agent loads the skill and every agent that loads it routes the request to it alone. An agent
// without the skill cannot route to it, so it neither passes nor fails the check. One whose skills could not all be read
// fails it, since the skill, or a better match, may be among the unread ones.
export function judgeExpectation(skill: string, agents: readonly ExpectationInput[]): TriggerExpectation {
  const reasons: string[] = [];
  let loaded = 0;
  let missed = 0;
  let unreadable = 0;
  for (const { display, route, has, ...missing } of agents) {
    const why = notCompared(missing);
    if (why.length > 0) {
      unreadable++;
      reasons.push(`${display} could not be checked, because ${why.join(" and ")}`);
      continue;
    }
    if (!has) continue;
    if (!has.loaded) {
      reasons.push(`${display} does not load ${skill}${has.detail ? ` (${has.detail})` : ""}`);
      continue;
    }
    loaded++;
    if (route.outcome !== "none" && route.skills.every((picked) => has.names.some((name) => sameName(name, picked)))) continue;
    missed++;
    if (!has.automatic) reasons.push(`${display} may not pick ${skill} by itself${has.call ? `, only when you type ${has.call}` : ""}`);
    else if (route.outcome === "none") reasons.push(`${display} matches no skill`);
    else reasons.push(`${display} ${route.outcome === "tied" ? "cannot tell apart" : "picks"} ${route.skills.join(", ")}`);
  }
  if (loaded === 0 && reasons.length === 0) reasons.push(`no agent checked has a skill named ${skill}`);
  return { skill, passed: loaded > 0 && missed === 0 && unreadable === 0, reasons };
}

interface SkillRules {
  // What goes before the name to call the skill; null where the agent documents no such call.
  call: string | null;
  // Front matter that keeps the agent from picking the skill by itself. A null value stands for any value but true.
  typedOnly: [key: string, value: string | null][];
  // Front matter that refuses a typed call.
  uncallable: [key: string, value: string | null][];
  // Front matter the agent shows its model beside the description.
  phrases?: string[];
}

const DISABLED: [string, string] = ["disable-model-invocation", "true"];
const NOT_INVOCABLE: [string, string] = ["user-invocable", "false"];
const NOT_TRUE: [string, null] = ["user-invocable", null];
// From each agent's skill documentation, read 2026-12-22. Codex and OpenCode have a further key, read in readSkill.
const RULES: Partial<Record<HarnessId, SkillRules>> = {
  claude: { call: "/", typedOnly: [DISABLED], uncallable: [NOT_INVOCABLE], phrases: ["when_to_use"] },
  codex: { call: "$", typedOnly: [], uncallable: [] },
  antigravity: { call: "/", typedOnly: [], uncallable: [["disable-slash-command", "true"]] },
  // Grok Build hides a skill that is not user-invocable from its model too, and reads any value but true as false.
  grok: { call: "/", typedOnly: [DISABLED, NOT_TRUE], uncallable: [NOT_TRUE], phrases: ["when-to-use", "when_to_use"] },
  pi: { call: "/skill:", typedOnly: [DISABLED], uncallable: [] },
  copilot: { call: "/", typedOnly: [DISABLED], uncallable: [NOT_INVOCABLE] },
  kimi: { call: "/skill:", typedOnly: [DISABLED, ["disableModelInvocation", "true"], ["disable_model_invocation", "true"], ["type", "flow"]], uncallable: [], phrases: ["whenToUse", "when-to-use", "when_to_use"] },
  opencode: { call: null, typedOnly: [DISABLED], uncallable: [] },
  cursor: { call: "/", typedOnly: [DISABLED], uncallable: [] },
};

// Codex shows each skill's location beside its name and aliases shared roots. Keeping only the folder path under the
// skill's own root lets location words count without matching boilerplate segments such as home, skills or SKILL.md.
function codexSkillLocation(entry: LoadoutEntry, rootPaths: Map<string, string>): string {
  if (entry.scope !== "installed") return "";
  const root = rootPaths.get(entry.rootId);
  if (!root) return "";
  const rel = path.relative(root, entry.sourcePath);
  return rel && rel !== "." && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : "";
}

// Codex puts the profile's plugin name first. Every such name starts pd-, which tells no skill from another.
function namesOf(harness: HarnessId, entry: LoadoutEntry): { name: string; comparedName?: string } {
  if (harness !== "codex" || entry.profileName === undefined) return { name: entry.name };
  const name = codexPluginSkillName(entry.profileName, entry.name);
  return { name, comparedName: name.slice("pd-".length) };
}

function readSkill(
  harness: HarnessId,
  folder: string,
  file: string,
  name: string,
  options: { override?: unknown; omitDescriptions?: boolean; location?: string; comparedName?: string } = {},
): (TriggerSkill & { undescribed: boolean }) | null {
  const text = readHead(file, SKILL_MD_BYTES);
  if (text === null) return null;
  const matter = readFrontMatter(text);
  const rules = RULES[harness] ?? { call: null, typedOnly: [], uncallable: [] };
  const has = ([key, value]: [string, string | null]): boolean => {
    const given = matter.fields.get(key)?.value.toLowerCase();
    return given !== undefined && (value === null ? given !== "true" : given === value);
  };
  let typedOnly = rules.typedOnly.some(has);
  if (harness === "codex") typedOnly = /^\s+allow_implicit_invocation:\s*false\s*(?:#.*)?$/m.test(readHead(path.join(folder, "agents", "openai.yaml"), SKILL_MD_BYTES) ?? "");
  if (harness === "opencode") {
    // A key inside metadata, which wins over disable-model-invocation.
    const own = /^\s+["']?opencode\/autoinvoke["']?:\s*["']?(true|false)\b/m.exec(text.split(/\r?\n/).slice(0, matter.end).join("\n"))?.[1];
    if (own) typedOnly = own === "false";
  }
  const described = ["description", ...(rules.phrases ?? [])].map((key) => frontMatterText(matter, key));
  // Claude Code hides a user-invocable-only skill from the model and lists a name-only one without its description;
  // Codex omits descriptions by default unless [features] omit_skill_descriptions = false in config.toml.
  const omitDescriptions = options.override === "name-only" || Boolean(options.omitDescriptions);
  return {
    name,
    ...(options.comparedName ? { comparedName: options.comparedName } : {}),
    description: omitDescriptions ? "" : described.filter(Boolean).join(" "),
    ...(options.location ? { location: options.location } : {}),
    automatic: !typedOnly && options.override !== "user-invocable-only",
    call: rules.call === null || rules.uncallable.some(has) ? null : `${rules.call}${name}`,
    undescribed: !omitDescriptions && described[0] === null,
  };
}

export function computeTriggerTest(homes: Homes, home: string, request: string, options: { agent?: string; expect?: string } = {}): TriggerReport {
  const loadout = computeLoadout(homes, home);
  // An agent whose folder is closed stays in, so its skills count as unread and fail an expectation instead of letting
  // it pass on another agent.
  const usable = loadout.agents.filter((agent) => (agent.folderFound || agent.folderClosed) && !agent.paused);
  if (options.agent !== undefined && !usable.some((agent) => agent.harness === options.agent)) {
    const known = HARNESSES.some((spec) => spec.id === options.agent);
    throw new PackdeckError(`${known ? `${options.agent} is not set up here, or is paused` : `no agent is called ${options.agent}`}; agents to test here: ${usable.map((agent) => agent.harness).join(", ") || "none"}`, "INVALID_USAGE");
  }
  const overrides = readClaudeOverrides(path.join(homes.claude, "settings.json"));
  const rootPaths = new Map(homes.skillRoots.map((root) => [root.id, root.path]));
  const warnings = new Set(loadout.warnings.map(({ path: at, message }) => (at === undefined || message.includes(at) ? message : `${at}: ${message}`)));
  const failedIn = (root: string): Array<{ at: string; emptied?: true }> => loadout.warnings.flatMap(({ path: at, emptied }) => at !== undefined && (insideSource(at, root) || insideSource(root, at)) ? [{ at, emptied }] : []);
  const agents: TriggerAgent[] = [];
  const expectation: ExpectationInput[] = [];
  for (const agent of usable) {
    if (options.agent !== undefined && agent.harness !== options.agent) continue;
    const entries = agent.entries.filter((entry) => entry.kind === "skill");
    const skills: TriggerSkill[] = [];
    // A person may ask for the skill by its own name or by the one the agent lists.
    const isExpected = (entry: LoadoutEntry): boolean => options.expect !== undefined && [entry.name, namesOf(agent.harness, entry).name].some((name) => sameName(name, options.expect!));
    const loaded: TriggerSkill[] = [];
    // A listed skill whose file failed is named by itself, also when it is not active: the name that decided so may be out of date.
    const listed = new Map(entries.map((entry) => [entryTextFile(entry), entry.sourceLabel]));
    const failed = agent.folderClosed
      ? [{ name: "its own folder", emptied: agent.folderEmptied }]
      : homes.skillRoots.filter((root) => root.harnesses?.includes(agent.harness)).flatMap((root) => failedIn(root.path).map(({ at, emptied }) => ({ name: listed.get(at) ?? `the ${root.id} skill folder`, emptied })));
    const unread = new Set(failed.filter((item) => !item.emptied).map((item) => item.name));
    const emptied = [...new Set(failed.filter((item) => item.emptied).map((item) => item.name))];
    if (agent.harness === "codex" && loadout.warnings.some(({ path: at }) => at === path.join(homes.codex, "config.toml"))) unread.add("config.toml");
    for (const entry of entries) {
      if (!entry.activeOnSession) continue;
      const { name, comparedName } = namesOf(agent.harness, entry);
      const skill = readSkill(agent.harness, entry.sourcePath, entryTextFile(entry), name, {
        comparedName,
        override: agent.harness === "claude" && entry.scope === "installed" ? overrides[entry.name] : undefined,
        omitDescriptions: agent.descriptionsOmitted,
        location: agent.harness === "codex" ? codexSkillLocation(entry, rootPaths) : undefined,
      });
      if (skill) {
        skills.push(skill);
        if (isExpected(entry)) loaded.push(skill);
        if (skill.undescribed) {
          const basis = skill.description ? "its other words" : skill.location ? "its name and location" : "its name";
          warnings.add(`${entry.sourceLabel} has no description that reads as YAML text, so ${name} was compared by ${basis} only`);
        }
      } else {
        unread.add(entry.sourceLabel);
        warnings.add(`${entry.sourceLabel} could not be read, so ${name} was not compared`);
      }
    }
    const route = routeRequest(request, skills);
    const missing = { unread: [...unread], ...(emptied.length ? { emptied } : {}) };
    if (entries.length > 0 || unread.size > 0 || emptied.length > 0) {
      agents.push({
        harness: agent.harness,
        display: agent.display,
        considered: skills.length,
        ...(agent.descriptionsOmitted ? { descriptionsOmitted: true as const } : {}),
        ...missing,
        ...route,
      });
    }
    if (options.expect === undefined) continue;
    const away = entries.find(isExpected);
    expectation.push({
      display: agent.display,
      route,
      ...missing,
      has: loaded.length > 0
        ? { loaded: true, names: loaded.map((skill) => skill.name), automatic: loaded.some((skill) => skill.automatic), call: loaded.find((skill) => skill.call)?.call ?? null }
        : away ? { loaded: false, names: [], automatic: false, call: null, detail: away.statusDetail ?? away.resolution } : null,
    });
  }
  return {
    readOnly: true,
    method: TRIGGER_METHOD,
    request,
    agents,
    ...(options.expect === undefined ? {} : { expected: judgeExpectation(options.expect, expectation) }),
    warnings: [...warnings],
  };
}

const percent = (score: number): string => `${Math.round(score * 100)}%`;

export function formatTriggerText(report: TriggerReport): string {
  const lines = ["packdeck trigger test (read-only: nothing was changed)", report.method, `Request: ${report.request}`, ""];
  if (report.agents.length === 0) lines.push("No agent here has a skill to pick.");
  for (const agent of report.agents) {
    const [first] = agent.closest;
    const why = first ? ` (${percent(first.score)} match on ${first.matched.join(", ")})` : "";
    const verdict = agent.named ? `${agent.skills[0]} (named in the request)`
      : agent.outcome === "none" ? "no skill matches"
      : agent.outcome === "tied" ? `cannot tell apart ${agent.skills.join(", ")}${why}`
      : `${agent.skills[0]}${why}`;
    lines.push(`${agent.display}: ${verdict}`);
    const next = agent.closest.filter((match) => !agent.skills.includes(match.skill));
    if (agent.unread.length > 0) lines.push(`  not compared, because it could not be read: ${agent.unread.join(", ")}`);
    if (agent.emptied) lines.push(`  not compared, because it is empty: ${agent.emptied.join(", ")}`);
    if (next.length > 0) lines.push(`  next closest: ${next.map((match) => `${match.skill} ${percent(match.score)}`).join(", ")}`);
    if (agent.descriptionsOmitted) lines.push(`  ${CODEX_OMITS_DESCRIPTIONS}`);
  }
  if (report.expected) {
    const { skill, passed, reasons } = report.expected;
    lines.push("", `Expected ${skill}: ${passed ? "yes" : "no"}${reasons.length ? `; ${reasons.join("; ")}` : ""}`);
  }
  if (report.warnings.length > 0) lines.push("", ...report.warnings.map((warning) => `warning: ${warning}`));
  return lines.join("\n");
}
