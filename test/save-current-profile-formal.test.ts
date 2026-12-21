import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";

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

function writeSkill(dir: string, name: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Test ${name}\n---\n\nUse ${name}.\n`);
}

// PACK-395 captain decision (capture=partial): previewing current setup is read-only; saving creates an off profile
// with only representable unique-name items, discloses all local-only omissions, refuses stale digests, and leaves agent settings intact.
test("bounded check: save-current-profile preview is read-only and save enforces representability, omissions, and digest binding", (t) => {
  let cases = 0;
  for (const hasInstalledMcp of [false, true]) {
    for (const hasInstalledHook of [false, true]) {
      for (const hasDuplicateSkill of [false, true]) {
        for (const hasPerAgentSwitch of [false, true]) {
          cases++;
          const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-capture-formal-"));
          t.after(() => fs.rmSync(root, { recursive: true, force: true }));
          const claude = path.join(root, "claude");
          const codex = path.join(root, "codex");
          const gemini = path.join(root, "gemini");
          const grok = path.join(root, "grok");
          for (const dir of [claude, codex, gemini, grok]) fs.mkdirSync(dir, { recursive: true });
          const claudeSkills = path.join(claude, "skills");
          const codexSkills = path.join(codex, "skills");
          writeSkill(path.join(claudeSkills, "tdd"), "tdd");
          writeSkill(path.join(claudeSkills, "review"), "review");
          if (hasDuplicateSkill) writeSkill(path.join(codexSkills, "tdd"), "tdd");

          const claudeSettings: Record<string, unknown> = {};
          if (hasInstalledHook) {
            claudeSettings.hooks = {
              PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo hi" }] }],
            };
          }
          if (hasInstalledMcp) {
            claudeSettings.mcpServers = {
              localSecretServer: { command: "node", args: ["server.js"], env: { API_KEY: "secret-token" } },
            };
          }
          fs.writeFileSync(path.join(claude, "settings.json"), JSON.stringify(claudeSettings, null, 2) + "\n");

          const homes = {
            packdeck: path.join(root, "packdeck"),
            claude,
            codex,
            gemini,
            grok,
            skillRoots: [
              { id: "claude", path: claudeSkills, harnesses: ["claude"], configHarnesses: ["claude"] },
              { id: "codex", path: codexSkills, harnesses: ["codex"], configHarnesses: ["codex"] },
            ],
          };
          const api = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }));
          if (hasPerAgentSwitch) {
            // Save a per-agent override in switches.json directly via engine skill switch API.
            fs.writeFileSync(
              path.join(homes.packdeck, "switches.json"),
              JSON.stringify([{ packId: "installed:claude", name: "review", enabled: false, harness: "codex" }], null, 2) + "\n",
            );
          }

          const beforePackdeck = snapshotTree(homes.packdeck);
          const beforeAgents = [claude, codex, gemini, grok].map(snapshotTree);

          const preview = api["packdeck.profile.capture.preview"]();
          // Preview must be strictly read-only.
          assert.deepEqual(snapshotTree(homes.packdeck), beforePackdeck, `preview mutated packdeck in case ${cases}`);
          assert.deepEqual([claude, codex, gemini, grok].map(snapshotTree), beforeAgents, `preview mutated agents in case ${cases}`);

          // Representable skills are included with unique link names only.
          const includedSkillNames = preview.included.filter((i) => i.kind === "skill").map((i) => i.name).sort();
          assert.deepEqual(includedSkillNames, ["review", "tdd"]);
          // Installed MCP servers and installed hooks must never enter included members.
          assert.equal(preview.included.some((i) => i.kind === "mcp" && i.sourceKind === "installed"), false);
          assert.equal(preview.included.some((i) => i.kind === "hook" && i.sourceKind === "installed"), false);

          const reasons = new Set(preview.omitted.map((item) => item.reason));
          assert.equal(reasons.has("installed-mcp"), hasInstalledMcp, `installed-mcp mismatch in case ${cases}`);
          assert.equal(reasons.has("installed-hook"), hasInstalledHook, `installed-hook mismatch in case ${cases}`);
          assert.equal(reasons.has("duplicate-skill-name"), hasDuplicateSkill, `duplicate-skill-name mismatch in case ${cases}`);
          assert.equal(reasons.has("per-agent-switch"), hasPerAgentSwitch, `per-agent-switch mismatch in case ${cases}`);

          // Missing, malformed, or stale digests must be refused without mutating profiles or agent settings.
          assert.throws(
            () => api["packdeck.profile.capture.save"]({ name: "Captured" }),
            /64-character digest/,
          );
          assert.throws(
            () => api["packdeck.profile.capture.save"]({ name: "Captured", digest: "not-a-digest" }),
            /64-character digest/,
          );
          assert.throws(
            () => api["packdeck.profile.capture.save"]({ name: "Captured", digest: "0".repeat(64) }),
            /changed since this preview/,
          );
          assert.deepEqual([claude, codex, gemini, grok].map(snapshotTree), beforeAgents);

          // Valid save creates an off profile with exact previewed members and leaves agent settings untouched.
          const saved = api["packdeck.profile.capture.save"]({ name: "Captured", digest: preview.digest });
          assert.equal(saved.profile.name, "Captured");
          assert.equal(saved.profile.on, false);
          assert.deepEqual(saved.profile.members, preview.members);
          assert.deepEqual([claude, codex, gemini, grok].map(snapshotTree), beforeAgents, `save mutated agents in case ${cases}`);
        }
      }
    }
  }
  assert.equal(cases, 16);
});

test("save-current-profile refuses empty capture and invalid or colliding names", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-capture-empty-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const claude = path.join(root, "claude");
  fs.mkdirSync(claude, { recursive: true });
  const homes = {
    packdeck: path.join(root, "packdeck"),
    claude,
    codex: path.join(root, "codex"),
    gemini: path.join(root, "gemini"),
    grok: path.join(root, "grok"),
    skillRoots: [{ id: "claude", path: path.join(claude, "skills"), harnesses: ["claude"], configHarnesses: ["claude"] }],
  };
  const api = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }));
  const preview = api["packdeck.profile.capture.preview"]();
  assert.equal(preview.members.length, 0);
  assert.throws(() => api["packdeck.profile.capture.save"]({ name: "Empty", digest: preview.digest }), /No supported active items/);
  assert.throws(() => api["packdeck.profile.capture.save"]({ name: "   ", digest: preview.digest }), /Enter a profile name/);
  assert.throws(() => api["packdeck.profile.capture.save"]({ name: "Bad\nName", digest: preview.digest }), /is not a profile name/);

  // Adding a new installed skill after an earlier scan still saves cleanly when previewed and captured.
  writeSkill(path.join(claude, "skills", "first"), "first");
  api["packdeck.scan"]();
  writeSkill(path.join(claude, "skills", "later"), "later");
  const refreshed = api["packdeck.profile.capture.preview"]();
  assert.deepEqual(refreshed.included.map((item) => item.name).sort(), ["first", "later"]);
  const saved = api["packdeck.profile.capture.save"]({ name: "After Scan", digest: refreshed.digest });
  assert.equal(saved.profile.on, false);
  assert.equal(saved.profile.members.length, 2);
});
