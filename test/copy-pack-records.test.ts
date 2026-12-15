import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, libraryRoot, packDir } from "../src/paths.ts";
import { addPack, PackdeckError, parseSource } from "../src/store.ts";
import { scratchFolder } from "./scratch-folder.ts";

const matt = fileURLToPath(new URL("fixtures/matt/", import.meta.url));

function contents(folder: string): string[] {
  return fs.readdirSync(folder, { recursive: true, withFileTypes: true }).map((entry) => {
    const full = path.join(entry.parentPath, entry.name);
    const name = path.relative(folder, full);
    if (entry.isSymbolicLink()) return `${name} -> ${fs.readlinkSync(full)}`;
    return entry.isDirectory() ? `${name}/` : `${name} ${fs.readFileSync(full).toString("base64")}`;
  }).sort();
}

// The swap runs in finally because the matching read can fail: profiles and approvals do not exist yet in a new home.
function redirector(t: TestContext, link: string, moved: string, place = () => fs.symlinkSync(moved, link, "junction")) {
  let held: string[] | undefined;
  const redirect = () => {
    fs.renameSync(link, moved);
    held = contents(moved);
    place();
  };
  const after = (name: "readFileSync" | "writeFileSync" | "mkdirSync", matches: (file: string) => boolean, nth = 1) => {
    const original = fs[name] as (...args: unknown[]) => unknown;
    let seen = 0;
    t.mock.method(fs, name, (...args: unknown[]) => {
      try {
        return original(...args);
      } finally {
        if (!held && matches(String(args[0])) && ++seen === nth) redirect();
      }
    });
  };
  return { redirect, after, held: () => held };
}

type Operation = "save again" | "publish" | "remove";

// Each stage names when the library or pack folder becomes a link: before the command, or at the last step the
// command takes before it writes, renames or removes in the library.
const stages: Record<Operation, string[]> = {
  "save again": ["before the command", "after the record is read", "after preparing the record"],
  publish: ["before the command", "after staging the record"],
  remove: ["before the command", "after the ownership check"],
};

function attempt(t: TestContext, operation: Operation, level: "library" | "pack", stage: string): void {
  const base = scratchFolder(t, "packdeck-copy-");
  const homes = defaultHomes(base);
  const home = homes.packdeck;
  const engine = openEngine({ home, homes, allowRoots: [base], registerWithCli: false });
  const id = parseSource(matt).id;
  if (operation !== "publish") engine.add(matt);
  // An empty folder in the pack's slot passes the ownership check, so publication has a pack folder to swap too.
  else if (level === "pack") fs.mkdirSync(packDir(home, id));
  const run = {
    "save again": () => engine.add(matt, ["skills/tdd"]),
    publish: () => engine.add(matt),
    remove: () => engine.removePack(id),
  }[operation];

  // Even a link back to the very folder that passed the check is not a plain folder in the library.
  const link = level === "library" ? libraryRoot(home) : packDir(home, id);
  const moved = path.join(base, "moved");
  const { redirect, after, held } = redirector(t, link, moved);
  const slot = packDir(home, id);
  if (stage === "before the command") redirect();
  // Saving again reads profiles to keep held skills only after it has read the record and described the copy.
  else if (stage === "after the record is read") after("readFileSync", (file) => file === path.join(home, "profiles.json"));
  else if (stage === "after preparing the record") after("writeFileSync", (file) => path.dirname(file) === slot);
  // The first record written in the staged pack is the staging copy's own; the second is the one that is published.
  else if (stage === "after staging the record") after("writeFileSync", (file) => path.basename(path.dirname(file)) === path.basename(slot) && path.basename(path.dirname(path.dirname(path.dirname(file)))).startsWith(".import-"), 2);
  // Approvals are read only after the slot check passed.
  else after("readFileSync", (file) => file === path.join(home, "approvals.json"));

  assert.throws(run, PackdeckError, stage);
  t.mock.restoreAll();
  assert.ok(held(), `${stage}: the folder became a link`);
  assert.ok(fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink(), `${stage}: the link stays`);
  assert.deepEqual(contents(moved), held(), `${stage}: nothing changed behind the link`);
}

// VISION.md: Packdeck changes only what it can match to its own record. Saving a copied pack's record again,
// publishing a new copy and removing one must never write, rename or remove through a library or pack folder that is
// a link, whether it was one before the command or became one after Packdeck checked the folder.
for (const level of ["library", "pack"] as const) {
  for (const operation of Object.keys(stages) as Operation[]) {
    test(`${operation} of a copied pack refuses a linked ${level} folder`, (t) => {
      for (const stage of stages[operation]) attempt(t, operation, level, stage);
    });
  }
}

