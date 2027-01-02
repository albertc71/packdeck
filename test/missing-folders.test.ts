// Intent: a finding while the emptied folder was fixed. A drive that drops out along with its mount point, or that an
// agent's folder is linked onto, leaves that folder missing. Restore said nothing of it and dropped Packdeck's record of
// what it wrote there, or made the folder anew to put a skill of the person's back, so once the drive was back Restore left
// Packdeck's entries there. It has to name the folder, keep the record and leave nothing behind once the folder is back.
// VISION.md: "Failures are named, never guessed". An emptied folder is in test/emptied-folders.test.ts.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { parse } from "smol-toml";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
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
const switched = (at: string, found: "missing" | "empty" = "empty", preview = false) => `Packdeck found ${at} ${found}, so ${preview ? "this changes nothing there and keeps" : "it changed nothing there and kept"} its record of what it wrote there. ${found === "missing"
  ? "Once that folder is back, switch again. If you removed it yourself, make it again with any file in it first."
  : "Once its files are back, switch again. If you emptied it yourself, put any file in it first."}`;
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
  const notices = engine.restore();
  assert.deepEqual(named(notices), [folder === ".pi/agent" ? restored(inHome(home, ".pi"), "empty") : restored(at, "missing")]);
  const cursorHooks = inHome(home, ".cursor/hooks.json");
  const cursorHookRefusal = `Packdeck could not restore stashed hook afterFileEdit:*:npm run format in ${cursorHooks}: ${inHome(home, ".grok/disabled-hooks")} could not be read (Packdeck found ${at} missing), so Packdeck cannot check whether editing ${cursorHooks} would shift a disabled hook`;
  assert.deepEqual(notices.filter((line) => line.includes("disabled-hooks could not be read")), folder === ".grok" ? [cursorHookRefusal] : [], folder);
  const expectedFiles = new Map([...original].filter(([file]) => !inside(file, [folder])));
  if (folder === ".grok") expectedFiles.set(".cursor/hooks.json", '{\n  "version": 1,\n  "hooks": {}\n}\n');
  assert.deepEqual(agentFiles(home), expectedFiles, "the other agents");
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
    const notices = engine.restore();
    assert.deepEqual(named(notices), linked.map((folder) => restored(inHome(home, folder), found)).sort());
    const cursorHooks = inHome(home, ".cursor/hooks.json");
    const grokBlocksCursor = linked.includes(".grok") && !linked.includes(".cursor");
    const cursorHookRefusal = `Packdeck could not restore stashed hook afterFileEdit:*:npm run format in ${cursorHooks}: ${inHome(home, ".grok/disabled-hooks")} could not be read (Packdeck found ${inHome(home, ".grok")} ${found}), so Packdeck cannot check whether editing ${cursorHooks} would shift a disabled hook`;
    assert.deepEqual(notices.filter((line) => line.includes("disabled-hooks could not be read")), grokBlocksCursor ? [cursorHookRefusal] : [], `${way}, ${found}`);
    if (grokBlocksCursor) assert.equal(fs.readFileSync(cursorHooks, "utf8"), '{\n  "version": 1,\n  "hooks": {}\n}\n', `${way}, ${found}`);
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

