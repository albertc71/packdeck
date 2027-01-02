import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { restoreQuarantinedSkill, switchRoutes, undoMergedRestore } from "../src/quarantine.ts";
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

// A move between disks is a copy and a removal. What a person or a sync puts in the folder after the copy may be in no
// other place, so the folder may go only while it is still the one that was copied.
const arrivals: Record<string, (folder: string) => void> = {
  "is edited": (folder) => fs.writeFileSync(path.join(folder, "notes.md"), "Ask support first.\n"),
  "is replaced by one that reads the same": (folder) => { fs.renameSync(folder, `${folder}-before`); fs.cpSync(`${folder}-before`, folder, { recursive: true }); },
  "is reached through a link": (folder) => {
    const parent = path.dirname(folder);
    fs.renameSync(parent, `${parent}-before`);
    fs.symlinkSync(`${parent}-before`, parent, linkType);
  },
};
const moves: Record<string, { enabled: boolean; around?: boolean; undone?: boolean }> = {
  "off": { enabled: false }, "back on": { enabled: true }, "back on around a skill that is on": { enabled: true, around: true },
  "off again after going back on around a skill that is on": { enabled: false, around: true, undone: true },
};
for (const [what, arrive] of Object.entries(arrivals)) for (const [way, { enabled, around, undone }] of Object.entries(moves)) {
  test(`a skill switched ${way} between disks keeps and names the folder that ${what} once copied`, (t) => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-copied-")));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const homes = defaultHomes(base);
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [base], registerWithCli: false });
    const own = path.join(homes.skillRoots.find((r) => r.id === "cursor")!.path, "triage"), disabled = path.join(homes.packdeck, "disabled");
    const turn = (relativePath: string, enabled: boolean) => engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath, harness: "cursor", enabled });
    let move = () => void turn("triage", enabled);
    skill(own, "triage", "support");
    // Off all along, so that the record is a file that is saved whichever way the other skill goes.
    skill(path.join(path.dirname(own), "release"), "release", "release");
    turn("release", false);
    if (around) {
      skill(path.join(own, "notes"), "notes", "release");
      turn("triage/notes", false);
    }
    if (enabled || undone) turn("triage", false);
    if (around) turn("triage/notes", true);
    const entry = loadQuarantine(homes.packdeck).find(({ name }) => name === "triage")!;
    if (undone) {
      const undo = restoreQuarantinedSkill(homes.packdeck, entry, [base])!, routes = switchRoutes(own);
      move = () => undoMergedRestore(homes.packdeck, entry, undo, routes);
    }
    const held = entry?.quarantinePath ?? path.join(disabled, "cursor", "triage");
    const [from, to] = enabled ? [held, own] : [own, held];
    const { renameSync: rename, cpSync: copy } = fs;
    const mocks = [
      t.mock.method(fs, "renameSync", (source: string, target: string) => {
        if (source === from && target === to) throw Object.assign(new Error("Cross-device rename"), { code: "EXDEV" });
        rename(source, target);
        if (!undone && target === path.join(disabled, "manifest.json")) arrives();
      }),
      t.mock.method(fs, "cpSync", (source: string, target: string, options: fs.CopySyncOptions) => {
        copy(source, target, options);
        // An undo saves its record last, so there the folder can only change during the copy.
        if (undone && source === from) arrives();
      }),
    ];
    const arrives = () => {
      for (const { mock } of mocks) mock.restore();
      arrive(from);
    };
    assert.throws(move, /triage.* changed /);
    // Off: the copy goes again. On: the skill is back, so only Packdeck's own folder is left over.
    assert.equal(read(from), text("triage", "support"));
    assert.equal(fs.existsSync(path.join(from, "notes.md")), what === "is edited");
    assert.equal(fs.existsSync(to), enabled);
    if (enabled) assert.equal(read(own), text("triage", "support"));
    if (around) assert.equal(read(path.join(own, "notes")), text("notes", "release"));
    assert.deepEqual(fs.readdirSync(path.dirname(own)).filter((name) => name.startsWith(".")), []);
    assert.deepEqual(loadQuarantine(homes.packdeck).map(({ name }) => name), ["release"]);
  });
}

