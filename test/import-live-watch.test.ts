// Rule: on a Mac, every item added, changed or removed directly in a watched folder just before or after a link import
// starts or ends is reported by the live watcher. Changes deeper inside an item are outside it: they need Refresh.
// Intent source: on macOS, changes made around an import were lost, because the import's own fs.watch rebuilt the event
// stream it shares with the live watcher in the desktop app's engine process.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createLiveWatcher } from "../desktop/src/file-watcher.ts";
import { cancelImport, stageImport } from "../src/import-draft.ts";
import type { ResolvedAddress } from "../src/net-guard.ts";
import { defaultHomes } from "../src/paths.ts";
import { fixture } from "./local-git.ts";

type Listener = (eventType: string, filename: string | null) => void;

// Acts as macOS 26 was measured to: opening or closing any handle drops every queued event, a new handle returns before
// the rebuilt stream reports anything, and closing one waits until it does.
function sharedStream() {
  const listeners = new Map<string, Listener>();
  let queued: [string, string][] = [];
  let live = false;
  return {
    open(dir: string, listener: Listener) {
      queued = [];
      live = false;
      listeners.set(dir, listener);
      return { close: () => { queued = []; live = true; listeners.delete(dir); } };
    },
    wait() { live = true; },
    changed(dir: string, name: string) { if (live) queued.push([dir, name]); },
    deliver() { for (const [dir, name] of queued.splice(0)) listeners.get(dir)?.("rename", name); },
  };
}

test("bounded check: a link import on macOS loses no change the live watcher should report (all 36 cases)", { timeout: 60_000 }, async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  t.after(() => Object.defineProperty(process, "platform", platform));

  const page = fs.readFileSync(path.join(fixture, "skills", "tdd", "SKILL.md"));
  const edits: Record<string, { name: string; run: (skills: string) => void }> = {
    add: { name: "new-skill", run: (skills) => fs.mkdirSync(path.join(skills, "new-skill")) },
    edit: { name: "notes.md", run: (skills) => fs.writeFileSync(path.join(skills, "notes.md"), "edited notes\n") },
    remove: { name: "old-skill", run: (skills) => fs.rmdirSync(path.join(skills, "old-skill")) },
  };

  for (const moment of ["just before the start", "just after the start", "just before the end", "just after the end"]) {
    for (const ending of ["staged", "example.com could not be found", "import cancelled"]) {
      for (const [kind, edit] of Object.entries(edits)) {
        const label = `${kind} ${moment} of an import that ends as ${ending}`;
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-import-watch-"));
        const homes = defaultHomes(root);
        const skills = path.join(homes.claude, "skills");
        fs.mkdirSync(homes.packdeck, { recursive: true });
        fs.mkdirSync(path.join(skills, "old-skill"), { recursive: true });
        fs.writeFileSync(path.join(skills, "notes.md"), "notes\n");

        const stream = sharedStream();
        const watch = t.mock.method(fs, "watch", (dir: fs.PathLike, _options: unknown, listener: Listener) =>
          Object.assign(stream.open(String(dir), listener), { on: () => undefined }));
        const reported = new Set<string>();
        const watcher = createLiveWatcher({
          homes: () => homes,
          debounceMs: 0,
          fileWatch: { watchFile: () => () => undefined },
          watchDir: (dir, listener) => stream.open(dir, listener),
          waitForStream: () => { stream.wait(); return true; },
          onChange: (event) => { for (const file of event.paths) reported.add(file); },
        });
        const change = (now: string) => {
          if (now !== moment) return;
          edit.run(skills);
          stream.changed(skills, edit.name);
        };
        try {
          watcher.start();
          let id = "";
          let lookedUp = () => {};
          let answer = (_addresses: ResolvedAddress[]) => {};
          let refuse = (_error: Error) => {};
          const waiting = new Promise<void>((resolve) => { lookedUp = resolve; });

          change("just before the start");
          const outcome = stageImport(homes.packdeck, "https://example.com/skills/tdd/SKILL.md", (started) => { id = started; }, {
            network: {
              lookup: () => new Promise((resolve, reject) => { answer = resolve; refuse = reject; lookedUp(); }),
              transport: async () => ({ status: 200, headers: {}, body: (async function* () { yield page; })(), close() {} }),
            },
          }).then(() => "staged", (error: Error) => error.message);
          change("just after the start");
          await waiting;
          // The stream is live again long before an import ends.
          stream.wait();
          change("just before the end");
          if (ending === "staged") answer([{ address: "140.82.112.3", family: 4 }]);
          else if (ending === "import cancelled") cancelImport(homes.packdeck, id);
          else refuse(new Error("no such name"));
          assert.equal(await outcome, ending, label);
          change("just after the end");

          // Real events arrive a little later, so a watch the import closes late would still drop them.
          await delay(5);
          stream.deliver();
          await delay(5);
          assert.deepEqual([...reported], [path.join(skills, edit.name)], label);
        } finally {
          watcher.dispose();
          watch.mock.restore();
          fs.rmSync(root, { recursive: true, force: true });
        }
      }
    }
  }
});
