import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

function snapshotTree(dir: string): Array<[string, string]> {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true }).map((file) => file.toString()).sort().map((file) => {
    const full = path.join(dir, file);
    const stat = fs.lstatSync(full);
    return [
      file,
      stat.isSymbolicLink() ? `link:${fs.readlinkSync(full)}` : stat.isFile() ? fs.readFileSync(full, "base64") : "directory",
    ];
  });
}

// PACK-391: reviewing a profile switch must leave profiles, receipts, history, and agent settings untouched across bounded states.
test("bounded check: checking a profile switch leaves profiles, history, receipts, and agent settings unchanged", async (t) => {
  const memberships = ["empty", "single", "whole", "clash"] as const;
  let cases = 0;
  for (const membership of memberships) {
    for (const initialOn of [false, true]) {
      for (const targetOn of [false, true]) {
        cases++;
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-profile-impact-"));
        t.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const homes = {
          packdeck: path.join(root, "packdeck"),
          claude: path.join(root, "claude"),
          codex: path.join(root, "codex"),
          gemini: path.join(root, "gemini"),
          grok: path.join(root, "grok"),
          skillRoots: [],
        };
        for (const dir of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(homes.claude, "settings.json"), '{"customInstructions":"existing"}\n');
        const api = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }));
        api["packdeck.add"]({ source: path.join(fixtures, "matt"), folders: [] });
        api["packdeck.profile.create"]({ name: "Daily" });
        if (membership === "single" || membership === "clash") {
          api["packdeck.profile.add"]({ name: "Daily", pack: "matt", skill: "tdd" });
        } else if (membership === "whole") {
          api["packdeck.profile.add"]({ name: "Daily", pack: "matt" });
        }
        if (membership === "clash") {
          api["packdeck.profile.create"]({ name: "Other" });
          api["packdeck.profile.add"]({ name: "Other", pack: "matt", skill: "tdd" });
          api["packdeck.profile.switch"]({ name: "Other", enabled: true });
        }
        if (initialOn) api["packdeck.profile.switch"]({ name: "Daily", enabled: true });

        const beforePackdeck = snapshotTree(homes.packdeck);
        const beforeAgents = [homes.claude, homes.codex, homes.gemini, homes.grok].map(snapshotTree);

        const checked = await api["packdeck.plugins.check"]({
          set: { operations: [{ op: "switch", id: "profile:Daily", enabled: targetOn }] },
        });
        assert.equal(checked.ok, true, `case ${membership}/${initialOn}->${targetOn} should check cleanly`);
        if (targetOn !== initialOn) {
          assert.ok(Array.isArray(checked.destinations), `case ${membership}/${initialOn}->${targetOn} exposes destinations`);
          assert.ok(checked.destinations.length > 0, `case ${membership}/${initialOn}->${targetOn} names affected destinations`);
        }
        assert.deepEqual(snapshotTree(homes.packdeck), beforePackdeck, `packdeck home mutated in ${membership}/${initialOn}->${targetOn}`);
        assert.deepEqual([homes.claude, homes.codex, homes.gemini, homes.grok].map(snapshotTree), beforeAgents, `agent home mutated in ${membership}/${initialOn}->${targetOn}`);
      }
    }
  }
  assert.equal(cases, 16);
});
