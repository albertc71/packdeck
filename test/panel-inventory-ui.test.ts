import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setup, waitForDom } from "./panel-setup.ts";
import { agentName } from "../src/harness-registry.ts";

test("Third-party plugins and Instructions tabs render read-only data, drift diffs, and palette links", async (t) => {
  const secret = "TOP_SECRET_UI_SENTINEL_12345";
  const { doc, nav } = await setup(
    t,
    (_name, result) => result,
    (dir) => {
      const homes = {
        packdeck: path.join(dir, "packdeck"),
        claude: path.join(dir, "claude"),
        codex: path.join(dir, "codex"),
        gemini: path.join(dir, "gemini"),
        grok: path.join(dir, "grok"),
        copilot: path.join(dir, "copilot"),
        cursor: path.join(dir, "cursor"),
        userHome: dir,
        skillRoots: [],
      };
      // Claude native plugin with secret in .mcp.json
      const pluginDir = path.join(homes.claude, "plugins", "cache", "acme", "ui-helper", "1.5.0");
      fs.mkdirSync(path.join(pluginDir, ".claude-plugin"), { recursive: true });
      fs.writeFileSync(path.join(pluginDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "ui-helper", version: "1.5.0", description: "UI helper plugin" }));
      fs.mkdirSync(path.join(pluginDir, "skills", "tdd"), { recursive: true });
      fs.writeFileSync(path.join(pluginDir, "skills", "tdd", "SKILL.md"), "---\nname: tdd\n---\n");
      fs.writeFileSync(
        path.join(pluginDir, ".mcp.json"),
        JSON.stringify({ mcpServers: { "helper-mcp": { command: "node", env: { KEY: secret } } } }),
      );
      fs.writeFileSync(
        path.join(homes.claude, "settings.json"),
        JSON.stringify({ enabledPlugins: { "ui-helper@acme": true, "pd-demo@packdeck": true } }),
      );
      fs.mkdirSync(path.join(homes.claude, "plugins"), { recursive: true });
      fs.writeFileSync(
        path.join(homes.claude, "plugins", "installed_plugins.json"),
        JSON.stringify({ version: 2, plugins: { "ui-helper@acme": [{ scope: "user", installPath: pluginDir, version: "1.5.0" }] } }),
      );

      // Instruction files & drifted copies + .cursor/rules/*.mdc credited to the terminal version of Grok Build
      fs.writeFileSync(path.join(homes.claude, "CLAUDE.md"), "# Rules\nAlways test.\nUse strict types.\n");
      fs.writeFileSync(path.join(homes.codex, "AGENTS.md"), "# Rules\nAlways test.\nUse loose types.\n");
      fs.mkdirSync(path.join(homes.cursor, "rules"), { recursive: true });
      fs.writeFileSync(path.join(homes.cursor, "rules", "style.mdc"), "---\ndescription: Style guide\nalwaysApply: true\n---\nPrefer concise code.\n");

      return { homes };
    },
  );

  // Navigate to Skills hub, then Third-party plugins tab
  nav("skills");

  await waitForDom(doc, "Third-party plugins tab", () => doc.querySelector('[data-focus-key="hub-tab:native-plugins"]'));
  const pluginsTabBtn = doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:native-plugins"]')!;
  assert.match(pluginsTabBtn.textContent ?? "", /Third-party plugins/);
  pluginsTabBtn.click();

  await waitForDom(doc, "Plugin card", () => doc.querySelector('[data-native-plugin="claude:ui-helper@acme"]'));
  const pluginsText = doc.body.textContent ?? "";
  assert.match(pluginsText, /Read-only/);
  assert.match(pluginsText, /helper-mcp/);
  assert.match(pluginsText, /never shows or returns/i);
  assert.equal(pluginsText.includes(secret), false, "UI must never render secret values");
  assert.ok(!doc.querySelector('[data-native-plugin="claude:pd-demo@packdeck"]'), "Packdeck-generated plugins hidden by default");

  const showPdBtn = [...doc.querySelectorAll("button")].find((b) => /Show Packdeck-generated/.test(b.textContent ?? ""));
  assert.ok(showPdBtn, "Toggle for Packdeck-generated plugins should be present");
  showPdBtn.click();
  await waitForDom(doc, "Packdeck-generated plugin card", () => doc.querySelector('[data-native-plugin="claude:pd-demo@packdeck"]'));

  // Navigate to Instructions tab
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:instructions"]')!.click();

  await waitForDom(doc, "CLAUDE.md row", () => doc.querySelector('[data-instruction-file="global:claude:CLAUDE.md"]'));
  const cursorRow = doc.querySelector('[data-instruction-file="rule:cursor:style.mdc"]');
  assert.ok(cursorRow, ".cursor/rules/style.mdc row missing");
  assert.match(cursorRow.textContent ?? "", new RegExp(agentName("grok")));
  assert.match(cursorRow.textContent ?? "", /alwaysApply: true/);

  await waitForDom(
    doc,
    "Side-by-side drift panel",
    () => doc.querySelector('[data-drift-panel="global:claude:CLAUDE.md::global:codex:AGENTS.md"]'),
  );
  const driftPanel = doc.querySelector('[data-drift-panel="global:claude:CLAUDE.md::global:codex:AGENTS.md"]')!;
  assert.match(driftPanel.textContent ?? "", /Drifted/);
  assert.match(driftPanel.textContent ?? "", /Use strict types/);
  assert.match(driftPanel.textContent ?? "", /Use loose types/);

  // Command palette includes both new read-only views
  const paletteBtn = doc.querySelector<HTMLButtonElement>('[data-focus-key="open-palette"]');
  assert.ok(paletteBtn);
  paletteBtn.click();
  await waitForDom(doc, "Palette entries", () => /Third-Party Agent Plugins/.test(doc.body.textContent ?? ""));
  assert.match(doc.body.textContent ?? "", /Global Instructions & Rules/);
});

test("Third-party plugins tab shows clear empty state when only Packdeck-generated plugins exist", async (t) => {
  const { doc, nav } = await setup(
    t,
    (_name, result) => result,
    (dir) => {
      const homes = {
        packdeck: path.join(dir, "packdeck"),
        claude: path.join(dir, "claude"),
        codex: path.join(dir, "codex"),
        gemini: path.join(dir, "gemini"),
        grok: path.join(dir, "grok"),
        userHome: dir,
        skillRoots: [],
      };
      fs.writeFileSync(
        path.join(homes.claude, "settings.json"),
        JSON.stringify({ enabledPlugins: { "pd-only@packdeck": true } }),
      );
      fs.writeFileSync(path.join(homes.codex, "config.toml"), "");
      fs.writeFileSync(path.join(homes.gemini, "config.json"), "{}");
      return { homes };
    },
  );
  nav("skills");
  await waitForDom(doc, "Third-party plugins tab", () => doc.querySelector('[data-focus-key="hub-tab:native-plugins"]'));
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:native-plugins"]')!.click();
  await waitForDom(doc, "Only Packdeck-generated empty state", () => /No third-party plugins found/.test(doc.body.textContent ?? ""));
  const revealBtn = [...doc.querySelectorAll("button")].find((b) => /Show Packdeck-generated \(1\)/.test(b.textContent ?? ""));
  assert.ok(revealBtn, "Expected button to show Packdeck-generated plugins");
  revealBtn.click();
  await waitForDom(doc, "Revealed Packdeck-generated card", () => doc.querySelector('[data-native-plugin="claude:pd-only@packdeck"]'));
});
