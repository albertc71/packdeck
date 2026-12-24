// The generated plugin a deleted profile leaves behind. The ask: "After a profile is deleted, taking back a yes or running
// Restore leaves no hook or tool server in the plugin Packdeck generated for that profile."
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { scopeExecutableSearch, writeExecutableStandIn } from "./executable-stand-in.ts";
import { scratchFolder } from "./scratch-folder.ts";

const TOOLKIT = fileURLToPath(new URL("fixtures/toolkit/", import.meta.url));
const MATT = fileURLToPath(new URL("fixtures/matt/", import.meta.url));

// One part of each kind: its label, the generated file that declares it and text only that declaration holds.
const HOOK = { label: "hook on PostToolUse matching Edit|Write", file: "hooks/hooks.json", mark: "format.js" };
const SERVER = { label: "tool server notes", file: ".mcp.json", mark: "notes.js" };
const RUNNER = { label: "tool server github", file: ".mcp.json", mark: "server-github@2025.4.8" };
type Known = typeof HOOK;

function setup(t: TestContext) {
  const root = scratchFolder(t, "packdeck-deleted-profile-");
  const homes = defaultHomes(root);
  for (const folder of [homes.claude, homes.codex]) fs.mkdirSync(folder, { recursive: true });
  const bin = path.join(root, "bin");
  for (const name of ["node", "npx"]) writeExecutableStandIn(bin, name);
  t.after(scopeExecutableSearch(bin));
  const source = path.join(root, "toolkit");
  fs.cpSync(TOOLKIT, source, { recursive: true });
  const servers = path.join(source, ".mcp.json");
  fs.writeFileSync(servers, fs.readFileSync(servers, "utf8").replace('server-github"', 'server-github@2025.4.8"'));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(source).id;
  engine.setPackageRunners(true);
  const part = (label: string) => engine.parts().find((item) => "hash" in item && item.label === label) as { id: string; hash: string; status: string; activeIn?: string[] };
  const plugins = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  const work = path.join(plugins, "pd-work");
  const holds = ({ file, mark }: Known, folder = work) => fs.existsSync(path.join(folder, file)) && fs.readFileSync(path.join(folder, file), "utf8").includes(mark);
  const allow = (...parts: Known[]) => { for (const { label } of parts) engine.allowPart(part(label).id, part(label).hash); };
  const profile = (name: string, member: string) => { engine.createProfile(name); engine.addToProfile(name, member); };
  return { root, engine, pack, part, plugins, work, holds, allow, profile, record: path.join(homes.packdeck, "generated", "published", "pd-work.json") };
}
type Scratch = ReturnType<typeof setup>;

// Every entry below a folder with its bytes, or where a link leads.
function snapshot(folder: string): [string, string][] {
  return fs.readdirSync(folder, { recursive: true, encoding: "utf8" }).sort().map((name) => {
    const place = path.join(folder, name);
    const stat = fs.lstatSync(place);
    return [name, stat.isSymbolicLink() ? `link:${fs.readlinkSync(place)}` : stat.isFile() ? fs.readFileSync(place, "base64") : "folder"];
  });
}

const WAYS: { name: string; taken: Known[]; run: (at: Scratch) => string[] }[] = [
  { name: "a hook denied", taken: [HOOK], run: ({ engine, part }) => engine.denyPart(part(HOOK.label).id).effects },
  { name: "a tool server denied", taken: [SERVER], run: ({ engine, part }) => engine.denyPart(part(SERVER.label).id).effects },
  { name: "package runners switched off", taken: [RUNNER], run: ({ engine }) => engine.setPackageRunners(false).effects },
  { name: "its pack removed", taken: [HOOK, SERVER, RUNNER], run: ({ engine, pack }) => engine.removePack(pack) },
  { name: "Restore", taken: [HOOK, SERVER, RUNNER], run: ({ engine }) => engine.restore() },
];

