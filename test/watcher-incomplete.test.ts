// Intent source: PACK-1130. An unnamed filesystem report must refresh the tray even if it omitted profiles.json.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createWorker } from "../desktop/src/engine-worker.ts";
import type { FsChangeEvent } from "../desktop/src/requests.ts";
import { changesTrayMenu, createTrayController, createTrayFollower } from "../desktop/src/tray.ts";
import { scratchFolder } from "./scratch-folder.ts";

test("bounded check: unnamed folder reports reach the worker and tray after profile edits", async (t) => {
  const dir = scratchFolder(t, "packdeck-watcher-incomplete-");
  const profiles = path.join(dir, "profiles.json");
  const settings = path.join(dir, "settings.json");
  fs.writeFileSync(profiles, "[]");
  fs.writeFileSync(settings, "{}");
  const callbacks = new Map<string, (event: string, name: string | Buffer | null) => void>();
  const events: FsChangeEvent[] = [];
  let trayReads = 0;
  const tray = createTrayController({ showWindow() {}, sendIfReady: () => true, onMenuChange() {}, quit() {}, resting: () => false, switchQuietly: async () => ({ switched: false }) });
  tray.updateState({ profiles: [] });
  const follower = createTrayFollower(tray, async () => {
    trayReads++;
    return { ok: true, value: { profiles: JSON.parse(fs.readFileSync(profiles, "utf8")) } };
  }, () => {});
  const worker = createWorker({}, true, () => ({ "packdeck.snapshot": () => fs.readFileSync(profiles, "utf8") }), {
    onFsChange: (event) => {
      events.push(event);
      if (changesTrayMenu(event.paths, event.incomplete)) void follower.refresh();
    },
    watcherOptions: {
      reads: () => ({ files: [profiles, settings], scripts: [], markers: [], folders: [], unfollowed: [], claudeJson: path.join(dir, ".claude.json") }),
      debounceMs: 0,
      watchDir: (folder, callback) => {
        callbacks.set(folder, callback);
        return { close: () => { callbacks.delete(folder); } };
      },
    },
  });
  t.after(() => worker.dispose());
  worker({ watch: true });
  const callback = callbacks.get(dir);
  assert.ok(callback, "the real folder is watched");
  for (const [index, name] of [null, path.basename(dir)].entries()) {
    worker({ id: 1, name: "packdeck.snapshot", input: {} });
    fs.writeFileSync(profiles, JSON.stringify([{ name: `Profile ${index}`, on: true }]));
    callback("change", name);
    for (let i = 0; i < 100 && events.length === 0; i++) await delay(5);
    assert.equal(events.length, 1);
    const event = events.shift()!;
    assert.deepEqual(event.paths, [dir]);
    assert.equal(event.incomplete, true);
    assert.equal(changesTrayMenu(event.paths, event.incomplete), true);
    assert.deepEqual(tray.snapshot?.profiles, [{ name: `Profile ${index}`, on: true }]);
    assert.match(String(worker({ id: 2, name: "packdeck.snapshot", input: {} })), new RegExp(`Profile ${index}`));
  }
  fs.writeFileSync(settings, '{"env":{}}');
  callback("change", path.basename(settings));
  for (let i = 0; i < 100 && events.length === 0; i++) await delay(5);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0]!.paths, [settings]);
  assert.equal(events[0]!.incomplete, undefined);
  assert.equal(changesTrayMenu(events[0]!.paths, events[0]!.incomplete), false);
  assert.equal(trayReads, 2);
});
