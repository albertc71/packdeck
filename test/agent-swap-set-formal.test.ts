// Intent: a report that a set which removes an agent and adds another reading the same skill folder passed its review and was
// always refused by Apply once Packdeck had moved a skill in that folder away. The rule: whenever the review of such a set
// passes, Apply goes through, in any order of its steps; the review lists exactly the skills the new agent then reads, each in
// the folder it is then in; and Undo puts every file back.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { scratchFolder } from "./scratch-folder.ts";

type Owner = "kimi" | "comet" | undefined;
type Kind = "a folder" | "a link" | "a link to a skill renamed since" | "a link to a skill deleted since" | "a link to a skill with another inside";
type Step = "remove Kimi" | "remove Comet" | "remove the folder's record" | "add Orbit" | "pause Orbit";
type Skill = { name: string; folder: string };

// Comet is an agent the person added. It shares the first two folders and alone reads the third.
const FOLDERS = {
  "Claude Code's": { at: ".claude/skills", root: "claude" },
  "Kimi Code's own": { at: ".kimi/skills", root: "kimi" },
  "Comet's own": { at: ".comet/skills", root: "agent-comet-0" },
};
const OWNERS: Owner[] = [undefined, "kimi", "comet"];
const KINDS: Kind[] = ["a folder", "a link", "a link to a skill renamed since", "a link to a skill deleted since", "a link to a skill with another inside"];

const ordersOf = (steps: Step[]): Step[][] => steps.length < 2 ? [steps] : steps.flatMap((step, at) => ordersOf(steps.toSpliced(at, 1)).map((rest) => [step, ...rest]));
const SWAPS: Step[][] = [
  ...ordersOf(["remove Kimi", "add Orbit"]), ...ordersOf(["remove Comet", "add Orbit"]), ...ordersOf(["remove the folder's record", "add Orbit"]),
  ...ordersOf(["remove Kimi", "remove Comet", "add Orbit"]), ["remove Kimi", "remove Comet", "add Orbit", "pause Orbit"],
];

const text = (name: string) => `---\nname: ${name}\ndescription: How this team does ${name}\n---\n\nSteps for ${name}.\n`;
function write(folder: string, name: string) {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "SKILL.md"), text(name));
}
const linkTo = (target: string, place: string) => fs.symlinkSync(target, place, process.platform === "win32" ? "junction" : "dir");

function setup(t: TestContext, folder: (typeof FOLDERS)[keyof typeof FOLDERS], hooks: { beforeWrite?: (file: string) => void } = {}) {
  const root = scratchFolder(t, "packdeck-swap-");
  const homes = defaultHomes(root);
  for (const home of [homes.packdeck, homes.claude, homes.codex, homes.kimi!]) fs.mkdirSync(home, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false, ...hooks });
  const skills = path.join(root, folder.at);
  fs.mkdirSync(skills, { recursive: true });
  const agent = (id: string, name: string) => ({ op: "add", id: `agent:${id}`, manifest: { id, name, reload: "open a fresh session", skills: [{ path: skills, switch: "quarantine" }] } });
  const steps: Record<Step, unknown> = {
    "remove Kimi": { op: "remove", id: "agent:kimi" },
    "remove Comet": { op: "remove", id: "agent:comet" },
    "remove the folder's record": { op: "remove", id: `pack:installed:${folder.root}` },
    "add Orbit": agent("orbit", "Orbit"),
    "pause Orbit": { op: "switch", id: "agent:orbit", enabled: false },
  };
  engine.plugins.apply({ operations: [agent("comet", "Comet")] });
  const switchOff = (relativePath: string, harness: string) => {
    engine.scan();
    engine.toggleInstalledSkill({ packId: `installed:${folder.root}`, relativePath, harness, enabled: false });
  };
  // Everything but Packdeck's own History, which an undone set stays in.
  const files = () => Object.fromEntries(fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => !entry.isDirectory())
    .map((entry) => path.join(entry.parentPath, entry.name)).filter((file) => !file.startsWith(path.join(homes.packdeck, "plugin-history"))).sort()
    .map((file) => [path.relative(root, file), fs.lstatSync(file).isSymbolicLink() ? `link to ${fs.readlinkSync(file)}` : fs.readFileSync(file, "utf8")]));
  return { root, homes, engine, skills, steps, switchOff, files };
}