const FOREIGN = "the folder at its name does not match Packdeck's record of the plugin it published there";
const FOLDERS: { name: string; left?: string; alsoRemoved?: string; make: (at: Scratch) => void }[] = [
  { name: "as Packdeck wrote it", make: () => {} },
  {
    name: "copied by a change set",
    alsoRemoved: "pd-passing",
    make: ({ engine, work, record }) => {
      engine.createProfile("Passing");
      engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Passing", enabled: true }] });
      engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Passing", enabled: false }, { op: "remove", id: "profile:Passing" }] });
      const { folder } = JSON.parse(fs.readFileSync(record, "utf8"));
      assert.notEqual(String(fs.lstatSync(work, { bigint: true }).ino), folder.ino, "the case needs a folder other than the one recorded");
    },
  },
  { name: "with a file added", left: FOREIGN, make: ({ work }) => fs.writeFileSync(path.join(work, "notes.md"), "mine\n") },
  { name: "with a file changed", left: FOREIGN, make: ({ work }) => fs.appendFileSync(path.join(work, "skills", "review-pr", "SKILL.md"), "mine\n") },
  { name: "without Packdeck's record", left: FOREIGN, make: ({ record }) => fs.unlinkSync(record) },
  {
    name: "behind a link",
    left: "reached through a link or its route could not be checked",
    make: ({ root, work }) => {
      fs.renameSync(work, path.join(root, "elsewhere"));
      fs.symlinkSync(path.join(root, "elsewhere"), work, "junction");
    },
  },
];

// The rule, in 120 cases: a profile that brought a hook and two tool servers with a yes is deleted or renamed, its generated
// plugin stands in one of six ways, another profile is on or there is none, and a yes is taken back in one of five ways.
// What the plugin holds is read from the disk.
for (const way of WAYS) test(`a deleted or renamed profile's generated plugin goes, or is left whole and named: ${way.name}`, (t) => {
  let cases = 0;
  for (const end of ["deleted", "renamed"]) for (const folder of FOLDERS) for (const other of [false, true]) {
    const which = `${end}, ${folder.name}, ${other ? "beside a profile that is on" : "the only one"}`;
    const at = setup(t);
    const { root, engine, pack, part, plugins, work, holds, allow, profile, record } = at;
    const removesPack = way.name === "its pack removed";
    allow(HOOK, SERVER, RUNNER);
    profile("Work", pack);
    if (other) {
      profile("Daily", removesPack ? engine.add(MATT).id : pack);
      engine.on("Daily");
    }
    engine.on("Work");
    engine.off("Work");
    if (end === "deleted") engine.deleteProfile("Work");
    else engine.renameProfile("Work", "Later");
    if (end === "renamed" && removesPack) engine.removeFromProfile("Later", pack);
    folder.make(at);
    for (const item of [HOOK, SERVER, RUNNER]) assert.ok(holds(item), `${which}: the case needs a plugin that holds ${item.label}`);
    const real = folder.name === "behind a link" ? path.join(root, "elsewhere") : work;
    const before = snapshot(real);

    const lines = way.run(at);

    // Every line about a generated plugin, so one that names the other profile's plugin fails too.
    const about = lines.filter((line) => line.startsWith("Packdeck ") && line.includes(plugins));
    if (folder.left === undefined) {
      const gone = folder.alsoRemoved === undefined ? [work] : [path.join(plugins, folder.alsoRemoved), work];
      assert.deepEqual(about.sort(), gone.map((place) => `Packdeck removed ${place}, the plugin it generated for a profile that was deleted or renamed`), which);
      assert.ok(!fs.existsSync(work) && !fs.existsSync(record), which);
      assert.deepEqual(lines.filter((line) => line.includes("is still in")), [], which);
      if (!removesPack) for (const { label } of way.taken) assert.equal(part(label).activeIn, undefined, `${which}: ${label}`);
    } else {
      assert.deepEqual(about, [`Packdeck left ${work} as it is: no profile uses it any more, but ${folder.left}, so it may still hold hooks or tool servers`], which);
      assert.deepEqual(snapshot(real), before, which);
    }
    // The plugin of a profile that is still there stays, less what was taken back.
    if (other) {
      const daily = path.join(plugins, "pd-daily");
      assert.ok(fs.existsSync(path.join(daily, ".claude-plugin", "plugin.json")), which);
      for (const item of [HOOK, SERVER, RUNNER]) assert.equal(holds(item, daily), !removesPack && !way.taken.includes(item), `${which}: ${item.label} in the other profile's plugin`);
    }
    cases += 1;
  }
  assert.equal(cases, 24);
});

