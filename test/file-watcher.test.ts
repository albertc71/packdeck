// Bounded, symlink-safe, debounced live filesystem watcher checks.
// Intent source: PACK-414 goal and PACK-394 matrix_watcher spec.
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  createLiveWatcher,
  shouldIgnoreChange,
  type WatchHandle,
} from "../desktop/src/file-watcher.ts";
import { MAX_PENDING_PATHS, type FsChangeEvent } from "../desktop/src/requests.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { rebuildReads } from "../src/rebuild-reads.ts";

function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

// Rule: the live filesystem watcher never opens more than maxWatchers handles, never hands a link to the system's
// watch or watches one real directory twice, coalesces bursts within the debounce window into one sorted event, and leaves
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
    const reads = rebuildReads({ ...defaultHomes(base), packdeck, skillRoots });

    const open = new Set<string>();
    const violations: string[] = [];
    const listeners = new Map<string, (eventType: string, filename: string | null) => void>();
    let peakOpen = 0;
    let unwatchCalls = 0;
    const events: FsChangeEvent[] = [];

    const watcher = createLiveWatcher({
      reads: () => reads,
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
        const listed = reads.files.filter((file) => path.dirname(file) === dir);
        const name = isNoise ? `edit-${b}.json.tmp` : listed.length > 0 ? path.basename(listed[b % listed.length]!) : `skill-${b}`;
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
    if (watchedDirs.length > 0) listeners.get(watchedDirs[0]!)?.("change", "settings.json");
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

test("shouldIgnoreChange drops writes in progress and tool bookkeeping from a folder whose every item counts", () => {
  for (const name of ["SKILL.md.tmp", "notes.lock", "notes.md.swp", "notes.md~", ".DS_Store", ".git", "node_modules", ".case-Ab12Cd", ".packdeck-directory-Ab12Cd"]) {
    assert.equal(shouldIgnoreChange(name), true, name);
  }
  for (const name of ["team-kit", "new-skill", "reviewer.md"]) assert.equal(shouldIgnoreChange(name), false, name);
});

test("reconcile replaces a handle when the directory device or inode changes", () => {
  const base = "/inode-change";
  const packdeck = path.join(base, "packdeck");
  const homes = { ...defaultHomes(base), packdeck, skillRoots: [] };
  let ino = 10n;
  let opened = 0;
  let closed = 0;
  const watcher = createLiveWatcher({
    reads: () => rebuildReads(homes),
    lstat: (target) => ({
      isDirectory: () => target === packdeck,
      isFile: () => false,
      isSymbolicLink: () => false,
      dev: 1n,
      ino,
    }),
    realpath: (target) => target,
    watchDir: () => {
      opened++;
      return { close: () => { closed++; }, unref: () => undefined };
    },
    onChange: () => undefined,
  });
  watcher.start();
  assert.equal(opened, 1);
  assert.equal(closed, 0);
  watcher.refresh();
  assert.equal(opened, 1);
  ino = 20n;
  watcher.refresh();
  assert.equal(closed, 1);
  assert.equal(opened, 2);
  watcher.dispose();
  assert.equal(closed, 2);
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
    reads: () => rebuildReads(homes),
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

test("real OS fs.watch ignores packdeck.snapshot locks, detects skill additions and switches.json, and re-arms recreated folders", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-real-watch-"));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.packdeck, { recursive: true });
  fs.mkdirSync(homes.claude, { recursive: true });
  const claudeSkills = path.join(homes.claude, "skills");
  fs.mkdirSync(claudeSkills, { recursive: true });
  fs.mkdirSync(path.join(homes.packdeck, "drafts"));

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const requests = createPanelRequests(engine);
  const events: FsChangeEvent[] = [];
  const watcher = createLiveWatcher({
    reads: () => rebuildReads(homes),
    debounceMs: 80,
    onChange: (event) => events.push(event),
  });
  t.after(() => {
    watcher.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  watcher.start();
  assert.ok(watcher.activeCount() >= 2);

  // Running packdeck.snapshot (which acquires .lock-*, .write-lock, .retired-lock-*) and temp writes must fire zero events.
  requests["packdeck.snapshot"]();
  fs.writeFileSync(path.join(homes.packdeck, "switches.json.tmp"), "[]\n");
  await delay(250);
  assert.equal(events.length, 0, `expected snapshot lock activity and temp files ignored, got ${JSON.stringify(events)}`);

  // Real atomic rename of switches.json + new skill folder must trigger events.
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

  // Delete and recreate the watched skill folder, refresh handles, and confirm that edits made at once still arrive, there
  // and in a folder that stayed watched. macOS lost them only on some tries, so it repeats the step.
  for (let round = 0; round < (process.platform === "darwin" ? 20 : 1); round++) {
    fs.rmSync(claudeSkills, { recursive: true, force: true });
    fs.mkdirSync(claudeSkills, { recursive: true });
    events.length = 0;
    watcher.refresh();
    const edits = [path.join(claudeSkills, `after-recreate-${round}`), path.join(homes.packdeck, "drafts", `after-rearm-${round}`)];
    for (const edit of edits) fs.mkdirSync(edit);
    const missing = () => edits.filter((edit) => !events.some((e) => e.paths.includes(edit)));
    for (let i = 0; i < 40 && missing().length > 0; i++) await delay(50);
    assert.deepEqual(missing(), [], `round ${round}: edits missing from ${JSON.stringify(events)}`);
  }

  // A CLI change to ~/.packdeck/bindings.json must trigger a live refresh event.
  fs.writeFileSync(path.join(homes.packdeck, "bindings.json.tmp"), "[]\n");
  fs.renameSync(path.join(homes.packdeck, "bindings.json.tmp"), path.join(homes.packdeck, "bindings.json"));
  for (let i = 0; i < 40 && !events.some((e) => e.paths.some((p) => p.endsWith("bindings.json"))); i++) {
    await delay(50);
  }
  assert.ok(events.some((e) => e.paths.some((p) => p.endsWith("bindings.json"))), `expected bindings.json change in ${JSON.stringify(events)}`);

  watcher.dispose();
  assert.equal(watcher.activeCount(), 0);
});

async function watchEvent(events: EventEmitter, edit: () => void): Promise<string[]> {
  const change = once(events, "change", { signal: AbortSignal.timeout(5_000) });
  edit();
  const [event] = await change as [FsChangeEvent];
  return event.paths;
}

const posixLinkSkip = process.platform === "win32" && "needs macOS or Linux to step back through links";

test("reports edits and retargets behind links that step back through another link", { skip: posixLinkSkip }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-stepping-watch-"));
  const listed = path.join(root, "listed");
  const external = path.join(root, "external");
  const dots = path.join(external, "dots");
  const target = path.join(external, "settings.json");
  const relative = path.join(listed, "relative.json");
  const absolute = path.join(listed, "absolute.json");
  const plain = path.join(listed, "plain.json");
  const viaFolder = path.join(listed, "via-folder", "settings.json");
  const missing = path.join(listed, "missing.json");
  const notFolder = path.join(listed, "not-folder.json");
  fs.mkdirSync(listed);
  fs.mkdirSync(dots, { recursive: true });
  const alternate = path.join(root, "alternate");
  fs.mkdirSync(path.join(alternate, "dots"), { recursive: true });
  fs.writeFileSync(path.join(alternate, "settings.json"), '{"alternate":true}');
  fs.writeFileSync(path.join(external, "file"), "not a folder");
  fs.writeFileSync(target, "{}");
  fs.symlinkSync("../external/dots", path.join(listed, "dots"));
  fs.symlinkSync("dots/../settings.json", relative);
  fs.symlinkSync(`${listed}/dots/../settings.json`, absolute);
  fs.symlinkSync("../external/settings.json", plain);
  fs.symlinkSync("dots/..", path.dirname(viaFolder));
  fs.symlinkSync("../external/missing/../settings.json", missing);
  fs.symlinkSync("../external/file/../settings.json", notFolder);

  const events = new EventEmitter();
  const files = [relative, absolute, plain, missing, notFolder];
  const watcher = createLiveWatcher({
    reads: () => ({ files, scripts: [viaFolder], markers: [], folders: [], unfollowed: [], claudeJson: path.join(root, ".claude.json") }),
    onChange: (event) => events.emit("change", event),
  });
  t.after(() => {
    watcher.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  watcher.start();

  const reported = async (edit: () => void) => (await watchEvent(events, edit)).filter((file) => files.includes(file) || file === viaFolder);
  assert.deepEqual(await reported(() => fs.writeFileSync(target, '{"edited":true}')), [absolute, plain, relative, viaFolder].sort());

  assert.deepEqual(await reported(() => {
    const next = path.join(listed, "next");
    fs.symlinkSync("../alternate/dots", next);
    fs.renameSync(next, path.join(listed, "dots"));
  }), [absolute, relative, viaFolder].sort());

  assert.deepEqual(await reported(() => fs.mkdirSync(path.join(external, "missing"))), [missing]);
});

test("re-arms a stepping link when an intermediate link's missing folder appears", { skip: posixLinkSkip }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-stepping-rearm-"));
  const cfg = path.join(root, "cfg");
  const listed = path.join(root, "listed");
  const target = path.join(cfg, "settings.json");
  const direct = path.join(listed, "settings.json");
  const throughFolder = path.join(listed, "folder", "settings.json");
  fs.mkdirSync(cfg);
  fs.mkdirSync(listed);
  fs.writeFileSync(target, "{}");
  fs.symlinkSync("ready", path.join(cfg, "hop"));
  fs.symlinkSync("../cfg/hop/../settings.json", direct);
  fs.symlinkSync("../cfg/hop/..", path.dirname(throughFolder));

  const events = new EventEmitter();
  const watcher = createLiveWatcher({
    reads: () => ({ files: [direct, target], scripts: [throughFolder], markers: [], folders: [], unfollowed: [], claudeJson: path.join(root, ".claude.json") }),
    onChange: (event) => events.emit("change", event),
  });
  t.after(() => {
    watcher.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  watcher.start();

  assert.deepEqual(await watchEvent(events, () => fs.writeFileSync(target, '{"stillBroken":true}')), [target]);
  assert.deepEqual(await watchEvent(events, () => fs.mkdirSync(path.join(cfg, "ready"))), [direct, throughFolder].sort());
  // The worker re-arms after a snapshot; drain the report for the new watches before checking the next edit.
  const rearmed = await watchEvent(events, () => watcher.refresh());
  assert.ok(rearmed.includes(direct) && rearmed.includes(throughFolder));
  assert.deepEqual(await watchEvent(events, () => fs.writeFileSync(target, '{"nowReadable":true}')), [direct, throughFolder, target].sort());
});

for (const shape of ["ring", "chain"] as const) {
  test(`keeps watching ordinary edits alongside a ${shape} of stepping links`, { skip: posixLinkSkip }, async (t) => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-stepping-series-")));
    const listed = path.join(root, "listed");
    const direct = path.join(listed, "settings.json");
    const throughFolder = path.join(listed, "folder", "settings.json");
    const plain = path.join(root, "settings.json");
    const links = Array.from({ length: shape === "ring" ? 8 : 24 }, (_, i) => path.join(root, `step-${i}`));
    // Each link steps back once, so the repaired chain needs this much depth to stay inside the fixture.
    const deep = path.join(root, ...links.map(() => "down"));
    const missing = path.join(deep, "missing");
    if (shape === "chain") fs.mkdirSync(deep, { recursive: true });
    for (const [i, link] of links.entries()) {
      const next = links[(i + 1) % links.length]!;
      const text = shape === "ring" ? `${path.basename(next)}/../settings.json`
        : `${i + 1 === links.length ? path.relative(root, missing) : path.basename(next)}/..`;
      fs.symlinkSync(text, link);
    }
    fs.mkdirSync(listed);
    fs.writeFileSync(plain, "{}");
    fs.mkdirSync(path.join(root, "fixed", "dots"), { recursive: true });
    fs.symlinkSync("../step-0/../settings.json", direct);
    fs.symlinkSync("../step-0/..", path.dirname(throughFolder));

    const events = new EventEmitter();
    const inspectionLimit = 1_000;
    let inspections = 0;
    const watcher = createLiveWatcher({
      reads: () => ({ files: [direct, plain], scripts: [throughFolder], markers: [], folders: [], unfollowed: [], claudeJson: path.join(root, ".claude.json") }),
      onChange: (event) => events.emit("change", event),
      lstat: (file) => {
        const stat = fs.lstatSync(file, { bigint: true });
        if (links.includes(file) && stat.isSymbolicLink()) {
          // Cut off a failing traversal so the test can report the regression without stalling the suite.
          stat.isSymbolicLink = () => ++inspections <= inspectionLimit;
        }
        return stat;
      },
    });
    t.after(() => {
      watcher.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    });
    const code = shape === "ring" ? "ELOOP" : "ENOENT";
    assert.throws(() => fs.statSync(direct), { code });
    assert.throws(() => fs.statSync(throughFolder), { code });
    watcher.start();
    watcher.refresh();
    t.diagnostic(`${inspections} ${shape} inspections across start and re-arm`);
    assert.ok(inspections > 0 && inspections <= inspectionLimit);
    assert.deepEqual(await watchEvent(events, () => fs.writeFileSync(plain, '{"ordinary":true}')), [plain]);
    const aliases = [direct, throughFolder].sort();
    if (shape === "ring") {
      assert.deepEqual(await watchEvent(events, () => {
        const replacement = path.join(root, "replacement");
        fs.symlinkSync("fixed/dots", replacement);
        fs.renameSync(replacement, links[0]!);
      }), aliases);
    } else {
      assert.deepEqual(await watchEvent(events, () => fs.mkdirSync(missing)), aliases);
      const rearmed = await watchEvent(events, () => watcher.refresh());
      assert.ok(aliases.every((alias) => rearmed.includes(alias)));
      assert.deepEqual(await watchEvent(events, () => fs.writeFileSync(plain, '{"readable":true}')), [plain, ...aliases].sort());
    }
  });
}

// Intent source: an item added before a refresh first watches its folder must show without Refresh, and each report makes
// the panel read its list and refresh again, so a folder that cannot stay watched must not keep it reloading.
test("a folder whose watch fails after every opening is reported once, and again only when it was replaced", async () => {
  const base = "/failing-watch";
  const homes = { ...defaultHomes(base), skillRoots: [{ id: "share", path: path.join(base, "share"), custom: true }] };
  const share = homes.skillRoots[0]!.path;
  let ino: bigint | null = null;
  let fail = () => {};
  let opened = 0;
  const reported: string[] = [];
  const watcher = createLiveWatcher({
    reads: () => rebuildReads(homes),
    debounceMs: 0,
    lstat: (target) => ({ isDirectory: () => target === share && ino !== null, isFile: () => false, isSymbolicLink: () => false, dev: 1n, ino: ino ?? 0n }),
    realpath: (target) => target,
    fileWatch: { watchFile: () => () => undefined },
    watchDir: (_dir, _listener, onError) => {
      opened++;
      fail = () => onError(Object.assign(new Error("not supported"), { code: "ENOTSUP" }));
      return { close: () => undefined };
    },
    onChange: (event) => reported.push(...event.paths),
  });
  const reload = async () => {
    watcher.refresh();
    fail();
    await delay(10);
  };
  watcher.start();
  ino = 10n;
  for (let round = 0; round < 4; round++) await reload();
  assert.equal(opened, 4, "every refresh tries the folder again");
  assert.deepEqual(reported, [share]);
  ino = 20n;
  await reload();
  assert.deepEqual(reported, [share, share]);
  watcher.dispose();
});

// Rule: a change in a watched folder is reported whenever it falls around a re-arm, a folder that a re-arm starts watching
// is reported, and nothing that stayed as it was when watching began is reported. On macOS a folder that a re-arm stops
// watching is reported too.
// Intent source: on macOS, changes made around a re-arm were lost under load, and folders older than the watch were
// reported as new. On Linux and Windows, an item added before a refresh first watched its folder was lost.
// On Linux and Windows a handle reports from the moment it opens, keeps its events while others open and close, and says
// nothing of what came before it. For macOS the stand-in acts as macOS 26 was measured to: opening or closing any handle
// drops every queued event, changes are lost until the wait returns, and a new stream repeats what happened shortly
// before it. Merging follows Apple's kFSEventStreamEventFlagMustScanSubDirs: one event that names only a folder stands
// for any change below it.
test("bounded check: no change around a re-arm is lost and nothing older is reported, with handles that open at once or late (all 96 cases)", async (t) => {
  type Edit = (dir: string) => void;
  const edits: Record<string, { name: string; run: Edit }> = {
    add: { name: "new-skill", run: (dir) => fs.mkdirSync(path.join(dir, "new-skill")) },
    edit: { name: "notes.md", run: (dir) => fs.writeFileSync(path.join(dir, "notes.md"), "edited notes\n") },
    remove: { name: "notes.md", run: (dir) => fs.rmSync(path.join(dir, "notes.md")) },
    // Both folders exist at once, so the file system cannot give the new one the old one's inode.
    replace: { name: "old-skill", run: (dir) => {
      const next = fs.mkdtempSync(path.join(dir, "..", "next-"));
      fs.rmSync(path.join(dir, "old-skill"), { recursive: true });
      fs.renameSync(next, path.join(dir, "old-skill"));
    } },
  };
  const fill = (dir: string) => {
    fs.mkdirSync(path.join(dir, "old-skill"), { recursive: true });
    fs.writeFileSync(path.join(dir, "notes.md"), "notes\n");
  };

  const moments = [
    ...["queued before", "while opening", "right after"].map((moment) => ({ moment, late: false })),
    ...["queued before", "while opening", "while waiting", "right after", "merged right after"].map((moment) => ({ moment, late: true })),
  ];
  let cases = 0;
  for (const { moment, late } of moments) {
    for (const [kind, edit] of Object.entries(edits)) {
      for (const where of ["replaced", "first watched", "kept"]) {
        cases++;
        const label = `${kind} ${moment} the re-arm in the ${where} folder, handles opening ${late ? "late" : "at once"}`;
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-late-watch-"));
        t.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const [replaced, added, removed] = ["\u00e9quipe-skills", "added-skills", "removed-skills"].map((name) => path.join(root, name));
        const homes = {
          ...defaultHomes(root),
          skillRoots: [replaced, added, removed].map((dir) => ({ id: `custom-${path.basename(dir)}`, path: dir, custom: true })),
        };
        const kept = path.join(homes.codex, "agents");
        const target = where === "replaced" ? replaced : where === "first watched" ? added : kept;
        // For the folder that stays watched, the merged event names its parent, which is watched too.
        const mergedInto = where === "kept" ? homes.codex : target;
        // Events spell a name as the disk does, which can differ from settings in letter case and accent encoding.
        const mergedName = path.basename(mergedInto).normalize("NFD").toUpperCase();
        for (const dir of [kept, replaced, removed]) fill(dir);

        const handles = new Map<string, (eventType: string, filename: string | null) => void>();
        let live = false;
        let queued: [string, string][] = [];
        let rearming = false;
        let changed = false;
        const rebuild = () => { if (late) { live = false; queued = []; } };
        const change = () => {
          if (changed) return;
          changed = true;
          edit.run(target);
          // The handle of a folder that was moved away stays with the old one until the re-arm.
          const watched = handles.has(target) && (where === "kept" || handles.get(target) !== before.get(target));
          if (late ? live : watched) queued.push(moment === "merged right after" ? [mergedInto, mergedName] : [target, edit.name]);
        };
        const repeatOlder = () => {
          if (!late) return;
          for (const [dir, listener] of handles) {
            for (const name of [...fs.readdirSync(dir), path.basename(dir)]) listener("rename", name);
          }
        };

        const before = new Map<string, unknown>();
        const reported = new Set<string>();
        const watcher = createLiveWatcher({
          reads: () => rebuildReads(homes),
          debounceMs: 0,
          fileWatch: { watchFile: () => () => undefined },
          watchDir: (dir, listener) => {
            rebuild();
            if (rearming && moment === "while opening" && (dir === target || where === "kept")) change();
            handles.set(dir, listener);
            return { close: () => { rebuild(); handles.delete(dir); } };
          },
          waitForStream: late ? () => {
            if (rearming && moment === "while waiting") change();
            live = true;
            return true;
          } : undefined,
          onChange: (event) => { for (const file of event.paths) reported.add(file); },
        });

        watcher.start();
        for (const [dir, listener] of handles) before.set(dir, listener);
        repeatOlder();
        await delay(10);
        assert.deepEqual([...reported], [], `${label}: nothing changed since watching began`);

        fs.renameSync(replaced, path.join(root, "retired"));
        if (late) fs.renameSync(removed, path.join(root, "retired-too"));
        for (const dir of [replaced, added]) fill(dir);
        if (moment === "queued before") change();
        rearming = true;
        watcher.refresh();
        if (moment.endsWith("right after")) change();
        for (const [dir, name] of queued.splice(0)) handles.get(dir)?.("rename", name);
        await delay(10);
        // A folder replaced or first watched by the re-arm is reported as a whole, with what was already in it.
        const whole = where !== "kept" && (moment === "queued before" || (!late && moment === "while opening"));
        assert.deepEqual([...reported].sort(), [added, replaced, ...(late ? [removed] : []), ...(whole ? [] : [path.join(target, edit.name)])].sort(), label);

        // Repeats come last: they name the changed entry and its folder too, which would hide a change lost above.
        reported.clear();
        repeatOlder();
        await delay(10);
        assert.deepEqual([...reported], [], `${label}: repeats report nothing again`);
        watcher.dispose();
      }
    }
  }
  assert.equal(cases, 96);
});