// Node refuses to read a file of more than 2 GiB at once, which a skill's own Git history can hold.
test("a skill with a Git pack too large to read at once goes off and back on between disks", (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-large-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const homes = defaultHomes(base), disabled = path.join(homes.packdeck, "disabled") + path.sep;
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [base], registerWithCli: false });
  const own = path.join(homes.skillRoots.find((r) => r.id === "cursor")!.path, "triage"), pack = path.join(own, ".git", "objects", "pack", "pack-1.pack");
  const bytes = Buffer.alloc(3 << 20, "delta");
  skill(own, "triage", "support");
  fs.mkdirSync(path.dirname(pack), { recursive: true });
  fs.writeFileSync(pack, bytes);
  const { renameSync: rename, readFileSync: whole, readSync: piece } = fs;
  let largest = 0;
  const mocks = [
    t.mock.method(fs, "renameSync", (from: string, to: string) => {
      if (from.startsWith(disabled) !== to.startsWith(disabled) && fs.lstatSync(from).isDirectory()) throw Object.assign(new Error("Cross-device rename"), { code: "EXDEV" });
      rename(from, to);
    }),
    t.mock.method(fs, "readFileSync", ((...args: Parameters<typeof whole>) => {
      if (String(args[0]).endsWith(".pack")) throw Object.assign(new RangeError("File size is greater than 2 GiB"), { code: "ERR_FS_FILE_TOO_LARGE" });
      return whole(...args);
    }) as never),
    t.mock.method(fs, "readSync", ((...args: [number, Buffer, number, number, number | null]) => {
      largest = Math.max(largest, args[1].byteLength);
      return piece(...args);
    }) as never),
  ];
  for (const enabled of [false, true]) {
    engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "triage", harness: "cursor", enabled });
    assert.equal(fs.existsSync(pack), enabled);
  }
  for (const { mock } of mocks) mock.restore();
  assert.ok(largest > 0 && largest < bytes.length, `read ${largest} bytes at once`);
  assert.ok(fs.readFileSync(pack).equals(bytes));
});

// A person can give these folders access rules and dates that a folder made again would not have.
for (const refused of ["its record cannot be saved", "what follows its record fails"]) test(`a switch back on around a skill that is on leaves that skill in the very same folders when ${refused}`, (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-around-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const homes = defaultHomes(base);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [base], registerWithCli: false });
  const own = path.join(homes.skillRoots.find((r) => r.id === "cursor")!.path, "triage"), group = path.join(own, "ops");
  const turn = (relativePath: string, enabled: boolean) => engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath, harness: "cursor", enabled });
  skill(own, "triage", "support");
  skill(path.join(group, "notes"), "notes", "release");
  skill(path.join(path.dirname(own), "release"), "release", "release");
  for (const [place, enabled] of [["release", false], ["triage/ops/notes", false], ["triage", false], ["triage/ops/notes", true]] as const) turn(place, enabled);
  for (const folder of [own, group]) fs.chmodSync(folder, 0o700);
  // Git keeps no empty folder, so the one around the inner skill can be missing from the skill that is off.
  fs.rmdirSync(path.join(loadQuarantine(homes.packdeck).find(({ name }) => name === "triage")!.quarantinePath, "ops"));
  const same = () => [own, group].map((folder) => fs.lstatSync(folder, { bigint: true })).map(({ dev, ino, birthtimeNs, mode }) => [dev, ino, birthtimeNs, mode]);
  const before = same(), rename = fs.renameSync;
  let saved = false;
  const mock = t.mock.method(fs, "renameSync", (from: string, to: string) => {
    const record = to === path.join(homes.packdeck, "disabled", "manifest.json");
    if (refused === "its record cannot be saved" ? record : saved) {
      mock.mock.restore();
      throw new Error("no space left");
    }
    rename(from, to);
    saved ||= record;
  });
  assert.throws(() => turn("triage", true), /no space left/);
  assert.deepEqual(same(), before);
  assert.deepEqual(fs.readdirSync(own), ["ops"]);
  assert.equal(read(path.join(group, "notes")), text("notes", "release"));
  assert.deepEqual(loadQuarantine(homes.packdeck).map(({ name }) => name).sort(), ["release", "triage"]);
});