// Between profile switches, sibling switches, Undo and Restore, a linked Grok Build folder onto a missing drive is never
// changed and stays on record. The bound includes direct engine switches, the checked profile change set used by the app,
// sibling switches (allPacksOff, toggleHook, dedupe --fix), Undo, all three link layouts, a linked parent holding Grok
// Build's folder, and the negative settings-guard checks.
const linkedGrokSwitches: { name: string; run: (engine: Engine, grok: string) => string[]; on: string[] }[] = [
  { name: "switch on", run: (engine) => engine.on("Release").effects, on: ["Daily", "Release"] },
  { name: "switch off", run: (engine) => engine.off("Daily").effects, on: [] },
  { name: "All off", run: (engine) => engine.allProfilesOff().effects, on: [] },
  { name: "use only", run: (engine) => engine.useProfile("Release").report.effects, on: ["Release"] },
  { name: "apply a checked switch", run: (engine, grok) => {
    const set = { operations: [{ op: "switch" as const, id: "profile:Release", enabled: true }] };
    const check = engine.plugins.check(set);
    assert.equal(check.ok, true, JSON.stringify(check.refusals));
    assert.ok((check.note ?? "").includes(switched(grok, "missing", true)), check.note);
    return engine.plugins.apply(set, check.digest).effects;
  }, on: ["Daily", "Release"] },
];
for (const [way, { link }] of Object.entries(ways)) for (const { name, run, on } of linkedGrokSwitches) {
  test(`Grok Build: ${name} while its folder leads by ${way} onto a missing drive`, (t) => {
    if (way === "two links in a row" && !canLinkFiles(t, scratchFolder(t, "packdeck-links-"))) return t.skip("this account cannot make relative links");
    const { home, engine, original } = prepared(t, (at) => {
      fs.mkdirSync(path.join(at, "media/disk"), { recursive: true });
      fs.writeFileSync(path.join(at, "media/readme.txt"), "Where drives go\n");
      link(at, ".grok");
    }, false);
    const grok = inHome(home, ".grok");
    const drive = inHome(home, "media/disk");
    const target = fs.readlinkSync(grok);
    const applied = agentFiles(drive);
    assert.match(fs.readFileSync(path.join(grok, "config.toml"), "utf8"), /pd-daily/);
    const putBack = takeAway(t, drive);

    assert.deepEqual(named(run(engine, grok)), [switched(grok, "missing")]);
    assert.deepEqual(engine.status().profiles.filter((profile) => profile.on).map((profile) => profile.name), on);
    const claude = JSON.parse(fs.readFileSync(inHome(home, ".claude/settings.json"), "utf8"));
    const codex = parse(fs.readFileSync(inHome(home, ".codex/config.toml"), "utf8"));
    for (const profile of ["Daily", "Release"]) {
      const key = `pd-${profile.toLowerCase()}@packdeck`;
      assert.equal(claude.enabledPlugins?.[key] === true, on.includes(profile), `Claude Code: ${profile}`);
      assert.equal((codex.plugins?.[key] as { enabled?: boolean } | undefined)?.enabled === true, on.includes(profile), `Codex: ${profile}`);
    }
    assert.deepEqual(named(engine.restore()), [restored(grok, "missing")]);
    assert.equal(fs.readlinkSync(grok), target);
    putBack();
    assert.deepEqual(agentFiles(drive), applied, "the absent folder still holds exactly what it did before the switch");
    assert.deepEqual(named(engine.restore()), []);
    assert.deepEqual(agentFiles(home), original);
  });
}

