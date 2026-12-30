// Intent, from a defect report: packdeck scan never ended in a home where ~/.claude/skills/team is a link to another folder and
// ~/.claude/skills/lint a link written team/../lint, a skill that agents open. Under another name the scan ended and did
// not list the skill. Before 26.15, Node's own realpathSync drops team and the .. after it unread, so that link leads back
// to itself. VISION.md: "Failures are named, never guessed", and Packdeck puts every change back exactly.
// Rule: a scan ends and lists the skill in every folder the system opens from the skills folder, each once.
// Bounded check: every link text of one to three steps over nine names, relative and as a full path.
// Rule: while a skill is off, it is listed and each file in it reads as before the switch, and a link that led nowhere
// still leads nowhere.
// Bounded check: every link text of one to four steps over eight names that ends in a file, for the links inside a skill,
// and of one to three steps over six names, for a linked skill, with each other skill they step through on and off.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { emptiedAgentFolders, foldersToLeaveOut, isLeftOut, leavingOut } from "../src/closed-folders.ts";
import { openEngine } from "../src/engine.ts";
import { scanNativePlugins } from "../src/native-plugins.ts";
import { defaultHomes, homesFromEnv } from "../src/paths.ts";
import { filesInLostFolders } from "../src/plugin-writes.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { agentFiles, agentFolders } from "./agent-folders.ts";
import { commandHome } from "./command-home.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

const skip = process.platform === "win32" && "Windows drops a name and the .. after it before it opens a path, so such a link leads to itself there";

function write(file: string, name: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---\nname: ${name}\ndescription: Checks a change before review\n---\n\nRead the project's instructions first.\n`);
}

function link(place: string, text: string) {
  fs.mkdirSync(path.dirname(place), { recursive: true });
  fs.symlinkSync(text, place);
}

// Three folders down, so that three steps back stay inside the scratch folder.
function homeIn(t: TestContext): string {
  const home = path.join(scratchFolder(t, "packdeck-stepping-"), "disk", "people", "morgan");
  fs.mkdirSync(path.join(home, "bin"), { recursive: true });
  return home;
}

// A lookup that never returns also stops every timer in its process, so Packdeck runs in a child that the limit ends.
function inChild<T>(home: string, body: string, ...args: string[]): T {
  const imports = [
    ["src/engine.ts", "engineFromEnv"], ["src/panel-requests.ts", "createPanelRequests"], ["src/paths.ts", "homesFromEnv"],
    ["src/skills.ts", "discoverSkills, linksBefore, readSkillFile"], ["src/store.ts", "loadQuarantine, rootSkills"],
    ["desktop/src/file-watcher.ts", "createLiveWatcher, readsForWatchEnv"],
  ].map(([file, names]) => `import { ${names} } from ${JSON.stringify(new URL(`../${file}`, import.meta.url).href)};`);
  const script = `import fs from "node:fs";\nimport path from "node:path";\n${imports.join("\n")}\nconst [home, ...args] = process.argv.slice(1);\n${body}`;
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script, home, ...args], {
    env: fileOnlyEnv(home), encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 1 << 26,
  });
  assert.equal(child.error, undefined, "Packdeck ended by itself within 30 seconds");
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout) as T;
}

test("a scan ends and lists each skill the system opens, whatever link text of up to three steps leads there", { skip }, (t) => {
  const home = homeIn(t);
  const skills = path.join(home, ".claude", "skills");
  for (const folder of ["other/lint", "other/plain", "other/team/in", ".claude/skills/plain"]) write(path.join(home, folder, "SKILL.md"), folder.replaceAll("/", "-"));
  fs.writeFileSync(path.join(skills, "file"), "");
  link(path.join(skills, "team"), path.join(home, "other", "team"));
  link(path.join(skills, "hop"), "team/../plain");
  const names = ["team", "hop", "plain", "lint", "in", "file", "gone", "..", "."];
  const result = inChild<{ texts: number; leadToLint: number; wrong: unknown[] }>(home, `
const skills = path.join(home, ".claude", "skills");
const place = path.join(skills, "lint");
// Which folders hold a skill, asked of the system alone.
const opened = () => {
  const seen = new Set(), found = [];
  const visit = (folder) => {
    if (seen.has(folder)) return;
    seen.add(folder);
    for (const name of fs.readdirSync(folder)) {
      const entry = path.join(folder, name);
      let info;
      try { info = fs.statSync(entry); } catch { continue; }
      if (info.isDirectory()) visit(fs.realpathSync.native(entry));
      else if (name === "SKILL.md") found.push(folder);
    }
  };
  visit(skills);
  return found.sort();
};
const result = { texts: 0, leadToLint: 0, wrong: [] };
const tryText = (text) => {
  fs.rmSync(place, { force: true });
  fs.symlinkSync(text, place);
  const listed = discoverSkills(skills, "installed:claude", "local", true, undefined, { rootId: "claude" });
  const real = listed.map((skill) => fs.realpathSync.native(skill.directory)).sort();
  const expected = opened();
  const misled = listed.filter((skill) => skill.isSymlink && skill.symlinkTarget !== fs.realpathSync.native(skill.directory));
  result.texts++;
  if (expected.includes(path.join(home, "other", "lint"))) result.leadToLint++;
  if (JSON.stringify(real) !== JSON.stringify(expected) || misled.length) result.wrong.push({ text, listed: real, expected, misled: misled.map((skill) => skill.symlinkTarget) });
};
const names = JSON.parse(args[0]);
const grow = (steps) => {
  if (steps.length) for (const text of [steps.join("/"), skills + "/" + steps.join("/")]) tryText(text);
  if (steps.length < 3) for (const name of names) grow([...steps, name]);
};
grow([]);
process.stdout.write(JSON.stringify(result));`, JSON.stringify(names));
  assert.deepEqual(result.wrong.slice(0, 3), []);
  assert.equal(result.texts, 2 * (9 + 81 + 729));
  assert.ok(result.leadToLint > 0, "some link texts lead to the skill lint");
});

// Each skills folder holds the link as `name`, and team, the link it steps back through.
function homeWithLint(t: TestContext, name: string): string {
  const home = homeIn(t);
  write(path.join(home, "other", "lint", "SKILL.md"), "lint");
  fs.mkdirSync(path.join(home, "other", "team"));
  for (const agent of [".claude", ".agents"]) {
    link(path.join(home, agent, "skills", "team"), path.join(home, "other", "team"));
    link(path.join(home, agent, "skills", name), "team/../lint");
  }
  fs.mkdirSync(path.join(home, ".codex"));
  fs.writeFileSync(path.join(home, ".codex", "config.toml"), `[[skills.config]]\npath = ${JSON.stringify(path.join(home, "other", "lint", "SKILL.md"))}\nenabled = false\n`);
  return home;
}

for (const name of ["lint", "a-lint"]) {
  test(`the panel, doctor, dedupe, loadout and plugin list each end and find the skill behind a link named ${name}`, { skip }, (t) => {
    const home = homeWithLint(t, name);
    const read = inChild<{ installed: unknown; codex: unknown; findings: unknown; duplicatesFrom: unknown; loaded: unknown; plugins: number }>(home, `
const requests = createPanelRequests(engineFromEnv(process.env));
const { installed } = requests["packdeck.snapshot"]();
const inClaude = (rows) => rows.find((row) => row.harness === "claude");
process.stdout.write(JSON.stringify({
  installed: installed.map(({ name, directory, symlinkTarget }) => ({ name, directory, symlinkTarget })),
  codex: installed.flatMap(({ states }) => states).filter(({ harness }) => harness === "codex").map(({ status }) => status),
  findings: requests["packdeck.doctor"]({}).findings,
  duplicatesFrom: inClaude(requests["packdeck.dedupe"]({}).harnesses).activeItems.map(({ identity }) => identity.realPath),
  loaded: inClaude(requests["packdeck.loadout"]({}).agents).entries.map(({ name, sourcePath, resolution }) => ({ name, sourcePath, resolution })),
  plugins: requests["packdeck.nativePlugins.list"]().plugins.length,
}));`);
    const at = (agent: string) => path.join(home, agent, "skills", name);
    const target = path.join(home, "other", "lint");
    assert.deepEqual(read, {
      installed: [".claude", ".agents"].map((agent) => ({ name: "lint", directory: at(agent), symlinkTarget: target })),
      codex: ["off-external"],
      findings: [],
      duplicatesFrom: [target],
      loaded: [{ name: "lint", sourcePath: at(".claude"), resolution: "active" }],
      plugins: 0,
    });
  });
}

test("the instruction scan finds the same linked skill when the rules folder shares the skills folder", { skip }, (t) => {
  const home = homeWithLint(t, "a-lint");
  link(path.join(home, ".claude", "rules"), "skills");
  const rules = inChild<string[]>(home, `
const report = createPanelRequests(engineFromEnv(process.env))["packdeck.instructions.list"]();
process.stdout.write(JSON.stringify(report.files.filter((file) => file.category === "modular-rule" && file.readable).map((file) => file.canonicalPath)));`);
  assert.deepEqual(rules, [path.join(home, "other", "lint", "SKILL.md")]);
});

