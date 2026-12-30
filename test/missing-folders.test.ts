// Intent: a finding while the emptied folder was fixed. A drive that drops out along with its mount point, or that an
// agent's folder is linked onto, leaves that folder missing. Restore said nothing of it and dropped Packdeck's record of
// what it wrote there, or made the folder anew to put a skill of the person's back, so once the drive was back Restore left
// Packdeck's entries there. It has to name the folder, keep the record and leave nothing behind once the folder is back.
// VISION.md: "Failures are named, never guessed". An emptied folder is in test/emptied-folders.test.ts.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { agentFiles, agentFolders, inside } from "./agent-folders.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const inHome = (home: string, folder: string) => path.join(home, ...folder.split("/"));

// Two packs in a profile each, the first switched on, and something Packdeck switches off or moves in each agent's folder.
// laidOut moves the folders before Packdeck writes in them.
function prepared(t: TestContext, laidOut: (home: string) => void = () => {}, moves = true) {
  const world = agentFolders(t);
  const { home, engine, skill, snapshot } = world;
  skill("team/skills/sprint-notes", "Writes the notes of a sprint");
  skill("bugs/skills/triage", "Sorts new bugs by area");
  laidOut(home);
  const original = agentFiles(home);
  for (const [profile, folder] of [["Daily", "team"], ["Release", "bugs"]]) {
    engine.createProfile(profile);
    engine.addToProfile(profile, engine.add(path.join(home, folder)).id);
  }
  engine.on("Daily");
  const { hooks, mcpServers, subagents } = snapshot();
  engine.toggleHook(hooks.find((hook) => hook.command === "npm run format")!.id, false);
  engine.toggleMcpServer(mcpServers.find((server) => server.name === "docs")!.id, false);
  engine.toggleInstalledSkill({ packId: "installed:pi", relativePath: "changelog", enabled: false });
  if (moves) {
    engine.toggleAgent(subagents.find((agent) => agent.name === "reviewer")!.id, false, "claude");
    for (const [root, relativePath] of [["agents", "house-style"], ["copilot", "issue-triage"], ["kimi", "translate"], ["kimi-code", "benchmarks"], ["config-agents", "onboarding"], ["opencode", "migrations"]]) {
      engine.toggleInstalledSkill({ packId: `installed:${root}`, relativePath, enabled: false });
    }
  }
  return { ...world, original };
}

const restored = (at: string, found: "missing" | "empty") => `Packdeck found ${at} ${found}, so it restored nothing there and kept its record of what it wrote there; hooks and tool servers there may still run. ${found === "missing"
  ? "Once that folder is back, run Restore again. If you removed it yourself, make it again with any file in it first."
  : "Once its files are back, run Restore again. If you emptied it yourself, put any file in it first."}`;
const switched = (at: string) => `Packdeck found ${at} empty, so it changed nothing there and kept its record of what it wrote there. Once its files are back, switch again. If you emptied it yourself, put any file in it first.`;
const named = (lines: string[]) => lines.filter((line) => /^Packdeck found .* (missing|empty), so /.test(line)).sort();

// Takes the folder away and returns how to put it back, which fails if anything was made in its place.
function takeAway(t: TestContext, folder: string): () => void {
  const away = path.join(scratchFolder(t, "packdeck-drive-"), "files");
  fs.renameSync(folder, away);
  return () => {
    assert.equal(fs.lstatSync(folder, { throwIfNoEntry: false }), undefined, `nothing was made at ${folder}`);
    fs.renameSync(away, folder);
  };
}

// Bounded check of one rule on the real engine: when Restore runs while an agent's folder with something of Packdeck's on
// record is missing, it names that folder, makes nothing in its place and puts every other agent back, and once the folder
// is back Restore leaves every file as it was before Packdeck. It is the same for a folder that leads onto an empty mount
// point, which a switch leaves alone too. The bound: each of the fifteen agents' own folders gone
// alone, each way of linking folders below, and each profile switch before or after that Restore. ~/.pi holds nothing but the
// agent folder, so it is what is found empty without it.
const folders = [".claude", ".agents", ".codex", ".grok", ".gemini", ".gemini/config", ".cursor", ".pi", ".pi/agent", ".copilot", ".kimi", ".kimi-code", ".config", ".config/agents", ".config/opencode"];
for (const folder of folders) test(`Restore names ${folder} while it is missing, and leaves nothing behind once it is back`, (t) => {
  const { home, engine, original } = prepared(t);
  const at = inHome(home, folder);
  const putBack = takeAway(t, at);
  assert.deepEqual(named(engine.restore()), [folder === ".pi/agent" ? restored(inHome(home, ".pi"), "empty") : restored(at, "missing")]);
  assert.deepEqual(agentFiles(home), new Map([...original].filter(([file]) => !inside(file, [folder]))), "the other agents");
  putBack();
  assert.deepEqual(named(engine.restore()), []);
  assert.deepEqual(agentFiles(home), original);
});