const sorted = (skills: Skill[]) => skills.map(({ name, folder }) => `${name} in ${folder}`).sort();

function swapEverywhere(t: TestContext, where: keyof typeof FOLDERS, starts: { changelog: Owner; deploy: Owner; kind: Kind }[], orders: Step[][]) {
  const folder = FOLDERS[where];
  for (const { changelog, deploy, kind } of starts) {
    const { root, homes, engine, skills, steps, switchOff, files } = setup(t, folder);
    const target = path.join(root, "team", "deploy-checks");
    const linked = kind !== "a folder";
    write(path.join(skills, "changelog"), "changelog");
    write(linked ? target : path.join(skills, "deploy-checks"), "deploy-checks");
    if (kind === "a link to a skill with another inside") write(path.join(target, "rollback"), "rollback");
    if (linked) linkTo(target, path.join(skills, "deploy-checks"));
    if (changelog) switchOff("changelog", changelog);
    if (deploy) switchOff("deploy-checks", deploy);
    if (kind === "a link to a skill renamed since") write(target, "release-checks");
    if (kind === "a link to a skill deleted since") fs.rmSync(target, { recursive: true });

    // What Orbit reads once the set is done. A skill that stays away is named by Packdeck's record of it.
    const reads = (order: Step[]): Skill[] => {
      const inPlace = (owner: Owner) => !owner || order.includes("remove the folder's record") || order.includes(owner === "kimi" ? "remove Kimi" : "remove Comet");
      const away = path.join(homes.packdeck, "disabled", folder.root);
      const place = path.join(skills, "deploy-checks");
      const list = [{ name: "changelog", folder: path.join(inPlace(changelog) ? skills : away, "changelog") }];
      if (!inPlace(deploy)) return [...list, { name: "deploy-checks", folder: linked ? target : path.join(away, "deploy-checks") }];
      if (kind === "a link to a skill deleted since") return list;
      if (kind === "a link to a skill with another inside") list.push({ name: "rollback", folder: path.join(place, "rollback") });
      return [...list, { name: kind === "a link to a skill renamed since" ? "release-checks" : "deploy-checks", folder: place }];
    };
    engine.scan();
    const before = files();
    for (const order of orders) {
      const label = `${where} folder, changelog moved for ${changelog}, deploy-checks is ${kind} moved for ${deploy}: ${order.join(", ")}`;
      const set = { operations: order.map((step) => steps[step]) };
      const review = engine.plugins.check(set);
      assert.deepEqual(review.refusals, [], label);
      const shown = review.steps.find((step) => step.op.op === "add")!;
      assert.deepEqual(sorted(shown.agent!.skills!), sorted(reads(order)), `the review, ${label}`);
      assert.match(shown.text, new RegExp(` · ${reads(order).length} skills? · `), label);
      const applied = engine.plugins.apply(set, review.digest);
      const loads = engine.installed({ harness: "orbit" }).map(({ name, directory }) => ({ name, folder: directory }));
      assert.deepEqual(sorted(loads), order.includes("pause Orbit") ? [] : sorted(reads(order)), `what Orbit reads, ${label}`);
      engine.plugins.undo(applied.id);
      assert.deepEqual(files(), before, `after Undo, ${label}`);
    }
  }
}

const startsWith = (changelogs: Owner[]) => KINDS.flatMap((kind) => changelogs.flatMap((changelog) => OWNERS.map((deploy) => ({ changelog, deploy, kind }))));

test("a set that swaps readers of Claude Code's skill folder applies as reviewed and can be undone, in every order and wherever its skills were moved", (t) => {
  swapEverywhere(t, "Claude Code's", startsWith(OWNERS), SWAPS);
});

test("a set that removes Kimi Code and gives its own skill folder to another agent applies as reviewed and can be undone", (t) => {
  swapEverywhere(t, "Kimi Code's own", startsWith([undefined]), SWAPS);
});

test("a set that removes an added agent and gives its own skill folder to another applies as reviewed and can be undone", (t) => {
  const starts = (["comet", undefined] as const).flatMap((changelog) => (["comet", undefined] as const).map((deploy) => ({ changelog, deploy, kind: "a folder" as const })));
  swapEverywhere(t, "Comet's own", starts, SWAPS.filter((order) => order.includes("remove Comet") && order.indexOf("remove Comet") < order.indexOf("add Orbit")));
});

