// Intent: Restore can retry an unreadable copy across restarts without taking ownership of an unverified copy.
// README's Restore rules also cover files Packdeck created and the original bytes of empty settings files.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { grokCustodyOf } from "../src/apply.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { loadState, saveState } from "../src/store.ts";
import { scratchFolder } from "./scratch-folder.ts";

function library(t: TestContext, original: string | null) {
  const root = fs.realpathSync.native(scratchFolder(t, "packdeck-retry-"));
  const homes = defaultHomes(root);
  const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const file = path.join(homes.gemini, "config.json");
  fs.mkdirSync(homes.gemini, { recursive: true });
  if (original !== null) fs.writeFileSync(file, original);
  const engine = open();
  const pack = engine.add(fileURLToPath(new URL("fixtures/toolkit/", import.meta.url)));
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  const state = () => loadState(homes.packdeck);
  const settings = () => JSON.parse(fs.readFileSync(file, "utf8"));
  const inspect = () => grokCustodyOf(homes.packdeck, copy).custody;
  // An earlier install is a real folder with its own identity and hash. Packdeck no longer runs Antigravity.
  function install(recorded: boolean) {
    fs.cpSync(path.join(homes.packdeck, "generated/marketplace/plugins/pd-work"), copy, { recursive: true });
    const { key, custody } = grokCustodyOf(homes.packdeck, copy);
    assert.ok(custody);
    if (recorded) saveState(homes.packdeck, { ...state(), antigravityCopies: { [key]: custody } });
  }
  return { root, engine, open, file, copy, state, settings, inspect, install };
}

function denyInspection(t: TestContext, copy: string, step: "manifest" | "route") {
  const denied = () => Object.assign(new Error("permission denied"), { code: "EACCES" });
  if (step === "manifest") {
    const read = fs.readFileSync;
    return t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
      if (args[0] === path.join(copy, "plugin.json")) throw denied();
      return read(...args);
    });
  }
  const stat = fs.lstatSync;
  return t.mock.method(fs, "lstatSync", (...args: Parameters<typeof stat>) => {
    if (args[0] === copy) throw denied();
    return stat(...args);
  });
}

for (const recorded of [true, false]) for (const outcome of ["original", "replacement", "modified", "gone"]) {
  test(`Restore with and without a read failure: ${recorded ? "recorded" : "unrecorded"} Antigravity copy, then ${outcome}`, (t) => {
    for (const attempts of [0, 1, 2]) {
      const original = ['{\n  "theme": "dark"\n}\n', null, " {}\r\n"][attempts];
      const { root, engine, open, file, copy, state, settings, inspect, install } = library(t, original);
      engine.createProfile("Other");
      engine.on("Work");
      assert.deepEqual(settings().plugins, { "pd-work": { enabled: true }, "pd-other": { enabled: false } });
      install(recorded);
      const prior = state();
      const book = prior.files[file];
      const held = book.entries.filter(({ pointer }) => pointer !== "json:plugins/pd-other");
      // The audit reads unrecorded manifests too, but the ownership check only reads known installs.
      // Block the route to make that check inconclusive even without an install record.
      const block = denyInspection(t, copy, recorded ? "manifest" : "route");
      for (let i = 0; i < attempts; i++) {
        const notices = open().restore();
        assert.ok(notices.some((line) => line.includes(copy) && /could not be (read|checked)/.test(line)), notices.join("\n"));
        assert.deepEqual(settings().plugins, { "pd-work": { enabled: true } });
        assert.deepEqual(state().antigravityCopies, prior.antigravityCopies);
        assert.deepEqual(state().files[file], { ...book, entries: held });
        if (book.backup) assert.equal(fs.readFileSync(book.backup, "utf8"), original);
      }
      block.mock.restore();
      if (outcome === "replacement") {
        const aside = path.join(root, "previous");
        fs.renameSync(copy, aside);
        fs.cpSync(aside, copy, { recursive: true });
      } else if (outcome === "modified") fs.appendFileSync(path.join(copy, "plugin.json"), "\n");
      else if (outcome === "gone") fs.rmSync(copy, { recursive: true });
      const before = inspect();
      const notices = open().restore();
      if (outcome === "gone" || (recorded && outcome === "original")) {
        assert.equal(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null, original);
      } else {
        assert.ok(notices.some((line) => line.includes(copy) && line.includes("not the one Packdeck installed")), notices.join("\n"));
        assert.deepEqual(settings().plugins, { "pd-work": { enabled: true } });
      }
      assert.equal(state().files[file], undefined);
      assert.deepEqual(state().antigravityCopies, prior.antigravityCopies);
      assert.deepEqual(inspect(), before);
    }
  });
}

// Ordinary Restore still returns the entire native setting (test/packdeck.test.ts), including fields the switch removed.
test("a first Restore puts back a native plugin note even if enabled was already switched back", (t) => {
  const original = { enabled: true, note: "kept" };
  const { engine, file, settings } = library(t, JSON.stringify({ plugins: { pstack: original } }));
  const pack = engine.add(fileURLToPath(new URL("fixtures/pstack/", import.meta.url)));
  engine.addToProfile("Work", pack.id, "blast-radius");
  engine.setSingleSkillSwitch(true);
  engine.on("Work");
  const changed = settings();
  assert.deepEqual(changed.plugins.pstack, { enabled: false });
  changed.plugins.pstack.enabled = true;
  fs.writeFileSync(file, JSON.stringify(changed));
  engine.restore();
  assert.deepEqual(settings().plugins.pstack, original);
});

// docs/plugins.md: Undo leaves deferred settings and their backups for Restore, not for overwriting a later edit.
test("Restore retries a setting held by Undo and leaves a later edit alone", (t) => {
  for (const edited of [false, true]) {
    const original = '{"plugins":{"pd-work":{"enabled":false,"note":"original"}}}\n';
    const { engine, open, file, copy, state, settings, install } = library(t, original);
    const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: true }] });
    install(true);
    const block = denyInspection(t, copy, "manifest");
    engine.plugins.undo(set.id);
    const held = state().files[file];
    assert.ok(held.backup);
    open().restore();
    assert.deepEqual(state().files[file], { ...held, entries: [{ ...held.entries[0], restoreIfUnchanged: true }] });
    assert.equal(fs.readFileSync(held.backup, "utf8"), original);
    assert.deepEqual(settings().plugins["pd-work"], { enabled: true });
    block.mock.restore();
    const later = '{"plugins":{"pd-work":{"enabled":true,"note":"mine"}}}\n';
    if (edited) fs.writeFileSync(file, later);
    open().restore();
    assert.equal(fs.readFileSync(file, "utf8"), edited ? later : original);
    assert.equal(state().files[file], undefined);
  }
});
