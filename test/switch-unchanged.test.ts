// Intent: the approved speed plan's part on switches - a switch writes a profile's plugin again only when it differs from
// the published one, and the check after the write reads a skill again only when it may have changed.
// Rule 1 (bounded check): after a switch, a published plugin holds exactly the files, bytes and permissions Packdeck
//   writes for it, whichever one of its files or folders was changed by hand, except that a link replacing the plugin
//   folder itself is refused and left untouched.
// Rule 2 (bounded check): for every pair of edits to a skill folder, one after the other, the hash the check uses is the
//   hash a fresh read of the files gives.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { canonicalSkillIdentity, createSwitchReads } from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, packFilesRoot } from "../src/paths.ts";
import { removeLink } from "../src/remove-tree.ts";
import { installStandIns } from "./agent-env.ts";
import { denyList, denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

installStandIns("echo");

const modesCount = process.platform !== "win32";
const skill = (name: string, body: string) => `---\nname: ${name}\ndescription: ${name} helper\n---\n\n${body}\n`;

// A reading is noted only once its files are 2 s old, so a test moves the clock on instead of waiting.
function filesHaveSettled(t: TestContext) {
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 10_000);
}

// Returns once the file system's clock has moved on, so the next write cannot carry the last one's times.
function nextFileTime(dir: string) {
  const probe = path.join(dir, "clock");
  const time = () => { fs.writeFileSync(probe, ""); return fs.statSync(probe, { bigint: true }).ctimeNs; };
  for (const from = time(); time() === from;);
}

function put(folder: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    fs.writeFileSync(path.join(folder, name), text);
  }
}

function flipByte(file: string) {
  const { atime, mtime } = fs.statSync(file);
  const bytes = fs.readFileSync(file);
  bytes[bytes.length - 1] ^= 1;
  fs.writeFileSync(file, bytes);
  fs.utimesSync(file, atime, mtime);
}

// Every entry with what a switch must put right: its kind, permissions, number of names and bytes.
function holds(folder: string): Record<string, string> {
  const names = ["", ...(fs.readdirSync(folder, { recursive: true }) as string[])].sort();
  return Object.fromEntries(names.map((name) => {
    const place = path.join(folder, name);
    const stat = fs.lstatSync(place);
    const mode = (stat.mode & 0o7777).toString(8);
    if (stat.isSymbolicLink()) return [name, `link ${fs.readlinkSync(place)}`];
    return [name, stat.isDirectory() ? `folder ${mode}` : `file ${mode} ${stat.nlink} ${fs.readFileSync(place, "base64")}`];
  }));
}

// Which file each entry is and when it last changed, so a file written again with the same bytes shows.
function versions(folder: string): string[] {
  return ["", ...(fs.readdirSync(folder, { recursive: true }) as string[])].sort().map((name) => {
    const stat = fs.lstatSync(path.join(folder, name), { bigint: true });
    return `${name} ${stat.ino} ${stat.ctimeNs}`;
  });
}

// Two profiles, both on, and an installed skill to switch.
function library(t: TestContext, onCommand?: () => void) {
  const root = scratchFolder(t, "packdeck-unchanged-");
  const homes = defaultHomes(root);
  for (const home of [homes.claude, homes.codex]) fs.mkdirSync(home, { recursive: true });
  put(path.join(homes.claude, "skills"), { "tdd/SKILL.md": skill("tdd", "Red, green"), "tdd/deep/er/notes.md": "Notes 1\n" });
  const runner = { run: () => { onCommand?.(); return { code: 0, stdout: "", stderr: "" }; } };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], ...(onCommand ? { registerWithCli: true, runner } : { registerWithCli: false }) });
  const source = path.join(root, "writing");
  put(source, {
    "plugin.json": JSON.stringify({ name: "writing", version: "1.0.0" }),
    "skills/draft/SKILL.md": skill("draft", "Write it down"),
    "skills/draft/deep/er/notes.md": "Notes a\n",
    "skills/draft/run.sh": "#!/bin/sh\necho draft\n",
    "commands/outline.md": "---\ndescription: Outline\n---\nOutline it\n",
    "hooks/hooks.json": JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "echo formatted" }] }] } }),
    "agents/editor.md": "---\nname: editor\ndescription: Edits\n---\nEdit it\n",
  });
  fs.chmodSync(path.join(source, "skills/draft/run.sh"), 0o755);
  const other = path.join(root, "review");
  put(other, { "plugin.json": JSON.stringify({ name: "review", version: "1.0.0" }), "skills/look/SKILL.md": skill("look", "Look twice") });
  const packs = [engine.add(source), engine.add(other)];
  for (const [index, name] of ["Writing", "Review"].entries()) {
    engine.createProfile(name);
    engine.addToProfile(name, packs[index].id);
    engine.on(name);
  }
  let enabled = true;
  const plugins = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  return {
    root, homes, engine,
    pack: packFilesRoot(homes.packdeck, packs[0].id),
    writing: path.join(plugins, "pd-writing"),
    review: path.join(plugins, "pd-review"),
    record: path.join(homes.packdeck, "generated", "published", "pd-writing.json"),
    flip: () => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "tdd", harness: "claude", enabled: (enabled = !enabled) }),
  };
}

