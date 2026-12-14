import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { loadProfiles } from "../src/store.ts";

const matt = fileURLToPath(new URL("fixtures/matt/", import.meta.url));

// Intent: a finished pack add or profile switch must not look like a failure because lock cleanup failed.
for (const action of ["add", "on", "off"] as const) for (const refused of [false, true]) for (const cleanup of ["normal", "rename", "remove"]) {
  test(`${action} keeps its ${refused ? "refusal" : "success"} with ${cleanup} lock cleanup`, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-release-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const homes = defaultHomes(root);
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
    if (action !== "add") {
      const pack = engine.add(matt);
      engine.createProfile("Review");
      engine.addToProfile("Review", pack.id, "tdd");
      if (action === "off") engine.on("Review");
    }

    const rename = fs.renameSync;
    const remove = fs.rmSync;
    const lock = path.join(homes.packdeck, ".write-lock");
    if (cleanup === "rename") t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (from === lock) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
      rename(from, to);
    });
    if (cleanup === "remove") t.mock.method(fs, "rmSync", (file: fs.PathLike, options?: fs.RmOptions) => {
      if (String(file).startsWith(path.join(homes.packdeck, ".retired-lock-"))) throw Object.assign(new Error("directory busy"), { code: "EBUSY" });
      remove(file, options);
    });
    if (action === "add") {
      if (refused) assert.throws(() => engine.add(path.join(root, "missing")), /not a GitHub pack or a folder/);
      else assert.equal(engine.add(matt).id, "matt");
      assert.deepEqual(engine.list().packs.map((pack) => pack.id), refused ? [] : ["matt"]);
    } else {
      if (refused) assert.throws(() => engine[action]("Missing"), /no profile Missing/);
      else assert.ok(Array.isArray(engine[action]("Review").effects));
      assert.equal(loadProfiles(homes.packdeck)[0].on, refused ? action === "off" : action === "on");
    }
    t.mock.restoreAll();
    assert.equal(fs.existsSync(lock), cleanup === "rename");
    const retired = () => fs.readdirSync(homes.packdeck).some((name) => name.startsWith(".retired-lock-"));
    assert.equal(retired(), cleanup === "remove");
    const notes = engine.recoveryNotices();
    if (cleanup !== "normal" && !refused) assert.match(notes.join("\n"), /could not finish releasing its write lock/);
    else assert.deepEqual(notes, []);
    engine.createProfile("Next");
    assert.deepEqual(engine.recoveryNotices(), []);
    assert.ok(!fs.existsSync(lock) && !retired());
  });
}