// docs/plugins.md: "If the folders or the list change, review the proposal again".
test("a swap that puts a skill back is still refused, with nothing changed, when another program changes the folder's other skills during Apply", (t) => {
  const changes: Record<string, (skills: string) => void> = {
    "adds a skill": (skills) => write(path.join(skills, "extra"), "extra"),
    "deletes a skill": (skills) => fs.rmSync(path.join(skills, "code-review"), { recursive: true }),
    "renames a skill": (skills) => write(path.join(skills, "code-review"), "review-code"),
  };
  for (const [what, change] of Object.entries(changes)) for (const swap of ordersOf(["remove Kimi", "add Orbit"])) {
    let wentBack: boolean | undefined;
    const { homes, engine, skills, steps, switchOff } = setup(t, FOLDERS["Claude Code's"], { beforeWrite() {
      if (wentBack !== undefined) return;
      wentBack = fs.existsSync(path.join(skills, "changelog"));
      change(skills);
    } });
    for (const name of ["changelog", "code-review"]) write(path.join(skills, name), name);
    switchOff("changelog", "kimi");
    engine.createProfile("Daily");
    // The switch is what gives the other program its moment, after both steps of the swap.
    const set = { operations: [...swap.map((step) => steps[step]), { op: "switch", id: "profile:Daily", enabled: true }] };
    const kept = () => ["plugins.json", "profiles.json", "plugin-history.json", "disabled/manifest.json", "disabled/claude/changelog/SKILL.md", "library/installed--claude/pack.json"]
      .map((file) => fs.readFileSync(path.join(homes.packdeck, file), "utf8"));
    const before = kept();
    const label = `${what}: ${swap.join(", ")}`;
    assert.throws(() => engine.plugins.apply(set, engine.plugins.check(set).digest), /Orbit folders or skills changed during Apply/, label);
    assert.equal(wentBack, true, label);
    assert.deepEqual(kept(), before, label);
    assert.equal(fs.existsSync(path.join(skills, "changelog")), false, label);
  }
});

// A scan lists a folder once, under the first of its names, so putting one back can hide the other or be hidden by it.
test("a swap applies when the skill it puts back and a link beside it are one folder", (t) => {
  for (const linkName of ["a-link", "notes"]) for (const linkedLater of [false, true]) for (const swap of ordersOf(["remove Kimi", "add Orbit"])) {
    const { engine, skills, steps, switchOff } = setup(t, FOLDERS["Claude Code's"]);
    write(path.join(skills, "changelog"), "changelog");
    const link = () => linkTo(path.join(skills, "changelog"), path.join(skills, linkName));
    if (!linkedLater) link();
    const listed = () => {
      engine.scan();
      return engine.installed({ harness: "orbit" }).map(({ name }) => name);
    };
    engine.scan();
    switchOff(engine.installed({ harness: "kimi" })[0].relativePath!, "kimi");
    if (linkedLater) link();
    const set = { operations: swap.map((step) => steps[step]) };
    engine.plugins.apply(set, engine.plugins.check(set).digest);
    assert.deepEqual(listed(), ["changelog"], `${linkName} ${linkedLater ? "linked while it was away" : "linked before"}: ${swap.join(", ")}`);
  }
});

// Where the disk ignores letter case, the new agent can name the removed agent's own folder otherwise than its skill's record does.
test("a swap applies as reviewed when the new agent spells the folder in other capitals", (t) => {
  const { root, engine, skills, steps, switchOff } = setup(t, FOLDERS["Comet's own"]);
  const spelled = path.join(root, ".Comet", "Skills");
  if (!fs.existsSync(spelled)) return t.skip("this volume tells letter case apart");
  for (const name of ["changelog", "code-review"]) write(path.join(skills, name), name);
  switchOff("changelog", "comet");
  const orbit = steps["add Orbit"] as { manifest: { skills: { path: string }[] } };
  orbit.manifest.skills[0].path = spelled;
  const set = { operations: [steps["remove Comet"], orbit] };
  const review = engine.plugins.check(set);
  const expected = [`changelog in ${path.join(spelled, "changelog")}`, `code-review in ${path.join(spelled, "code-review")}`];
  assert.deepEqual(sorted(review.steps[1].agent!.skills!), expected);
  engine.plugins.apply(set, review.digest);
  assert.deepEqual(sorted(engine.installed({ harness: "orbit" }).map(({ name, directory }) => ({ name, folder: directory }))), expected);
});
