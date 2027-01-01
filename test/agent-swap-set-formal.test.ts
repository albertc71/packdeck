// Intent: a report that a set which removes an agent and adds another reading the same skill folder passed its review and was
// always refused by Apply once Packdeck had moved a skill in that folder away. The rule: whenever the review of such a set
// passes, Apply goes through, in any order of its steps; the review lists exactly the skills the new agent then reads, each in
// the folder it is then in; and Undo puts every file back. A later report is held to the same rule: the review never ended
// once a pipe had taken the place of the file that a moved skill's SKILL.md leads to, and with a folder there Apply was
// always refused.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";
import { servePipe } from "./serve-pipe.ts";

type Owner = "kimi" | "comet" | undefined;
type Kind = "a folder" | "a folder whose linked SKILL.md was renamed since" | "a folder whose linked SKILL.md was deleted since" | "a link" | "a link to a skill renamed since" | "a link to a skill deleted since" | "a link to a skill with another inside" | Stray;
type Stray = "a folder whose linked SKILL.md became a pipe since" | "a folder whose linked SKILL.md became an empty folder since" | "a folder whose linked SKILL.md became a folder of skills since";
type Step = "remove Kimi" | "remove Comet" | "remove the folder's record" | "add Orbit" | "pause Orbit";
type Skill = { name: string; folder: string };

// Comet is an agent the person added. It shares the first two folders and alone reads the third.
const FOLDERS = {
  "Claude Code's": { at: ".claude/skills", root: "claude" },
  "Kimi Code's own": { at: ".kimi/skills", root: "kimi" },
  "Comet's own": { at: ".comet/skills", root: "agent-comet-0" },
};
const OWNERS: Owner[] = [undefined, "kimi", "comet"];
const KINDS: Kind[] = ["a folder", "a folder whose linked SKILL.md was renamed since", "a folder whose linked SKILL.md was deleted since", "a link", "a link to a skill renamed since", "a link to a skill deleted since", "a link to a skill with another inside"];
const STRAYS: Stray[] = ["a folder whose linked SKILL.md became a pipe since", "a folder whose linked SKILL.md became an empty folder since", "a folder whose linked SKILL.md became a folder of skills since"];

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
  const switchOff = (relativePath: string, harness: string, anyway = false) => {
    engine.scan();
    engine.toggleInstalledSkill({ packId: `installed:${folder.root}`, relativePath, harness, enabled: false, anyway });
  };
  const files = () => Object.fromEntries(fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => !entry.isDirectory())
    .map((entry) => path.join(entry.parentPath, entry.name)).sort()
    .map((file) => {
      const info = fs.lstatSync(file);
      return [path.relative(root, file), info.isSymbolicLink() ? `link to ${fs.readlinkSync(file)}` : info.isFile() ? fs.readFileSync(file, "utf8") : "a pipe"];
    }));
  const checkSwap = (expected: Skill[], description: string) => {
    engine.scan();
    const before = files();
    for (const order of ordersOf(["remove Kimi", "add Orbit"])) {
      const label = `${description}: ${order.join(", ")}`;
      const set = { operations: order.map((step) => steps[step]) };
      const review = engine.plugins.check(set);
      assert.deepEqual(review.refusals, [], label);
      assert.deepEqual(review.steps.find((step) => step.op.op === "add")!.agent!.skills, expected, `review, ${label}`);
      const applied = engine.plugins.apply(set, review.digest);
      const installed = engine.installed({ harness: "orbit" }).map(({ name, directory }) => ({ name, folder: directory }));
      assert.deepEqual(installed, expected, `installed, ${label}`);
      engine.plugins.undo(applied.id);
      assert.deepEqual(files(), before, `after Undo, ${label}`);
    }
  };
  return { root, homes, engine, skills, steps, switchOff, files, checkSwap };
}

const sorted = (skills: Skill[]) => skills.map(({ name, folder }) => `${name} in ${folder}`).sort();

