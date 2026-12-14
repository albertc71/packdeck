import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, libraryRoot, packDir } from "../src/paths.ts";
import { PackdeckError, parseSource } from "../src/store.ts";
import { scratchFolder } from "./scratch-folder.ts";

const matt = fileURLToPath(new URL("fixtures/matt/", import.meta.url));

// Every entry under folder with its size and bytes, and each link with its target, so any change in it shows.
function contents(folder: string): string[] {
  return fs.readdirSync(folder, { recursive: true, withFileTypes: true }).map((entry) => {
    const full = path.join(entry.parentPath, entry.name);
    const name = path.relative(folder, full);
    if (entry.isSymbolicLink()) return `${name} -> ${fs.readlinkSync(full)}`;
    return entry.isDirectory() ? `${name}/` : `${name} ${fs.readFileSync(full).toString("base64")}`;
  }).sort();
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
  let atRedirect: string[] | undefined;
  const redirect = () => {
    fs.renameSync(link, moved);
    atRedirect = contents(moved);
    fs.symlinkSync(moved, link, "junction");
  };
  const after = (name: "readFileSync" | "writeFileSync", matches: (file: string) => boolean, nth = 1) => {
    const original = fs[name] as (...args: unknown[]) => unknown;
    let seen = 0;
    t.mock.method(fs, name, (...args: unknown[]) => {
      try {
        return original(...args);
      } finally {
        if (!atRedirect && matches(String(args[0])) && ++seen === nth) redirect();
      }
    });
  };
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
  assert.ok(atRedirect, `${stage}: the folder became a link`);
  assert.ok(fs.lstatSync(link).isSymbolicLink(), `${stage}: the link stays`);
  assert.deepEqual(contents(moved), atRedirect, `${stage}: nothing changed behind the link`);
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