test("a skills folder that is itself such a link is scanned, listed and watched for changes", { skip }, (t) => {
  const home = homeIn(t);
  write(path.join(home, "other", "skills", "lint", "SKILL.md"), "lint");
  fs.mkdirSync(path.join(home, "other", "dots"));
  link(path.join(home, ".claude", "dots"), path.join(home, "other", "dots"));
  link(path.join(home, ".claude", "skills"), "dots/../skills");
  const read = inChild<{ installed: unknown; watched: string[] }>(home, `
const { installed } = createPanelRequests(engineFromEnv(process.env))["packdeck.snapshot"]();
const watched = [];
const watcher = createLiveWatcher({
  reads: () => readsForWatchEnv(process.env), onChange: () => {},
  watchDir: (folder) => { watched.push(folder); return { close: () => {}, unref: () => {} }; }, fileWatch: { watchFile: () => () => {} },
});
watcher.start();
process.stdout.write(JSON.stringify({ installed: installed.map(({ name, directory }) => ({ name, directory })), watched }), () => process.exit(0));`);
  assert.deepEqual(read.installed, [{ name: "lint", directory: path.join(home, ".claude", "skills", "lint") }]);
  assert.ok(read.watched.includes(path.join(home, "other", "skills")), `watched: ${read.watched.join(", ")}`);
});

for (const name of ["lint", "a-lint"]) {
  test(`switching a skill and a subagent off and on again leaves their links named ${name} opening the same files`, { skip }, (t) => {
    const home = homeWithLint(t, name);
    // Kimi reads .agents too, and its switch moves the links in both.
    fs.rmSync(path.join(home, ".agents"), { recursive: true });
    fs.mkdirSync(path.join(home, ".kimi-code"));
    write(path.join(home, "other", "lint.md"), "lint");
    const agents = path.join(home, ".claude", "agents");
    link(path.join(agents, "team"), path.join(home, "other", "team"));
    link(path.join(agents, `${name}.md`), "team/../lint.md");
    const read = inChild<{ off: unknown; listedOff: unknown; on: unknown; listedOn: unknown }>(home, `
const requests = createPanelRequests(engineFromEnv(process.env));
const places = args.map((place) => path.join(home, ".claude", place));
const leads = () => places.map((place) => { try { return fs.realpathSync.native(place); } catch (error) { return error.code; } });
const listed = () => requests["packdeck.snapshot"]().installed.map(({ name, quarantined }) => ({ name, quarantined }));
const [agent] = requests["packdeck.agents.list"]({ sourceKind: "installed" });
const turn = (enabled) => {
  requests["packdeck.skill.switchMany"]({ items: [{ name: "lint", enabled, packId: "installed:claude", harness: "kimi" }] });
  requests["packdeck.agents.toggle"]({ id: agent.id, enabled, harness: "claude" });
  return [leads(), listed()];
};
const [off, listedOff] = turn(false);
const [on, listedOn] = turn(true);
process.stdout.write(JSON.stringify({ off, listedOff, on, listedOn }));`, `skills/${name}`, `agents/${name}.md`);
    assert.deepEqual(read, {
      off: ["ENOENT", "ENOENT"],
      listedOff: [{ name: "lint", quarantined: true }],
      on: [path.join(home, "other", "lint"), path.join(home, "other", "lint.md")],
      listedOn: [{ name: "lint", quarantined: false }],
    });
  });
}

// Cursor has no setting that leaves one skill out, so its switch moves the skill's folder away.
const switchCursor = `
const engine = engineFromEnv(process.env);
const root = homesFromEnv(process.env).skillRoots.find(({ id }) => id === "cursor");
const turn = (names, enabled) => engine.skillSwitchMany(names.map((name) => ({ name, enabled, packId: "installed:cursor", harness: "cursor", anyway: true })));
`;

test("each file of a skill that is off reads as before, whatever link text of up to four steps leads there", { skip }, (t) => {
  const home = homeIn(t);
  const skills = path.join(home, ".cursor", "skills");
  for (const folder of [".cursor/skills/review", ".cursor/skills/style", "other/kit", "other/base"]) write(path.join(home, folder, "SKILL.md"), path.basename(folder));
  // kit steps back through base, a skill that is switched with it.
  link(path.join(skills, "base"), path.join(home, "other", "base"));
  link(path.join(skills, "kit"), `${skills}/base/../kit`);
  link(path.join(skills, "review", "team"), path.join(home, "other", "team"));
  link(path.join(skills, "review", "docs", "notes.md"), "../../style/notes.md");
  for (const folder of [".cursor", ".cursor/skills", ".cursor/skills/review", ".cursor/skills/style", "other", "other/kit", "other/team"]) {
    fs.mkdirSync(path.join(home, folder), { recursive: true });
    fs.writeFileSync(path.join(home, folder, "notes.md"), `Notes in ${folder}\n`);
  }
  const names = ["team", "docs", "kit", "style", "notes.md", "gone", "..", "."];
  const result = inChild<{ links: number; opened: number; wrong: unknown[]; lists: unknown[] }>(home, `${switchCursor}
const review = path.join(root.path, "review");
const files = [];
const grow = (steps) => {
  const text = [...steps, "notes.md"].join("/");
  for (const target of [text, review + "/" + text]) {
    const file = "link-" + files.length + ".md";
    fs.symlinkSync(target, path.join(review, file));
    files.push({ file, target });
  }
  if (steps.length < 3) for (const name of JSON.parse(args[0])) grow([...steps, name]);
};
grow([]);
const attempt = (read) => { try { return read(); } catch { return null; } };
for (const each of files) each.before = attempt(() => fs.readFileSync(path.join(review, each.file), "utf8"));
const list = (skills) => skills.map(({ name, directory, symlinkTarget }) => ({ name, directory, symlinkTarget }));
const live = JSON.stringify(list(rootSkills(root, [])));
const result = { links: files.length, opened: files.filter(({ before }) => before !== null).length, wrong: [], lists: [] };
for (const others of [[], ["style"], ["kit", "base"], ["style", "kit", "base"]]) {
  turn(["review", ...others], false);
  const off = loadQuarantine(path.join(home, ".packdeck"));
  const { directory } = rootSkills(root, off).find(({ name }) => name === "review");
  const ledTo = linksBefore(off);
  for (const { file, target, before } of files) {
    const now = attempt(() => readSkillFile(directory, file, ledTo));
    if (now !== before) result.wrong.push({ others, target, before, now });
  }
  if (JSON.stringify(list(rootSkills(root, [], undefined, off))) !== live) result.lists.push(others);
  turn(["review", ...others], true);
}
process.stdout.write(JSON.stringify(result));`, JSON.stringify(names));
  assert.deepEqual({ wrong: result.wrong.length, first: result.wrong.slice(0, 5) }, { wrong: 0, first: [] });
  assert.deepEqual(result.lists, [], "Apply's review lists the skills as they were");
  assert.equal(result.links, 2 * (1 + 8 + 64 + 512));
  assert.ok(result.opened > 0, "some link texts lead to a file");
});