function swapEverywhere(t: TestContext, where: keyof typeof FOLDERS, starts: { changelog: Owner; deploy: Owner; kind: Kind }[], orders: Step[][]) {
  const folder = FOLDERS[where];
  for (const { changelog, deploy, kind } of starts) {
    const { root, homes, engine, skills, steps, switchOff, files } = setup(t, folder);
    const target = path.join(root, "team", "deploy-checks");
    const linked = kind.startsWith("a link");
    const linkedText = kind.startsWith("a folder whose");
    if (linkedText && !canLinkFiles(t, root)) continue;
    const renamed = kind.endsWith("renamed since");
    const deleted = kind.endsWith("deleted since");
    write(path.join(skills, "changelog"), "changelog");
    write(linked || linkedText ? target : path.join(skills, "deploy-checks"), "deploy-checks");
    if (linkedText) {
      fs.mkdirSync(path.join(skills, "deploy-checks"));
      fs.symlinkSync(path.relative(path.join(skills, "deploy-checks"), path.join(target, "SKILL.md")), path.join(skills, "deploy-checks", "SKILL.md"), "file");
    }
    if (kind === "a link to a skill with another inside") write(path.join(target, "rollback"), "rollback");
    if (linked) linkTo(target, path.join(skills, "deploy-checks"));
    if (changelog) switchOff("changelog", changelog);
    if (deploy) switchOff("deploy-checks", deploy);
    if (renamed) write(target, "release-checks");
    if (deleted) fs.rmSync(target, { recursive: true });
    const became = /became (.+) since$/.exec(kind)?.[1];
    if (became) {
      const file = path.join(target, "SKILL.md");
      const putPipe = became === "a pipe" ? servePipe(t, root, text("deploy-checks")) : undefined;
      if (became === "a pipe" && !putPipe) continue;
      fs.rmSync(file);
      if (putPipe) putPipe(file);
      else fs.mkdirSync(file);
      if (became === "a folder of skills") {
        write(file, "release-checks");
        write(path.join(file, "rollback"), "rollback");
      }
    }

    // What Orbit reads once the set is done. A skill that stays away is named by Packdeck's record of it.
    const reads = (order: Step[]): Skill[] => {
      const inPlace = (owner: Owner) => !owner || order.includes("remove the folder's record") || order.includes(owner === "kimi" ? "remove Kimi" : "remove Comet");
      const away = path.join(homes.packdeck, "disabled", folder.root);
      const place = path.join(skills, "deploy-checks");
      const list = [{ name: "changelog", folder: path.join(inPlace(changelog) ? skills : away, "changelog") }];
      if (!inPlace(deploy)) return [...list, { name: "deploy-checks", folder: linked ? target : path.join(away, "deploy-checks") }];
      if (became === "a folder of skills") return [...list, { name: "release-checks", folder: path.join(place, "SKILL.md") }, { name: "rollback", folder: path.join(place, "SKILL.md", "rollback") }];
      if (deleted || became) return list;
      if (kind === "a link to a skill with another inside") list.push({ name: "rollback", folder: path.join(place, "rollback") });
      return [...list, { name: renamed ? "release-checks" : "deploy-checks", folder: place }];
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

const startsWith = (changelogs: Owner[], kinds = KINDS) => kinds.flatMap((kind) => changelogs.flatMap((changelog) => OWNERS.map((deploy) => ({ changelog, deploy, kind }))));

test("a set that swaps readers of Claude Code's skill folder applies as reviewed and can be undone, in every order and wherever its skills were moved", (t) => {
  swapEverywhere(t, "Claude Code's", startsWith(OWNERS), SWAPS);
});

test("a set that swaps readers of Claude Code's skill folder applies as reviewed and can be undone when a pipe or a folder took the place of a moved skill's linked SKILL.md", (t) => {
  swapEverywhere(t, "Claude Code's", startsWith([undefined], STRAYS), SWAPS);
});

test("a set that removes Kimi Code and gives its own skill folder to another agent applies as reviewed and can be undone", (t) => {
  swapEverywhere(t, "Kimi Code's own", startsWith([undefined]), SWAPS);
});

test("a set that removes an added agent and gives its own skill folder to another applies as reviewed and can be undone", (t) => {
  const starts = (["comet", undefined] as const).flatMap((changelog) => (["comet", undefined] as const).map((deploy) => ({ changelog, deploy, kind: "a folder" as const })));
  swapEverywhere(t, "Comet's own", starts, SWAPS.filter((order) => order.includes("remove Comet") && order.indexOf("remove Comet") < order.indexOf("add Orbit")));
});

// docs/plugins.md: "If the folders or the list change, review the proposal again".
test("a swap that puts a skill back is still refused when another program changes any of the folder's skills during Apply", (t) => {
  // Each is given the skill to change: one that stayed in the folder, or what the skill put back really is.
  const changes: Record<string, (skill: string) => void> = {
    "adds a skill inside": (skill) => write(path.join(skill, "extra"), "extra"),
    "deletes it": (skill) => fs.rmSync(skill, { recursive: true }),
    "renames it": (skill) => write(skill, "another-name"),
    "puts a link to a skill of the same name there": (skill) => {
      const elsewhere = path.join(path.dirname(path.dirname(skill)), "elsewhere", path.basename(skill));
      fs.cpSync(skill, elsewhere, { recursive: true });
      fs.rmSync(skill, { recursive: true });
      linkTo(elsewhere, skill);
    },
  };
  for (const changed of ["code-review", "changelog"]) for (const linked of [false, true]) for (const [what, change] of Object.entries(changes)) for (const swap of ordersOf(["remove Kimi", "add Orbit"])) {
    let wentBack: boolean | undefined;
    let left: unknown[] = [];
    const { root, homes, engine, skills, steps, switchOff, files } = setup(t, FOLDERS["Claude Code's"], { beforeWrite() {
      if (wentBack !== undefined) return;
      wentBack = fs.existsSync(path.join(skills, "changelog"));
      change(changed === "changelog" ? changelog : path.join(skills, changed));
      if (changed === "changelog" && !linked) left = inPlace();
    } });
    const inPlace = () => Object.entries(files()).filter(([file]) => path.join(root, file).startsWith(path.join(skills, "changelog")));
    const changelog = linked ? path.join(root, "team", "changelog") : path.join(skills, "changelog");
    write(changelog, "changelog");
    if (linked) linkTo(changelog, path.join(skills, "changelog"));
    write(path.join(skills, "code-review"), "code-review");
    switchOff("changelog", "kimi");
    engine.createProfile("Daily");
    // The switch is what gives the other program its moment, after both steps of the swap.
    const set = { operations: [...swap.map((step) => steps[step]), { op: "switch", id: "profile:Daily", enabled: true }] };
    const kept = () => ["plugins.json", "profiles.json", "plugin-history.json", "disabled/manifest.json", "library/installed--claude/pack.json", ...(linked ? [] : ["disabled/claude/changelog/SKILL.md"])]
      .map((file) => fs.readFileSync(path.join(homes.packdeck, file), "utf8"));
    const before = kept();
    const label = `${what}, ${changed}, changelog is ${linked ? "a link" : "a folder"}: ${swap.join(", ")}`;
    assert.throws(() => engine.plugins.apply(set, engine.plugins.check(set).digest), /Orbit folders or skills changed during Apply/, label);
    assert.equal(wentBack, true, label);
    assert.deepEqual(kept(), before, label);
    // The skill is away again, except where that would throw away what the other program made of its folder.
    assert.deepEqual(inPlace(), left, label);
  }
});

// A scan lists a folder once, under the first of its names, so putting one back can hide the other or be hidden by it.
test("a swap applies, and its review lists the skill once, when the skill it puts back and a link beside it are one folder", (t) => {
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
    const label = `${linkName} ${linkedLater ? "linked while it was away" : "linked before"}: ${swap.join(", ")}`;
    const review = engine.plugins.check(set);
    assert.deepEqual(review.steps.find((step) => step.op.op === "add")!.agent!.skills!.map(({ name }) => name), ["changelog"], label);
    engine.plugins.apply(set, review.digest);
    assert.deepEqual(listed(), ["changelog"], label);
  }
});

test("the review of a swap lists skills that share a name in the order the new agent has them", (t) => {
  const { engine, skills, steps, switchOff } = setup(t, FOLDERS["Claude Code's"]);
  for (const folder of ["ours", "theirs"]) write(path.join(skills, folder), "changelog");
  switchOff("ours", "kimi");
  const set = { operations: [steps["remove Kimi"], steps["add Orbit"]] };
  const review = engine.plugins.check(set);
  const expected = [path.join(skills, "ours"), path.join(skills, "theirs")];
  assert.deepEqual(review.steps[1].agent!.skills!.map(({ folder }) => folder), expected);
  engine.plugins.apply(set, review.digest);
  assert.deepEqual(engine.installed({ harness: "orbit" }).map(({ directory }) => directory), expected);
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

// The reported swap can also return the linked skill. Without a name line the first path determines its name,
// so even the right number of skills can leave Apply refusing every review.
test("a swap reviews a returning skill once under the first link to it, even when both skills were moved", (t) => {
  for (const kind of ["moved folder", "moved link", "still installed"]) for (const named of [false, true]) {
    const { root, skills, switchOff, checkSwap } = setup(t, FOLDERS["Claude Code's"]);
    const deploy = path.join(skills, "deploy-checks");
    const source = kind === "moved link" ? path.join(root, "team", "deploy") : deploy;
    const target = path.join(skills, "release-checks");
    write(source, "deploy-checks");
    write(target, "release-checks");
    if (!named) fs.writeFileSync(path.join(target, "SKILL.md"), "Check the release notes.\n");
    if (kind === "moved link") linkTo(source, deploy);
    const link = () => linkTo(target, path.join(source, "release"));
    if (kind !== "still installed") {
      link();
      switchOff("deploy-checks", "kimi", true);
    }
    switchOff("release-checks", "kimi");
    if (kind === "still installed") link();
    const expected = [{ name: "deploy-checks", folder: deploy }, { name: named ? "release-checks" : "release", folder: path.join(deploy, "release") }];
    checkSwap(expected, `${kind}, ${named ? "named" : "unnamed"}`);
  }
});

// A reported swap failed after Switch off anyway moved a skill whose folder links to another skill. The link may
// resolve differently in quarantine, and a skill also visible beside the moved one must be listed only once.
test("a swap reviews the skills reached through a moved folder's links where they will return, applies and undoes", (t) => {
  for (const relative of [false, true]) for (const depth of [0, 1]) for (const state of ["present", "missing", "shared"]) {
    const { root, homes, skills, switchOff, checkSwap } = setup(t, FOLDERS["Claude Code's"]);
    if (relative && process.platform === "win32" && !canLinkFiles(t, root)) continue;
    const deploy = path.join(skills, "deploy-checks");
    const parent = depth ? path.join(deploy, "tools") : deploy;
    const target = path.join(root, "team", "release");
    const link = path.join(parent, "checks");
    write(deploy, "deploy-checks");
    write(target, "release-checks");
    write(path.join(target, "rollback"), "rollback");
    fs.mkdirSync(parent, { recursive: true });
    if (relative) fs.symlinkSync(path.relative(parent, target), link, "dir");
    else linkTo(target, link);
    const shared = path.join(skills, "all-checks");
    if (state === "shared") linkTo(target, shared);
    switchOff("deploy-checks", "kimi", true);
    if (relative) write(path.join(homes.packdeck, "team", "release"), "unrelated");
    if (state === "missing") fs.rmSync(target, { recursive: true });
    const folder = state === "shared" ? shared : link;
    const expected = [{ name: "deploy-checks", folder: deploy }];
    if (state !== "missing") expected.push({ name: "release-checks", folder }, { name: "rollback", folder: path.join(folder, "rollback") });
    checkSwap(expected, `${relative ? "relative" : "absolute"} at depth ${depth}, ${state}`);
  }
});

// Two rarer layouts traced after that repair. A moved skill that links back to a folder it lies in made the review show
// other skills through that link, though Apply's scan is already in that folder and does not follow it.
test("a swap reviews every skill in the folder the new agent reads it in when a moved skill links back above itself", (t) => {
  for (const linked of [false, true]) for (const relative of [false, true]) for (const depth of [0, 1]) for (const above of ["the skills folder", "the folder above it", ...(depth ? ["its own parent"] : [])]) {
    const { root, skills, switchOff, checkSwap } = setup(t, FOLDERS["Claude Code's"]);
    if (relative && process.platform === "win32" && !canLinkFiles(t, root)) continue;
    const parent = depth ? path.join(skills, "tools") : skills;
    const deploy = path.join(parent, "deploy-checks");
    const release = path.join(parent, "release-checks");
    const source = linked ? path.join(root, "team", "deploy") : deploy;
    const target = above === "the skills folder" ? skills : above === "its own parent" ? parent : path.dirname(skills);
    write(path.join(skills, "changelog"), "changelog");
    write(release, "release-checks");
    write(source, "deploy-checks");
    if (relative) fs.symlinkSync(path.relative(source, target), path.join(source, "back"), "dir");
    else linkTo(target, path.join(source, "back"));
    if (linked) linkTo(source, deploy);
    switchOff(path.relative(skills, deploy).split(path.sep).join("/"), "kimi", true);
    const expected = [
      { name: "changelog", folder: path.join(skills, "changelog") },
      { name: "deploy-checks", folder: deploy },
      { name: "release-checks", folder: release },
    ];
    checkSwap(expected, `${linked ? "moved link" : "moved folder"} at depth ${depth}, ${relative ? "relative" : "absolute"} link to ${above}`);
  }
});

// A skill switched on again inside an off folder makes that folder exist, holding only the skill. Its links were looked
// for among the moved files instead, so the review missed what they lead to and Apply refused.
test("a swap follows the links of a skill switched on again inside a folder that is still off", (t) => {
  for (const linked of [false, true]) for (const relative of [false, true]) for (const link of ["a skill, named", "a skill, unnamed", "its SKILL.md"]) {
    const { root, engine, skills, switchOff, checkSwap } = setup(t, FOLDERS["Claude Code's"]);
    const own = link === "its SKILL.md";
    if ((own || (relative && process.platform === "win32")) && !canLinkFiles(t, root)) continue;
    const deploy = path.join(skills, "deploy-checks");
    const inner = path.join(deploy, "rollback");
    const source = linked ? path.join(root, "team", "rollback") : inner;
    const third = path.join(skills, "release-notes");
    write(deploy, "deploy-checks");
    fs.mkdirSync(source, { recursive: true });
    if (linked) linkTo(source, inner);
    if (own) {
      const file = path.join(deploy, "rollback.md");
      fs.writeFileSync(file, text("rollback"));
      fs.symlinkSync(relative ? path.relative(source, file) : file, path.join(source, "SKILL.md"), "file");
    } else {
      write(source, "rollback");
      write(third, "release-notes");
      if (link === "a skill, unnamed") fs.writeFileSync(path.join(third, "SKILL.md"), "Write the release notes.\n");
      if (relative) fs.symlinkSync(path.relative(source, third), path.join(source, "changes"), "dir");
      else linkTo(third, path.join(source, "changes"));
    }
    switchOff("deploy-checks/rollback", "kimi", true);
    switchOff("deploy-checks", "kimi", true);
    if (!own) switchOff("release-notes", "kimi", true);
    engine.scan();
    engine.toggleInstalledSkill({ packId: `installed:claude`, relativePath: "deploy-checks/rollback", harness: "kimi", enabled: true });
    const expected = [{ name: "deploy-checks", folder: deploy }, { name: "rollback", folder: inner }];
    if (link === "a skill, unnamed") expected.unshift({ name: "changes", folder: path.join(inner, "changes") });
    if (link === "a skill, named") expected.splice(1, 0, { name: "release-notes", folder: path.join(inner, "changes") });
    checkSwap(expected, `${linked ? "a linked" : "a folder"} skill switched on, ${relative ? "relative" : "absolute"} link to ${link}`);
  }
});

// A skill switched on again stands on disk at the place its off folder returns to, and Apply's scan reads the two as one.
// A link from the moved files back into that place made the review list the skill under the link.
test("a swap reviews a skill switched on again inside an off folder where Apply will scan it when that folder links back into itself", (t) => {
  for (const relative of [false, true]) for (const [at, to] of [["", "itself"], ["tools", "itself"], ["tools", "the folder above it"]]) {
    const { root, engine, skills, switchOff, checkSwap } = setup(t, FOLDERS["Claude Code's"]);
    if (relative && process.platform === "win32" && !canLinkFiles(t, root)) continue;
    const deploy = path.join(skills, "deploy-checks");
    const holds = path.join(deploy, at);
    const inner = path.join(holds, "rollback");
    write(deploy, "deploy-checks");
    write(inner, "rollback");
    const target = to === "itself" ? holds : deploy;
    if (relative) fs.symlinkSync(path.relative(holds, target) || ".", path.join(holds, "back"), "dir");
    else linkTo(target, path.join(holds, "back"));
    const rollback = path.relative(skills, inner).split(path.sep).join("/");
    switchOff(rollback, "kimi", true);
    switchOff("deploy-checks", "kimi", true);
    engine.scan();
    engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: rollback, harness: "kimi", enabled: true });
    checkSwap([{ name: "deploy-checks", folder: deploy }, { name: "rollback", folder: inner }], `${relative ? "relative" : "absolute"} link in ${at || "the folder"} to ${to}`);
  }
});

// A follow-up to those: the review scanned each moved folder on its own, so a link from outside into a folder that is only
// partly there showed it only that part. The other part was listed elsewhere, and under another name Apply refused.
test("a swap reads a link into a folder that is only partly there as the new agent will", (t) => {
  for (const state of ["one skill inside switched on again", "nothing switched on again", "the folder itself stays off"]) for (const target of ["the folder", "a plain folder in it"]) for (const linkName of ["a-link", "z-link"]) for (const named of [false, true]) for (const relative of [false, true]) {
    const { root, homes, engine, skills, switchOff, checkSwap } = setup(t, FOLDERS["Claude Code's"]);
    if (relative && process.platform === "win32" && !canLinkFiles(t, root)) continue;
    const deploy = path.join(skills, "deploy-checks");
    const tools = path.join(deploy, "tools");
    write(deploy, "deploy-checks");
    if (!named) fs.writeFileSync(path.join(deploy, "SKILL.md"), "Check the deploy.\n");
    const rollback = path.join(tools, "rollback");
    const checklist = path.join(tools, "checklist");
    write(rollback, "rollback");
    switchOff("deploy-checks/tools/rollback", "kimi");
    // Made once rollback is away, or the link would keep it from being switched off.
    write(checklist, "checklist");
    if (relative) fs.symlinkSync(path.relative(checklist, rollback), path.join(checklist, "before"), "dir");
    else linkTo(rollback, path.join(checklist, "before"));
    switchOff("deploy-checks/tools/checklist", "kimi", true);
    const staysOff = state === "the folder itself stays off";
    switchOff("deploy-checks", staysOff ? "comet" : "kimi");
    if (state === "one skill inside switched on again") {
      engine.scan();
      engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "deploy-checks/tools/rollback", harness: "kimi", enabled: true });
    }
    const link = path.join(skills, linkName);
    const leadsTo = target === "the folder" ? deploy : tools;
    if (relative) fs.symlinkSync(path.relative(skills, leadsTo), link, "dir");
    else linkTo(leadsTo, link);
    // The new agent meets names in order, and lists a folder under the first one that leads to it.
    const first = linkName === "a-link";
    const readsTools = !first ? tools : target === "the folder" ? path.join(link, "tools") : link;
    const readsDeploy = first && target === "the folder" ? link : deploy;
    const apart = path.join(homes.packdeck, "disabled", ".nested", "claude");
    checkSwap([
      { name: "checklist", folder: path.join(readsTools, "checklist") },
      staysOff ? { name: "deploy-checks", folder: path.join(apart, fs.readdirSync(apart)[0]) }
        : { name: named ? "deploy-checks" : path.basename(readsDeploy), folder: readsDeploy },
      { name: "rollback", folder: path.join(readsTools, "checklist", "before") },
    ].sort((left, right) => left.name.localeCompare(right.name)), `${relative ? "relative" : "absolute"} ${linkName} to ${target}, ${named ? "named" : "unnamed"}, ${state}`);
  }
});

