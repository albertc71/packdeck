// Intent: a report that Apply of a staged set stopped with every file as before, and its change card then read "Not recorded"
// and offered only Close. The rule: when Apply of a staged set stops, the card offers the set again exactly when everything is
// as it was before the press; a set that was applied, or whose changes were not all put back, is never offered again. What
// could not be put back is put back by the next locked write once the disk works again.
// A second rule, from VISION.md: "A file or folder that someone edited by hand is left as it is and named, never overwritten or
// removed". A copy the set was preparing that someone changed as the press stopped stays where it is and is named, the set is
// not offered again while it is there, and once a person has moved it away the next write puts everything else back.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { heldIn, heldLink, leavePluginCopy, preparePluginCopy, recoverPluginWrites, replacePluginPath, withPluginWrites } from "../src/plugin-writes.ts";
import { readHistory } from "../src/plugins.ts";
import { plainFolder } from "./scratch-folder.ts";

type Engine = ReturnType<typeof openEngine>;
type Kind = { prepare: (engine: Engine, root: string) => void; operations: (root: string) => unknown[] };

const matt = fileURLToPath(new URL("./fixtures/matt", import.meta.url));
const KINDS: Record<string, Kind> = {
  "swaps two agents and puts two skills back": {
    prepare(engine, root) {
      const folder = path.join(root, ".claude", "skills");
      fs.mkdirSync(path.join(folder, "release-notes"));
      fs.writeFileSync(path.join(folder, "release-notes", "SKILL.md"), "---\nname: release-notes\ndescription: How this team writes its release notes\n---\n\nName each fix.\n");
      engine.scan();
      for (const relativePath of ["release-notes", "team/changelog"]) engine.toggleInstalledSkill({ packId: "installed:claude", relativePath, harness: "kimi", enabled: false });
      // The first skill goes back into a folder that is there; the second one's folder is gone, so the set makes it again.
      fs.rmSync(path.join(folder, "team"), { recursive: true, force: true });
    },
    operations: (root) => [{ op: "remove", id: "agent:kimi" }, { op: "add", id: "agent:orbit", manifest: { id: "orbit", name: "Orbit", reload: "open a fresh session", skills: [{ path: path.join(root, ".claude", "skills"), switch: "quarantine" }] } }],
  },
  "changes a profile and switches it on": {
    prepare(engine, root) {
      // Grok Build gets a copy of the profile's plugin, which Packdeck prepares in Grok's own plugins folder.
      fs.mkdirSync(path.join(root, ".grok"));
      engine.addToProfile(engine.createProfile("Daily").name, engine.add(matt).id, "tdd");
    },
    operations: () => [{ op: "add-member", profile: "profile:Daily", pack: "pack:matt", skill: "grill-with-docs" }, { op: "switch", id: "profile:Daily", enabled: true }],
  },
  "removes a pack": { prepare: (engine) => { engine.add(matt); }, operations: () => [{ op: "remove", id: "pack:matt" }] },
};

// How the disk fails from the chosen write on: that write alone, that write although it was done, or every write after it too,
// so that putting back fails as well, or only those in an agent's folders, so that Packdeck's own record still works.
const FAILURES = ["fails once", "is reported as failed though it was done", "fails, and every write after it", "fails, and every write after it in an agent's folders"] as const;
const WRITES = ["writeFileSync", "renameSync", "mkdirSync", "mkdtempSync", "copyFileSync", "cpSync", "rmSync", "rmdirSync", "unlinkSync", "symlinkSync", "linkSync", "chmodSync", "appendFileSync", "utimesSync"] as const;