for (const place of ["lint", "a-lint"]) {
  test(`a linked skill that is off is listed and read as before, whatever link text of up to three steps ${place} holds`, { skip }, (t) => {
    const home = homeIn(t);
    const skills = path.join(home, ".cursor", "skills");
    write(path.join(home, "other", "kit", "SKILL.md"), "kit");
    write(path.join(home, "other", "lint", "SKILL.md"), "lint");
    fs.writeFileSync(path.join(home, "other", "lint", "rules.md"), "One rule per line\n");
    link(path.join(skills, "kit"), path.join(home, "other", "kit"));
    fs.mkdirSync(path.join(home, "other", "team"));
    link(path.join(skills, "team"), path.join(home, "other", "team"));
    // Dropping the step back from a-lint's text names this one.
    if (place !== "lint") write(path.join(skills, "lint", "SKILL.md"), "lint-here");
    const result = inChild<{ tried: number; wrong: unknown[] }>(home, `${switchCursor}
const [place, names, rules] = args;
const at = path.join(root.path, place);
const result = { tried: 0, wrong: [] };
const look = () => {
  const { directory, symlinkTarget, quarantined } = engine.installed().find(({ name }) => name === "lint") ?? {};
  let read;
  try { read = engine.read("installed:cursor", "lint", "rules.md").text; } catch (error) { read = error.message; }
  return { directory, symlinkTarget, quarantined, read };
};
const texts = [];
const grow = (steps) => {
  if (steps.length) texts.push(steps.join("/"), root.path + "/" + steps.join("/"));
  if (steps.length < 3) for (const name of JSON.parse(names)) grow([...steps, name]);
};
grow([]);
const lint = path.join(home, "other", "lint");
const list = (back) => JSON.stringify(rootSkills(root, [], undefined, back).map(({ name, directory, symlinkTarget }) => ({ name, directory, symlinkTarget })));
for (const text of texts) {
  fs.rmSync(at, { force: true });
  fs.symlinkSync(text, at);
  try { if (fs.realpathSync.native(at) !== lint) continue; } catch { continue; }
  result.tried++;
  for (const order of [["lint"], ["lint", "kit"], ["kit", "lint"]]) {
    engine.scan();
    const live = list();
    turn(order, false);
    const off = look();
    const reviewed = list(loadQuarantine(path.join(home, ".packdeck")));
    turn(order, true);
    const on = look();
    const back = fs.readlinkSync(at);
    const expected = (quarantined) => JSON.stringify({ directory: quarantined ? lint : at, symlinkTarget: lint, quarantined, read: rules });
    if (JSON.stringify(off) !== expected(true) || JSON.stringify(on) !== expected(false) || reviewed !== live || (path.isAbsolute(text) && back !== text)) {
      result.wrong.push({ text, order, off, on, back, reviewed });
    }
  }
}
process.stdout.write(JSON.stringify(result));`, place, JSON.stringify(["kit", "team", "lint", "gone", "..", "."]), "One rule per line\n");
    assert.deepEqual({ wrong: result.wrong.length, first: result.wrong.slice(0, 4) }, { wrong: 0, first: [] });
    assert.ok(result.tried > 0, "some link texts lead to the skill lint");
  });
}

test("a subagent folder that is off opens the same file, and its link comes back as it was written", { skip }, (t) => {
  const home = homeIn(t);
  // Packdeck shows a subagent's text only from the agents' own folders.
  const shared = path.join(home, ".agents", "shared");
  write(path.join(shared, "lint", "agent.md"), "lint");
  fs.mkdirSync(path.join(shared, "team"));
  const agents = path.join(home, ".gemini", "config", "agents");
  link(path.join(agents, "team"), path.join(shared, "team"));
  link(path.join(agents, "lint"), `${agents}/team/../lint`);
  const read = inChild<{ off: string; opened: string; back: string }>(home, `
const requests = createPanelRequests(engineFromEnv(process.env));
const [place] = args;
const [{ id }] = requests["packdeck.agents.list"]({ sourceKind: "installed" });
const turn = (enabled) => requests["packdeck.agents.toggle"]({ id, enabled, harness: "antigravity" });
turn(false);
const off = (() => { try { return String(fs.lstatSync(place).isSymbolicLink()); } catch (error) { return error.code; } })();
const opened = requests["packdeck.agents.read"]({ id }).body.trim();
turn(true);
process.stdout.write(JSON.stringify({ off, opened, back: fs.readlinkSync(place) }));`, path.join(agents, "lint"));
  assert.deepEqual(read, { off: "ENOENT", opened: "Read the project's instructions first.", back: `${agents}/team/../lint` });
});

test("an agent's folder that is such a link and leads nowhere is left out of a switch by the place it leads to as well", { skip }, (t) => {
  const home = homeIn(t);
  fs.mkdirSync(path.join(home, "other", "dots"), { recursive: true });
  link(path.join(home, "dots"), path.join(home, "other", "dots"));
  link(path.join(home, ".cursor"), "dots/../cursor");
  const closed = { path: path.join(home, ".cursor"), error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }) };
  assert.equal(leavingOut([closed], () => isLeftOut(path.join(home, "other", "cursor", "skills", "lint"))), true);
});

test("an agent's folder whose link steps back from a folder that is gone leaves no other agent's folder out of a switch", { skip }, (t) => {
  const home = homeIn(t);
  link(path.join(home, ".cursor"), "gone/../.claude");
  const closed = { path: path.join(home, ".cursor"), error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }) };
  const leftOut = (folder: string) => leavingOut([closed], () => isLeftOut(path.join(home, folder, "skills", "lint")));
  assert.deepEqual({ cursor: leftOut(".cursor"), claude: leftOut(".claude") }, { cursor: true, claude: false });
});

test("an agent's folder whose link steps back is named as empty only where the system finds an empty folder", { skip }, (t) => {
  const home = homeIn(t);
  const at = (...names: string[]) => path.join(home, ...names);
  fs.mkdirSync(at("other", "dots"), { recursive: true });
  link(at("dots"), at("other", "dots"));
  // Read by its spelling, this one leads back to itself.
  link(at(".cursor"), "dots/../.cursor");
  link(at(".claude"), "dots/../claude");
  fs.mkdirSync(at("claude"));
  // The drive this one leads into is out.
  link(at(".codex"), "dots/../drive/codex");
  fs.mkdirSync(at("other", "drive"));
  fs.mkdirSync(at(".packdeck"));
  const files = Object.fromEntries([".cursor", ".claude", ".codex"].map((folder) => [folder, { path: at(folder, "hooks.json") }]));
  fs.writeFileSync(at(".packdeck", "state.json"), JSON.stringify({ files }));
  assert.deepEqual(foldersToLeaveOut(at(".packdeck"), defaultHomes(home)).map(({ path }) => path), [at(".codex")]);
});

// README, Skills: if the link a .. steps back through is on a disconnected drive, Restore must still name the
// missing or empty folder and keep its record until it can put the agent's files back.
test("Restore keeps the record when the link before a parent step is on the missing drive", { skip }, (t) => {
  for (const gap of ["missing", "empty"]) {
    const { home, engine, skill } = agentFolders(t);
    const drive = path.join(home, "media", "disk");
    const agent = path.join(home, ".claude");
    const away = path.join(home, "disconnected");
    fs.mkdirSync(path.join(drive, "work", "team"), { recursive: true });
    fs.writeFileSync(path.join(home, "media", "readme.txt"), "Where drives go\n");
    fs.renameSync(agent, path.join(drive, "work", "claude"));
    link(path.join(drive, "team"), "work/team");
    link(agent, "media/disk/team/../claude");
    skill("team/skills/sprint-notes", "Writes the notes of a sprint");
    const original = agentFiles(home);
    engine.createProfile("Daily");
    engine.addToProfile("Daily", engine.add(path.join(home, "team")).id);
    engine.on("Daily");
    fs.renameSync(drive, away);
    if (gap === "empty") fs.mkdirSync(drive);
    const notices = engine.restore();
    assert.ok(notices.some((line) => line.startsWith(`Packdeck found ${agent} ${gap},`)), notices.join("\n"));
    if (gap === "empty") fs.rmdirSync(drive);
    assert.equal(fs.existsSync(drive), false);
    fs.renameSync(away, drive);
    engine.restore();
    assert.deepEqual(agentFiles(home), original);
  }
});

// Stepping back through a file fails with ENOTDIR. It says nothing about the availability of the recorded folder.
test("Restore does not skip an intact folder when the link before a parent step now leads to a file", { skip }, (t) => {
  const { home, homes, engine, skill, write } = agentFolders(t);
  const dots = path.join(home, "dots");
  const folder = path.join(home, "other", "claude");
  write("other/file.txt", "Notes\n");
  fs.renameSync(homes.claude, folder);
  link(homes.claude, "other/claude");
  const settings = path.join(folder, "settings.json");
  const original = fs.readFileSync(settings, "utf8");
  skill("team/skills/sprint-notes", "Writes the notes of a sprint");
  engine.createProfile("Daily");
  engine.addToProfile("Daily", engine.add(path.join(home, "team")).id);
  engine.on("Daily");
  assert.notEqual(fs.readFileSync(settings, "utf8"), original);
  fs.unlinkSync(homes.claude);
  link(dots, "other/file.txt");
  link(homes.claude, "dots/../claude");
  assert.deepEqual(foldersToLeaveOut(homes.packdeck, homes, true).map(({ path }) => path), []);
  engine.restore();
  assert.equal(fs.readFileSync(settings, "utf8"), original);
});

test("a hook that another agent reads through a link that steps back is not switched for one agent alone", { skip }, async (t) => {
  const { home, write, packdeck } = commandHome(t, "packdeck-stepping-hook-");
  write(".codex/hooks/check.sh", "#!/bin/sh\nnpm run lint\n");
  fs.mkdirSync(path.join(home, ".codex", "parts"));
  link(path.join(home, ".copilot", "parts"), path.join(home, ".codex", "parts"));
  const borrowed = path.join(home, ".copilot", "hooks", "borrowed.sh");
  for (const text of ["../parts/../hooks/check.sh", `${home}/.copilot/parts/../hooks/check.sh`]) {
    fs.rmSync(borrowed, { force: true });
    link(borrowed, text);
    const hooks = JSON.parse((await packdeck("hooks", "--json")).stdout) as Array<{ id: string; sourceFile: string }>;
    const { id, sourceFile } = hooks.find((hook) => hook.id.startsWith("codex:"))!;
    const { status, stderr } = await packdeck("hooks", "off", id, "--harness", "codex");
    assert.deepEqual({ status, stderr }, {
      status: 1, stderr: `hook ${id} comes from ${sourceFile}, which codex and copilot read, so it cannot be switched for codex alone; nothing was changed`,
    }, text);
    assert.equal(fs.readFileSync(borrowed, "utf8"), "#!/bin/sh\nnpm run lint\n");
  }
});

