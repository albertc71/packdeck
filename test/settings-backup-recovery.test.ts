import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { recoverPluginWrites, withPluginWrites } from "../src/plugin-writes.ts";
import { settingsAclOps } from "../src/settings-access.ts";
import { atomicWriteSettings } from "../src/transaction.ts";
import { scratchFolder } from "./scratch-folder.ts";

// VISION.md: a failed change is undone, but a hand edit stays. A folder closing during backup
// access checks used to leave an unrecorded copy, empty before the write or full after it.
for (const stage of ["ensurePrivateStaging", "applyAcl"] as const) {
  for (const change of ["unchanged", "edited", "replaced", "linked"] as const) {
    test(`reopening after ${stage} removes only Packdeck's unchanged settings backup: ${change}`, (t) => {
      const root = scratchFolder(t, "packdeck-reopen-");
      const home = path.join(root, ".packdeck");
      const folder = path.join(root, ".claude");
      const file = path.join(folder, "settings.json");
      const original = '{"theme":"dark"}\n';
      fs.mkdirSync(home);
      fs.mkdirSync(folder);
      fs.writeFileSync(file, original);
      const beforeBytes = stage === "ensurePrivateStaging" || process.platform === "win32";
      const expected = beforeBytes ? "" : original;
      let backup = "";
      const check = settingsAclOps[stage];
      t.mock.method(settingsAclOps, stage, (...args: Parameters<typeof check>) => {
        const target = args[1];
        if (!path.basename(target).startsWith(".plugin-backup-")) return Reflect.apply(check, settingsAclOps, args);
        backup = target;
        assert.equal(fs.readFileSync(target, "utf8"), expected);
        // Refuse the writer's folder lookups, not a directory rename that an unrelated
        // open handle on Windows can block before the intended fault ever happens.
        for (const method of ["statSync", "lstatSync"] as const) {
          const stat = fs[method];
          t.mock.method(fs, method, (...args: unknown[]) => {
            if (args[0] === folder) throw Object.assign(new Error("folder closed"), { code: "EACCES", path: folder });
            return Reflect.apply(stat, fs, args);
          });
        }
        throw new Error("folder closed during backup access check");
      });
      assert.throws(() => withPluginWrites(home, () => atomicWriteSettings(file, '{"theme":"light"}\n')), /folder closed during backup/);
      t.mock.restoreAll();
      assert.equal(fs.readFileSync(backup, "utf8"), expected);
      const edited = beforeBytes ? '{"theme":"custom"}\n' : "";
      if (change === "edited") fs.writeFileSync(backup, edited);
      if (change === "linked") fs.linkSync(backup, path.join(root, "linked"));
      if (change === "replaced") {
        fs.renameSync(backup, path.join(root, "aside"));
        fs.writeFileSync(backup, expected);
      }
      recoverPluginWrites(home);
      assert.equal(fs.readFileSync(file, "utf8"), original);
      if (change === "unchanged") {
        assert.deepEqual(fs.readdirSync(folder).sort(), ["settings.json"]);
      } else {
        assert.deepEqual(
          fs.readdirSync(folder).filter((name) => !name.startsWith(".packdeck-settings-")).sort(),
          [path.basename(backup), "settings.json"],
        );
        assert.equal(fs.readFileSync(backup, "utf8"), change === "edited" ? edited : expected);
      }
    });
  }
}