// The card's own record and the write lock are left out: a disk that cannot take the record back either leaves the set closed.
const NOT_THE_SET = /[\\/]staged-sets(?:[\\/]|$)|[\\/]\.write-lock|[\\/]\.retired-lock|[\\/]\.lock-/;
// What a stopped Apply may leave without changing anything a person or an agent reads: Packdeck's own working copies, and the
// note of which agent installs it remembers, which only makes the next switch install again.
const LEFTOVERS = /^\.packdeck\/(?:(?:plugin-history|\.publish-[^/]*)\/|\.plugin-write-[^/]*\.tmp$)|^\.packdeck\/agent-installs\.json(?:\.next)?$|(?:^|\/)\.plugin-backup-[^/]*$/;

function filesIn(root: string): Record<string, string> {
  return Object.fromEntries(fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory()).map((entry) => path.join(entry.parentPath, entry.name)).filter((file) => !NOT_THE_SET.test(file))
    .map((file) => [path.relative(root, file).replaceAll(path.sep, "/"), fs.lstatSync(file).isSymbolicLink() ? `link to ${fs.readlinkSync(file)}` : fs.readFileSync(file, "utf8")] as const)
    .filter(([file]) => !LEFTOVERS.test(file)));
}

function changed(before: Record<string, string>, after: Record<string, string>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((file) => before[file] !== after[file]).sort();
}

// The copies a set prepares beside the place each goes to.
const COPY = /(?:^|[\\/])(?:\.packdeck-(?:directory|restore|undo)-[0-9a-f-]{36}|\.[^\\/]+\.packdeck-[0-9a-f]{12}|\.[^\\/]+\.[0-9a-f-]{36}\.tmp|[^\\/]+\.json\.[0-9a-f]{16}\.next)$/;
// The call that makes one of these takes it away itself when it stops, so it is there afterwards only when that failed too.
const TAKEN_BY_ITS_MAKER = /\.packdeck-(?:directory|restore|undo)-|\.tmp$/;
const copiesIn = (root: string) => (fs.readdirSync(root, { recursive: true }) as string[]).filter((file) => COPY.test(file) && !NOT_THE_SET.test(file)).map((file) => path.join(root, file));

const BY_HAND = {
  "is edited"(copy: string) {
    const file = fs.statSync(copy).isDirectory() ? (fs.readdirSync(copy, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name))[0] ?? path.join(copy, "notes.md")) : copy;
    fs.appendFileSync(file, "A line added by hand.\n");
  },
  "is taken away and another put there"(copy: string) {
    const folder = fs.statSync(copy).isDirectory();
    fs.rmSync(copy, { recursive: true });
    if (folder) fs.mkdirSync(copy);
    fs.writeFileSync(folder ? path.join(copy, "notes.md") : copy, "Written by hand.\n");
  },
  // Only the code that made a copy knows which file or folder it was, so this is asked where that code itself says what it left.
  "is taken away and one with the same bytes put there"(copy: string) {
    if (TAKEN_BY_ITS_MAKER.test(copy)) return false;
    fs.cpSync(copy, `${copy}-other`, { recursive: true });
    fs.rmSync(copy, { recursive: true });
    fs.renameSync(`${copy}-other`, copy);
  },
};
type ByHand = { change: (copy: string) => boolean | void } | { found: Set<number> };

