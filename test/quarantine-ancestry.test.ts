import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { loadQuarantine } from "../src/store.ts";

// VISION: switches must match what Packdeck found, including after a sync replaces a parent.
// Schedule the sync at completed filesystem operations so no case depends on a timer.
const linkType = process.platform === "win32" ? "junction" : "dir";
const text = (name: string, role: string) => `---\nname: ${name}\ndescription: Review ${role} reports\n---\nSummarize ${role} reports.\n`;
function skill(folder: string, name: string, role: string) {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "SKILL.md"), text(name, role));
}
const read = (folder: string) => fs.readFileSync(path.join(folder, "SKILL.md"), "utf8");

for (const bulk of [false, true]) for (const kind of ["folder", "link", "copy"]) {
  const moments = ["lookup", "hash", ...(kind === "folder" ? [] : ["record"]), "stable"];
  for (const moment of moments) {
    const outcome = moment === "stable" ? `can disable and restore the ${kind} under unchanged parents`
      : `leaves the ${kind} alone when a parent changes after ${moment}`;
    test(`${bulk ? "bulk" : "single"} switch ${outcome}`, (t) => {
      const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-route-")));
      t.after(() => fs.rmSync(base, { recursive: true, force: true }));
      const homes = defaultHomes(base);
      const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [base], registerWithCli: false });
      const root = homes.skillRoots.find((r) => r.id === "cursor")!.path;
      const group = path.join(root, "team");
      const old = path.join(base, "former-team");
      const next = path.join(base, "new-team");
      const rel = "team/ops/triage";
      const source = path.join(root, rel);
      const first = path.join(root, "release");
      const destination = path.join(homes.packdeck, "disabled", "cursor", rel);
      const target = path.join(base, "reports");
      // A verified copy alone cannot distinguish a replacement with the same bytes.
      const role = kind === "copy" && moment === "hash" ? "support" : "sales";
      if (kind === "link") {
        skill(target, "triage", "support");
        fs.mkdirSync(path.dirname(source), { recursive: true });
        fs.symlinkSync(target, source, linkType);
      } else skill(source, "triage", "support");
      if (bulk) skill(first, "release", "release");

      const rename = fs.renameSync;
      let swapped = false;
      function exchange() {
        if (swapped) return;
        swapped = true;
        rename(group, old);
        if (moment === "lookup") {
          // Keep both the skill and its immediate parent: neither a leaf check nor a realpath comparison is enough.
          fs.mkdirSync(group);
          rename(path.join(old, "ops"), path.join(group, "ops"));
        } else {
          const replacement = path.join(next, "ops", "triage");
          if (kind === "link") {
            fs.mkdirSync(path.dirname(replacement), { recursive: true });
            fs.symlinkSync(target, replacement, linkType);
          } else skill(replacement, "triage", role);
          fs.symlinkSync(next, group, linkType);
        }
      }
      const readFile = fs.readFileSync;
      t.mock.method(fs, "readFileSync", (...args: Parameters<typeof readFile>) => {
        const data = readFile(...args);
        if (moment === "hash" && args[0] === path.join(source, "SKILL.md")) exchange();
        return data;
      });
      t.mock.method(fs, "renameSync", (from: string, to: string) => {
        if (kind === "copy" && from === source && to === destination) throw Object.assign(new Error("Cross-device rename"), { code: "EXDEV" });
        rename(from, to);
        if (moment === "lookup" && path.basename(to) === "pack.json") exchange();
        if (moment === "record" && to === path.join(homes.packdeck, "disabled", "manifest.json") &&
          loadQuarantine(homes.packdeck).some((entry) => entry.relativePath === rel)) exchange();
      });
      const item = { packId: "installed:cursor", relativePath: rel, harness: "cursor" } as const;
      const toggle = (enabled: boolean) => bulk
        ? engine.toggleInstalledMany({ items: [{ ...item, relativePath: "release" }, item], enabled })
        : engine.toggleInstalledSkill({ ...item, enabled });
      if (moment === "stable") {
        toggle(false);
        assert.equal(fs.lstatSync(source, { throwIfNoEntry: false }), undefined);
        if (bulk) assert.equal(fs.existsSync(first), false);
        if (kind === "link") {
          assert.equal(read(target), text("triage", "support"));
          assert.equal(fs.existsSync(destination), false);
        } else assert.equal(read(destination), text("triage", "support"));
        toggle(true);
      } else {
        assert.throws(() => toggle(false), /triage.*changed|plain directory/);
        assert.ok(swapped);
      }
      if (bulk) assert.equal(read(first), text("release", "release"));
      const original = moment === "hash" || moment === "record" ? path.join(old, "ops", "triage") : source;
      assert.equal(read(original), text("triage", "support"));
      if (kind === "link") {
        assert.ok(fs.lstatSync(original).isSymbolicLink());
        assert.ok(fs.lstatSync(source).isSymbolicLink());
        assert.equal(read(target), text("triage", "support"));
      } else if (original !== source) assert.equal(read(source), text("triage", role));
      assert.deepEqual(loadQuarantine(homes.packdeck), []);
      assert.equal(fs.existsSync(destination), false);
    });
  }
}