// Until the switch is over, Packdeck keeps the folders that the inner skill was in beside the skill around it. Somebody
// can put others in their place meanwhile, which must stay as they are, as must what a link there leads to.
const other = (folder: string) => { fs.renameSync(folder, `${folder}-before`); fs.cpSync(`${folder}-before`, folder, { recursive: true }); };
const linked = (folder: string, to: string) => { fs.renameSync(folder, `${folder}-before`); fs.symlinkSync(to, folder, linkType); };
const fresh = "the kept folder holds a new one";
const swaps: Record<string, (shell: string, own: string, elsewhere: string) => string> = {
  "the kept folder is another one": (shell) => { other(shell); return shell; },
  "the kept folder is a link": (shell, _, elsewhere) => { linked(shell, elsewhere); return shell; },
  "the kept folder holds another one": (shell) => { other(path.join(shell, "ops")); return path.join(shell, "ops"); },
  "the kept folder holds a link": (shell, _, elsewhere) => { linked(path.join(shell, "ops"), path.join(elsewhere, "ops")); return path.join(shell, "ops"); },
  [fresh]: (shell) => { fs.mkdirSync(path.join(shell, "ops", "drafts")); return shell; },
};
// The same in the folders that the switch has put in place.
const around: typeof swaps = {
  "the skill around it holds a link": (_, own, elsewhere) => { linked(path.join(own, "ops"), path.join(elsewhere, "ops")); return path.join(own, "ops"); },
  "the skill around it is another one": (_, own) => {
    fs.renameSync(own, `${own}-before`);
    skill(own, "triage", "support");
    fs.renameSync(path.join(`${own}-before`, "ops"), path.join(own, "ops"));
    return own;
  },
  "the skill inside is another one": (_, own) => { other(path.join(own, "ops", "notes")); return path.join(own, "ops", "notes"); },
  "the skill inside is a link": (_, own, elsewhere) => { linked(path.join(own, "ops", "notes"), path.join(elsewhere, "ops", "notes")); return path.join(own, "ops", "notes"); },
};
for (const [what, swap] of Object.entries({ ...swaps, ...around })) for (const moment of ["its record cannot be saved", "what follows its record fails", "it goes back off", "it went through"]) {
  // By the last two only the kept folder is still to be used, and a new one in it can go back with it.
  if (what in around && moment.startsWith("it ") || what === fresh && moment !== "it went through") continue;
  test(`a switch back on around a skill that is on leaves alone and names what somebody put there: ${what} when ${moment}`, (t) => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-swapped-")));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const homes = defaultHomes(base);
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [base], registerWithCli: false });
    const own = path.join(homes.skillRoots.find((r) => r.id === "cursor")!.path, "triage"), elsewhere = path.join(base, "elsewhere");
    const turn = (relativePath: string, enabled: boolean) => engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath, harness: "cursor", enabled });
    skill(own, "triage", "support");
    skill(path.join(own, "ops", "notes"), "notes", "release");
    skill(path.join(path.dirname(own), "release"), "release", "release");
    skill(path.join(elsewhere, "ops", "notes"), "notes", "sales");
    fs.mkdirSync(path.join(elsewhere, "drafts"));
    for (const [place, enabled] of [["release", false], ["triage/ops/notes", false], ["triage", false], ["triage/ops/notes", true]] as const) turn(place, enabled);
    // Every folder and file beside the skills and in the folder a link leads to, each with what makes it the same one.
    const all = () => [path.dirname(own), elsewhere].flatMap((root) => (fs.readdirSync(root, { recursive: true }) as string[]).map((name) => path.join(root, name)))
      .map((file) => `${file} ${fs.lstatSync(file, { bigint: true }).ino}`).sort();
    const rename = fs.renameSync, held = loadQuarantine(homes.packdeck).find(({ name }) => name === "triage")!.quarantinePath;
    let saved = false, failed = false, swapped = "", left: string[] = [];
    const arrive = () => {
      mock.mock.restore();
      const shell = fs.readdirSync(path.dirname(own)).find((name) => name.startsWith(".packdeck-merge-"))!;
      swapped = swap(path.join(path.dirname(own), shell), own, elsewhere);
      left = all();
    };
    const mock = t.mock.method(fs, "renameSync", (from: string, to: string) => {
      const record = to === path.join(homes.packdeck, "disabled", "manifest.json");
      if (!failed && moment !== "it went through" && (moment === "its record cannot be saved" ? record : saved)) {
        failed = true;
        if (moment !== "it goes back off") arrive();
        throw new Error("no space left");
      }
      rename(from, to);
      saved ||= record;
      if (moment === "it went through" ? saved : to === held) arrive();
    });
    assert.throws(() => turn("triage", true), (error: Error) => {
      // Once the record is saved, an undo first looks at the folder around it.
      const said = what === fresh ? `removal of ${swapped} did not finish` : swapped === own && saved ? "Cannot switch triage: its folder or a parent changed" : `${swapped} is no longer the same folder, so Packdeck left it alone`;
      assert.ok(error.message.includes(said), error.message);
      assert.match(error.message, moment === "it went through" ? /triage is switched on at/ : moment === "it goes back off" ? /no space left.*could not switch notes back/ : /no space left.*could not switch triage( and notes)? back/);
      return true;
    });
    // With nothing wrong in it, the kept folder can go.
    const stays = (file: string) => !(what in around) || !file.includes(".packdeck-merge-");
    assert.deepEqual(all().filter(stays), left.filter(stays));
    const off = moment === "it goes back off";
    assert.equal(read(off ? held : own), text("triage", "support"));
    assert.equal(loadQuarantine(homes.packdeck).some(({ name }) => name === "triage"), off || moment === "its record cannot be saved");
  });
}

