// Intent source: PACK-1130 and review PACK-1389. The tray must follow changes taken back after reports that omit names.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createWorker } from "../desktop/src/engine-worker.ts";
import { MAX_PENDING_PATHS, type FsChangeEvent } from "../desktop/src/requests.ts";
import { changesTrayMenu, createTrayController, createTrayFollower } from "../desktop/src/tray.ts";
import { scratchFolder } from "./scratch-folder.ts";

function setup(t: TestContext, otherCount = 2) {
  const dir = scratchFolder(t, "packdeck-watcher-incomplete-");
  const profiles = path.join(dir, "profiles.json");
  const others = Array.from({ length: otherCount }, (_, i) => path.join(dir, `settings-${i}.json`));
  const writeProfiles = (name: string) => fs.writeFileSync(profiles, JSON.stringify([{ name, on: true }]));
  writeProfiles("Daily");
  for (const file of others) fs.writeFileSync(file, "{}");
  const callbacks = new Map<string, (event: string, name: string | Buffer | null) => void>();
  const events: FsChangeEvent[] = [];
  let trayReads = 0;
  const tray = createTrayController({ showWindow() {}, sendIfReady: () => false, onMenuChange() {}, quit() {}, resting: () => true, switchQuietly: async () => ({ switched: false }) });
  tray.updateState({ profiles: [{ name: "Daily", on: true }] });
  const follower = createTrayFollower(tray, async () => {
    trayReads++;
    return { ok: true, value: { profiles: JSON.parse(fs.readFileSync(profiles, "utf8")) } };
  }, () => {});
  const worker = createWorker({}, true, () => ({ "packdeck.snapshot": () => fs.readFileSync(profiles, "utf8") }), {
    onFsChange: (event) => {
      events.push(event);
      if (changesTrayMenu(event.paths)) void follower.refresh();
    },
    watcherOptions: {
      reads: () => ({ files: [profiles, ...others], scripts: [], markers: [], folders: [], unfollowed: [], claudeJson: path.join(dir, ".claude.json") }),
      debounceMs: 0,
      watchDir: (folder, callback) => {
        callbacks.set(folder, callback);
        return { close: () => { callbacks.delete(folder); } };
      },
    },
  });
  t.after(() => worker.dispose());
  worker({ watch: true });
  worker({ id: 1, name: "packdeck.snapshot", input: {} });
  const callback = callbacks.get(dir);
  assert.ok(callback);
  const waitForEvents = async (count: number) => {
    for (let i = 0; i < 100 && events.length < count; i++) await delay(5);
    assert.equal(events.length, count);
  };
  return { dir, profiles, others, writeProfiles, callback, events, tray, waitForEvents, get trayReads() { return trayReads; } };
}

test("bounded check: a nameless folder report keeps the hidden tray right when a profile changes back", async (t) => {
  for (const form of ["null", "folder"] as const) {
    const fixture = setup(t);
    fixture.writeProfiles("Review");
    fixture.callback("change", form === "null" ? null : path.basename(fixture.dir));
    await fixture.waitForEvents(1);
    assert.deepEqual(fixture.tray.snapshot?.profiles, [{ name: "Review", on: true }]);
    assert.ok(fixture.events[0]!.paths.length < MAX_PENDING_PATHS);
    assert.ok(fixture.events[0]!.paths.includes(fixture.profiles));
    fixture.writeProfiles("Daily");
    fixture.callback("change", path.basename(fixture.profiles));
    await fixture.waitForEvents(2);
    assert.deepEqual(fixture.tray.snapshot?.profiles, [{ name: "Daily", on: true }]);
    fs.writeFileSync(fixture.others[0]!, '{"env":{}}');
    fixture.callback("change", path.basename(fixture.others[0]!));
    await fixture.waitForEvents(3);
    assert.equal(fixture.trayReads, 2);
  }
});

test("a full path report forgets unreported files before a profile changes back", async (t) => {
  const fixture = setup(t, MAX_PENDING_PATHS);
  fixture.writeProfiles("Review");
  for (const file of fixture.others) {
    fs.writeFileSync(file, '{"env":{}}');
    fixture.callback("change", path.basename(file));
  }
  await fixture.waitForEvents(1);
  assert.deepEqual(fixture.tray.snapshot?.profiles, [{ name: "Review", on: true }]);
  assert.equal(fixture.events[0]!.paths.length, MAX_PENDING_PATHS);
  assert.ok(!fixture.events[0]!.paths.includes(fixture.profiles));
  fixture.writeProfiles("Daily");
  fixture.callback("change", path.basename(fixture.profiles));
  await fixture.waitForEvents(2);
  assert.deepEqual(fixture.tray.snapshot?.profiles, [{ name: "Daily", on: true }]);
});
