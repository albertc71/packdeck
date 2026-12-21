// Bounded, symlink-safe, debounced live filesystem watcher checks.
// Intent source: PACK-414 goal and PACK-394 matrix_watcher spec.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  createLiveWatcher,
  MAX_PENDING_PATHS,
  shouldIgnoreChange,
  type FsChangeEvent,
  type WatchHandle,
} from "../desktop/src/file-watcher.ts";
import { defaultHomes } from "../src/paths.ts";

function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

// Rule: the live filesystem watcher never opens more than maxWatchers handles, never watches a symlinked directory
// or watches one real directory twice, coalesces bursts within the debounce window into one sorted event, and leaves
// zero open handles or pending timers after disposal.
test("property test: watcher respects handle cap, deduplicates realpaths, skips symlinks, coalesces bursts, and disposes cleanly (60 seeded cases)", async () => {
  const next = rng(0x5a11c3);
  for (let i = 0; i < 60; i++) {
    const cap = 1 + Math.floor(next() * 12);
    const rootCount = Math.floor(next() * 30);
    const base = `/virtual/case-${i}`;
    const packdeck = path.join(base, "packdeck");
    const realMap = new Map<string, string>();
    const symlinkSet = new Set<string>();
    const skillRoots = Array.from({ length: rootCount }, (_, idx) => {
      const dir = path.join(base, `root-${idx}`);
      const isSym = next() < 0.25;
      const aliasesPrev = !isSym && idx > 0 && next() < 0.25;
      if (isSym) symlinkSet.add(dir);
      realMap.set(dir, aliasesPrev ? realMap.get(path.join(base, `root-${Math.floor(next() * idx)}`))! : dir);
      return { id: `custom-${idx}`, path: dir, custom: true };
    });
    const homes = { ...defaultHomes(base), packdeck, skillRoots };

    const open = new Set<string>();
    const violations: string[] = [];
    const listeners = new Map<string, (eventType: string, filename: string | null) => void>();
    let peakOpen = 0;
    let unwatchCalls = 0;
    const events: FsChangeEvent[] = [];

    const watcher = createLiveWatcher({
      homes: () => homes,
      maxWatchers: cap,
      debounceMs: 15,
      lstat: (target) => ({
        isDirectory: () => !target.endsWith(".claude.json"),
        isFile: () => target.endsWith(".claude.json"),
        isSymbolicLink: () => symlinkSet.has(target),
      }),
      realpath: (target) => realMap.get(target) ?? target,
      fileWatch: {
        watchFile: () => () => { unwatchCalls++; },
      },
      watchDir: (dir, listener): WatchHandle => {
        if (symlinkSet.has(dir)) violations.push(`watcher watched symlink ${dir}`);
        const real = realMap.get(dir) ?? dir;
        if (open.has(real)) violations.push(`watcher double-watched realpath ${real}`);
        open.add(real);
        listeners.set(dir, listener);
        peakOpen = Math.max(peakOpen, open.size);
        return {
          close: () => {
            open.delete(real);
            listeners.delete(dir);
          },
          unref: () => undefined,
        };
      },
      onChange: (event) => events.push(event),
    });

    watcher.start();
    assert.deepEqual(violations, []);
    assert.ok(peakOpen <= cap, `peakOpen ${peakOpen} exceeded cap ${cap}`);
    assert.equal(watcher.activeCount(), open.size);

    const watchedDirs = [...listeners.keys()];
    if (watchedDirs.length > 0) {
      const burst = 1 + Math.floor(next() * 25);
      let expectedReal = 0;
      for (let b = 0; b < burst; b++) {
        const dir = watchedDirs[Math.floor(next() * watchedDirs.length)]!;
        const isNoise = b % 3 === 0;
        if (!isNoise) expectedReal++;
        const name = isNoise ? `edit-${b}.json.tmp` : `skill-${b}.json`;
        listeners.get(dir)?.("change", name);
      }
      await delay(40);
      assert.equal(events.length, expectedReal > 0 ? 1 : 0, `expected ${expectedReal > 0 ? 1 : 0} coalesced event, got ${events.length}`);
      if (events.length > 0) {
        assert.ok(events[0]!.paths.length <= MAX_PENDING_PATHS);
        assert.deepEqual(events[0]!.paths, [...events[0]!.paths].sort());
        assert.ok(events[0]!.paths.every((p) => !p.endsWith(".tmp")));
      }
    }

    // Schedule a late event, then dispose immediately: it must never fire.
    const countBeforeDispose = events.length;
    if (watchedDirs.length > 0) listeners.get(watchedDirs[0]!)?.("change", "after-dispose.json");
    watcher.dispose();
    assert.equal(watcher.activeCount(), 0);
    assert.equal(open.size, 0);
    assert.equal(unwatchCalls, 1);
    if (watchedDirs.length > 0) {
      // Simulate late OS callback after handle close.
      assert.doesNotThrow(() => watcher.refresh());
    }
    await delay(40);
    assert.equal(events.length, countBeforeDispose, "no event may fire after dispose()");
  }
});