test("a switch leaves every published plugin that already matches as it is", (t) => {
  const { homes, writing, review, record, flip } = library(t);
  const before = [versions(writing), versions(review), fs.readFileSync(record, "utf8")];
  nextFileTime(homes.packdeck);
  flip();
  flip();
  assert.deepEqual([versions(writing), versions(review), fs.readFileSync(record, "utf8")], before);
});

test("a switch leaves a published plugin as it is while a file of one of its skills cannot be read, and names that file again", { skip: readsEverything }, (t) => {
  const { homes, pack, writing, record, flip } = library(t);
  const notes = path.join(pack, "skills", "draft", "deep", "er", "notes.md");
  denyRead(notes);
  const named = ({ effects }: ReturnType<typeof flip>) => effects.filter((line) => line.startsWith("Writing: left out a file of the skill draft from ") && line.includes(`${notes} (`)).length;
  assert.equal(named(flip()), 1);
  assert.equal(fs.existsSync(path.join(writing, "skills", "draft", "deep")), false);
  const before = [versions(writing), fs.readFileSync(record, "utf8")];
  nextFileTime(homes.packdeck);
  assert.equal(named(flip()), 1);
  assert.deepEqual([versions(writing), fs.readFileSync(record, "utf8")], before);
});

// Intent: each switch names what a profile was written without, and so does one that leaves the plugin as it is.
test("a switch leaves a published plugin as it is while a folder of one of its skills and a slash command cannot be read, and names both again", { skip: readsEverything }, (t) => {
  const { homes, pack, writing, record, flip } = library(t);
  const folder = path.join(pack, "skills", "draft", "deep");
  const command = path.join(pack, "commands", "outline.md");
  const named = ({ effects }: ReturnType<typeof flip>) => [folder, command].map((place) => effects.filter((line) => line.startsWith("Writing: left out ") && line.includes(`${place} (`)).length);
  denyRead(command);
  const reopen = denyList(folder);
  try {
    assert.deepEqual(named(flip()), [1, 1]);
    assert.deepEqual(["skills/draft/deep", "commands/outline.md", "skills/draft/run.sh"].map((file) => fs.existsSync(path.join(writing, file))), [false, false, true]);
    const before = [versions(writing), fs.readFileSync(record, "utf8")];
    nextFileTime(homes.packdeck);
    assert.deepEqual(named(flip()), [1, 1]);
    assert.deepEqual([versions(writing), fs.readFileSync(record, "utf8")], before);
  } finally {
    reopen();
  }
});