test("a plugin folder that steps back out of the plugin into a closed folder is named as leading outside", { skip: skip || readsEverything }, (t) => {
  const home = homeIn(t);
  const homes = defaultHomes(home);
  const plugin = path.join(homes.claude, "plugins", "cache", "acme", "tidy", "1.0.0");
  const vault = path.join(home, "other", "vault");
  fs.mkdirSync(path.join(vault, "manifest"), { recursive: true });
  fs.mkdirSync(path.join(home, "other", "kit"));
  link(path.join(plugin, "kit"), path.join(home, "other", "kit"));
  link(path.join(plugin, ".claude-plugin"), "kit/../vault/manifest");
  fs.writeFileSync(path.join(homes.claude, "plugins", "installed_plugins.json"), JSON.stringify({
    version: 2, plugins: { "tidy@acme": [{ scope: "user", installPath: plugin, version: "1.0.0" }] },
  }));
  const allowAgain = denyRead(vault);
  let found;
  try { found = scanNativePlugins(homes).plugins.find(({ id }) => id.includes("tidy")); } finally { allowAgain(); }
  assert.deepEqual(found?.warnings, ["Skipped .claude-plugin/ symlink outside plugin root"]);
});

test("a plugin lists a subagent whose link steps back only where the system opens it, and names a link stopped by a closed folder", { skip: skip || readsEverything }, (t) => {
  const home = homeIn(t);
  const homes = defaultHomes(home);
  const vault = path.join(home, "other", "vault");
  fs.mkdirSync(path.join(vault, "kit"), { recursive: true });
  fs.mkdirSync(path.join(homes.claude, "plugins"), { recursive: true });
  const installed = ["open", "gone", "closed"].map((kit) => {
    const plugin = path.join(homes.claude, "plugins", "cache", "acme", kit, "1.0.0");
    write(path.join(plugin, "agents", "review.md"), "review");
    write(path.join(plugin, "drafts", "lint.md"), "lint");
    link(path.join(plugin, "agents", "lint.md"), "../kit/../drafts/lint.md");
    if (kit === "open") fs.mkdirSync(path.join(plugin, "kit"));
    if (kit === "closed") link(path.join(plugin, "kit"), path.join(vault, "kit"));
    return [`${kit}@acme`, [{ scope: "user", installPath: plugin, version: "1.0.0" }]];
  });
  fs.writeFileSync(path.join(homes.claude, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: Object.fromEntries(installed) }));
  const allowAgain = denyRead(vault);
  let found;
  try { found = scanNativePlugins(homes).plugins; } finally { allowAgain(); }
  assert.deepEqual(Object.fromEntries(found.map(({ name, parts, warnings }) => [name, { agents: parts.agents, warnings }])), {
    open: { agents: ["lint", "review"], warnings: [] },
    gone: { agents: ["review"], warnings: [] },
    closed: { agents: ["review"], warnings: ["Could not open agents/lint.md/ (permission denied, EACCES); anything inside it is missing here"] },
  });
});