// Packdeck moves no skill or subagent out of a linked folder, so it has something on record in these alone. Where the link
// on the drive led is on record only for an agent a profile is written for.
const profiled = [".claude", ".codex", ".grok", ".gemini"], written = [...profiled, ".cursor", ".pi"];
const slug = (folder: string) => folder.slice(1);
// A junction needs no administrator on Windows, but it leads to a full path only.
const junction = (target: string, place: string) => fs.symlinkSync(target, place, process.platform === "win32" ? "junction" : "dir");
// Each way leads every linked folder onto the drive at ~/media/disk.
const ways: Record<string, { linked: string[]; link: (home: string, folder: string) => void }> = {
  "one link": { linked: written, link: (home, folder) => {
    fs.renameSync(inHome(home, folder), path.join(home, "media/disk", slug(folder)));
    junction(path.join(home, "media/disk", slug(folder)), inHome(home, folder));
  } },
  // The second link is relative, and is reached through a folder that is itself linked elsewhere. That one is no junction,
  // since Windows would follow the second link from where the junction is and not from where it leads.
  "two links in a row": { linked: written, link: (home, folder) => {
    if (!fs.existsSync(path.join(home, "dotfiles"))) {
      fs.mkdirSync(path.join(home, "work/settings"), { recursive: true });
      fs.symlinkSync(path.join("work", "settings"), path.join(home, "dotfiles"), "dir");
    }
    fs.renameSync(inHome(home, folder), path.join(home, "media/disk", slug(folder)));
    fs.symlinkSync(path.join("../../media/disk", slug(folder)), path.join(home, "work/settings", slug(folder)), "dir");
    fs.symlinkSync(path.join("dotfiles", slug(folder)), inHome(home, folder), "dir");
  } },
  "two links in a row, the second on the drive,": { linked: profiled, link: (home, folder) => {
    fs.mkdirSync(path.join(home, "media/disk/2026"), { recursive: true });
    fs.renameSync(inHome(home, folder), path.join(home, "media/disk/2026", slug(folder)));
    junction(path.join(home, "media/disk/2026", slug(folder)), path.join(home, "media/disk", slug(folder)));
    junction(path.join(home, "media/disk", slug(folder)), inHome(home, folder));
  } },
};
for (const [way, { linked, link }] of Object.entries(ways)) for (const found of ["missing", "empty"] as const) {
  test(`Restore names the folders that lead by ${way} onto a drive that is out, its mount point ${found}, and leaves nothing behind once it is back`, (t) => {
    if (way === "two links in a row" && !canLinkFiles(t, scratchFolder(t, "packdeck-links-"))) return t.skip("this account cannot make relative links");
    const { home, engine, original } = prepared(t, (at) => {
      fs.mkdirSync(path.join(at, "media/disk"), { recursive: true });
      fs.writeFileSync(path.join(at, "media/readme.txt"), "Where drives go\n");
      // Packdeck writes nothing in .kimi, so there is nothing to name it for.
      for (const folder of [...linked, ".kimi"]) link(at, folder);
    }, false);
    const drive = path.join(home, "media/disk");
    const putBack = takeAway(t, drive);
    if (found === "empty") {
      fs.mkdirSync(drive);
      assert.deepEqual(named(engine.on("Release").effects), linked.map((folder) => switched(inHome(home, folder))).sort());
    }
    assert.deepEqual(named(engine.restore()), linked.map((folder) => restored(inHome(home, folder), found)).sort());
    if (found === "empty") fs.rmdirSync(drive);
    putBack();
    assert.deepEqual(named(engine.restore()), []);
    assert.deepEqual(agentFiles(home), original);
  });
}