test("bounded check: a switch puts right every change by hand to one file or folder of a published plugin", (t) => {
  const { root, homes, writing, review, record, flip } = library(t);
  const aside = path.join(root, "aside");
  const links = canLinkFiles(t, root);
  const toFile: Record<string, (file: string) => void> = {
    "edited, same size and modified time": flipByte,
    "removed": (file) => fs.rmSync(file),
    "replaced by the same bytes": (file) => { fs.copyFileSync(file, aside); fs.renameSync(aside, file); },
    "given a second name": (file) => fs.linkSync(file, aside),
    ...(links ? { "swapped for a link to it": (file: string) => { fs.renameSync(file, aside); fs.symlinkSync(aside, file); } } : {}),
    ...(modesCount ? {
      "given other permissions": (file: string) => fs.chmodSync(file, 0o600),
      "made unreadable": (file: string) => fs.chmodSync(file, 0),
    } : {}),
  };
  const toFolder: Record<string, (folder: string) => void> = {
    "removed": (folder) => fs.rmSync(folder, { recursive: true }),
    "given another file": (folder) => fs.writeFileSync(path.join(folder, "extra.md"), "Extra\n"),
    "given an empty folder": (folder) => fs.mkdirSync(path.join(folder, "extra")),
    "swapped for a link to it": (folder) => { fs.renameSync(folder, aside); fs.symlinkSync(aside, folder, "junction"); },
    ...(modesCount ? { "given other permissions": (folder: string) => fs.chmodSync(folder, 0o750) } : {}),
  };
  const right = holds(writing);
  const untouched = versions(review);
  let tried = 0;
  const check = (what: string, change: () => void) => {
    change();
    flip();
    assert.deepEqual(holds(writing), right, what);
    assert.ok(fs.existsSync(record), what);
    fs.rmSync(aside, { recursive: true, force: true });
    tried += 1;
  };
  for (const [name, kind] of Object.entries(right)) {
    for (const [how, change] of Object.entries(kind.startsWith("folder") ? toFolder : toFile)) {
      const what = `${name || "the plugin"} ${how}`;
      if (name === "" && how === "swapped for a link to it") {
        change(writing);
        assert.throws(() => flip(), /reached through a link/, what);
        assert.ok(fs.lstatSync(writing).isSymbolicLink(), `${what}: the link stays`);
        assert.deepEqual(holds(aside), right, `${what}: the linked target is untouched`);
        removeLink(writing);
        fs.renameSync(aside, writing);
        tried += 1;
        continue;
      }
      check(what, () => change(path.join(writing, name)));
    }
  }
  check("Packdeck's record removed", () => fs.rmSync(record));
  check("Packdeck's record damaged", () => fs.writeFileSync(record, "{"));
  assert.deepEqual(versions(review), untouched, "the plugin nobody changed was not written");
  t.diagnostic(`${tried} changes over ${Object.keys(right).length} files and folders`);
  nextFileTime(homes.packdeck);
  const settled = versions(writing);
  flip();
  assert.deepEqual(versions(writing), settled, "once put right it is kept again");
});

test("a switch publishes what changed in a pack's own files, and only that profile's plugin", (t) => {
  const { homes, pack, writing, review, flip } = library(t);
  const source = (name: string) => path.join(pack, "skills", "draft", name);
  const published = (name: string) => path.join(writing, "skills", "draft", name);
  const version = () => JSON.parse(fs.readFileSync(path.join(writing, ".codex-plugin", "plugin.json"), "utf8")).version;
  const untouched = versions(review);
  const steps: Record<string, { change: () => void; name: string; sameVersion?: true }> = {
    "a deep file edited, same size and modified time": { name: "deep/er/notes.md", change: () => flipByte(source("deep/er/notes.md")) },
    "the skill's text edited": { name: "SKILL.md", change: () => fs.appendFileSync(source("SKILL.md"), "More.\n") },
    "a file added": { name: "extra.md", change: () => fs.writeFileSync(source("extra.md"), "Extra\n") },
    "a file removed": { name: "extra.md", change: () => fs.rmSync(source("extra.md")) },
    ...(modesCount ? { "a script no longer runnable": { name: "run.sh", change: () => fs.chmodSync(source("run.sh"), 0o644), sameVersion: true as const } } : {}),
  };
  const read = (file: string) => fs.existsSync(file) ? [fs.readFileSync(file, "utf8"), fs.statSync(file).mode] : null;
  for (const [what, { change, name, sameVersion }] of Object.entries(steps)) {
    nextFileTime(homes.packdeck);
    const before = version();
    change();
    flip();
    assert.deepEqual(read(published(name)), read(source(name)), what);
    assert.equal(version() === before, sameVersion ?? false, `${what}: Codex copies a plugin again only for a new version`);
  }
  assert.deepEqual(versions(review), untouched);
});