// Source: docs/plugins.md, "Undo puts every file and folder the set changed back" and "A withdrawn yes is never given
// again".
test("a set that deleted a profile can still be undone after its plugin was removed, without the hook taken back", (t) => {
  for (const later of ["a deny", "a set that removes the pack"]) {
    const { engine, pack, part, work, holds, allow, profile } = setup(t);
    allow(HOOK, SERVER);
    profile("Work", pack);
    engine.on("Work");
    const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: false }, { op: "remove", id: "profile:Work" }] });
    if (later === "a deny") engine.denyPart(part(HOOK.label).id);
    else {
      engine.setWithdrawBeforeRemoval(false);
      const second = engine.plugins.apply({ operations: [{ op: "remove", id: `pack:${pack}` }] });
      assert.ok(second.effects.some((line) => line.startsWith(`Packdeck removed ${work}, `)), second.effects.join("\n"));
      assert.ok(!fs.existsSync(work), later);
      engine.plugins.undo(second.id);
    }
    assert.ok(!fs.existsSync(work), later);
    engine.plugins.undo(set.id);
    assert.deepEqual(engine.status().profiles.map(({ name }) => name), ["Work"], later);
    assert.ok(fs.existsSync(path.join(work, ".claude-plugin", "plugin.json")), later);
    assert.deepEqual([holds(HOOK), holds(SERVER)], [false, later === "a deny"], later);
  }
});

// Source: the ask, and docs/plugins.md: Restore and taking back a yes "run even when finishing an interrupted write fails".
// Finishing the write later gives the deleted profile back, which then has to work again without what was taken back.
test("a yes taken back while a profile's deletion is stuck half done leaves no hook, and the profile works once it is back", (t) => {
  for (const way of ["a deny", "Restore"]) {
    const { root, engine, pack, part, plugins, work, holds, allow, profile } = setup(t);
    allow(HOOK, SERVER);
    for (const name of ["Work", "Daily"]) {
      profile(name, pack);
      engine.on(name);
      engine.off(name);
    }
    const daily = path.join(plugins, "pd-daily");
    const profiles = path.join(defaultHomes(root).packdeck, "profiles.json");
    const rename = fs.renameSync;
    const stuck = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (path.basename(String(to)) === "plugin-history.json") throw new Error("could not write the history");
      if (to === profiles && path.basename(String(from)).startsWith(".plugin-backup-")) throw new Error("could not put back profiles.json");
      return rename(from, to);
    });
    assert.throws(() => engine.plugins.apply({ operations: [{ op: "remove", id: "profile:Work" }] }), /plugin recovery is pending/);
    assert.ok(holds(HOOK), "the case needs a plugin that holds the hook");
    if (way === "a deny") engine.denyPart(part(HOOK.label).id);
    else engine.restore();
    assert.ok(!fs.existsSync(work), way);
    assert.ok(fs.existsSync(path.join(daily, ".claude-plugin", "plugin.json")) && !holds(HOOK, daily), way);
    stuck.mock.restore();
    engine.on("Work");
    assert.deepEqual(engine.status().profiles.map(({ name, on }) => [name, on]), [["Work", true], ["Daily", false]], way);
    assert.deepEqual([holds(HOOK), holds(SERVER)], [false, way === "a deny"], way);
  }
});

// Source: the ask names Restore, and docs/plugin-parts.md, "Restore": a file it cannot read does not stop it withdrawing.
test("Restore removes a deleted profile's plugin even when it cannot rewrite the plugin of a profile still there", (t) => {
  const { root, engine, pack, work, holds, allow, profile } = setup(t);
  allow(HOOK, SERVER);
  const other = engine.add(MATT).id;
  profile("Daily", other);
  profile("Work", pack);
  for (const name of ["Daily", "Work"]) engine.on(name);
  engine.off("Work");
  engine.deleteProfile("Work");
  assert.ok(holds(HOOK) && holds(SERVER), "the case needs a plugin that holds both parts");
  fs.writeFileSync(path.join(defaultHomes(root).packdeck, "library", other, "pack.json"), "{");
  assert.throws(() => engine.restore(), (error: Error) => {
    assert.match(error.message, /^every yes for hooks and tool servers was taken back, but Restore stopped before it finished: /);
    assert.ok(error.message.includes(`Packdeck removed ${work}, the plugin it generated for a profile that was deleted or renamed`), error.message);
    return true;
  });
  assert.ok(!fs.existsSync(work));
});