test("shouldIgnoreChange filters internal noise and temp/lock files while keeping real state and skill edits", () => {
  const homes = { packdeck: "/home/u/.packdeck" };
  assert.equal(shouldIgnoreChange(homes.packdeck, "switches.json.tmp", homes, "packdeck"), true);
  assert.equal(shouldIgnoreChange(homes.packdeck, "profiles.json.lock", homes, "packdeck"), true);
  assert.equal(shouldIgnoreChange(homes.packdeck, "threads/abc.json", homes, "packdeck"), true);
  assert.equal(shouldIgnoreChange(homes.packdeck, "conversations/c1.json", homes, "packdeck"), true);
  assert.equal(shouldIgnoreChange(homes.packdeck, "command-records/job-1/group", homes, "packdeck"), true);
  assert.equal(shouldIgnoreChange(homes.packdeck, "switches.json", homes, "packdeck"), false);
  assert.equal(shouldIgnoreChange(homes.packdeck, "profiles.json", homes, "packdeck"), false);
  assert.equal(shouldIgnoreChange("/home/u/.claude", "logs/debug.log", homes, "harness"), true);
  assert.equal(shouldIgnoreChange("/home/u/.claude", "settings.json", homes, "harness"), false);
  assert.equal(shouldIgnoreChange("/home/u/.claude/skills", ".git/HEAD", homes, "skills"), true);
  assert.equal(shouldIgnoreChange("/home/u/.claude/skills", "new-skill", homes, "skills"), false);
  assert.equal(shouldIgnoreChange("/home/u/.claude/skills", null, homes, "skills"), false);
});

test("EMFILE/ENOSPC errors pause new watches cleanly and emit one warning without crashing", () => {
  const base = "/emfile-test";
  const homes = {
    ...defaultHomes(base),
    skillRoots: [
      { id: "r1", path: path.join(base, "r1"), custom: true },
      { id: "r2", path: path.join(base, "r2"), custom: true },
    ],
  };
  const warnings: string[] = [];
  let attempts = 0;
  const watcher = createLiveWatcher({
    homes: () => homes,
    lstat: (target) => ({
      isDirectory: () => target === homes.packdeck || target === path.join(base, "r1") || target === path.join(base, "r2"),
      isFile: () => false,
      isSymbolicLink: () => false,
    }),
    realpath: (target) => target,
    watchDir: () => {
      attempts++;
      const err = Object.assign(new Error("limit reached"), { code: "ENOSPC" });
      throw err;
    },
    onChange: () => undefined,
    onWarning: (msg) => warnings.push(msg),
  });
  watcher.start();
  watcher.refresh();
  assert.equal(attempts, 1, "fatal limit pauses subsequent watch attempts");
  assert.equal(watcher.isLimited(), true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /ENOSPC/);
  watcher.dispose();
});

test("real OS fs.watch detects skill folder addition and switches.json atomic replace while ignoring temp/threads writes", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-real-watch-"));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.packdeck, { recursive: true });
  fs.mkdirSync(path.join(homes.packdeck, "threads"), { recursive: true });
  const claudeSkills = path.join(homes.claude, "skills");
  fs.mkdirSync(claudeSkills, { recursive: true });

  const events: FsChangeEvent[] = [];
  const watcher = createLiveWatcher({
    homes: () => homes,
    debounceMs: 80,
    onChange: (event) => events.push(event),
  });
  t.after(() => {
    watcher.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  watcher.start();
  assert.ok(watcher.activeCount() >= 2);

  // Noise writes must not trigger a change event.
  fs.writeFileSync(path.join(homes.packdeck, "threads", "t1.json"), "{}\n");
  fs.writeFileSync(path.join(homes.packdeck, "switches.json.tmp"), "[]\n");
  await delay(180);
  assert.equal(events.length, 0, `expected noise ignored, got ${JSON.stringify(events)}`);

  // Real atomic rename of switches.json + new skill folder must trigger coalesced event(s).
  fs.renameSync(path.join(homes.packdeck, "switches.json.tmp"), path.join(homes.packdeck, "switches.json"));
  fs.mkdirSync(path.join(claudeSkills, "live-skill"), { recursive: true });

  for (let i = 0; i < 40 && !events.some((e) => e.paths.some((p) => p.endsWith("switches.json"))); i++) {
    await delay(50);
  }
  assert.ok(events.some((e) => e.paths.some((p) => p.endsWith("switches.json"))), `expected switches.json change in ${JSON.stringify(events)}`);
  for (let i = 0; i < 40 && !events.some((e) => e.paths.some((p) => p.endsWith("live-skill"))); i++) {
    await delay(50);
  }
  assert.ok(events.some((e) => e.paths.some((p) => p.endsWith("live-skill"))), `expected live-skill change in ${JSON.stringify(events)}`);

  watcher.dispose();
  assert.equal(watcher.activeCount(), 0);
});
