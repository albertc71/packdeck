// When Packdeck's own write needs no second refresh.
// Intent source: PACK-609. After Packdeck's own write, the second refresh is skipped only when every changed path is a
// regular file the last rebuild read, with the same content, link state and mode. A folder event, an unknown path or a
// read error still refreshes.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createWorker } from "../desktop/src/engine-worker.ts";
import { createLastRead } from "../desktop/src/last-read.ts";
import { MAX_PENDING_PATHS, type Answer, type FsChangeEvent } from "../desktop/src/requests.ts";
import { createTrayController, createTrayFollower, type TraySnapshot } from "../desktop/src/tray.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { rebuildReads, type RebuildReads } from "../src/rebuild-reads.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const posix = process.platform !== "win32";
// The superuser reads a file whatever its mode says.
const refusable = posix && process.getuid?.() !== 0;

type State = { name: string; plain: boolean; link?: true; make: (file: string, dir: string) => void };
const STATES: State[] = [
  { name: "absent", plain: false, make: () => {} },
  { name: "one content", plain: true, make: (file) => fs.writeFileSync(file, "[\"tdd\"]\n") },
  { name: "another content of the same length", plain: true, make: (file) => fs.writeFileSync(file, "[\"doc\"]\n") },
  ...(posix ? [{ name: "one content with another mode", plain: true, make: (file: string) => { fs.writeFileSync(file, "[\"tdd\"]\n"); fs.chmodSync(file, 0o600); } }] : []),
  ...(refusable ? [{ name: "a file that cannot be read", plain: false, make: (file: string) => { fs.writeFileSync(file, "[\"tdd\"]\n"); fs.chmodSync(file, 0o000); } }] : []),
  { name: "a link to one content", plain: false, link: true, make: (file, dir) => { fs.writeFileSync(path.join(dir, "elsewhere.json"), "[\"tdd\"]\n"); fs.symlinkSync(path.join(dir, "elsewhere.json"), file); } },
  { name: "a folder", plain: false, make: (file) => fs.mkdirSync(file) },
];

test("bounded check: a refresh is skipped only when all that changed is what the last rebuild read (every pair of file states, reported with every kind of company)", (t) => {
  const dir = scratchFolder(t, "packdeck-last-read-");
  const file = path.join(dir, "switches.json");
  const steady = path.join(dir, "profiles.json");
  const script = path.join(dir, "guard.mjs");
  const skills = path.join(dir, "skills");
  fs.mkdirSync(skills);
  const list: RebuildReads = { files: [file, steady], scripts: [script], markers: [], folders: [skills], unfollowed: [], claudeJson: path.join(dir, ".claude.json") };
  const company: Array<{ name: string; paths: string[]; known: boolean }> = [
    { name: "alone", paths: [], known: true },
    { name: "with a listed file that was written again as it was", paths: [steady], known: true },
    { name: "with a hook's script that was written again as it was", paths: [script], known: true },
    { name: "with a followed folder", paths: [skills], known: false },
    { name: "with an item in a followed folder", paths: [path.join(skills, "new-skill")], known: false },
    { name: "with a file no rebuild reads", paths: [path.join(dir, "other.json")], known: false },
  ];
  fs.writeFileSync(path.join(dir, "other.json"), "{}");
  let cases = 0;
  const states = canLinkFiles(t, dir) ? STATES : STATES.filter(({ link }) => !link);
  for (const before of states) {
    for (const after of states) {
      for (const { name, paths, known } of company) {
        fs.rmSync(file, { recursive: true, force: true });
        before.make(file, dir);
        fs.writeFileSync(steady, "[]\n");
        fs.writeFileSync(script, "process.exit(0);\n");
        const lastRead = createLastRead(() => list);
        lastRead.during(() => undefined);
        fs.rmSync(file, { recursive: true, force: true });
        after.make(file, dir);
        fs.writeFileSync(steady, "[]\n");
        fs.writeFileSync(script, "process.exit(0);\n");
        assert.equal(lastRead.stillHolds([file, ...paths]), before === after && before.plain && known, `${before.name}, then ${after.name}, ${name}`);
        cases++;
      }
    }
  }
  assert.equal(cases, states.length ** 2 * company.length);
  t.diagnostic(`${cases} cases`);
});

test("a file that moved while a rebuild read it, a rebuild that failed, and a change already reported each leave nothing to compare with", (t) => {
  const dir = scratchFolder(t, "packdeck-last-read-");
  const file = path.join(dir, "switches.json");
  const lastRead = createLastRead(() => ({ files: [file], scripts: [], markers: [], folders: [], unfollowed: [], claudeJson: path.join(dir, ".claude.json") }));
  fs.writeFileSync(file, "old");
  lastRead.during(() => fs.writeFileSync(file, "new"));
  assert.equal(lastRead.stillHolds([file]), false, "the rebuild may have read the old content");

  lastRead.during(() => undefined);
  assert.equal(lastRead.stillHolds([file]), true);
  assert.throws(() => lastRead.during(() => { throw new Error("locked"); }), /locked/);
  assert.equal(lastRead.stillHolds([file]), false, "nothing was shown");

  // The tray menu follows each report, so one that takes a change back must reach it too.
  lastRead.during(() => undefined);
  fs.writeFileSync(file, "other");
  assert.equal(lastRead.stillHolds([file]), false);
  fs.writeFileSync(file, "new");
  assert.equal(lastRead.stillHolds([file]), false, "the change it takes back was reported");
  assert.equal(lastRead.stillHolds([]), false);
});