test("a yes given or taken back while its profile is on is in the published plugin at once, and only there", (t) => {
  const { homes, engine, writing, review, flip } = library(t);
  const hook = () => engine.parts().find((part) => part.kind === "hook")!;
  // Packdeck writes the path it found echo at, which ends in echo.exe on Windows, so this looks for the hook's argument alone.
  const runs = () => Object.values(holds(writing)).some((entry) => Buffer.from(entry.split(" ").at(-1)!, "base64").includes(" formatted"));
  const give = () => { const { id, hash } = hook(); engine.allowPart(id!, hash!); };
  const [without, other] = [holds(writing), holds(review)];
  assert.equal(runs(), false);
  give();
  assert.equal(runs(), true);
  const allowed = holds(writing);
  nextFileTime(homes.packdeck);
  const kept = versions(writing);
  flip();
  assert.deepEqual(versions(writing), kept, "a switch keeps the plugin with its yes");
  engine.denyPart(hook().id!);
  assert.deepEqual(holds(writing), without);
  const hooks = Object.keys(allowed).find((name) => !(name in without) && allowed[name].startsWith("file"))!;
  put(writing, { [hooks]: Buffer.from(allowed[hooks].split(" ").at(-1)!, "base64").toString() });
  flip();
  assert.deepEqual(holds(writing), without, "a hook put back by hand without its yes goes at the next switch");
  give();
  assert.deepEqual(holds(writing), allowed);
  assert.deepEqual(holds(review), other);
});