// Intent: a review found that a link was read by its spelling when its target steps back (..) through another link or a file,
// or ends in a separator, so Apply refused links that agents open. What the disk says before the switch is the expected answer.
test("a swap reads a link whose target steps back through another link or a file as the disk does", (t) => {
  const targets = ["team/../lint", "deploy-checks/shared/../lint", "gone/../deploy-checks", "deploy-checks/SKILL.md/../../deploy-checks", "deploy-checks/shared/../../.claude/skills/deploy-checks", "./deploy-checks//"];
  for (const target of targets) {
    const { root, skills, switchOff, checkSwap } = setup(t, FOLDERS["Claude Code's"]);
    if (process.platform === "win32" && !canLinkFiles(t, root)) return;
    const deploy = path.join(skills, "deploy-checks");
    const lint = path.join(root, "other", "lint");
    fs.mkdirSync(path.join(root, "other", "team"), { recursive: true });
    write(lint, "lint");
    linkTo(path.join(root, "other", "team"), path.join(skills, "team"));
    write(deploy, "deploy-checks");
    linkTo(path.join(root, "other", "team"), path.join(deploy, "shared"));
    const link = path.join(skills, "a-link");
    fs.symlinkSync(target, link, "dir");
    let leadsTo: string | undefined;
    try { leadsTo = fs.statSync(link).isDirectory() ? fs.realpathSync.native(link) : undefined; } catch { /* It leads nowhere. */ }
    fs.unlinkSync(link);
    switchOff("deploy-checks", "kimi");
    fs.symlinkSync(target, link, "dir");
    if (process.platform !== "win32") {
      // No file opens by a path that ends in a separator, so this is no skill.
      fs.mkdirSync(path.join(skills, "release-notes"));
      fs.symlinkSync("../deploy-checks/SKILL.md/", path.join(skills, "release-notes", "SKILL.md"), "file");
    }
    checkSwap([
      { name: "deploy-checks", folder: leadsTo === deploy ? link : deploy },
      ...leadsTo === lint ? [{ name: "lint", folder: link }] : [],
    ], target);
  }
});

