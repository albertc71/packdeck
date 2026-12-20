import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setup, waitForDom } from "./panel-setup.ts";

test("Agent plugins and Instructions tabs render read-only data, drift diffs, and palette links", async (t) => {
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

      // Instruction files & drifted copies + .cursor/rules/*.mdc credited to Grok Build
      fs.writeFileSync(path.join(homes.claude, "CLAUDE.md"), "# Rules\nAlways test.\nUse strict types.\n");
      fs.writeFileSync(path.join(homes.codex, "AGENTS.md"), "# Rules\nAlways test.\nUse loose types.\n");
      fs.mkdirSync(path.join(homes.cursor, "rules"), { recursive: true });
      fs.writeFileSync(path.join(homes.cursor, "rules", "style.mdc"), "---\ndescription: Style guide\nalwaysApply: true\n---\nPrefer concise code.\n");

      return { homes };
    },
  );

  // Navigate to Skills hub, then Agent plugins tab
  nav("skills");

  await waitForDom(doc, "Agent plugins tab", () => doc.querySelector('[data-focus-key="hub-tab:native-plugins"]'));
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:native-plugins"]')!.click();

  await waitForDom(doc, "Plugin card", () => doc.querySelector('[data-native-plugin="claude:ui-helper@acme"]'));
  const pluginsText = doc.body.textContent ?? "";
  assert.match(pluginsText, /Read-only/);
  assert.match(pluginsText, /helper-mcp/);
  assert.equal(pluginsText.includes(secret), false, "UI must never render secret values");
  assert.equal(doc.querySelector('[data-native-plugin="claude:pd-demo@packdeck"]'), null, "Packdeck-generated plugins hidden by default");

  const showPdBtn = [...doc.querySelectorAll("button")].find((b) => /Show Packdeck-generated/.test(b.textContent ?? ""));
  assert.ok(showPdBtn, "Toggle for Packdeck-generated plugins should be present");
  showPdBtn.click();
  await waitForDom(doc, "Packdeck-generated plugin card", () => doc.querySelector('[data-native-plugin="claude:pd-demo@packdeck"]'));

  // Navigate to Instructions tab
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:instructions"]')!.click();

  await waitForDom(doc, "CLAUDE.md row", () => doc.querySelector('[data-instruction-file="global:claude:CLAUDE.md"]'));
  const cursorRow = doc.querySelector('[data-instruction-file="rule:cursor:style.mdc"]');
  assert.ok(cursorRow, ".cursor/rules/style.mdc row missing");
  assert.match(cursorRow.textContent ?? "", /Grok Build/);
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