// Presses Apply on a fresh staged set, or Undo on that set once applied, and lets the disk fail at the write numbered at.
// Returns undefined when the press made fewer writes. byHand changes each copy that is there as the disk fails, or only notes
// the writes at which there is one.
async function stopAt(t: TestContext, kind: Kind, failure: (typeof FAILURES)[number], at: number, button: "Apply" | "Undo" = "Apply", byHand?: ByHand) {
  const root = plainFolder("packdeck-stop-");
  try {
    const homes = defaultHomes(root);
    for (const home of [homes.packdeck, homes.claude, homes.kimi!]) fs.mkdirSync(home, { recursive: true });
    const skill = path.join(root, ".claude", "skills", "team", "changelog");
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: changelog\ndescription: How this team writes its changelog\n---\n\nList each change.\n");
    const commands: string[] = [];
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner: { run: (command) => { commands.push(command); return { code: 0, stdout: "", stderr: "" }; } } });
    kind.prepare(engine, root);
    const { id } = await engine.stagedSets.stage({ name: "set.json", text: JSON.stringify({ operations: kind.operations(root) }) });
    const { ok, digest } = engine.stagedSets.check({ id });
    assert.ok(ok);
    // Node loads cpSync's helpers on first use and keeps the fs functions it finds then, so they load before any is replaced.
    fs.cpSync(fileURLToPath(import.meta.url), path.join(root, "copied"));
    const press = () => button === "Apply" ? engine.stagedSets.decide({ id, decision: "apply", digest, person: true }) : engine.stagedSets.undo({ id });
    if (button === "Undo") engine.stagedSets.decide({ id, decision: "apply", digest, person: true });
    const before = filesIn(root);
    commands.length = 0;
    let writes = 0;
    const altered = new Map<string, string>();
    for (const name of WRITES) {
      const real = fs[name] as (...args: unknown[]) => unknown;
      t.mock.method(fs, name, (...args: unknown[]) => {
        if (args.some((arg) => typeof arg === "string" && NOT_THE_SET.test(arg))) return real(...args);
        writes++;
        if (byHand && "found" in byHand && copiesIn(root).length > 0) byHand.found.add(writes);
        if (byHand && "change" in byHand && writes === at) {
          // The changes themselves are not writes of the press.
          writes = -Infinity;
          for (const copy of copiesIn(root)) {
            if (byHand.change(copy) !== false) altered.set(copy, heldIn(copy).join("\n"));
          }
          writes = at;
        }
        const agents = args.some((arg) => typeof arg === "string" && path.isAbsolute(arg) && !arg.startsWith(homes.packdeck + path.sep));
        if (writes < at || (writes > at && failure !== FAILURES[2] && !(failure === FAILURES[3] && agents))) return real(...args);
        if (failure === FAILURES[1]) real(...args);
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      });
    }
    let stopped = false;
    let said = "";
    try { said = (press() as { warning?: string }).warning ?? ""; }
    catch (error) {
      stopped = true;
      said = String(error);
    }
    finally { t.mock.restoreAll(); }
    if (writes < at) return undefined;
    const card = engine.stagedSets.list()[0].decision ?? "offered again";
    const left = changed(before, filesIn(root));
    const still = () => [...altered].filter(([copy, holds]) => heldIn(copy).join("\n") === holds).map(([copy]) => copy);
    const atStop = still();
    let next = "";
    if (atStop.length > 0) {
      try { recoverPluginWrites(homes.packdeck); }
      catch (error) { next = String(error); }
    }
    const kept = { altered: [...altered.keys()], atStop, after: still(), said, next };
    for (const copy of atStop) fs.rmSync(copy, { recursive: true });
    // The next locked write finishes what a stop left, once the disk works again.
    recoverPluginWrites(homes.packdeck);
    const tookEffect = readHistory(homes.packdeck).sets.length === (button === "Apply" ? 1 : 0);
    return { card, kept, stopped, commands, changed: left, recovered: tookEffect ? [] : changed(before, filesIn(root)), digest, checkedAgain: card === "offered again" ? engine.stagedSets.check({ id }) : undefined };
  } finally {
    t.mock.restoreAll();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

for (const [name, kind] of Object.entries(KINDS)) for (const failure of FAILURES) {
  test(`a set that ${name} is offered again exactly when everything is as before, whichever write of its Apply ${failure}`, async (t) => {
    const seen: Record<string, number> = {};
    for (let at = 1; ; at++) {
      const end = await stopAt(t, kind, failure, at);
      if (!end) break;
      const where = `write ${at}: ${end.card}, changed ${end.changed.join(", ") || "nothing"}`;
      seen[end.card] = (seen[end.card] ?? 0) + 1;
      assert.equal(end.card === "offered again", end.changed.length === 0, where);
      assert.deepEqual(end.recovered, [], `everything is as before once the disk works again, ${where}`);
      assert.equal(end.stopped, end.card === "offered again", `the press says why it stopped, ${where}`);
      if (!end.checkedAgain) continue;
      assert.deepEqual(end.commands, [], `no agent command ran, ${where}`);
      assert.deepEqual([end.checkedAgain.ok, end.checkedAgain.digest], [true, end.digest], `the card's check reads as before the press, ${where}`);
    }
    t.diagnostic(JSON.stringify(seen));
    assert.deepEqual(Object.keys(seen).sort(), ["applied", "offered again", "unconfirmed"], "every ending was reached");
  });
}

for (const name of ["swaps two agents and puts two skills back", "changes a profile and switches it on"]) for (const [change, byHand] of Object.entries(BY_HAND)) {
  // This set prepares no copy that its maker would leave.
  if (name.startsWith("swaps") && change.endsWith("same bytes put there")) continue;
  test(`a copy that ${change} by hand as a set that ${name} stops is left and named, whichever write stops`, async (t) => {
    const found = new Set<number>();
    assert.equal(await stopAt(t, KINDS[name], FAILURES[0], Infinity, "Apply", { found }), undefined);
    const left = new Set<string>();
    for (const failure of [FAILURES[0], FAILURES[3]]) for (const at of found) {
      const end = await stopAt(t, KINDS[name], failure, at, "Apply", { change: byHand });
      assert.ok(end);
      const { altered, atStop, after, said, next } = end.kept;
      const where = `write ${at} ${failure}: ${end.card}, ${said}`;
      for (const copy of altered) if (!TAKEN_BY_ITS_MAKER.test(copy)) assert.ok(atStop.includes(copy), `${copy} stays, ${where}`);
      assert.deepEqual(after, atStop, `the next write leaves it too, ${where}`);
      if (atStop.length > 0) assert.notEqual(end.card, "offered again", where);
      for (const copy of atStop) {
        left.add(path.basename(copy).replace(/[0-9a-f-]{12,}/, "*"));
        // A profile is switched on without its Grok Build plugin when Grok's plugins folder cannot be made, so such a set applies.
        assert.ok((said.includes(copy) || end.card === "applied") && next.includes(copy), `${copy} is named by the press and by the next write, ${where}, ${next}`);
      }
      assert.deepEqual(end.recovered, [], `everything is as before once it is moved away, ${where}`);
    }
    t.diagnostic(`${found.size} writes with a copy there; left: ${[...left].join(", ")}`);
    assert.ok(left.size > 0, "some changed copy was still there");
  });
}

// Undo prepares its copies in the same folders as Apply, so the same recovery has to take them away.
const UNDONE: Record<string, Kind> = {
  "swaps two agents and puts two skills back": KINDS["swaps two agents and puts two skills back"],
  // The profile is on before the set too, so Undo makes Grok Build's earlier copy of its plugin again.
  "adds a skill to a profile that is on": {
    prepare(engine, root) {
      KINDS["changes a profile and switches it on"].prepare(engine, root);
      engine.on("Daily");
    },
    operations: () => [{ op: "add-member", profile: "profile:Daily", pack: "pack:matt", skill: "grill-with-docs" }],
  },
};
for (const [name, kind] of Object.entries(UNDONE)) for (const failure of [FAILURES[2], FAILURES[3]]) {
  test(`an Undo of a set that ${name} leaves everything as before the press once the disk works again, whichever write ${failure}`, async (t) => {
    let stops = 0;
    for (let at = 1; ; at++) {
      const end = await stopAt(t, kind, failure, at, "Undo");
      if (!end) break;
      if (end.stopped) stops++;
      assert.deepEqual(end.recovered, [], `write ${at}`);
    }
    t.diagnostic(`${stops} presses stopped`);
    assert.ok(stops > 0, "some press was stopped");
  });
}

// What a stop inside one set leaves of a copy, and what recovery makes of it, without an engine around it.
const STOPS: Record<string, { stays: boolean; stop: (copy: string, place: string) => void }> = {
  "half made": { stays: false, stop: (copy) => fs.rmSync(path.join(copy, "scripts"), { recursive: true }) },
  "whole": { stays: false, stop: () => {} },
  "with a file the full disk left empty": { stays: false, stop: (copy) => fs.truncateSync(path.join(copy, "scripts", "run.sh")) },
  "with a file more": { stays: true, stop: (copy) => fs.writeFileSync(path.join(copy, "notes.md"), "Written by hand.\n") },
  "with one file edited": { stays: true, stop: (copy) => fs.appendFileSync(path.join(copy, "scripts", "run.sh"), "echo by hand\n") },
  "that its maker would not remove": { stays: true, stop: (copy) => leavePluginCopy(copy) },
  "in a folder that is no longer the one it was made in": {
    stays: true,
    stop(copy) {
      const folder = path.dirname(copy);
      fs.renameSync(folder, `${folder}-earlier`);
      fs.cpSync(`${folder}-earlier`, folder, { recursive: true });
    },
  },
  "that is another folder with the same files": {
    stays: true,
    stop: (copy, place) => replacePluginPath(place, copy, {
      confirm() {
        fs.renameSync(copy, `${copy}-earlier`);
        fs.cpSync(`${copy}-earlier`, copy, { recursive: true });
      },
    }),
  },
};
for (const [state, { stays, stop }] of Object.entries(STOPS)) {
  test(`a stopped set ${stays ? "leaves and names" : "takes away"} a copy ${state}`, (t) => {
    const root = plainFolder("packdeck-copy-");
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    const [home, skills, source] = ["packdeck", "skills", "source"].map((name) => path.join(root, name));
    fs.mkdirSync(home);
    fs.mkdirSync(skills);
    fs.mkdirSync(path.join(source, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(source, "SKILL.md"), "---\nname: changelog\ndescription: How this team writes its changelog\n---\n");
    fs.writeFileSync(path.join(source, "scripts", "run.sh"), "echo changelog\n");
    const copy = path.join(skills, ".packdeck-restore-3f0c2b1e-5a7d-4c1b-9a53-0d6f1c2e4b88");
    const press = () => withPluginWrites(home, () => {
      preparePluginCopy(copy, heldIn(source));
      fs.cpSync(source, copy, { recursive: true });
      stop(copy, path.join(skills, "changelog"));
      throw new Error("the set stopped");
    });
    assert.throws(press, (error: Error) => error.message.includes(`Packdeck left ${copy},`) === stays);
    assert.equal(fs.existsSync(copy), stays);
    if (!stays) return;
    const held = heldIn(copy);
    assert.throws(() => withPluginWrites(home, () => {}), (error: Error) => error.message.includes(`Packdeck left ${copy},`), "the next write names it");
    assert.deepEqual(heldIn(copy), held, "the next write leaves it as it is");
    fs.rmSync(copy, { recursive: true });
    withPluginWrites(home, () => {});
  });
}

// The published record is held open while it is written, so a change to it then falls between the writes counted above.
const RECORDS: Record<string, { at: "closeSync" | "ftruncateSync"; change: (record: string) => void }> = {
  "is replaced by one with the same bytes once it is written": {
    at: "closeSync",
    change(record) {
      fs.copyFileSync(record, `${record}-other`);
      fs.renameSync(`${record}-other`, record);
    },
  },
  "is given other permissions once it is written": { at: "closeSync", change: (record) => fs.chmodSync(record, 0o400) },
  "is replaced by an empty one as the disk fills up": {
    at: "ftruncateSync",
    change(record) {
      fs.writeFileSync(`${record}-other`, "");
      fs.renameSync(`${record}-other`, record);
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    },
  },
};
for (const [what, { at, change }] of Object.entries(RECORDS)) {
  test(`a published record that ${what} is left and named, and its set is not offered again`, async (t) => {
    const root = plainFolder("packdeck-record-");
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    const homes = defaultHomes(root);
    for (const home of [homes.packdeck, homes.claude]) fs.mkdirSync(home, { recursive: true });
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const kind = KINDS["changes a profile and switches it on"];
    kind.prepare(engine, root);
    const { id } = await engine.stagedSets.stage({ name: "set.json", text: JSON.stringify({ operations: kind.operations(root) }) });
    const { digest } = engine.stagedSets.check({ id });
    const before = filesIn(root);
    const [open, real] = [fs.openSync, fs[at] as (...args: unknown[]) => void];
    let record = "";
    let handle: number | undefined;
    t.mock.method(fs, "openSync", (place: fs.PathLike, ...rest: [fs.OpenMode, fs.Mode?]) => {
      const fd = open(place, ...rest);
      if (!record && String(place).endsWith(".next") && COPY.test(String(place))) [record, handle] = [String(place), fd];
      return fd;
    });
    t.mock.method(fs, at, (fd: number, ...rest: unknown[]) => {
      real(fd, ...rest);
      if (fd !== handle) return;
      handle = undefined;
      change(record);
    });
    const { warning } = engine.stagedSets.decide({ id, decision: "apply", digest, person: true });
    t.mock.restoreAll();
    assert.ok(fs.existsSync(record), "the record is left");
    assert.ok(warning?.includes(`Packdeck left ${record},`), warning);
    assert.equal(engine.stagedSets.list()[0].decision, "unconfirmed");
    fs.rmSync(record, { force: true });
    recoverPluginWrites(homes.packdeck);
    assert.deepEqual(changed(before, filesIn(root)), [], "everything is as before once it is moved away");
  });
}

for (const copyKind of ["replacement", "backup"]) for (const stop of ["preparation", "handoff", "transfer"]) for (const didSave of [false, true]) {
  test(`Apply is offered again after the ${copyKind} ${stop} save fails (save took effect: ${didSave})`, async (t) => {
    const root = plainFolder("packdeck-settings-stop-");
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const homes = defaultHomes(root);
    fs.mkdirSync(homes.claude);
    const file = path.join(homes.claude, "settings.json");
    const original = '{"theme":"dark"}\n';
    fs.writeFileSync(file, original);
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const kind = KINDS["changes a profile and switches it on"];
    kind.prepare(engine, root);
    const { id } = await engine.stagedSets.stage({ name: "set.json", text: JSON.stringify({ operations: kind.operations(root) }) });
    const { ok, digest } = engine.stagedSets.check({ id });
    assert.ok(ok);
    const before = filesIn(root);
    let interrupted = false;
    const { renameSync, unlinkSync } = fs;
    const forThisCopy = (copy: string) => path.dirname(copy) === homes.claude && (copyKind === "backup") === path.basename(copy).startsWith(".plugin-backup-");
    const full = () => Object.assign(new Error("the settings recovery record is full"), { code: "ENOSPC" });
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      const target = String(to);
      if (!interrupted && stop === "preparation" && path.dirname(target) === homes.packdeck && /^\.settings-write-plugin-.+\.json$/.test(path.basename(target))) {
        const { stage } = JSON.parse(fs.readFileSync(from, "utf8"));
        if (forThisCopy(stage.copy)) {
          assert.equal(fs.existsSync(stage.copy), false);
          assert.equal(fs.statSync(stage.anchor).size, 0);
          if (didSave) renameSync(from, to);
          interrupted = true;
          throw full();
        }
      }
      if (!interrupted && stop === "handoff" && to === path.join(homes.packdeck, ".plugin-write.json")) {
        const { prepared = [] } = JSON.parse(fs.readFileSync(from, "utf8")) as { prepared?: { path: string; settings?: { stage?: { anchor: string } } }[] };
        const copy = prepared.find((item) => item.settings?.stage && forThisCopy(item.path));
        if (copy) {
          assert.equal(fs.existsSync(copy.path), false);
          assert.equal(fs.statSync(copy.settings!.stage!.anchor).size, 0);
          if (didSave) renameSync(from, to);
          interrupted = true;
          throw full();
        }
      }
      renameSync(from, to);
    });
    t.mock.method(fs, "unlinkSync", (target: fs.PathLike) => {
      const place = String(target);
      if (!interrupted && stop === "transfer" && path.dirname(place) === homes.packdeck && /^\.settings-write-plugin-.+\.json$/.test(path.basename(place))) {
        const { stage } = JSON.parse(fs.readFileSync(place, "utf8"));
        if (forThisCopy(stage.copy)) {
          assert.equal(fs.existsSync(stage.copy), false);
          assert.equal(fs.statSync(stage.anchor).size, 0);
          if (didSave) unlinkSync(target);
          interrupted = true;
          throw full();
        }
      }
      unlinkSync(target);
    });
    try {
      assert.throws(() => engine.stagedSets.decide({ id, decision: "apply", digest, person: true }), /the settings recovery record is full/);
    } finally { t.mock.restoreAll(); }
    assert.equal(interrupted, true);
    assert.equal(engine.stagedSets.list()[0].decision, undefined);
    assert.deepEqual(filesIn(root), before);
    assert.deepEqual(fs.readdirSync(homes.claude), ["settings.json"]);
    assert.equal(readHistory(homes.packdeck).sets.length, 0);
    assert.ok(engine.stagedSets.check({ id }).ok);
  });
}