// Source: VISION.md, "A file or folder that someone edited by hand is left as it is and named, never overwritten or removed."
test("a file added to the plugin while Packdeck checks it is kept, with the plugin", (t) => {
  const { engine, pack, part, work, allow, profile } = setup(t);
  allow(HOOK);
  profile("Work", pack);
  engine.on("Work");
  engine.off("Work");
  engine.deleteProfile("Work");
  const hook = part(HOOK.label).id;
  const before = snapshot(work);
  // The check lists the whole folder first and then opens each file to read it, so the first open after a listing of the
  // folder comes when a file added there is no longer listed.
  const [list, open] = [fs.opendirSync, fs.openSync];
  let listed = false;
  const listing = t.mock.method(fs, "opendirSync", (...args: Parameters<typeof fs.opendirSync>) => {
    if (String(args[0]) === work) listed = true;
    return list(...args);
  });
  const reading = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    if (listed && String(args[0]).startsWith(work + path.sep) && !fs.existsSync(path.join(work, "notes.md"))) fs.writeFileSync(path.join(work, "notes.md"), "mine\n");
    return open(...args);
  });
  const { effects } = engine.denyPart(hook);
  listing.mock.restore();
  reading.mock.restore();
  assert.ok(effects.includes(`Packdeck left ${work} as it is: no profile uses it any more, but ${FOREIGN}, so it may still hold hooks or tool servers`), effects.join("\n"));
  assert.deepEqual(snapshot(work).filter(([name]) => name !== "notes.md"), before);
  assert.equal(fs.readFileSync(path.join(work, "notes.md"), "utf8"), "mine\n");
});

const UNWRITABLE = process.platform === "win32" || process.getuid?.() === 0 ? "needs a folder its owner cannot write to" : false;

// Source: docs/plugin-parts.md, "Yes records": a yes taken back is withdrawn first, and when the plugins cannot be written
// the copies still holding the part are named. The ask holds for the next try too, so a failed one must not spoil it.
test("a plugin that cannot be taken out of the marketplace stays whole and named, and the next try removes it", { skip: UNWRITABLE }, (t) => {
  const { engine, pack, part, plugins, work, allow, profile } = setup(t);
  allow(HOOK, SERVER);
  profile("Work", pack);
  engine.on("Work");
  engine.off("Work");
  engine.deleteProfile("Work");
  const before = snapshot(work);
  const [hook, server] = [part(HOOK.label).id, part(SERVER.label).id];
  let effects: string[];
  fs.chmodSync(plugins, 0o555);
  try {
    ({ effects } = engine.denyPart(hook));
  } finally {
    fs.chmodSync(plugins, 0o755);
  }
  assert.ok(effects.some((line) => line.startsWith(`Packdeck could not remove ${work}, which no profile uses any more (EACCES`)), effects.join("\n"));
  assert.ok(effects.some((line) => line.startsWith(`hook on PostToolUse without a current yes is still in ${path.join(work, "hooks", "hooks.json")}; `)), effects.join("\n"));
  assert.deepEqual(snapshot(work), before);
  assert.ok(engine.denyPart(server).effects.includes(`Packdeck removed ${work}, the plugin it generated for a profile that was deleted or renamed`));
  assert.ok(!fs.existsSync(work));
});

// Source: VISION.md: what Packdeck leaves, it names. A folder its owner closed does not stop a removal, so the
// system's refusal to delete is stood in for.
test("a plugin taken out of the marketplace that cannot be deleted whole is named where the rest is", (t) => {
  const { root, engine, pack, part, work, allow, profile } = setup(t);
  allow(HOOK);
  profile("Work", pack);
  engine.on("Work");
  engine.off("Work");
  engine.deleteProfile("Work");
  const generated = path.join(defaultHomes(root).packdeck, "generated");
  const rest = () => fs.readdirSync(generated).filter((name) => name.startsWith(".pd-work.removed-")).map((name) => path.join(generated, name));
  const hook = part(HOOK.label).id;
  const remove = fs.rmSync;
  const refused = t.mock.method(fs, "rmSync", (target: fs.PathLike, options?: fs.RmOptions) => {
    if (path.basename(String(target)).startsWith(".pd-work.removed-")) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    return remove(target, options);
  });
  const { effects } = engine.denyPart(hook);
  refused.mock.restore();
  assert.equal(rest().length, 1);
  assert.ok(effects.some((line) => line.startsWith(`Packdeck took ${work}, which no profile uses any more, out of its marketplace but could not delete all of it (EACCES`) && line.endsWith(`; what is left is in ${rest()[0]}, where no agent looks for plugins`)), effects.join("\n"));
  assert.ok(!fs.existsSync(work));
  assert.equal(part(HOOK.label).status, "needs-yes");
});