// The same rule for the folder a failed add made: it is removed only while it is still plain in the library. A local
// copy fails when its record cannot be saved; a Git source fails in the clone.
for (const level of ["library", "pack"] as const) {
  test(`a failed add leaves a ${level} folder that became a link as it was`, (t) => {
    const missing = scratchFolder(t, "packdeck-no-repo-");
    const github = "https://github.com/packdeck-test/missing";
    const sources = [
      { source: matt, swap: "after the copy is read", during: "readFileSync" as const },
      { source: github, swap: "after the clone folder is made", during: "mkdirSync" as const },
    ];
    // Git may use only local paths, and the source leads to a folder with no repository, so the clone fails offline.
    const git = { GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${missing}/.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/" };
    const previous = Object.fromEntries(Object.keys(git).map((key) => [key, process.env[key]]));
    Object.assign(process.env, git);
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    for (const { source, swap, during } of sources) {
      const base = scratchFolder(t, "packdeck-add-");
      const home = defaultHomes(base).packdeck;
      const id = parseSource(source).id;
      const files = path.join(packDir(home, id), "files");
      const link = level === "library" ? libraryRoot(home) : packDir(home, id);
      const moved = path.join(base, "moved");
      const { after, held } = redirector(t, link, moved);
      after(during, (file) => during === "mkdirSync" ? file === files : file.startsWith(files + path.sep));

      let failure: unknown;
      try {
        addPack(home, source);
      } catch (error) {
        failure = error;
      }
      t.mock.restoreAll();
      assert.ok(held(), `${swap}: the folder became a link`);
      assert.ok(fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink(), `${swap}: the link stays`);
      assert.deepEqual(contents(moved), held(), `${swap}: nothing changed behind the link`);
      assert.ok(failure instanceof PackdeckError, `${swap}: the add fails`);
      assert.match(failure.message, new RegExp(`left the folder for ${id} as it was`), `${swap}: the error says the folder was left`);
    }
  });
}

// A standard Windows account cannot make file links; there only the case that needs one is left out.
function canLinkFiles(t: TestContext, folder: string): boolean {
  const probe = path.join(folder, "link-probe");
  try {
    fs.symlinkSync(path.join(folder, "missing"), probe, "file");
    fs.unlinkSync(probe);
    return true;
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    t.diagnostic("this account cannot make file links, so the link-to-a-file case does not run");
    return false;
  }
}

// A pack folder that became a link to nowhere or to a file is refused by name, as any other link is, before Packdeck
// creates anything for the record.
test("save again refuses a pack folder that became a link to nowhere or to a file", (t) => {
  for (const kind of ["nowhere", "a file"] as const) {
    const base = scratchFolder(t, "packdeck-copy-");
    if (kind === "a file" && !canLinkFiles(t, base)) continue;
    const homes = defaultHomes(base);
    const home = homes.packdeck;
    const engine = openEngine({ home, homes, allowRoots: [base], registerWithCli: false });
    const id = parseSource(matt).id;
    engine.add(matt);
    const link = packDir(home, id);
    const moved = path.join(base, "moved");
    const target = path.join(base, kind === "nowhere" ? "nowhere" : "keep.txt");
    if (kind === "a file") fs.writeFileSync(target, "kept\n");
    const { after, held } = redirector(t, link, moved, () => fs.symlinkSync(target, link, kind === "a file" ? "file" : "junction"));
    after("readFileSync", (file) => file === path.join(home, "profiles.json"));

    assert.throws(() => engine.add(matt, ["skills/tdd"]), (error) => error instanceof PackdeckError && error.message === `${id} is not a plain pack folder`, kind);
    t.mock.restoreAll();
    assert.ok(held(), `${kind}: the folder became a link`);
    // Windows reads a junction's target back with a trailing separator.
    assert.equal(path.resolve(fs.readlinkSync(link)), path.resolve(target), `${kind}: the link stays`);
    if (kind === "nowhere") assert.equal(fs.existsSync(target), false, "nothing is made where the link leads");
    else assert.equal(fs.readFileSync(target, "utf8"), "kept\n", "the linked file is unchanged");
    assert.deepEqual(contents(moved), held(), `${kind}: the moved pack is unchanged`);
  }
});