test("Grok Build: profile switches and All off work when its parent folder links onto a missing drive", (t) => {
  const { home, write, skill } = agentFolders(t);
  const dotfiles = inHome(home, "dotfiles");
  const grok = path.join(dotfiles, "grok");
  fs.rmSync(inHome(home, ".grok"), { recursive: true });
  write("dotfiles/grok/skills/release-notes/SKILL.md", "---\nname: release-notes\ndescription: Drafts release notes\n---\n\nKeep them brief.\n");
  const base = defaultHomes(home);
  const homes = {
    ...base,
    grok,
    skillRoots: base.skillRoots.map((root) => root.id === "grok" ? { ...root, path: path.join(grok, "skills") } : root),
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
  skill("team/skills/sprint-notes", "Writes the notes of a sprint");
  skill("bugs/skills/triage", "Sorts new bugs by area");
  const drive = inHome(home, "media/disk");
  fs.mkdirSync(drive, { recursive: true });
  fs.writeFileSync(inHome(home, "media/readme.txt"), "Where drives go\n");
  fs.renameSync(dotfiles, path.join(drive, "dotfiles"));
  junction(path.join(drive, "dotfiles"), dotfiles);
  const original = agentFiles(home);
  for (const [profile, folder] of [["Daily", "team"], ["Release", "bugs"]]) {
    engine.createProfile(profile);
    engine.addToProfile(profile, engine.add(path.join(home, folder)).id);
  }
  engine.on("Daily");
  const applied = agentFiles(drive);
  const putBack = takeAway(t, drive);

  assert.deepEqual(named(engine.on("Release").effects), [switched(dotfiles, "missing")]);
  assert.deepEqual(named(engine.off("Daily").effects), [switched(dotfiles, "missing")]);
  assert.deepEqual(named(engine.allProfilesOff().effects), [switched(dotfiles, "missing")]);
  assert.deepEqual(engine.status().profiles.filter((profile) => profile.on), []);
  assert.deepEqual(named(engine.restore()), [restored(dotfiles, "missing")]);
  putBack();
  assert.deepEqual(agentFiles(drive), applied);
  assert.deepEqual(named(engine.restore()), []);
  assert.deepEqual(agentFiles(home), original);
});

test("Grok Build: settings protection stays active when another agent file is hard-linked or dangling while linked .grok is missing", (t) => {
  const { home, engine } = prepared(t, (at) => {
    fs.mkdirSync(path.join(at, "media/disk"), { recursive: true });
    fs.writeFileSync(path.join(at, "media/readme.txt"), "Where drives go\n");
    ways["one link"].link(at, ".grok");
  }, false);
  const grok = inHome(home, ".grok");
  const codexFile = inHome(home, ".codex/config.toml");
  const backup = path.join(scratchFolder(t, "packdeck-codex-"), "config.toml");
  const putBack = takeAway(t, inHome(home, "media/disk"));
  fs.linkSync(codexFile, path.join(home, ".codex/shared.toml"));
  const beforeHard = agentFiles(home);
  assert.throws(() => engine.on("Release"), (error: Error) => error.message.includes("Grok settings are protected") && error.message.includes(codexFile) && error.message.includes(`found ${grok} missing`));
  assert.deepEqual(agentFiles(home), beforeHard);
  fs.unlinkSync(path.join(home, ".codex/shared.toml"));

  if (canLinkFiles(t, scratchFolder(t, "packdeck-links-"))) {
    fs.renameSync(codexFile, backup);
    fs.symlinkSync(path.join(home, "nowhere/config.toml"), codexFile, process.platform === "win32" ? "file" : undefined);
    const beforeLink = agentFiles(home);
    assert.throws(() => engine.on("Release"), /Grok settings are protected; an agent settings link cannot be resolved/);
    assert.deepEqual(agentFiles(home), beforeLink);
    fs.unlinkSync(codexFile);
    fs.renameSync(backup, codexFile);
  }
  putBack();
});

test("Grok Build: an unrecorded dangling .grok link still refuses profile switches", (t) => {
  const { home, engine, skill } = agentFolders(t);
  skill("bugs/skills/triage", "Sorts new bugs by area");
  engine.createProfile("Release");
  engine.addToProfile("Release", engine.add(path.join(home, "bugs")).id);
  fs.mkdirSync(path.join(home, "media/disk"), { recursive: true });
  fs.writeFileSync(path.join(home, "media/readme.txt"), "Where drives go\n");
  ways["one link"].link(home, ".grok");
  takeAway(t, inHome(home, "media/disk"));
  const before = agentFiles(home);
  assert.throws(() => engine.on("Release"), /Grok settings are protected; an agent settings link cannot be resolved/);
  assert.deepEqual(agentFiles(home), before);
});

test("profile switches stay silent for a plain missing .grok and linked missing non-Grok folders", (t) => {
  {
    const { home, engine } = prepared(t, undefined, false);
    takeAway(t, inHome(home, ".grok"));
    assert.deepEqual(named(engine.on("Release").effects), []);
    assert.deepEqual(named(engine.off("Daily").effects), []);
    assert.deepEqual(named(engine.allProfilesOff().effects), []);
  }
  for (const folder of [".claude", ".codex", ".gemini"]) {
    const { home, engine } = prepared(t, (at) => {
      fs.mkdirSync(path.join(at, "media/disk"), { recursive: true });
      fs.writeFileSync(path.join(at, "media/readme.txt"), "Where drives go\n");
      ways["one link"].link(at, folder);
    }, false);
    takeAway(t, inHome(home, "media/disk"));
    assert.deepEqual(named(engine.on("Release").effects), [], folder);
  }
});

test("Grok Build: sibling switches and Undo work while its folder links onto a missing drive", (t) => {
  const { home, engine, original, snapshot } = prepared(t, (at) => {
    fs.mkdirSync(path.join(at, "media/disk"), { recursive: true });
    fs.writeFileSync(inHome(at, "media/readme.txt"), "Where drives go\n");
    fs.writeFileSync(inHome(at, ".codex/hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "npm run audit" }] }] } }));
    ways["one link"].link(at, ".grok");
  }, false);
  const grok = inHome(home, ".grok");
  const drive = inHome(home, "media/disk");
  const claudeSettings = inHome(home, ".claude/settings.json");
  const lintHook = snapshot().hooks.find((hook) => hook.command === "npm run lint")!.id;
  const auditHook = snapshot().hooks.find((hook) => hook.command === "npm run audit")!.id;
  const applied = agentFiles(drive);
  const putBack = takeAway(t, drive);

  const nextProfileSwitch = `Packdeck found ${grok} missing, so it changed nothing there and kept its record of what it wrote there. Once that folder is back, your next profile switch brings it up to date. If you removed it yourself, make it again with any file in it first.`;
  assert.deepEqual(named(engine.allPacksOff().effects), [switched(grok, "missing")]);
  const claudeBeforeHook = fs.readFileSync(claudeSettings, "utf8");
  assert.throws(
    () => engine.toggleHook(lintHook, false),
    { message: `${grok}/disabled-hooks could not be read (Packdeck found ${grok} missing), so Packdeck cannot check whether editing ${claudeSettings} would shift a disabled hook` },
  );
  assert.equal(fs.readFileSync(claudeSettings, "utf8"), claudeBeforeHook, "Claude Code compat hook stayed untouched while linked .grok is missing");
  assert.deepEqual(named(engine.toggleHook(auditHook, false).effects), [nextProfileSwitch]);
  const codexAfterHook = JSON.parse(fs.readFileSync(inHome(home, ".codex/hooks.json"), "utf8"));
  assert.equal(codexAfterHook.hooks?.PreToolUse, undefined, "unrelated Codex hook was switched off");

  assert.deepEqual(named(engine.dedupe({ fix: true }).applied?.effects ?? []), [
    `Packdeck found ${grok} missing, so it changed nothing there and kept its record of what it wrote there. Once that folder is back, run packdeck dedupe --fix again. If you removed it yourself, make it again with any file in it first.`,
  ]);

  const set = { operations: [{ op: "switch" as const, id: "profile:Release", enabled: true }] };
  const check = engine.plugins.check(set);
  assert.equal(check.ok, true, JSON.stringify(check.refusals));
  const done = engine.plugins.apply(set, check.digest);
  assert.deepEqual(named(done.effects), [switched(grok, "missing")]);
  const undone = engine.plugins.undo(done.id);
  assert.deepEqual(undone.effects.filter((line) => line.includes(grok) || line.includes("Grok")), [nextProfileSwitch]);
  assert.deepEqual(engine.status().profiles.filter((profile) => profile.on).map((profile) => profile.name), ["Daily"]);

  assert.deepEqual(named(engine.restore()), [restored(grok, "missing")]);
  putBack();
  assert.deepEqual(agentFiles(drive), applied, "the absent folder stayed untouched");
  assert.deepEqual(named(engine.restore()), []);
  // Restoring a stashed inline hook pretty-prints the originally minified .codex/hooks.json written in laidOut above.
  const afterRestore = agentFiles(home);
  assert.deepEqual(JSON.parse(afterRestore.get(".codex/hooks.json")!), JSON.parse(original.get(".codex/hooks.json")!));
  afterRestore.delete(".codex/hooks.json");
  const expectedRestore = new Map(original);
  expectedRestore.delete(".codex/hooks.json");
  assert.deepEqual(afterRestore, expectedRestore);
});