// A Windows drive that is out has no root either. Packdeck's record is a real one with its folder named as if it had been
// on such a drive, whose missing root is what the system's own root answers here.
test("Restore names a folder whose second link was on a drive that took its root with it, and keeps its record", (t) => {
  const { home, engine } = prepared(t, undefined, false);
  const { root } = path.parse(home);
  const claude = inHome(home, ".claude"), onDrive = path.join(root, "2026", "claude");
  const book = path.join(home, ".packdeck/state.json");
  const record = () => JSON.parse(fs.readFileSync(book, "utf8"));
  const placed = (value: unknown): unknown => typeof value === "string" ? value.replace(claude, onDrive)
    : Array.isArray(value) ? value.map(placed)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key.replace(claude, onDrive), placed(inner)])) : value;
  fs.writeFileSync(book, JSON.stringify(placed(record())));
  const { files } = record();
  takeAway(t, claude);
  junction(path.join(root, "packdeck-drive", "claude"), claude);
  const lstat = fs.lstatSync;
  const mock = t.mock.method(fs, "lstatSync", ((target: fs.PathLike, options?: fs.StatSyncOptions) => {
    if (target !== root) return lstat(target, options);
    if (options?.throwIfNoEntry === false) return undefined;
    throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${root}'`), { code: "ENOENT" });
  }) as typeof fs.lstatSync);
  const lines = named(engine.restore());
  mock.mock.restore();
  assert.deepEqual(lines, [restored(claude, "missing")]);
  const kept = Object.entries(files).filter(([, journal]) => (journal as { path: string }).path.startsWith(onDrive));
  assert.ok(kept.length > 0);
  assert.deepEqual(record().files, Object.fromEntries(kept));
});

type Engine = ReturnType<typeof prepared>["engine"];
const switches: Record<string, (engine: Engine) => unknown> = {
  "a profile on": (engine) => engine.on("Release"),
  "a profile off": (engine) => engine.off("Daily"),
  "All off": (engine) => engine.allProfilesOff(),
};
// Where a profile is written, two at a time, so the other two are switched meanwhile.
const pairs = [[".claude", ".grok"], [".codex", ".gemini/config"]];
for (const [name, run] of Object.entries(switches)) for (const pair of pairs) for (const order of ["before", "after"]) {
  test(`${name} ${order} a Restore while ${pair.join(" and ")} are missing leaves nothing behind once they are back`, (t) => {
    const { home, engine, original } = prepared(t);
    const putBack = pair.map((folder) => takeAway(t, inHome(home, folder)));
    if (order === "before") run(engine);
    assert.deepEqual(named(engine.restore()), pair.map((folder) => restored(inHome(home, folder), "missing")).sort());
    if (order === "after") run(engine);
    for (const back of putBack) back();
    engine.restore();
    assert.deepEqual(agentFiles(home), original);
  });
}

// What its line asks for is the way to let go of the record of an agent's folder that was removed for good.
test("Restore names an agent's folder that was removed for good until it is made again with a file in it", (t) => {
  for (const folder of [".claude", ".codex", ".grok", ".gemini/config", ".copilot"]) {
    const { home, engine, original } = prepared(t);
    const at = inHome(home, folder);
    fs.rmSync(at, { recursive: true });
    for (const round of [1, 2]) assert.deepEqual(named(engine.restore()), [restored(at, "missing")], `${folder}, round ${round}`);
    fs.mkdirSync(at);
    assert.deepEqual(named(engine.restore()), [restored(at, "empty")], folder);
    fs.writeFileSync(path.join(at, "notes.txt"), "Started over\n");
    assert.deepEqual(named(engine.restore()), [], folder);
    // The skill Packdeck had moved out of the removed folder is the person's, so it is not lost with the record.
    const kept = folder === ".copilot" ? [".copilot/skills/issue-triage/SKILL.md"] : folder === ".claude" ? [".claude/agents/reviewer.md"] : [];
    const own = () => [...agentFiles(home)].filter(([file]) => inside(file, [folder]));
    const expected = [[`${folder}/notes.txt`, "Started over\n"], ...kept.map((file) => [file, original.get(file)!])].sort();
    assert.deepEqual(own().sort(), expected, folder);
    // The settings the person's own tool server goes back into are gone, so that one stays on record.
    if (folder === ".codex") continue;
    fs.rmSync(at, { recursive: true });
    assert.deepEqual(named(engine.restore()), [], `${folder}, once nothing is on record`);
  }
});
