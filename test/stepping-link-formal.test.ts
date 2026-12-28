// Intent, from a defect report: packdeck scan never ended in a home where ~/.claude/skills/team is a link to another folder and
// ~/.claude/skills/lint a link written team/../lint, a skill that agents open. Under another name the scan ended and did
// not list the skill. Before 26.15, Node's own realpathSync drops team and the .. after it unread, so that link leads back
// to itself. VISION.md: "Failures are named, never guessed", and Packdeck puts every change back exactly.
// Rule: a scan ends and lists the skill in every folder the system opens from the skills folder, each once.
// Bounded check: every link text of one to three steps over nine names, relative and as a full path.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileOnlyEnv } from "./agent-env.ts";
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
    ["src/engine.ts", "engineFromEnv"], ["src/panel-requests.ts", "createPanelRequests"], ["src/skills.ts", "discoverSkills"],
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