test("a set that has no room to build a plugin leaves a folder an earlier switch left behind, and every file, as they were", (t) => {
  const { homes, engine, writing, flip } = library(t);
  const leftover = `${writing}.next`;
  put(leftover, { "plugin.json": "{}\n" });
  const before = holds(path.join(homes.packdeck, "generated"));
  const make = fs.mkdtempSync;
  const full = t.mock.method(fs, "mkdtempSync", ((prefix: string, ...rest: never[]) => {
    if (path.basename(prefix) === ".publish-") throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    return make(prefix, ...rest);
  }) as typeof fs.mkdtempSync);
  assert.throws(() => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Review", enabled: false }] }), /was not written: ENOSPC/);
  full.mock.restore();
  assert.deepEqual(holds(path.join(homes.packdeck, "generated")), before);
  const { effects } = flip();
  assert.ok(!effects.some((line) => line.includes("interrupted")), effects.join("\n"));
  assert.equal(fs.existsSync(leftover), false, "the next switch goes through and clears it");
});

test("Restore changes a plugin that switches kept, without a word about files it cannot tell are Packdeck's", (t) => {
  const restored = (change: (at: ReturnType<typeof library>) => void) => {
    const at = library(t);
    change(at);
    const said = at.engine.restore().map((line) => line.replaceAll(at.root, ""));
    return { said, left: Object.keys(holds(at.writing)) };
  };
  const plain = restored(({ flip }) => { flip(); });
  assert.ok(!plain.said.some((line) => line.includes("could not verify")), plain.said.join("\n"));
  assert.deepEqual(restored(({ flip }) => { flip(); flip(); flip(); }), plain, "kept three times");
  assert.deepEqual(restored(({ root, writing, flip }) => {
    fs.renameSync(writing, path.join(root, "aside"));
    fs.mkdirSync(writing);
    for (const name of fs.readdirSync(path.join(root, "aside"))) fs.renameSync(path.join(root, "aside", name), path.join(writing, name));
    flip();
  }), plain, "the same files in a new folder");
});

test("bounded check: after every pair of edits to a skill folder, the check uses the hash a fresh read gives", (t) => {
  const root = scratchFolder(t, "packdeck-switch-hash-");
  const folder = path.join(root, "tdd");
  const file = (name: string) => path.join(folder, name);
  let edit = 0;
  const edits: Record<string, () => void> = {
    "nothing": () => {},
    "a file in a subfolder, same size and modified time": () => flipByte(file("deep/er/notes.md")),
    "the skill's text, same size and modified time": () => flipByte(file("SKILL.md")),
    "a file in a subfolder replaced": () => {
      const { atime, mtime } = fs.statSync(file("deep/er/notes.md"));
      fs.writeFileSync(path.join(root, "new"), `Notes ${++edit % 10}\n`);
      fs.utimesSync(path.join(root, "new"), atime, mtime);
      fs.renameSync(path.join(root, "new"), file("deep/er/notes.md"));
    },
    "a file added in a subfolder": () => fs.writeFileSync(file(`deep/extra-${++edit}.md`), "Extra\n"),
    "a file removed": () => fs.rmSync(file("spare.md"), { force: true }),
    "two files trade names": () => {
      fs.renameSync(file("SKILL.md"), path.join(root, "held"));
      fs.renameSync(file("deep/er/notes.md"), file("SKILL.md"));
      fs.renameSync(path.join(root, "held"), file("deep/er/notes.md"));
    },
    "a subfolder replaced": () => {
      fs.renameSync(file("deep"), path.join(root, `old-${++edit}`));
      put(folder, { "deep/er/notes.md": `Notes ${edit % 10}\n` });
    },
    "a linked folder's file edited": () => flipByte(path.join(root, "target", "linked.md")),
    "a folder linked in": () => { if (!fs.existsSync(file("linked"))) fs.symlinkSync(path.join(root, "target"), file("linked"), "junction"); },
  };
  filesHaveSettled(t);
  const hash = () => {
    const identity = canonicalSkillIdentity(folder, [], "claude");
    assert.ok(identity, "the skill is read");
    return identity.sha256;
  };
  for (const [first, applyFirst] of Object.entries(edits)) {
    for (const [second, applySecond] of Object.entries(edits)) {
      for (const place of [folder, path.join(root, "target")]) fs.rmSync(place, { recursive: true, force: true });
      put(folder, { "SKILL.md": skill("tdd", "Step 0"), "deep/er/notes.md": "Notes y\n", "spare.md": "Spare\n" });
      put(path.join(root, "target"), { "linked.md": "Linked\n" });
      applyFirst();
      const reads = createSwitchReads();
      reads.plan(hash);
      nextFileTime(root);
      applySecond();
      assert.equal(reads.check(hash), hash(), `${first}, then ${second}`);
    }
  }
});

test("the check after a write reads again only a skill that changed, was just written or has a link; every plan reads all", (t) => {
  let change = () => {};
  let written = false;
  // Held at the time the files are written, so a slow plan cannot make them look settled.
  const start = Date.now();
  const clock = t.mock.method(Date, "now", () => start);
  const { homes, engine, flip } = library(t, () => {
    if (!written) { written = true; change(); }
  });
  const skills = path.join(homes.claude, "skills");
  put(skills, { "plain/SKILL.md": skill("plain", "Plain"), "plain/deep/er/notes.md": "Notes 2\n" });
  put(path.join(homes.packdeck, "elsewhere"), { "reached/SKILL.md": skill("reached", "Reached"), "reached/notes.md": "Notes 3\n", "held/notes.md": "Notes 4\n" });
  fs.symlinkSync(path.join(homes.packdeck, "elsewhere", "reached"), path.join(skills, "reached"), "junction");
  put(skills, { "holding/SKILL.md": skill("holding", "Holding") });
  fs.symlinkSync(path.join(homes.packdeck, "elsewhere", "held"), path.join(skills, "holding", "held"), "junction");
  // Only the duplicate check's hash opens a skill's notes this way. Agent commands run between the write and the check.
  let plan: string[] = [], check: string[] = [];
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", ((file: never, ...rest: never[]) => {
    const place = String(file);
    if (place.endsWith("notes.md") && !place.includes("generated")) (written ? check : plan).push(path.relative(homes.packdeck, place).split(path.sep).slice(-4).join("/"));
    return read(file, ...rest);
  }) as typeof fs.readFileSync);
  const opened = (run: () => unknown) => {
    plan = []; check = []; written = false;
    run();
    return { plan: [...new Set(plan)].sort(), check: [...new Set(check)].sort() };
  };
  const [plain, tdd] = ["plain/deep/er/notes.md", "tdd/deep/er/notes.md"];
  const linked = ["elsewhere/held/notes.md", "elsewhere/reached/notes.md"];
  const all = ["draft/deep/er/notes.md", ...linked, plain, tdd].sort();
  assert.deepEqual(opened(flip), { plan: all, check: all }, "files written less than 2 s ago are read again, since their times may not tell");
  clock.mock.restore();
  filesHaveSettled(t);
  assert.deepEqual(opened(flip), { plan: all, check: linked });
  assert.deepEqual(opened(flip), { plan: all, check: linked }, "a second switch plans from the files again");
  change = () => { nextFileTime(homes.packdeck); flipByte(path.join(skills, "plain", "deep", "er", "notes.md")); };
  assert.deepEqual(opened(flip), { plan: all, check: [...linked, plain].sort() });
  change = () => {};
  const set = opened(() => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Writing", enabled: false }, { op: "switch", id: "profile:Review", enabled: false }] }));
  assert.deepEqual(set, { plan: all, check: all }, "the check after a whole set reuses nothing from its operations");
});
