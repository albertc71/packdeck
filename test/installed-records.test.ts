import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { libraryRoot, packDir } from "../src/paths.ts";
import { ensureHome, PackdeckError, scanRoot } from "../src/store.ts";

// VISION.md: a scan may change only its own records. Even a link back to the very folder
// that passed the ownership check no longer names a plain folder in the library.
for (const level of ["library", "pack"]) {
  for (const action of ["replace", "remove"]) {
    test(`an installed scan refuses to ${action} a record through a linked ${level} folder`, (t) => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-inventory-"));
      t.after(() => fs.rmSync(base, { recursive: true, force: true }));
      const stages = ["before scan", "after reading the record"];
      if (action === "replace") stages.push("after preparing the replacement");
      for (const stage of stages) {
        const home = path.join(base, stage, "home");
        const root = { id: "codex", path: path.join(base, stage, "skills") };
        const skill = path.join(root.path, "tdd");
        ensureHome(home);
        fs.cpSync(path.join(import.meta.dirname, "fixtures/matt/skills/tdd"), skill, { recursive: true });
        const scan = () => scanRoot(home, root, new Set());
        scan();
        const folder = packDir(home, "installed:codex");
        const file = path.join(folder, "pack.json");
        const original = fs.readFileSync(file);
        const link = level === "library" ? libraryRoot(home) : folder;
        const moved = path.join(base, `${stage}-outside`);
        const target = path.join(moved, path.relative(link, file));
        let namesAtRedirect: string[] = [];
        const redirect = () => {
          fs.renameSync(link, moved);
          namesAtRedirect = fs.readdirSync(path.dirname(target)).sort();
          fs.symlinkSync(moved, link, "junction");
        };
        if (action === "remove") fs.rmSync(skill, { recursive: true });
        else fs.renameSync(skill, path.join(root.path, "red-green-refactor"));

        if (stage === "before scan") redirect();
        else if (stage === "after reading the record") {
          const read = fs.readFileSync;
          t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
            const contents = read(...args);
            if (args[0] === file && !fs.existsSync(moved)) redirect();
            return contents;
          });
        } else {
          const write = fs.writeFileSync;
          t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
            write(...args);
            if (path.dirname(String(args[0])) === folder) redirect();
          });
        }
        assert.throws(scan, PackdeckError, stage);
        t.mock.restoreAll();
        assert.ok(fs.lstatSync(link).isSymbolicLink(), stage);
        assert.deepEqual(fs.readFileSync(target), original, stage);
        assert.deepEqual(fs.readdirSync(path.dirname(target)).sort(), namesAtRedirect, stage);
      }
    });
  }
}