// VISION: when a partial switch cannot be undone, its error names each copy still holding the change.
for (const failure of ["bulk undo", "link undo", "manifest save", "copy cleanup", "source removal"]) {
  test(`partial switch names the retained change after failed ${failure}`, (t) => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-undo-")));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const homes = defaultHomes(base);
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [base], registerWithCli: false });
    const team = path.join(homes.skillRoots.find((r) => r.id === "cursor")!.path, "team");
    const source = path.join(team, "triage");
    const target = path.join(base, "reports");
    const manifest = path.join(homes.packdeck, "disabled", "manifest.json");
    const held = path.join(homes.packdeck, "disabled", "cursor", "team", "triage");
    const moved = path.join(base, "previous");
    const bulk = failure.endsWith("undo");
    const copy = failure === "copy cleanup" || failure === "source removal";
    const linked = failure === "link undo";
    if (bulk) skill(path.join(team, "release"), "release", "release");
    if (linked) {
      skill(target, "triage", "support");
      fs.symlinkSync(target, source, linkType);
    } else skill(source, "triage", "support");
    const first = Object.assign(new Error(failure === "source removal" ? "removal denied" : "manifest write failed"), { code: "EPERM" });
    const { renameSync: rename, unlinkSync: unlink, rmSync: remove } = fs;
    function replace(parent: string) {
      rename(parent, moved);
      skill(path.join(parent, "triage"), "triage", "sales");
    }
    t.mock.method(fs, "renameSync", (from: string, to: string) => {
      if (copy && from === source) throw Object.assign(new Error("Cross-device rename"), { code: "EXDEV" });
      if (to === manifest && !bulk && failure !== "source removal") {
        replace(copy ? path.dirname(held) : team);
        throw first;
      }
      rename(from, to);
      if (to === manifest && failure === "bulk undo") replace(team);
    });
    t.mock.method(fs, "unlinkSync", (file: string) => {
      unlink(file);
      if (linked && file === source) replace(team);
    });
    t.mock.method(fs, "rmSync", (file: string, opts: fs.RmOptions) => {
      if (failure === "source removal" && file === source) {
        replace(team);
        throw first;
      }
      remove(file, opts);
    });
    const item = { packId: "installed:cursor", relativePath: "team/triage", harness: "cursor" };
    const toggle = () => bulk ? engine.toggleInstalledMany({ items: [item, { ...item, relativePath: "team/release" }], enabled: false })
      : engine.toggleInstalledSkill({ ...item, enabled: false });
    assert.throws(toggle, (error: Error) => {
      assert.ok(error.message.includes(linked ? target : held), error.message);
      if (bulk) {
        assert.match(error.message, /triage.*stays switched off/);
        assert.ok(error.cause instanceof Error && error.cause.message.includes("release"));
      } else {
        assert.equal(error.cause, first);
        assert.ok(error.message.includes(first.message));
      }
      return true;
    });
    assert.equal(read(linked ? target : failure === "copy cleanup" ? path.join(moved, "triage") : held), text("triage", "support"));
    assert.equal(read(failure === "copy cleanup" ? held : source), text("triage", "sales"));
    assert.deepEqual(loadQuarantine(homes.packdeck).map((entry) => entry.name), bulk || failure === "source removal" ? ["triage"] : []);
  });
}

