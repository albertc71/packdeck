import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

// PACK-391: active profiles can never be renamed or deleted without turning off first;
// duplicates always start off with identical members; invalid/colliding names leave profiles and settings untouched.
test("bounded check: profile rename, duplicate, and delete enforce active-state and name invariants", (t) => {
  const candidates = [
    { label: "empty", value: "", validForRename: false, validForDup: false },
    { label: "spaces", value: "   ", validForRename: false, validForDup: false },
    { label: "control-char", value: "Bad\nName", validForRename: false, validForDup: false },
    { label: "too-long", value: "a".repeat(101), validForRename: false, validForDup: false },
    { label: "self-exact", value: "Daily", validForRename: true, validForDup: false },
    { label: "self-case", value: "daily", validForRename: true, validForDup: false },
    { label: "self-slug", value: "Daily!", validForRename: true, validForDup: false },
    { label: "other-exact", value: "Existing", validForRename: false, validForDup: false },
    { label: "other-slug", value: "existing!", validForRename: false, validForDup: false },
    { label: "fresh-trimmed", value: "  Writing  ", validForRename: true, validForDup: true },
  ] as const;

  let cases = 0;
  for (const active of [false, true]) {
    // Delete check for both off and on
    {
      cases++;
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-profile-mgmt-del-"));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const homes = { packdeck: path.join(root, "packdeck"), claude: path.join(root, "claude"), codex: path.join(root, "codex"), gemini: path.join(root, "gemini"), grok: path.join(root, "grok"), skillRoots: [] };
      for (const dir of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(dir, { recursive: true });
      const api = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }));
      api["packdeck.add"]({ source: path.join(fixtures, "matt"), folders: [] });
      api["packdeck.profile.create"]({ name: "Daily" });
      api["packdeck.profile.create"]({ name: "Existing" });
      api["packdeck.profile.add"]({ name: "Daily", pack: "matt", skill: "tdd" });
      if (active) api["packdeck.profile.switch"]({ name: "Daily", enabled: true });

      const beforeProfiles = fs.readFileSync(path.join(homes.packdeck, "profiles.json"), "utf8");
      const settingsPath = path.join(homes.claude, "settings.json");
      const beforeSettings = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, "utf8") : null;

      if (active) {
        assert.throws(() => api["packdeck.profile.delete"]({ name: "Daily" }), /turn off Daily/);
        assert.equal(fs.readFileSync(path.join(homes.packdeck, "profiles.json"), "utf8"), beforeProfiles);
      } else {
        api["packdeck.profile.delete"]({ name: "Daily" });
        assert.deepEqual(api["packdeck.snapshot"]().profiles.map((p) => p.name), ["Existing"]);
      }
      assert.equal(fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, "utf8") : null, beforeSettings);
    }

    // Rename & Duplicate checks across all candidates
    for (const operation of ["rename", "duplicate"] as const) {
      for (const candidate of candidates) {
        cases++;
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-profile-mgmt-"));
        t.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const homes = { packdeck: path.join(root, "packdeck"), claude: path.join(root, "claude"), codex: path.join(root, "codex"), gemini: path.join(root, "gemini"), grok: path.join(root, "grok"), skillRoots: [] };
        for (const dir of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(dir, { recursive: true });
        const api = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }));
        api["packdeck.add"]({ source: path.join(fixtures, "matt"), folders: [] });
        api["packdeck.profile.create"]({ name: "Daily" });
        api["packdeck.profile.create"]({ name: "Existing" });
        api["packdeck.profile.add"]({ name: "Daily", pack: "matt", skill: "tdd" });
        if (active) api["packdeck.profile.switch"]({ name: "Daily", enabled: true });

        const beforeProfiles = fs.readFileSync(path.join(homes.packdeck, "profiles.json"), "utf8");
        const settingsPath = path.join(homes.claude, "settings.json");
        const beforeSettings = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, "utf8") : null;

        const shouldSucceed = operation === "rename"
          ? !active && candidate.validForRename
          : candidate.validForDup;

        if (!shouldSucceed) {
          assert.throws(
            () => api[`packdeck.profile.${operation}`]({ name: "Daily", nextName: candidate.value }),
            active && operation === "rename" ? /turn off Daily/ : /Enter a profile name|is not a profile name|already exists|same plugin/,
            `expected ${operation}(active=${active}, ${candidate.label}) to throw`,
          );
          assert.equal(fs.readFileSync(path.join(homes.packdeck, "profiles.json"), "utf8"), beforeProfiles);
        } else if (operation === "rename") {
          api["packdeck.profile.rename"]({ name: "Daily", nextName: candidate.value });
          const result = api["packdeck.snapshot"]().profiles;
          assert.deepEqual(result.map(({ name, on, members }) => ({ name, on, members })), [
            { name: candidate.value.trim(), on: false, members: [{ packId: "matt", skillName: "tdd" }] },
            { name: "Existing", on: false, members: [] },
          ]);
        } else {
          api["packdeck.profile.duplicate"]({ name: "Daily", nextName: candidate.value });
          const result = api["packdeck.snapshot"]().profiles;
          assert.deepEqual(result.map(({ name, on, members }) => ({ name, on, members })), [
            { name: "Daily", on: active, members: [{ packId: "matt", skillName: "tdd" }] },
            { name: "Existing", on: false, members: [] },
            { name: candidate.value.trim(), on: false, members: [{ packId: "matt", skillName: "tdd" }] },
          ]);
        }
        assert.equal(fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, "utf8") : null, beforeSettings);
      }
    }
  }
  assert.equal(cases, 42);
});
