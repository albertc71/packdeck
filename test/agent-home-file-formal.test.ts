import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { HARNESSES, reloadLine } from "../src/harness-registry.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import type { HarnessId } from "../src/types.ts";

// Intent (PACK-439): When a plain file sits where an agent's home folder belongs, switching a skill or profile on or
// off succeeds for the other agents and leaves that file and agent untouched.
// Bounded check: each of the 15 default agent home and shared-root parent places, with both an empty file and a
// non-empty file, across library skill switches (off/on), installed skill switches (off/on), and profile switches
// (on/off with CLI registration enabled on a stand-in runner), plus the desktop panel's snapshot read.

const places: Array<{ rel: string; blocked: HarnessId | null }> = [
  { rel: ".claude", blocked: "claude" },
  { rel: ".codex", blocked: "codex" },
  { rel: ".gemini", blocked: "antigravity" },
  { rel: ".gemini/config", blocked: "antigravity" },
  { rel: ".grok", blocked: "grok" },
  { rel: ".pi", blocked: "pi" },
  { rel: ".pi/agent", blocked: "pi" },
  { rel: ".copilot", blocked: "copilot" },
  { rel: ".kimi", blocked: "kimi" },
  { rel: ".kimi-code", blocked: "kimi" },
  { rel: ".config", blocked: "opencode" },
  { rel: ".config/agents", blocked: "kimi" },
  { rel: ".config/opencode", blocked: "opencode" },
  { rel: ".cursor", blocked: "cursor" },
  { rel: ".agents", blocked: null },
];

const payloads = ["", "user notes kept untouched\n"] as const;
const routes = ["library skill", "installed skill", "profile"] as const;
const library = fileURLToPath(new URL("fixtures/matt/", import.meta.url));
const installed = fileURLToPath(new URL("fixtures/ub/skills/ub-mode/", import.meta.url));
const originalSkill = fs.readFileSync(path.join(installed, "SKILL.md"));

function fileIdentity(file: string) {
  const info = fs.lstatSync(file, { bigint: true });
  return {
    regular: info.isFile(),
    device: info.dev,
    inode: info.ino,
    mode: info.mode,
    modified: info.mtimeNs,
    changed: info.ctimeNs,
  };
}

function assertCleanEffects(label: string, effects: string[], blocked: HarnessId | null) {
  for (const line of effects) {
    assert.doesNotMatch(line, /ENOTDIR|cannot check|could not be checked/i, `${label}: unexpected warning: ${line}`);
  }
  if (!blocked) return;
  const spec = HARNESSES.find((item) => item.id === blocked)!;
  assert.ok(!effects.includes(reloadLine(spec)), `${label}: unexpected reload step for blocked ${blocked}`);
}

test("skill and profile switches succeed for other agents and leave a blocking plain file untouched across every default agent place", (t) => {
  let cases = 0;
  for (const { rel, blocked } of places) {
    for (const payload of payloads) {
      for (const route of routes) {
        const label = `~/${rel} (${payload ? "non-empty" : "empty"}), ${route}`;
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-agent-home-file-"));
        try {
          const homes = defaultHomes(root);
          const healthy = rel === ".claude" ? "codex" : "claude";
          const settings = path.join(homes[healthy], healthy === "claude" ? "settings.json" : "config.toml");
          const installedFolder = path.join(homes[healthy], "skills", "ub-mode");
          fs.mkdirSync(path.dirname(settings), { recursive: true });
          fs.writeFileSync(settings, healthy === "claude" ? '{"theme":"dark"}\n' : 'model = "gpt-5"\n');
          if (route === "installed skill") fs.cpSync(installed, installedFolder, { recursive: true });

          const blocker = path.join(root, rel);
          fs.mkdirSync(path.dirname(blocker), { recursive: true });
          fs.writeFileSync(blocker, payload);
          const original = fileIdentity(blocker);
          const cliCommands: string[] = [];
          const runner = {
            run(command: string) {
              cliCommands.push(command);
              return { code: 0, stdout: "", stderr: "" };
            },
          };
          const engine = openEngine({
            home: homes.packdeck,
            homes,
            allowRoots: [root],
            registerWithCli: route === "profile",
            runner,
          });
          const unchanged = () => {
            assert.deepEqual(fileIdentity(blocker), original, `${label}: blocker metadata changed`);
            assert.equal(fs.readFileSync(blocker, "utf8"), payload, `${label}: blocker bytes changed`);
          };

          const snapshot = createPanelRequests(engine)["packdeck.snapshot"]();
          assert.equal(snapshot.dedupe.warnings.length, 0, `${label}: snapshot dedupe warnings`);
          if (blocked) {
            const report = snapshot.agents.find((agent) => agent.id === blocked);
            assert.equal(report?.folderFound, false, `${label}: blocked agent must not count as found`);
          }

          if (route === "profile") {
            const { id } = engine.add(library);
            engine.createProfile("Daily");
            engine.addToProfile("Daily", id, "tdd");
            for (const enabled of [true, false]) {
              const report = enabled ? engine.on("Daily") : engine.off("Daily");
              assertCleanEffects(`${label} ${enabled ? "on" : "off"}`, report.effects, blocked);
              const text = fs.readFileSync(settings, "utf8");
              if (healthy === "claude") {
                assert.equal(JSON.parse(text).enabledPlugins?.["pd-daily@packdeck"], enabled, `${label}: claude enabledPlugins`);
              } else {
                assert.match(text, new RegExp(`^\\[plugins\\."pd-daily@packdeck"\\]\\r?\\nenabled = ${enabled}$`, "m"), `${label}: codex plugin`);
              }
              assert.equal(JSON.parse(fs.readFileSync(path.join(homes.packdeck, "profiles.json"), "utf8"))[0].on, enabled, `${label}: profiles.json`);
              unchanged();
            }
            if (blocked) {
              const command = HARNESSES.find((item) => item.id === blocked)?.command;
              if (command) assert.ok(!cliCommands.includes(command), `${label}: CLI ran for blocked ${blocked}`);
            }
          } else {
            const skill = route === "library skill" ? "tdd" : "ub-mode";
            const pack = route === "library skill" ? engine.add(library).id : `installed:${healthy}`;
            for (const enabled of [false, true]) {
              if (route === "installed skill") engine.installed();
              const report = engine.skillSwitch(skill, enabled, pack);
              assertCleanEffects(`${label} ${enabled ? "on" : "off"}`, report.effects, blocked);
              const text = fs.readFileSync(settings, "utf8");
              if (healthy === "claude") {
                assert.equal(JSON.parse(text).skillOverrides?.[skill], enabled ? undefined : "off", `${label}: claude skillOverrides`);
              } else if (enabled) {
                assert.doesNotMatch(text, /^\[\[skills\.config\]\]/m, `${label}: codex skill restored`);
              } else {
                assert.match(text, /^\[\[skills\.config\]\]\r?\npath = ['"].*\bSKILL\.md['"]\r?\nenabled = false$/m, `${label}: codex skill off`);
              }
              if (route === "installed skill") {
                assert.deepEqual(fs.readFileSync(path.join(installedFolder, "SKILL.md")), originalSkill, `${label}: installed skill bytes`);
              }
              unchanged();
            }
          }
          cases++;
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      }
    }
  }
  t.diagnostic(`${cases} cases`);
});