test("a plugin replacement changed during confirmation is not installed", (t) => {
  const root = plainFolder("packdeck-swap-source-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "library");
  const target = path.join(root, "installed.txt");
  const source = path.join(root, "replacement.txt");
  fs.mkdirSync(home);
  fs.writeFileSync(target, "installed\n");
  fs.writeFileSync(source, "prepared\n");
  assert.throws(() => withPluginWrites(home, () => replacePluginPath(target, source, {
    confirm: () => fs.writeFileSync(source, "edited after preparation\n"),
  })), /or its replacement changed/);
  assert.equal(fs.readFileSync(target, "utf8"), "installed\n");
  assert.equal(fs.readFileSync(source, "utf8"), "edited after preparation\n");
});

// Source: the review of what a stopped set leaves on Windows, where a skill that was a link comes back as a junction.
test("a stopped set takes away a link it prepared, also where the system removes such a link only as a folder", (t) => {
  const root = plainFolder("packdeck-link-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const [home, source] = ["packdeck", "source"].map((name) => path.join(root, name));
  for (const folder of [home, source]) fs.mkdirSync(folder);
  fs.writeFileSync(path.join(source, "SKILL.md"), "---\nname: changelog\ndescription: How this team writes its changelog\n---\n");
  const copy = path.join(root, ".packdeck-restore-3f0c2b1e-5a7d-4c1b-9a53-0d6f1c2e4b88");
  const [unlink, rmdir] = [fs.unlinkSync, fs.rmdirSync];
  t.mock.method(fs, "unlinkSync", (place: fs.PathLike) => {
    if (place === copy) throw Object.assign(new Error("EPERM: operation not permitted, unlink"), { code: "EPERM" });
    unlink(place);
  });
  t.mock.method(fs, "rmdirSync", (place: fs.PathLike) => (place === copy && process.platform !== "win32" ? unlink(place) : rmdir(place)));
  assert.throws(() => withPluginWrites(home, () => {
    preparePluginCopy(copy, [heldLink(source)]);
    fs.symlinkSync(source, copy, process.platform === "win32" ? "junction" : "dir");
    throw new Error("the set stopped");
  }), /^Error: the set stopped$/);
  assert.equal(fs.lstatSync(copy, { throwIfNoEntry: false }), undefined);
  assert.deepEqual(fs.readdirSync(source), ["SKILL.md"], "the folder it led to is as it was");
});