// The same rule for a skill switched back on, with what a person or a sync does while Packdeck works. VISION: Packdeck
// never deletes a folder edited by hand, so only its own unfinished copy may go.
const interruptions: Record<string, { apart: boolean; copying?: (place: string) => void; saving?: (place: string) => void; place: string | null; names: string[]; tidy: boolean }> = {
  "another folder takes the skill's place during the copy": { apart: true, copying: (place) => skill(place, "triage", "sales"), place: "sales", names: ["place", "already exists"], tidy: true },
  "the copy stops part way": { apart: true, copying: () => { throw new Error("no space left"); }, place: null, names: [], tidy: true },
  "the skills folder is replaced during the copy": {
    apart: true, copying: (place) => { fs.renameSync(path.dirname(place), `${path.dirname(place)}-before`); fs.mkdirSync(path.dirname(place)); }, place: null, names: ["unfinished"], tidy: true,
  },
  "the finished copy is edited before a failed save": { apart: true, saving: (place) => skill(place, "triage", "sales"), place: "sales", names: ["place", "held"], tidy: true },
  "another folder replaces the moved one before a failed save": {
    apart: false, saving: (place) => { fs.renameSync(place, `${place}-before`); skill(place, "triage", "sales"); }, place: "sales", names: ["place"], tidy: false,
  },
};
for (const [what, { apart, copying, saving, place, names, tidy }] of Object.entries(interruptions)) {
  test(`switching a skill back on removes no folder but its own unfinished copy when ${what}`, (t) => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-back-")));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const homes = defaultHomes(base);
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [base], registerWithCli: false });
    const skills = homes.skillRoots.find((r) => r.id === "cursor")!.path;
    const source = path.join(skills, "triage"), held = path.join(homes.packdeck, "disabled", "cursor", "triage");
    const item = { packId: "installed:cursor", relativePath: "triage", harness: "cursor" } as const;
    skill(source, "triage", "support");
    skill(path.join(skills, "release"), "release", "release");
    engine.toggleInstalledMany({ items: [item, { ...item, relativePath: "release" }], enabled: false });
    const { renameSync: rename, cpSync: copy } = fs;
    let unfinished = "";
    const mocks = [
      t.mock.method(fs, "renameSync", (from: string, to: string) => {
        if (apart && from === held) throw Object.assign(new Error("Cross-device rename"), { code: "EXDEV" });
        if (saving && to === path.join(homes.packdeck, "disabled", "manifest.json")) {
          mocks[0].mock.restore();
          saving(source);
          throw new Error("no space left");
        }
        rename(from, to);
      }),
      t.mock.method(fs, "cpSync", (from: string, to: string, options: fs.CopySyncOptions) => {
        if (from !== held) return copy(from, to, options);
        unfinished = to;
        copy(from, to, { recursive: true });
        copying?.(source);
      }),
    ];
    assert.throws(() => engine.toggleInstalledSkill({ ...item, enabled: true }), (error: Error) => {
      for (const name of names) assert.ok(error.message.includes({ place: source, held, unfinished }[name] ?? name), `${name}: ${error.message}`);
      return true;
    });
    for (const { mock } of mocks) mock.restore();
    if (place) assert.equal(read(source), text("triage", place));
    assert.deepEqual(fs.readdirSync(skills).filter((name) => tidy || !name.endsWith("-before")), place ? ["triage"] : []);
    assert.equal(read(tidy ? held : `${source}-before`), text("triage", "support"));
    assert.deepEqual(loadQuarantine(homes.packdeck).map((entry) => entry.name).sort(), ["release", "triage"]);
    // Once what is in the way is gone, the switch goes through.
    if (!tidy) rename(`${source}-before`, held);
    fs.rmSync(source, { recursive: true, force: true });
    engine.toggleInstalledSkill({ ...item, enabled: true });
    assert.equal(read(source), text("triage", "support"));
  });
}