// Intent: a link goes back with the text it was written with, so the review must follow that text, not the folder it led to
// when its skill was switched off. Windows drops team unread, so there the two never differ.
test("a swap reads a link it puts back by its own text when the folder that text steps through leads elsewhere since", { skip: process.platform === "win32" }, (t) => {
  const { root, skills, switchOff, checkSwap } = setup(t, FOLDERS["Claude Code's"]);
  for (const place of ["former", "other"]) {
    fs.mkdirSync(path.join(root, place, "team"), { recursive: true });
    write(path.join(root, place, "lint"), `${place}-lint`);
  }
  const team = path.join(skills, "team"), lint = path.join(skills, "lint");
  linkTo(path.join(root, "former", "team"), team);
  fs.symlinkSync("team/../lint", lint, "dir");
  switchOff("lint", "kimi");
  fs.unlinkSync(team);
  linkTo(path.join(root, "other", "team"), team);
  checkSwap([{ name: "other-lint", folder: lint }], "team leads elsewhere");
});

// Intent: a review found that a folder in parts was read with its names in another order than the disk gives them, so an
// unnamed skill that two names lead to took a different one than after Apply. Windows and Linux each order one pair so.
test("a swap lists an unnamed skill under the same one of two names whatever order the disk gives them in", (t) => {
  for (const [linkName, folderName] of [["a-link", "Deploy-checks"], ["\uFF83\uFF9E\uFF8C\uFF9F\uFF9B\uFF72", "\u{1F680}-deploy"]]) {
    const { engine, skills, switchOff, checkSwap } = setup(t, FOLDERS["Claude Code's"]);
    const deploy = path.join(skills, folderName);
    write(deploy, "deploy-checks");
    fs.writeFileSync(path.join(deploy, "SKILL.md"), "Check the deploy.\n");
    write(path.join(deploy, "rollback"), "rollback");
    switchOff(`${folderName}/rollback`, "kimi");
    switchOff(folderName, "kimi");
    engine.scan();
    engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: `${folderName}/rollback`, harness: "kimi", enabled: true });
    linkTo(deploy, path.join(skills, linkName));
    checkSwap([{ name: folderName, folder: deploy }, { name: "rollback", folder: path.join(deploy, "rollback") }], `${linkName} beside ${folderName}`);
  }
});