for (const kind of ["another one", "a link"]) test(`a switch back on is refused when the skill inside is ${kind} by the time it would move, and leaves that where it was`, (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-swapped-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const homes = defaultHomes(base);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [base], registerWithCli: false });
  const own = path.join(homes.skillRoots.find((r) => r.id === "cursor")!.path, "triage"), elsewhere = path.join(base, "elsewhere"), notes = path.join("ops", "notes");
  const turn = (relativePath: string, enabled: boolean) => engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath, harness: "cursor", enabled });
  skill(own, "triage", "support");
  skill(path.join(own, notes), "notes", "release");
  skill(elsewhere, "notes", "sales");
  for (const [place, enabled] of [["triage/ops/notes", false], ["triage", false], ["triage/ops/notes", true]] as const) turn(place, enabled);
  const rename = fs.renameSync;
  let put = 0n;
  const mock = t.mock.method(fs, "renameSync", (from: string, to: string) => {
    rename(from, to);
    if (to !== own) return;
    mock.mock.restore();
    const inner = path.join(path.dirname(own), fs.readdirSync(path.dirname(own)).find((name) => name.startsWith(".packdeck-merge-"))!, notes);
    if (kind === "a link") linked(inner, elsewhere);
    else other(inner);
    put = fs.lstatSync(inner, { bigint: true }).ino;
  });
  assert.throws(() => turn("triage", true), /notes is no longer the same folder, so Packdeck left it alone/);
  assert.equal(fs.lstatSync(path.join(own, notes), { bigint: true }).ino, put);
  assert.deepEqual(fs.readdirSync(path.dirname(own)), ["triage"]);
  assert.deepEqual(fs.readdirSync(path.join(own, "ops")).sort(), ["notes", "notes-before"]);
  assert.deepEqual(loadQuarantine(homes.packdeck).map(({ name }) => name), ["triage"]);
});