test("a profile made in the panel is not reported once the panel has read it, and one made outside is", async (t) => {
  const root = scratchFolder(t, "packdeck-own-write-");
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.packdeck, { recursive: true });
  fs.mkdirSync(path.join(homes.claude, "skills"), { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const events: FsChangeEvent[] = [];
  const worker = createWorker({}, true, () => createPanelRequests(engine) as never, {
    onFsChange: (event) => events.push(event),
    watcherOptions: { reads: () => rebuildReads(homes), debounceMs: 60 },
  });
  t.after(() => worker.dispose());
  const ask = (name: string, input: unknown = {}) => {
    const answer = worker({ id: 1, name, input });
    worker.afterRequest(name);
    return answer;
  };
  worker({ watch: true });
  ask("packdeck.snapshot");
  ask("packdeck.profile.create", { name: "Daily" });
  ask("packdeck.snapshot");
  // The folders the first write makes are reported once.
  await delay(400);
  ask("packdeck.snapshot");
  events.length = 0;
  ask("packdeck.profile.create", { name: "Review" });
  ask("packdeck.snapshot");
  await delay(400);
  assert.deepEqual(events, []);

  engine.createProfile("Outside");
  for (let i = 0; i < 100 && events.length === 0; i++) await delay(20);
  assert.ok(events[0]?.paths.includes(path.join(homes.packdeck, "profiles.json")), JSON.stringify(events));
});

// A report holds only so many paths, so a full one may have left out a file that did change.
test("a report too full to name every change is passed on, though each file it names is as it was read", async (t) => {
  const dir = scratchFolder(t, "packdeck-full-report-");
  const files = Array.from({ length: MAX_PENDING_PATHS }, (_, i) => path.join(dir, `agent-${Math.floor(i / 4)}`, `settings-${i}.json`));
  for (const file of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{}");
  }
  const events: FsChangeEvent[] = [];
  const worker = createWorker({}, true, () => ({ "packdeck.snapshot": () => ({}) }), {
    onFsChange: (event) => events.push(event),
    watcherOptions: { reads: () => ({ files, scripts: [], markers: [], folders: [], unfollowed: [], claudeJson: path.join(dir, ".claude.json") }), debounceMs: 60 },
  });
  t.after(() => worker.dispose());
  worker({ watch: true });
  worker({ id: 1, name: "packdeck.snapshot", input: {} });
  for (const file of files.slice(1)) fs.writeFileSync(file, "{}");
  await delay(400);
  assert.deepEqual(events, [], "one path fewer leaves nothing out");

  for (const file of files) fs.writeFileSync(file, "{}");
  for (let i = 0; i < 100 && events.length === 0; i++) await delay(20);
  assert.deepEqual(events.map(({ paths }) => paths.length), [MAX_PENDING_PATHS]);
});

// Intent source: PACK-609, "a change to each listed file still appears without Refresh". A whole library asked for only
// for the tray would count as shown in the window, and the change it holds would never be reported.
test("an update the tray cannot fit asks only for the tray's small answer, so a file changed at that moment is still reported", async (t) => {
  const root = scratchFolder(t, "packdeck-tray-misfit-");
  const homes = defaultHomes(root);
  const settings = path.join(homes.claude, "settings.json");
  fs.mkdirSync(homes.packdeck, { recursive: true });
  fs.mkdirSync(homes.claude, { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ env: {} }));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const events: FsChangeEvent[] = [];
  const worker = createWorker({}, true, () => createPanelRequests(engine) as never, {
    onFsChange: (event) => events.push(event),
    watcherOptions: { reads: () => rebuildReads(homes), debounceMs: 60 },
  });
  t.after(() => worker.dispose());
  const ask = (name: string, input: unknown = {}) => {
    const value = worker({ id: 1, name, input });
    worker.afterRequest(name);
    return value as { stamp: { session: string; version: number }; from?: number };
  };
  const tray = createTrayController({ showWindow() {}, sendIfReady: () => true, onMenuChange() {}, quit() {}, resting: () => false, switchQuietly: async () => ({ switched: false }) });
  const asked: string[] = [];
  const kept: TraySnapshot[] = [];
  let trayRead = () => {};
  const read = new Promise<void>((resolve) => { trayRead = resolve; });
  const follower = createTrayFollower(tray, async (name, input): Promise<Answer> => {
    asked.push(name);
    fs.writeFileSync(settings, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } }));
    return { ok: true, value: ask(name, input) };
  }, () => trayRead());

  worker({ watch: true });
  const first = ask("packdeck.snapshot", { since: null });
  follower.shown(first, (library) => kept.push(library));
  assert.equal(kept.length, 1, "an update that fits is kept for the next launch");
  engine.createProfile("Daily");
  const missed = ask("packdeck.snapshot", { since: first.stamp });
  engine.createProfile("Review");
  const update = ask("packdeck.snapshot", { since: missed.stamp });
  assert.equal(update.from, missed.stamp.version, "a partial update on a version the tray never got");
  // The folders the first write makes are reported before the change under test.
  await delay(400);
  events.length = 0;

  follower.shown(update, (library) => kept.push(library));
  for (let i = 0; i < 100 && !events.some((event) => event.paths.includes(settings)); i++) await delay(20);
  assert.ok(events.some((event) => event.paths.includes(settings)), `the changed file is reported: ${JSON.stringify(events)}`);
  await read;
  assert.deepEqual(asked, ["packdeck.tray.state"]);
  assert.deepEqual(tray.snapshot?.profiles.map((profile) => profile.name).sort(), ["Daily", "Review"]);
  assert.equal(kept.length, 1, "an update that does not fit is not kept");
});