test("a stepping link onto an empty mount or missing drive keeps standalone and pre-upgrade Grok records including shared leaf suffixes and linked parents", { skip }, async (t) => {
  for (const scenario of [
    { label: "empty mount, pre-existing", existed: true, preUpgrade: false, missingDrive: false, sharedLeaf: false, backslash: false },
    { label: "empty mount, created", existed: false, preUpgrade: false, missingDrive: false, sharedLeaf: false, backslash: false },
    { label: "empty mount, pre-upgrade without agent", existed: true, preUpgrade: true, missingDrive: false, sharedLeaf: false, backslash: false },
    { label: "empty mount, pre-upgrade shared leaf suffix", existed: true, preUpgrade: true, missingDrive: false, sharedLeaf: true, backslash: false },
    { label: "empty mount, pre-upgrade backslash folder name", existed: true, preUpgrade: true, missingDrive: false, sharedLeaf: false, backslash: true },
    { label: "missing drive, pre-upgrade without agent", existed: true, preUpgrade: true, missingDrive: true, sharedLeaf: false, backslash: false },
  ] as const) {
    await t.test(scenario.label, (st) => {
      const { home, homes, engine, skill, write, snapshot } = agentFolders(st);
      const away = path.join(home, "disconnected");
      const mountDir = scenario.missingDrive ? path.join(home, "media", "disk") : homes.agents!;
      if (scenario.missingDrive) {
        fs.mkdirSync(mountDir, { recursive: true });
        fs.writeFileSync(path.join(home, "media", "readme.txt"), "Where drives go\n");
      }
      const grokSuffix = scenario.sharedLeaf ? "grok/home" : scenario.backslash ? "grok\\home" : "grok";
      const grokDir = path.join(mountDir, ...grokSuffix.split("/"));
      fs.mkdirSync(path.dirname(grokDir), { recursive: true });
      fs.mkdirSync(path.join(mountDir, "real-team"), { recursive: true });
      fs.renameSync(homes.grok, grokDir);
      if (scenario.sharedLeaf || scenario.backslash) {
        const codexSuffix = scenario.sharedLeaf ? "codex/home" : "codex\\home";
        const codexDir = path.join(mountDir, ...codexSuffix.split("/"));
        fs.mkdirSync(path.dirname(codexDir), { recursive: true });
        fs.renameSync(homes.codex, codexDir);
        link(homes.codex, `${path.relative(home, mountDir)}/team/../${codexSuffix}`);
      }
      const relGrok = path.relative(home, grokDir);
      write(`${relGrok}/agents/my.reviewer.md`, "---\nname: my.reviewer\ndescription: Reviews pull requests\n---\n\nCheck edge cases.\n");
      const grokConfig = path.join(grokDir, "config.toml");
      const originalConfig = 'model = "grok-4"\n';
      if (scenario.existed) fs.writeFileSync(grokConfig, originalConfig);
      link(path.join(mountDir, "team"), "real-team");
      link(homes.grok, `${path.relative(home, mountDir)}/team/../${grokSuffix}`);
      skill("team/skills/sprint-notes", "Writes the notes of a sprint");
      engine.createProfile("Daily");
      engine.addToProfile("Daily", engine.add(path.join(home, "team")).id);

      const grokSubagent = engine.agents({ harness: "grok" }).find((agent) => agent.name === "my.reviewer");
      assert.ok(grokSubagent, `${scenario.label}: Grok subagent should be listed`);
      engine.toggleAgent(grokSubagent.id, false);
      engine.toggleAgent(grokSubagent.id, true);

      const statePath = path.join(homes.packdeck, "state.json");
      if (scenario.preUpgrade) {
        // Earlier versions wrote no agent field on standalone journals, and toggling back on clears entries without agentHomes.
        const raw = JSON.parse(fs.readFileSync(statePath, "utf8")) as { files: Record<string, { agent?: string }> };
        for (const book of Object.values(raw.files)) delete book.agent;
        fs.writeFileSync(statePath, JSON.stringify(raw, null, 2) + "\n");
      }
      const beforeAway = JSON.parse(fs.readFileSync(statePath, "utf8")) as { files: Record<string, { path: string; entries: unknown[]; created: boolean; agent?: string }>; agentHomes?: unknown };
      assert.equal(beforeAway.agentHomes, undefined, scenario.label);
      const liveBook = Object.values(beforeAway.files).find((book) => book.path === grokConfig);
      assert.ok(liveBook && liveBook.entries.length === 0 && liveBook.created === !scenario.existed, scenario.label);
      if (!scenario.preUpgrade) assert.equal(liveBook.agent, "grok", scenario.label);

      fs.renameSync(mountDir, away);
      if (!scenario.missingDrive) fs.mkdirSync(mountDir);
      const expectedWord = scenario.missingDrive ? "missing" : "empty";
      if (!scenario.missingDrive) {
        const shown = emptiedAgentFolders(homes.packdeck, homes, { showing: true }).map(({ path }) => path);
        assert.ok(shown.includes(homes.grok), `${scenario.label}: expected ${homes.grok} in emptied folders: ${shown.join(", ")}`);
        if (scenario.sharedLeaf || scenario.backslash) assert.equal(shown.includes(homes.codex), false, `${scenario.label}: unrecorded Codex link should not be marked empty`);
        const grokAgent = snapshot().agents.find((agent) => agent.id === "grok")!;
        assert.ok(grokAgent.emptiedFolders?.includes(homes.grok), `${scenario.label}: sidebar should mark Grok emptied`);
      }

      const claudeBefore = fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8");
      const switched = engine.on("Daily");
      assert.ok(switched.effects.some((line) => line.startsWith(`Packdeck found ${homes.grok} ${expectedWord},`)), `${scenario.label}: ${switched.effects.join("\n")}`);
      assert.notEqual(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8"), claudeBefore, scenario.label);
      if (!scenario.missingDrive) assert.deepEqual(fs.readdirSync(mountDir), [], scenario.label);
      else assert.equal(fs.existsSync(mountDir), false, scenario.label);

      const restoreWhileAway = engine.restore();
      assert.ok(restoreWhileAway.some((line) => line.startsWith(`Packdeck found ${homes.grok} ${expectedWord},`)), `${scenario.label}: ${restoreWhileAway.join("\n")}`);
      const whileAway = JSON.parse(fs.readFileSync(statePath, "utf8")) as { files: Record<string, { path: string }> };
      assert.ok(Object.values(whileAway.files).some((book) => book.path === grokConfig), `${scenario.label}: journal dropped while away`);

      if (!scenario.missingDrive) fs.rmdirSync(mountDir);
      fs.renameSync(away, mountDir);
      const after = engine.restore();
      assert.equal(after.some((line) => line.startsWith(`Packdeck found ${homes.grok} ${expectedWord},`)), false, `${scenario.label}: ${after.join("\n")}`);
      if (scenario.existed) assert.equal(fs.readFileSync(grokConfig, "utf8"), originalConfig, scenario.label);
      else assert.equal(fs.existsSync(grokConfig), false, `${scenario.label}: created config.toml should be removed`);
      assert.deepEqual((JSON.parse(fs.readFileSync(statePath, "utf8")) as { files: Record<string, unknown> }).files, {}, scenario.label);
    });
  }

  for (const grokRoute of ["stepping-vs-vault", "direct-vs-vault", "direct-vs-same-mount"] as const) {
    await t.test(`unrelated broken stepping link neither vetoes nor steals a pre-upgrade Grok journal (${grokRoute})`, (st) => {
      const { home, homes, engine, skill, write, snapshot } = agentFolders(st);
      const agentsDir = homes.agents!;
      const away = path.join(home, "disconnected");
      const grokDir = path.join(agentsDir, "home");
      fs.mkdirSync(path.join(agentsDir, "real-team"), { recursive: true });
      fs.renameSync(homes.grok, grokDir);
      write(".agents/home/agents/my.reviewer.md", "---\nname: my.reviewer\ndescription: Reviews pull requests\n---\n\nCheck edge cases.\n");
      const grokConfig = path.join(grokDir, "config.toml");
      const originalConfig = 'model = "grok-4"\n';
      fs.writeFileSync(grokConfig, originalConfig);
      link(path.join(agentsDir, "team"), "real-team");
      link(homes.grok, grokRoute === "stepping-vs-vault" ? ".agents/team/../home" : ".agents/home");
      skill("team/skills/sprint-notes", "Writes the notes of a sprint");
      engine.createProfile("Daily");
      engine.addToProfile("Daily", engine.add(path.join(home, "team")).id);

      const grokSubagent = engine.agents({ harness: "grok" }).find((agent) => agent.name === "my.reviewer");
      assert.ok(grokSubagent, grokRoute);
      engine.toggleAgent(grokSubagent.id, false);
      engine.toggleAgent(grokSubagent.id, true);

      const statePath = path.join(homes.packdeck, "state.json");
      const raw = JSON.parse(fs.readFileSync(statePath, "utf8")) as { files: Record<string, { agent?: string }> };
      for (const book of Object.values(raw.files)) delete book.agent;
      fs.writeFileSync(statePath, JSON.stringify(raw, null, 2) + "\n");

      const vault = path.join(home, "vault");
      fs.mkdirSync(vault);
      fs.rmSync(homes.codex, { recursive: true, force: true });
      link(homes.codex, grokRoute === "direct-vs-same-mount" ? ".agents/team/../home" : "vault/missing/../home");
      fs.renameSync(agentsDir, away);
      fs.mkdirSync(agentsDir);

      const opened: string[] = [];
      const { opendirSync } = fs;
      const openMock = st.mock.method(fs, "opendirSync", (...args: Parameters<typeof opendirSync>) => {
        opened.push(String(args[0]));
        return opendirSync(...args);
      });
      let shown: string[];
      try {
        shown = emptiedAgentFolders(homes.packdeck, homes, { showing: true }).map(({ path }) => path);
      } finally {
        openMock.mock.restore();
      }
      assert.ok(shown.includes(homes.grok), `${grokRoute}: expected ${homes.grok} in emptied folders: ${shown.join(", ")}`);
      assert.equal(shown.includes(homes.codex), false, `${grokRoute}: unrelated Codex link should not be marked empty: ${shown.join(", ")}`);
      assert.equal(opened.includes(vault), false, `${grokRoute}: unrecorded vault should not be opened`);
      assert.ok(snapshot().agents.find((agent) => agent.id === "grok")?.emptiedFolders?.includes(homes.grok), grokRoute);

      const claudeBefore = fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8");
      const switched = engine.on("Daily");
      assert.ok(switched.effects.some((line) => line.startsWith(`Packdeck found ${homes.grok} empty,`)), `${grokRoute}: ${switched.effects.join("\n")}`);
      assert.equal(switched.effects.some((line) => line.startsWith(`Packdeck found ${homes.codex} `)), false, `${grokRoute}: ${switched.effects.join("\n")}`);
      assert.notEqual(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8"), claudeBefore, grokRoute);

      const restoreWhileAway = engine.restore();
      assert.ok(restoreWhileAway.some((line) => line.startsWith(`Packdeck found ${homes.grok} empty,`)), `${grokRoute}: ${restoreWhileAway.join("\n")}`);
      assert.equal(restoreWhileAway.some((line) => line.startsWith(`Packdeck found ${homes.codex} `)), false, `${grokRoute}: ${restoreWhileAway.join("\n")}`);
      const whileAway = JSON.parse(fs.readFileSync(statePath, "utf8")) as { files: Record<string, { path: string }> };
      assert.ok(Object.values(whileAway.files).some((book) => book.path === grokConfig), grokRoute);

      fs.rmdirSync(agentsDir);
      fs.renameSync(away, agentsDir);
      const after = engine.restore();
      assert.equal(after.some((line) => line.startsWith(`Packdeck found ${homes.grok} empty,`)), false, `${grokRoute}: ${after.join("\n")}`);
      assert.equal(fs.readFileSync(grokConfig, "utf8"), originalConfig, grokRoute);
      assert.deepEqual((JSON.parse(fs.readFileSync(statePath, "utf8")) as { files: Record<string, unknown> }).files, {}, grokRoute);
    });
  }

  await t.test("linked parent ending in .. keeps pre-upgrade Grok tail while refusing unrecorded parent links", (st) => {
    {
      const { home, skill, write } = agentFolders(st);
      const away = path.join(home, "disconnected");
      const mountDir = path.join(home, "media", "disk");
      const dotfiles = path.join(home, "dotfiles");
      const grokHome = path.join(dotfiles, "grok");
      const grokDir = path.join(mountDir, "grok");
      fs.mkdirSync(path.join(mountDir, "real-team"), { recursive: true });
      fs.rmSync(path.join(home, ".grok"), { recursive: true });
      fs.mkdirSync(grokDir, { recursive: true });
      write("media/disk/grok/agents/my.reviewer.md", "---\nname: my.reviewer\ndescription: Reviews pull requests\n---\n\nCheck edge cases.\n");
      const grokConfig = path.join(grokDir, "config.toml");
      const originalConfig = 'model = "grok-4"\n';
      fs.writeFileSync(grokConfig, originalConfig);
      link(path.join(mountDir, "team"), "real-team");
      link(dotfiles, "media/disk/team/..");
      const base = defaultHomes(home);
      const homes = {
        ...base,
        grok: grokHome,
        skillRoots: base.skillRoots.map((root) => root.id === "grok" ? { ...root, path: path.join(grokHome, "skills") } : root),
      };
      const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
      skill("team/skills/sprint-notes", "Writes the notes of a sprint");
      engine.createProfile("Daily");
      engine.addToProfile("Daily", engine.add(path.join(home, "team")).id);

      const grokSubagent = engine.agents({ harness: "grok" }).find((agent) => agent.name === "my.reviewer");
      assert.ok(grokSubagent);
      engine.toggleAgent(grokSubagent.id, false);
      engine.toggleAgent(grokSubagent.id, true);

      const statePath = path.join(homes.packdeck, "state.json");
      const raw = JSON.parse(fs.readFileSync(statePath, "utf8")) as { files: Record<string, { agent?: string }> };
      for (const book of Object.values(raw.files)) delete book.agent;
      fs.writeFileSync(statePath, JSON.stringify(raw, null, 2) + "\n");

      fs.renameSync(mountDir, away);
      fs.mkdirSync(mountDir);
      const shown = emptiedAgentFolders(homes.packdeck, homes, { showing: true }).map(({ path }) => path);
      assert.ok(shown.includes(dotfiles), `expected ${dotfiles} in emptied folders: ${shown.join(", ")}`);

      const claudeBefore = fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8");
      const switched = engine.on("Daily");
      assert.ok(switched.effects.some((line) => line.startsWith(`Packdeck found ${dotfiles} empty,`)), switched.effects.join("\n"));
      assert.notEqual(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8"), claudeBefore);

      const restoreWhileAway = engine.restore();
      assert.ok(restoreWhileAway.some((line) => line.startsWith(`Packdeck found ${dotfiles} empty,`)), restoreWhileAway.join("\n"));
      const whileAway = JSON.parse(fs.readFileSync(statePath, "utf8")) as { files: Record<string, { path: string }> };
      assert.ok(Object.values(whileAway.files).some((book) => book.path === grokConfig));

      fs.rmdirSync(mountDir);
      fs.renameSync(away, mountDir);
      const after = engine.restore();
      assert.equal(after.some((line) => line.startsWith(`Packdeck found ${dotfiles} empty,`)), false, after.join("\n"));
      assert.equal(fs.readFileSync(grokConfig, "utf8"), originalConfig);
      assert.deepEqual((JSON.parse(fs.readFileSync(statePath, "utf8")) as { files: Record<string, unknown> }).files, {});
    }

    {
      const { home, skill } = agentFolders(st);
      const away = path.join(home, "disconnected");
      const mountDir = path.join(home, "media", "disk");
      const dotfiles = path.join(home, "dotfiles");
      const grokHome = path.join(dotfiles, "grok");
      fs.mkdirSync(path.join(mountDir, "real-team"), { recursive: true });
      fs.rmSync(path.join(home, ".grok"), { recursive: true });
      link(path.join(mountDir, "team"), "real-team");
      link(dotfiles, "media/disk/team/..");
      const base = defaultHomes(home);
      const homes = {
        ...base,
        grok: grokHome,
        skillRoots: base.skillRoots.map((root) => root.id === "grok" ? { ...root, path: path.join(grokHome, "skills") } : root),
      };
      const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
      skill("team/skills/sprint-notes", "Writes the notes of a sprint");
      engine.createProfile("Daily");
      engine.addToProfile("Daily", engine.add(path.join(home, "team")).id);
      const claudeBefore = fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8");
      fs.renameSync(mountDir, away);
      fs.mkdirSync(mountDir);
      assert.throws(() => engine.on("Daily"), /Grok settings are protected/);
      assert.equal(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8"), claudeBefore);
    }
  });
});

test("a stepping link onto an empty or nonempty replacement keeps missing and empty Pi records without skipping an intact folder", { skip }, async (t) => {
  for (const replacement of ["empty", "empty-child", "nonempty", "nested-nonempty", "intact"] as const) {
    await t.test(replacement, (st) => {
      const { home, homes, engine, write, snapshot } = agentFolders(st);
      const disk = path.join(homes.agents!, "disk");
      const away = path.join(home, "disconnected");
      const piHome = homes.pi!;
      const piDir = path.join(disk, "pi");
      fs.mkdirSync(path.join(disk, "real-team"), { recursive: true });
      fs.renameSync(piHome, piDir);
      write(".agents/disk/pi/extensions/guard.ts", "export default function () {}\n");
      const settings = path.join(piDir, "settings.json");
      const originalSettings = "{}\n";
      fs.writeFileSync(settings, originalSettings);
      if (replacement === "nested-nonempty") {
        fs.mkdirSync(path.join(disk, "sub"), { recursive: true });
        link(path.join(disk, "sub", "team"), "../real-team");
        link(piHome, "../.agents/disk/sub/team/../pi");
      } else {
        link(path.join(disk, "team"), "real-team");
        link(piHome, "../.agents/disk/team/../pi");
      }
      const guard = snapshot().hooks.find((hook) => hook.rootId === "pi" && hook.name === "guard.ts");
      assert.ok(guard, `${replacement}: Pi extension should be listed`);
      engine.toggleHook(guard.id, false);
      assert.notEqual(fs.readFileSync(settings, "utf8"), originalSettings, replacement);

      if (replacement === "intact") {
        // Only the intermediate link vanished while the recorded Pi directory stayed intact, so Restore must still undo it.
        fs.unlinkSync(path.join(disk, "team"));
        const restored = engine.restore();
        assert.equal(restored.some((line) => line.startsWith(`Packdeck found ${piHome} `)), false, restored.join("\n"));
        assert.equal(fs.readFileSync(settings, "utf8"), originalSettings);
        assert.deepEqual((JSON.parse(fs.readFileSync(path.join(homes.packdeck, "state.json"), "utf8")) as { files: Record<string, unknown> }).files, {});
        return;
      }

      fs.renameSync(disk, away);
      fs.mkdirSync(disk);
      const hasMarker = replacement === "nonempty" || replacement === "nested-nonempty";
      if (hasMarker) fs.writeFileSync(path.join(disk, "marker.txt"), "keep\n");
      if (replacement === "empty-child") fs.mkdirSync(piDir);
      const expectedWord = hasMarker ? "missing" : "empty";
      if (replacement === "empty-child") {
        const shown = emptiedAgentFolders(homes.packdeck, homes, { showing: true }).map(({ path }) => path);
        assert.ok(shown.includes(piHome), `empty-child: expected ${piHome} in emptied folders: ${shown.join(", ")}`);
      }
      const restoreWhileAway = engine.restore();
      assert.ok(restoreWhileAway.some((line) => line.startsWith(`Packdeck found ${piHome} ${expectedWord},`)), `${replacement}: ${restoreWhileAway.join("\n")}`);
      const whileAway = JSON.parse(fs.readFileSync(path.join(homes.packdeck, "state.json"), "utf8")) as { files: Record<string, { path: string }> };
      assert.ok(Object.values(whileAway.files).some((book) => book.path === settings), replacement);

      if (hasMarker) {
        assert.equal(fs.readFileSync(path.join(disk, "marker.txt"), "utf8"), "keep\n");
        fs.unlinkSync(path.join(disk, "marker.txt"));
      }
      if (replacement === "empty-child") {
        assert.deepEqual(fs.readdirSync(piDir), []);
        fs.rmdirSync(piDir);
      }
      fs.rmdirSync(disk);
      fs.renameSync(away, disk);
      const after = engine.restore();
      assert.equal(after.some((line) => line.startsWith(`Packdeck found ${piHome} ${expectedWord},`)), false, `${replacement}: ${after.join("\n")}`);
      assert.equal(fs.readFileSync(settings, "utf8"), originalSettings, replacement);
      assert.deepEqual((JSON.parse(fs.readFileSync(path.join(homes.packdeck, "state.json"), "utf8")) as { files: Record<string, unknown> }).files, {}, replacement);
    });
  }

  for (const layout of ["disk-marker", "sub-marker", "sub-empty", "sub-empty-root-intact"] as const) {
    await t.test(`two live Pi journals across retargeted stepping destinations (${layout})`, (st) => {
      const { home, homes, engine, write, snapshot } = agentFolders(st);
      const disk = path.join(homes.agents!, "disk");
      const away = path.join(home, "disconnected");
      const piHome = homes.pi!;
      const subDir = path.join(disk, "sub");
      const subPiDir = path.join(subDir, "pi");
      const rootPiDir = path.join(disk, "pi");
      fs.mkdirSync(path.join(subDir, "nested", "real-team"), { recursive: true });
      fs.mkdirSync(path.join(subDir, "real-team"), { recursive: true });
      fs.renameSync(piHome, subPiDir);
      fs.mkdirSync(rootPiDir, { recursive: true });
      write(".agents/disk/sub/pi/extensions/guard-sub.ts", "export default function () {}\n");
      write(".agents/disk/pi/extensions/guard-root.ts", "export default function () {}\n");
      const subSettings = path.join(subPiDir, "settings.json");
      const rootSettings = path.join(rootPiDir, "settings.json");
      const originalSub = '{"scope":"sub"}\n';
      const originalRoot = '{"scope":"root"}\n';
      fs.writeFileSync(subSettings, originalSub);
      fs.writeFileSync(rootSettings, originalRoot);
      const teamLink = path.join(subDir, "team");
      link(teamLink, "nested/real-team");
      link(piHome, "../.agents/disk/sub/team/../../pi");

      const subGuard = snapshot().hooks.find((hook) => hook.rootId === "pi" && hook.name === "guard-sub.ts");
      assert.ok(subGuard);
      engine.toggleHook(subGuard.id, false);
      assert.notEqual(fs.readFileSync(subSettings, "utf8"), originalSub);

      fs.unlinkSync(teamLink);
      link(teamLink, "real-team");
      const rootGuard = snapshot().hooks.find((hook) => hook.rootId === "pi" && hook.name === "guard-root.ts");
      assert.ok(rootGuard);
      engine.toggleHook(rootGuard.id, false);
      assert.notEqual(fs.readFileSync(rootSettings, "utf8"), originalRoot);

      const statePath = path.join(homes.packdeck, "state.json");
      const beforeAway = Object.values((JSON.parse(fs.readFileSync(statePath, "utf8")) as { files: Record<string, { path: string }> }).files).map((book) => book.path).sort();
      assert.deepEqual(beforeAway, [rootSettings, subSettings].sort());

      if (layout === "sub-empty-root-intact") {
        fs.renameSync(subDir, away);
        fs.mkdirSync(subDir);
        const restorePartial = engine.restore();
        assert.ok(restorePartial.some((line) => line.startsWith(`Packdeck found ${piHome} empty,`)), restorePartial.join("\n"));
        assert.equal(fs.readFileSync(rootSettings, "utf8"), originalRoot);
        const kept = Object.values((JSON.parse(fs.readFileSync(statePath, "utf8")) as { files: Record<string, { path: string }> }).files).map((book) => book.path);
        assert.deepEqual(kept, [subSettings]);
        assert.deepEqual(fs.readdirSync(subDir), []);

        fs.rmdirSync(subDir);
        fs.renameSync(away, subDir);
        const after = engine.restore();
        assert.equal(after.some((line) => line.startsWith(`Packdeck found ${piHome} `)), false, after.join("\n"));
        assert.equal(fs.readFileSync(subSettings, "utf8"), originalSub);
        assert.deepEqual((JSON.parse(fs.readFileSync(statePath, "utf8")) as { files: Record<string, unknown> }).files, {});
        return;
      }

      fs.renameSync(disk, away);
      if (layout === "disk-marker") {
        fs.mkdirSync(disk);
        fs.writeFileSync(path.join(disk, "marker.txt"), "keep\n");
      } else if (layout === "sub-marker") {
        fs.mkdirSync(subDir, { recursive: true });
        fs.writeFileSync(path.join(subDir, "marker.txt"), "keep\n");
      } else {
        fs.mkdirSync(subDir, { recursive: true });
      }
      const expectedWord = layout === "sub-empty" ? "empty" : "missing";
      const restoreWhileAway = engine.restore();
      assert.ok(restoreWhileAway.some((line) => line.startsWith(`Packdeck found ${piHome} ${expectedWord},`)), `${layout}: ${restoreWhileAway.join("\n")}`);
      const whileAway = Object.values((JSON.parse(fs.readFileSync(statePath, "utf8")) as { files: Record<string, { path: string }> }).files).map((book) => book.path).sort();
      assert.deepEqual(whileAway, [rootSettings, subSettings].sort(), layout);

      if (layout === "disk-marker") {
        assert.equal(fs.readFileSync(path.join(disk, "marker.txt"), "utf8"), "keep\n");
        fs.unlinkSync(path.join(disk, "marker.txt"));
      } else if (layout === "sub-marker") {
        assert.equal(fs.readFileSync(path.join(subDir, "marker.txt"), "utf8"), "keep\n");
        fs.unlinkSync(path.join(subDir, "marker.txt"));
        fs.rmdirSync(subDir);
      } else {
        assert.deepEqual(fs.readdirSync(subDir), []);
        fs.rmdirSync(subDir);
      }
      fs.rmdirSync(disk);
      fs.renameSync(away, disk);
      const after = engine.restore();
      assert.equal(after.some((line) => line.startsWith(`Packdeck found ${piHome} ${expectedWord},`)), false, `${layout}: ${after.join("\n")}`);
      assert.equal(fs.readFileSync(subSettings, "utf8"), originalSub, layout);
      assert.equal(fs.readFileSync(rootSettings, "utf8"), originalRoot, layout);
      assert.deepEqual((JSON.parse(fs.readFileSync(statePath, "utf8")) as { files: Record<string, unknown> }).files, {}, layout);
    });
  }
});

test("a stepping link with an identifiable Codex or Kimi record preserves refusal of an unrecorded broken Grok link", { skip }, (t) => {
  for (const kind of ["codex", "kimi"] as const) {
    const { home, homes, engine, skill, write, snapshot } = agentFolders(t);
    const agentsDir = homes.agents!;
    const away = path.join(home, "disconnected");
    const ownerHome = kind === "codex" ? homes.codex : homes.kimi!;
    const ownerDir = path.join(agentsDir, kind);
    fs.mkdirSync(path.join(agentsDir, "real-team"), { recursive: true });
    fs.renameSync(ownerHome, ownerDir);
    if (kind === "kimi") write(".agents/kimi/config.toml", '[[hooks]]\nevent = "PreToolUse"\ncommand = "echo kimi"\n');
    link(path.join(agentsDir, "team"), "real-team");
    link(ownerHome, `.agents/team/../${kind}`);
    skill("team/skills/sprint-notes", "Writes the notes of a sprint");
    engine.createProfile("Daily");
    engine.addToProfile("Daily", engine.add(path.join(home, "team")).id);
    if (kind === "codex") engine.toggleMcpServer(snapshot().mcpServers.find((server) => server.name === "docs")!.id, false);
    else engine.toggleHook(snapshot().hooks.find((hook) => hook.rootId === "kimi" && hook.command === "echo kimi")!.id, false);

    const claudeBefore = fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8");
    const vault = path.join(home, "vault");
    fs.mkdirSync(vault);
    fs.rmSync(homes.cursor!, { recursive: true, force: true });
    link(homes.cursor!, "vault/missing");
    fs.rmSync(homes.grok, { recursive: true, force: true });
    link(homes.grok, ".agents/missing");
    fs.renameSync(agentsDir, away);
    fs.mkdirSync(agentsDir);

    const opened: string[] = [];
    let stateReads = 0;
    const { opendirSync, readFileSync } = fs;
    const openMock = t.mock.method(fs, "opendirSync", (...args: Parameters<typeof opendirSync>) => {
      opened.push(String(args[0]));
      return opendirSync(...args);
    });
    const readMock = t.mock.method(fs, "readFileSync", ((...args: Parameters<typeof readFileSync>) => {
      if (String(args[0]) === path.join(homes.packdeck, "state.json")) stateReads++;
      return readFileSync(...args);
    }) as typeof fs.readFileSync);
    let emptied: string[];
    try {
      emptied = emptiedAgentFolders(homes.packdeck, homes).map(({ path }) => path).sort();
    } finally {
      openMock.mock.restore();
      readMock.mock.restore();
    }
    assert.deepEqual(emptied, [agentsDir, ownerHome].sort(), kind);
    assert.equal(opened.includes(vault), false, `${kind}: unrecorded vault should not be opened`);
    assert.ok(stateReads <= 1, `${kind}: expected at most 1 state.json read, got ${stateReads}`);
    assert.throws(() => engine.on("Daily"), /Grok settings are protected/, kind);
    assert.equal(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8"), claudeBefore, kind);
  }
});

test("a first stopped change set behind a stepping link keeps the actual waiting owner ahead of shared parents and equal-depth aliases", { skip }, async (t) => {
  for (const mode of ["gemini-write", "publication-rename", "publication-nonempty"] as const) {
    await t.test(mode, (st) => {
      let onWrite = (_file: string) => {};
      const { home, write, skill } = agentFolders(st);
      // Keep Claude's skill root outside ~/.agents so Claude stays present on switches even when ~/.claude is dangling.
      const separateSkills = path.join(home, "separate-claude", "skills");
      write("separate-claude/skills/standup/SKILL.md", "---\nname: standup\ndescription: Writes standup notes\n---\n\nKeep it brief.\n");
      const homes = homesFromEnv({ PACKDECK_CLAUDE_SKILLS: separateSkills }, home);
      const agentsDir = homes.agents!;
      const away = path.join(home, "disconnected");
      const claudeDir = path.join(agentsDir, "claude");
      fs.mkdirSync(path.join(agentsDir, "real-team"), { recursive: true });
      fs.renameSync(homes.claude, claudeDir);
      fs.rmSync(homes.cursor!, { recursive: true, force: true });
      link(homes.cursor!, ".agents/claude");
      link(path.join(agentsDir, "team"), "real-team");
      link(homes.claude, ".agents/team/../claude");
      skill("team/skills/sprint-notes", "Writes the notes of a sprint");
      skill("bugs/skills/triage", "Sorts new bugs by area");
      const settings = path.join(claudeDir, "settings.json");
      const originalSettings = fs.readFileSync(settings, "utf8");
      const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false, beforeWrite: (file) => onWrite(file) });
      engine.createProfile("Daily");
      engine.addToProfile("Daily", engine.add(path.join(home, "team")).id);
      engine.createProfile("Release");
      engine.addToProfile("Release", engine.add(path.join(home, "bugs")).id);

      if (mode === "gemini-write") {
        onWrite = (file) => {
          if (!file.startsWith(path.join(home, ".gemini"))) return;
          onWrite = () => {};
          fs.renameSync(agentsDir, away);
          fs.mkdirSync(agentsDir);
          throw new Error("the disk is full");
        };
        assert.throws(() => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] }), /the disk is full/, mode);
      } else {
        const { renameSync } = fs;
        let disconnected = false;
        const hook = st.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
          renameSync(from, to);
          if (String(to) === settings && !disconnected) {
            disconnected = true;
            renameSync(agentsDir, away);
            fs.mkdirSync(agentsDir);
            if (mode === "publication-nonempty") fs.writeFileSync(path.join(agentsDir, "marker.txt"), "keep\n");
            throw new Error("drive lost at publication");
          }
        });
        try {
          assert.throws(() => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] }), /drive lost at publication/, mode);
        } finally {
          hook.mock.restore();
        }
        assert.equal(disconnected, true, mode);
      }

      assert.deepEqual(filesInLostFolders(homes.packdeck), [settings], mode);
      let waitingReads = 0;
      const { readFileSync } = fs;
      const readMock = st.mock.method(fs, "readFileSync", ((...args: Parameters<typeof readFileSync>) => {
        if (String(args[0]).endsWith(".plugin-waiting.json")) waitingReads++;
        return readFileSync(...args);
      }) as typeof fs.readFileSync);
      let left;
      try {
        left = foldersToLeaveOut(homes.packdeck, homes);
      } finally {
        readMock.mock.restore();
      }
      assert.deepEqual(left.filter((entry) => entry.record !== undefined).map(({ path }) => path), [homes.claude], mode);
      assert.equal(waitingReads, 1, `${mode}: expected 1 waiting-record read, got ${waitingReads}`);
      assert.deepEqual(leavingOut(left, () => ({ link: isLeftOut(homes.claude), real: isLeftOut(settings) })), { link: true, real: true }, mode);

      const codexBefore = fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8");
      const switched = engine.on("Release");
      assert.ok(switched.effects.some((line) => line.includes(homes.claude)), `${mode}: ${switched.effects.join("\n")}`);
      assert.equal(switched.effects.some((line) => line.includes(`wrote in ${agentsDir}`) || line.includes(`wrote in ${homes.cursor!}`)), false, `${mode}: ${switched.effects.join("\n")}`);
      assert.notEqual(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8"), codexBefore, mode);
      if (mode === "publication-nonempty") {
        assert.deepEqual(fs.readdirSync(agentsDir), ["marker.txt"], mode);
        fs.unlinkSync(path.join(agentsDir, "marker.txt"));
      } else {
        assert.deepEqual(fs.readdirSync(agentsDir), [], mode);
      }

      fs.rmdirSync(agentsDir);
      fs.renameSync(away, agentsDir);
      engine.on("Release");
      assert.equal(fs.existsSync(path.join(homes.packdeck, ".plugin-waiting.json")), false, mode);
      const after = engine.restore();
      assert.equal(after.some((line) => line.includes("empty")), false, `${mode}: ${after.join("\n")}`);
      assert.equal(fs.readFileSync(settings, "utf8"), originalSettings, mode);
    });
  }

  await t.test("home is mount itself", (st) => {
    for (const replacement of ["empty", "nonempty"] as const) {
      let onWrite = (_file: string) => {};
      const { home, write, skill } = agentFolders(st);
      const separateSkills = path.join(home, "separate-claude", "skills");
      write("separate-claude/skills/standup/SKILL.md", "---\nname: standup\ndescription: Writes standup notes\n---\n\nKeep it brief.\n");
      const homes = homesFromEnv({ PACKDECK_CLAUDE_SKILLS: separateSkills }, home);
      const agentsDir = homes.agents!;
      const away = path.join(home, "disconnected");
      const settings = path.join(agentsDir, "settings.json");
      const originalSettings = fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8");
      fs.writeFileSync(settings, originalSettings);
      fs.rmSync(homes.claude, { recursive: true, force: true });
      fs.mkdirSync(path.join(agentsDir, "real-team"), { recursive: true });
      link(path.join(agentsDir, "team"), "real-team");
      link(homes.claude, ".agents/team/..");
      skill("team/skills/sprint-notes", "Writes the notes of a sprint");
      skill("bugs/skills/triage", "Sorts new bugs by area");
      const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false, beforeWrite: (file) => onWrite(file) });
      engine.createProfile("Daily");
      engine.addToProfile("Daily", engine.add(path.join(home, "team")).id);
      engine.createProfile("Release");
      engine.addToProfile("Release", engine.add(path.join(home, "bugs")).id);

      onWrite = (file) => {
        if (!file.startsWith(path.join(home, ".gemini"))) return;
        onWrite = () => {};
        fs.renameSync(agentsDir, away);
        fs.mkdirSync(agentsDir);
        if (replacement === "nonempty") fs.writeFileSync(path.join(agentsDir, "marker.txt"), "keep\n");
        throw new Error("the disk is full");
      };
      assert.throws(() => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] }), /the disk is full/, replacement);
      const left = foldersToLeaveOut(homes.packdeck, homes);
      assert.deepEqual(left.filter((entry) => entry.record !== undefined).map(({ path }) => path), [homes.claude], replacement);
      assert.deepEqual(leavingOut(left, () => ({ link: isLeftOut(homes.claude), real: isLeftOut(settings) })), { link: true, real: true }, replacement);

      const codexBefore = fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8");
      const switched = engine.on("Release");
      assert.ok(switched.effects.some((line) => line.includes(homes.claude)), `${replacement}: ${switched.effects.join("\n")}`);
      assert.notEqual(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8"), codexBefore, replacement);

      if (replacement === "nonempty") fs.unlinkSync(path.join(agentsDir, "marker.txt"));
      fs.rmdirSync(agentsDir);
      fs.renameSync(away, agentsDir);
      engine.restore();
      assert.equal(fs.existsSync(path.join(homes.packdeck, ".plugin-waiting.json")), false, replacement);
      assert.equal(fs.readFileSync(settings, "utf8"), originalSettings, replacement);
    }
  });

  await t.test("two waiting agents on one mount", (st) => {
    let onWrite = (_file: string) => {};
    const { home, homes, engine, skill } = agentFolders(st, { beforeWrite: (file) => onWrite(file) });
    const agentsDir = homes.agents!;
    const away = path.join(home, "disconnected");
    const claudeDir = path.join(agentsDir, "claude");
    const codexDir = path.join(agentsDir, "codex");
    fs.mkdirSync(path.join(agentsDir, "real-team"), { recursive: true });
    fs.renameSync(homes.claude, claudeDir);
    fs.renameSync(homes.codex, codexDir);
    link(path.join(agentsDir, "team"), "real-team");
    link(homes.claude, ".agents/team/../claude");
    link(homes.codex, ".agents/team/../codex");
    skill("team/skills/sprint-notes", "Writes the notes of a sprint");
    const claudeSettings = path.join(claudeDir, "settings.json");
    const codexConfig = path.join(codexDir, "config.toml");
    const originalClaude = fs.readFileSync(claudeSettings, "utf8");
    const originalCodex = fs.readFileSync(codexConfig, "utf8");
    engine.createProfile("Daily");
    engine.addToProfile("Daily", engine.add(path.join(home, "team")).id);

    onWrite = (file) => {
      if (!file.startsWith(path.join(home, ".gemini"))) return;
      onWrite = () => {};
      fs.renameSync(agentsDir, away);
      fs.mkdirSync(agentsDir);
      throw new Error("the disk is full");
    };
    assert.throws(() => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] }), /the disk is full/);

    const left = foldersToLeaveOut(homes.packdeck, homes);
    assert.deepEqual(left.filter((entry) => entry.record !== undefined).map(({ path }) => path).sort(), [homes.claude, homes.codex].sort());
    assert.deepEqual(
      leavingOut(left, () => ({
        claudeLink: isLeftOut(homes.claude),
        claudeReal: isLeftOut(claudeSettings),
        codexLink: isLeftOut(homes.codex),
        codexReal: isLeftOut(codexConfig),
      })),
      { claudeLink: true, claudeReal: true, codexLink: true, codexReal: true },
    );

    fs.rmdirSync(agentsDir);
    fs.renameSync(away, agentsDir);
    engine.restore();
    assert.equal(fs.existsSync(path.join(homes.packdeck, ".plugin-waiting.json")), false);
    assert.equal(fs.readFileSync(claudeSettings, "utf8"), originalClaude);
    assert.equal(fs.readFileSync(codexConfig, "utf8"), originalCodex);
  });
});
