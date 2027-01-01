import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { chooseFilter, chooseMenu, closePanel, openItem, setup, showDetails, waitForDom } from "./panel-setup.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { defaultHomes } from "../src/paths.ts";
import { agentName } from "../src/harness-registry.ts";

test("Plugins and Instructions show read-only data and which files differ, and the palette leads to both", async (t) => {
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
      fs.writeFileSync(path.join(homes.codex, "AGENTS.md"), "# Rules\nAlways test.\r\nUse loose types.\n");
      fs.mkdirSync(path.join(homes.cursor, "rules"), { recursive: true });
      fs.writeFileSync(path.join(homes.cursor, "rules", "style.mdc"), "---\ndescription: Style guide\nalwaysApply: true\n---\nPrefer concise code.\n");

      return { homes };
    },
  );

  nav("skills");

  await waitForDom(doc, "the Plugins button", () => doc.querySelector('[data-focus-key="hub-tab:native-plugins"]'));
  const pluginsTabBtn = doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:native-plugins"]')!;
  assert.match(pluginsTabBtn.textContent ?? "", /^Plugins/);
  pluginsTabBtn.click();

  await waitForDom(doc, "Plugin card", () => doc.querySelector('[data-native-plugin="claude:ui-helper@acme"]'));
  const pluginsText = doc.body.textContent ?? "";
  assert.match(pluginsText, /Packdeck only reads them: it changes none/);
  assert.match(pluginsText, /helper-mcp/);
  assert.match(pluginsText, /never shows a secret value/);
  assert.equal(pluginsText.includes(secret), false, "UI must never render secret values");
  assert.ok(!doc.querySelector('[data-native-plugin="claude:pd-demo@packdeck"]'), "Packdeck-generated plugins hidden by default");

  const showPdBtn = [...doc.querySelectorAll("button")].find((b) => /^Made by Packdeck \(1\)$/.test(b.textContent ?? ""));
  assert.ok(showPdBtn, "Packdeck's own plugins can be shown");
  showPdBtn.click();
  await waitForDom(doc, "Packdeck-generated plugin card", () => doc.querySelector('[data-native-plugin="claude:pd-demo@packdeck"]'));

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
  assert.match(driftPanel.textContent ?? "", /Different/);
  assert.match(driftPanel.textContent ?? "", /Use strict types/);
  assert.match(driftPanel.textContent ?? "", /Use loose types/);

  // A copy of the comparison keeps each column heading on its own line and gives each line its own ending.
  const table = driftPanel.querySelector('[role="table"]')!;
  const headings = [...table.querySelectorAll('[role="columnheader"]')].map((cell) => cell.textContent);
  let copied = "";
  const copy = new doc.defaultView!.Event("copy", { bubbles: true, cancelable: true });
  Object.defineProperty(copy, "clipboardData", { value: { setData: (_type: string, value: string) => { copied = value; } } });
  doc.defaultView!.getSelection()!.selectAllChildren(table);
  table.dispatchEvent(copy);
  assert.ok(copied.startsWith(`${headings.join("\n")}\n# Rules\n# Rules\nAlways test.\nAlways test.\r\n`), JSON.stringify(copied));

  // Command palette includes both new read-only views
  const paletteBtn = doc.querySelector<HTMLButtonElement>('[data-focus-key="open-palette"]');
  assert.ok(paletteBtn);
  paletteBtn.click();
  await waitForDom(doc, "Palette entries", () => /Go to Plugins that came with your agents/.test(doc.body.textContent ?? ""));
  assert.match(doc.body.textContent ?? "", /Go to Instructions/);
});

// Each hidden character is an element of its own, so files full of them are read a page at a time when compared.
test("Compared files full of hidden characters are shown whole, each side a page at a time", async (t) => {
  // A lone carriage return ends a line of a comparison, and the last line here has no break.
  const full = `# Rules\rAlways test.\r\n${"\u200b".repeat(10_000)}\r\nlast`;
  let geminiFile = "";
  const { doc, nav, button, type } = await setup(
    t,
    (_name, result) => result,
    (dir) => {
      geminiFile = path.join(dir, "gemini", "GEMINI.md");
      const homes = { packdeck: path.join(dir, "packdeck"), claude: path.join(dir, "claude"), codex: path.join(dir, "codex"), gemini: path.join(dir, "gemini"), grok: path.join(dir, "grok"), userHome: dir, skillRoots: [] };
      fs.mkdirSync(homes.claude, { recursive: true });
      fs.mkdirSync(homes.codex, { recursive: true });
      fs.writeFileSync(path.join(homes.claude, "CLAUDE.md"), full);
      fs.writeFileSync(path.join(homes.codex, "AGENTS.md"), "# Rules\nUse loose types.\n");
      fs.mkdirSync(homes.gemini, { recursive: true });
      // The same text as Codex's, so two pairs hold the same two sides.
      fs.writeFileSync(path.join(homes.gemini, "GEMINI.md"), "# Rules\nUse loose types.\n");
      return { homes };
    },
  );
  nav("skills");
  await waitForDom(doc, "the Instructions button", () => doc.querySelector('[data-focus-key="hub-tab:instructions"]'));
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:instructions"]')!.click();
  const drift = () => doc.querySelector('[data-drift-panel="global:claude:CLAUDE.md::global:codex:AGENTS.md"]');
  await waitForDom(doc, "the two files side by side", () => drift()?.querySelector("pre.code-box"));
  assert.ok(!drift()!.querySelector('[role="table"]'));
  // Each page of the left side, read with its line numbers and copied.
  let read = "";
  const numbers: string[][] = [];
  for (let page = 1; ; page++) {
    await waitForDom(doc, `page ${page}`, () => drift()!.querySelector('[data-page="left"]')!.textContent!.startsWith(`Page ${page} of`));
    const box = drift()!.querySelector("pre.code-box")!;
    assert.ok(box.querySelectorAll("[data-cp], [data-ending]").length <= 5_000, "a page draws a bounded number of marks");
    numbers.push([...box.querySelectorAll(".code-line")].map((row) => row.getAttribute("data-n")!));
    const copy = new doc.defaultView!.Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(copy, "clipboardData", { value: { setData: (_type: string, value: string) => { read += value; } } });
    doc.defaultView!.getSelection()!.selectAllChildren(box);
    box.dispatchEvent(copy);
    const next = drift()!.querySelector<HTMLButtonElement>('[aria-label^="Next lines"]')!;
    if (next.disabled) break;
    next.click();
  }
  assert.deepEqual(numbers, [["1", "2"], ["3"], [""], ["", "4"]]);
  assert.ok(read === full, `${read.length} of ${full.length} characters read back`);

  // Another pair is read from its first page, whatever page the last one was on, also one with the same two sides.
  const picker = [...doc.querySelectorAll("select")].find((select) => [...select.options].some((option) => option.value.includes("::")))!;
  const other = [...picker.options].map((option) => option.value).find((value) => value !== picker.value && value.startsWith("global:claude:"))!;
  picker.value = other;
  picker.dispatchEvent(new doc.defaultView!.Event("change", { bubbles: true }));
  const swapped = () => doc.querySelector(`[data-drift-panel="${other}"]`);
  await waitForDom(doc, "the other pair", swapped);
  assert.match(swapped()!.querySelector('[data-page="left"]')!.textContent!, /^Page 1 of /);
  assert.ok(swapped()!.querySelector("pre.code-box .code-line"));

  // A pair whose file changes and changes back while it is open is read from its first page each time.
  const shownPage = () => swapped()!.querySelector('[data-page="left"]')!.textContent!;
  const pageCount = () => swapped()!.querySelector('[data-page="right"]')!.textContent!;
  swapped()!.querySelector<HTMLButtonElement>('[aria-label^="Next lines"]')!.click();
  await waitForDom(doc, "the second page", () => shownPage().startsWith("Page 2 of"));
  const refresh = async (text: string, right: RegExp) => {
    fs.writeFileSync(geminiFile, text);
    button("Search or ask").click();
    await waitForDom(doc, "the palette", () => doc.querySelector('[aria-label="Command palette search"]'));
    type(doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!, "Refresh");
    const found = () => [...doc.querySelectorAll<HTMLButtonElement>(".command-palette button")].find((b) => b.textContent?.startsWith("Refresh"));
    await waitForDom(doc, "the way to refresh", () => doc.querySelector('.command-palette [role="listbox"][aria-busy="false"]') && found());
    found()!.click();
    await waitForDom(doc, "the changed file", () => right.test(swapped()!.textContent!));
  };
  await refresh("# Rules\nUse strict types.\n", /Use strict types/);
  await refresh("# Rules\nUse loose types.\n", /Use loose types/);
  assert.match(shownPage(), /^Page 1 of /, pageCount());
});

test("Plugins says so when the only ones there were made by Packdeck", async (t) => {
  const { doc, nav, button, type } = await setup(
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
  // A type with nothing of the person's own takes no button, so the palette leads there.
  button("Search or ask").click();
  await waitForDom(doc, "the palette", () => doc.querySelector('[aria-label="Command palette search"]'));
  type(doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!, "Go to Plugins that came with your agents");
  const found = () => [...doc.querySelectorAll<HTMLButtonElement>(".command-palette button")].find((b) => b.textContent?.startsWith("Go to Plugins that came with your agents"));
  // An entry of the last words takes no press while the list is still finding the new ones.
  await waitForDom(doc, "the way to Plugins", () => doc.querySelector('.command-palette [role="listbox"][aria-busy="false"]') && found());
  found()!.click();
  await waitForDom(doc, "the empty state", () => /No plugins but Packdeck's own/.test(doc.body.textContent ?? ""));
  const revealBtn = [...doc.querySelectorAll("button")].find((b) => /Show what Packdeck made \(1\)/.test(b.textContent ?? ""));
  assert.ok(revealBtn, "Expected button to show Packdeck-generated plugins");
  revealBtn.click();
  await waitForDom(doc, "Revealed Packdeck-generated card", () => doc.querySelector('[data-native-plugin="claude:pd-only@packdeck"]'));
});

// Intent: when a folder inside an agent's plugin cannot be opened, the Library's Plugins name that folder with the reason,
// keep the other parts visible, do not say that nothing was found inside when all parts are behind closed folders, list the
// full paths in Details, and clear the warning after Refresh.
test("Plugins names the closed folders of a plugin and clears the warnings after they open again and Refresh", { skip: readsEverything }, async (t) => {
  let commandsDir = "";
  let onlySkillsDir = "";
  let reopenCommands: (() => void) | undefined;
  let reopenOnlySkills: (() => void) | undefined;
  const reopenAll = () => {
    reopenCommands?.();
    reopenCommands = undefined;
    reopenOnlySkills?.();
    reopenOnlySkills = undefined;
  };
  t.after(reopenAll);

  try {
    const { doc, nav, refresh } = await setup(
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
        const reviewRoot = path.join(homes.claude, "plugins", "cache", "tools", "review-tools", "1.0.0");
        fs.mkdirSync(path.join(reviewRoot, ".claude-plugin"), { recursive: true });
        fs.writeFileSync(path.join(reviewRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "review-tools", version: "1.0.0" }));
        fs.mkdirSync(path.join(reviewRoot, "skills", "tidy"), { recursive: true });
        fs.writeFileSync(path.join(reviewRoot, "skills", "tidy", "SKILL.md"), "---\nname: tidy\n---\n");
        commandsDir = path.join(reviewRoot, "commands");
        fs.mkdirSync(commandsDir, { recursive: true });
        fs.writeFileSync(path.join(commandsDir, "check.md"), "# Check\n");

        const onlyRoot = path.join(homes.claude, "plugins", "cache", "tools", "only-skills", "0.5.0");
        fs.mkdirSync(path.join(onlyRoot, ".claude-plugin"), { recursive: true });
        fs.writeFileSync(path.join(onlyRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "only-skills", version: "0.5.0" }));
        onlySkillsDir = path.join(onlyRoot, "skills");
        fs.mkdirSync(path.join(onlySkillsDir, "notes"), { recursive: true });
        fs.writeFileSync(path.join(onlySkillsDir, "notes", "SKILL.md"), "---\nname: notes\n---\n");

        fs.mkdirSync(path.join(homes.claude, "plugins"), { recursive: true });
        fs.writeFileSync(
          path.join(homes.claude, "plugins", "installed_plugins.json"),
          JSON.stringify({
            version: 2,
            plugins: {
              "review-tools@tools": [{ scope: "user", installPath: reviewRoot, version: "1.0.0" }],
              "only-skills@tools": [{ scope: "user", installPath: onlyRoot, version: "0.5.0" }],
            },
          }),
        );
        fs.writeFileSync(
          path.join(homes.claude, "settings.json"),
          JSON.stringify({ enabledPlugins: { "review-tools@tools": true, "only-skills@tools": true } }),
        );
        fs.writeFileSync(path.join(homes.codex, "config.toml"), "");
        fs.writeFileSync(path.join(homes.gemini, "config.json"), "{}");
        fs.writeFileSync(path.join(homes.grok, "config.toml"), "");

        reopenCommands = denyRead(commandsDir);
        reopenOnlySkills = denyRead(onlySkillsDir);
        return { homes };
      },
    );

    nav("skills");
    await waitForDom(doc, "the Plugins button", () => doc.querySelector('[data-focus-key="hub-tab:native-plugins"]'));
    doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:native-plugins"]')!.click();

    await waitForDom(doc, "review-tools warning rendered", () =>
      doc.querySelector('[data-native-plugin="claude:review-tools@tools"]')?.textContent?.includes("commands/"),
    );
    const reviewCard = doc.querySelector('[data-native-plugin="claude:review-tools@tools"]')!;
    const reviewText = reviewCard.textContent ?? "";
    assert.match(reviewText, /1 skill/);
    assert.match(reviewText, /Could not open commands\/ \(permission denied, (EACCES|EPERM)\)/);
    assert.ok(reviewText.includes(commandsDir), "Details includes full path to unopened commands folder");

    const onlyCard = doc.querySelector('[data-native-plugin="claude:only-skills@tools"]')!;
    const onlyText = onlyCard.textContent ?? "";
    assert.match(onlyText, /Could not open skills\/ \(permission denied, (EACCES|EPERM)\)/);
    assert.equal(onlyText.includes("Packdeck found nothing inside it."), false, "a plugin whose folders are closed is not called empty");
    assert.equal(doc.querySelectorAll('[data-native-plugin] [role="region"][aria-label^="Warnings for "]').length, 2);

    reopenAll();
    await refresh();

    await waitForDom(doc, "warnings clear after reopen and Refresh", () => {
      const rev = doc.querySelector('[data-native-plugin="claude:review-tools@tools"]')?.textContent ?? "";
      const only = doc.querySelector('[data-native-plugin="claude:only-skills@tools"]')?.textContent ?? "";
      return rev.includes("1 command") && !rev.includes("Could not open") && only.includes("1 skill") && !only.includes("Could not open");
    });
  } finally {
    reopenAll();
  }
});

// Intent: when installed_plugins.json or an agent settings file cannot be read, the Third-party plugins tab warns that
// the list may be incomplete, omits false "without an installed_plugins.json entry", "No contributed parts detected.",
// and "No native agent plugins found" / "No third-party plugins found" claims, and recovers after Refresh.
test("Third-party plugins tab holds back false absence claims when installed_plugins.json or agent settings cannot be read", { skip: readsEverything }, async (t) => {
  const reopens: Array<() => void> = [];
  const reopenAll = () => {
    while (reopens.length) reopens.pop()!();
  };
  t.after(reopenAll);

  {
    const { doc, nav, refresh } = await setup(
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
        const reviewRoot = path.join(homes.claude, "plugins", "cache", "team", "review-tools", "1.0.0");
        fs.mkdirSync(path.join(reviewRoot, ".claude-plugin"), { recursive: true });
        fs.writeFileSync(path.join(reviewRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "review-tools", version: "1.0.0" }));
        fs.mkdirSync(path.join(reviewRoot, "skills", "tidy"), { recursive: true });
        fs.writeFileSync(path.join(reviewRoot, "skills", "tidy", "SKILL.md"), "---\nname: tidy\n---\n");
        const installedFile = path.join(homes.claude, "plugins", "installed_plugins.json");
        fs.writeFileSync(installedFile, JSON.stringify({
          version: 2,
          plugins: { "review-tools@team": [{ scope: "user", installPath: reviewRoot, version: "1.0.0" }] },
        }));
        fs.writeFileSync(path.join(homes.claude, "settings.json"), JSON.stringify({ enabledPlugins: { "review-tools@team": true } }));
        fs.writeFileSync(path.join(homes.codex, "config.toml"), "");
        fs.writeFileSync(path.join(homes.grok, "config.toml"), "");
        fs.writeFileSync(path.join(homes.gemini, "config.json"), "{}");
        reopens.push(denyRead(installedFile));
        return { homes };
      },
    );
    try {
      nav("skills");
      await waitForDom(doc, "Plugins button", () => doc.querySelector('[data-focus-key="hub-tab:native-plugins"]'));
      doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:native-plugins"]')!.click();
      await waitForDom(doc, "review-tools card", () => doc.querySelector('[data-native-plugin="claude:review-tools@team"]'));
      const bodyText = doc.body.textContent ?? "";
      assert.match(bodyText, /Plugin list may be incomplete\. Fix what is named below, then choose Refresh under View\./);
      assert.match(bodyText, /Could not read plugins\/installed_plugins\.json/);
      const cardText = doc.querySelector('[data-native-plugin="claude:review-tools@team"]')!.textContent ?? "";
      assert.equal(cardText.includes("without an installed_plugins.json entry"), false);
      assert.equal(cardText.includes("Packdeck found nothing inside it."), false);
      assert.match(cardText, /Could not check/);

      reopenAll();
      await refresh();
      await waitForDom(doc, "review-tools recovers after Refresh", () =>
        (doc.querySelector('[data-native-plugin="claude:review-tools@team"]')?.textContent ?? "").includes("1 skill"),
      );
      assert.equal((doc.body.textContent ?? "").includes("Could not read plugins/installed_plugins.json"), false);
    } finally {
      reopenAll();
    }
  }

  {
    const { doc, nav, refresh } = await setup(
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
        const codexFile = path.join(homes.codex, "config.toml");
        fs.writeFileSync(codexFile, "");
        fs.writeFileSync(path.join(homes.claude, "settings.json"), "{}");
        fs.writeFileSync(path.join(homes.grok, "config.toml"), "");
        fs.writeFileSync(path.join(homes.gemini, "config.json"), "{}");
        reopens.push(denyRead(codexFile));
        return { homes };
      },
    );
    try {
      nav("skills");
      await waitForDom(doc, "Plugins button", () => doc.querySelector('[data-focus-key="hub-tab:native-plugins"]'));
      doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:native-plugins"]')!.click();
      await waitForDom(doc, "incomplete warning rendered", () => (doc.body.textContent ?? "").includes("Could not read config.toml"));
      const bodyText = doc.body.textContent ?? "";
      assert.match(bodyText, /Plugin list may be incomplete\. Fix what is named below, then choose Refresh under View\./);
      assert.equal(bodyText.includes("No plugins found"), false);

      reopenAll();
      await refresh();
      await waitForDom(doc, "empty state appears after restore and Refresh", () =>
        (doc.body.textContent ?? "").includes("No plugins found"),
      );
      assert.equal((doc.body.textContent ?? "").includes("Could not read config.toml"), false);
    } finally {
      reopenAll();
    }
  }

  {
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
        const codexFile = path.join(homes.codex, "config.toml");
        fs.writeFileSync(codexFile, "");
        fs.writeFileSync(path.join(homes.claude, "settings.json"), JSON.stringify({ enabledPlugins: { "pd-only@packdeck": true } }));
        fs.writeFileSync(path.join(homes.grok, "config.toml"), "");
        fs.writeFileSync(path.join(homes.gemini, "config.json"), "{}");
        reopens.push(denyRead(codexFile));
        return { homes };
      },
    );
    try {
      nav("skills");
      await waitForDom(doc, "Plugins button", () => doc.querySelector('[data-focus-key="hub-tab:native-plugins"]'));
      doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:native-plugins"]')!.click();
      await waitForDom(doc, "incomplete warning rendered", () => (doc.body.textContent ?? "").includes("Could not read config.toml"));
      const bodyText = doc.body.textContent ?? "";
      assert.match(bodyText, /Plugin list may be incomplete\. Fix what is named below, then choose Refresh under View\./);
      assert.equal(bodyText.includes("No plugins but Packdeck's own"), false);
    } finally {
      reopenAll();
    }
  }

  {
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
        fs.writeFileSync(path.join(homes.claude, "settings.json"), "{ invalid json");
        fs.writeFileSync(path.join(homes.codex, "config.toml"), "");
        fs.writeFileSync(path.join(homes.grok, "config.toml"), "");
        fs.writeFileSync(path.join(homes.gemini, "config.json"), "{}");
        return { homes };
      },
    );
    nav("skills");
    await waitForDom(doc, "Plugins button", () => doc.querySelector('[data-focus-key="hub-tab:native-plugins"]'));
    doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:native-plugins"]')!.click();
    await waitForDom(doc, "invalid JSON warning rendered", () => (doc.body.textContent ?? "").includes("Invalid JSON in settings.json"));
    const bodyText = doc.body.textContent ?? "";
    assert.match(bodyText, /Plugin list may be incomplete\. Fix what is named below, then choose Refresh under View\./);
    assert.equal(bodyText.includes("Restore access"), false);
    assert.equal(bodyText.includes("No plugins found"), false);
  }
});

// Intent (PACK-1239): when an agent settings file cannot be read, the Plugins list shows installed plugins
// from that agent as Unknown with a could-not-read Details State line instead of On, Off, or without-entry claims,
// keeps readable agents unaffected, and recovers configured On/Off states after Refresh.
test("Third-party plugins tab shows installed plugins as Unknown with could-not-read State when agent settings cannot be read", { skip: readsEverything }, async (t) => {
  const reopens = new Map<string, () => void>();
  const reopenKey = (key: string) => {
    reopens.get(key)?.();
    reopens.delete(key);
  };
  const reopenAll = () => {
    for (const fn of reopens.values()) fn();
    reopens.clear();
  };
  t.after(reopenAll);

  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, "utf8");
  };

  const { doc, nav, refresh } = await setup(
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
      const defaultOffRoot = path.join(homes.claude, "plugins", "cache", "team", "default-off", "1.0.0");
      write(path.join(defaultOffRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "default-off", version: "1.0.0", defaultEnabled: false }));
      write(path.join(defaultOffRoot, "skills", "opt-in", "SKILL.md"), "---\nname: opt-in\n---\n");

      const normalRoot = path.join(homes.claude, "plugins", "cache", "team", "review-tools", "1.0.0");
      write(path.join(normalRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "review-tools", version: "1.0.0" }));
      write(path.join(normalRoot, "skills", "tidy", "SKILL.md"), "---\nname: tidy\n---\n");

      const skillsDirRoot = path.join(homes.claude, "skills", "gamma-pack");
      write(path.join(skillsDirRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "gamma-pack", version: "2.0.0" }));
      write(path.join(skillsDirRoot, "skills", "gamma-skill", "SKILL.md"), "---\nname: gamma-skill\n---\n");

      write(path.join(homes.claude, "plugins", "installed_plugins.json"), JSON.stringify({
        version: 2,
        plugins: {
          "default-off@team": [{ scope: "user", installPath: defaultOffRoot, version: "1.0.0" }],
          "review-tools@team": [{ scope: "user", installPath: normalRoot, version: "1.0.0" }],
        },
      }));
      const claudeSettings = path.join(homes.claude, "settings.json");
      write(claudeSettings, JSON.stringify({
        enabledPlugins: {
          "default-off@team": true,
          "review-tools@team": true,
          "gamma-pack@skills-dir": false,
        },
      }));

      const codexRoot = path.join(homes.codex, "plugins", "cache", "community", "codex-lint", "1.0.0");
      write(path.join(codexRoot, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "codex-lint", version: "1.0.0" }));
      write(path.join(codexRoot, "skills", "lint-check", "SKILL.md"), "---\nname: lint-check\n---\n");
      const codexSettings = path.join(homes.codex, "config.toml");
      write(codexSettings, '[plugins."codex-lint@community"]\nenabled = true\n');

      const grokRoot = path.join(homes.grok, "plugins", "grok-muted");
      write(path.join(grokRoot, ".grok-plugin", "plugin.json"), JSON.stringify({ name: "grok-muted", version: "1.0.0" }));
      write(path.join(grokRoot, "skills", "grok-skill", "SKILL.md"), "---\nname: grok-skill\n---\n");
      const grokSettings = path.join(homes.grok, "config.toml");
      write(grokSettings, '[plugins]\ndisabled = ["grok-muted"]\n');

      const agyRoot = path.join(homes.gemini, "plugins", "agy-companion");
      write(path.join(agyRoot, "plugin.json"), JSON.stringify({ name: "agy-companion", version: "1.0.0" }));
      write(path.join(agyRoot, "skills", "agy-skill", "SKILL.md"), "---\nname: agy-skill\n---\n");
      const agySettings = path.join(homes.gemini, "config.json");
      write(agySettings, JSON.stringify({ plugins: { "agy-companion": { enabled: false } } }));

      reopens.set("claude", denyRead(claudeSettings));
      reopens.set("codex", denyRead(codexSettings));
      reopens.set("grok", denyRead(grokSettings));
      reopens.set("antigravity", denyRead(agySettings));
      return { homes };
    },
  );

  try {
    nav("skills");
    await waitForDom(doc, "Plugins button", () => doc.querySelector('[data-focus-key="hub-tab:native-plugins"]'));
    doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:native-plugins"]')!.click();
    await waitForDom(doc, "all six installed plugins rendered", () =>
      doc.querySelectorAll("[data-native-plugin]").length === 6,
    );

    const cardStates = () => {
      const counts = { On: 0, Off: 0, Unknown: 0 };
      for (const card of doc.querySelectorAll("[data-native-plugin]")) {
        const badge = [...card.querySelectorAll("span")].find((node) => node.textContent === "On" || node.textContent === "Off" || node.textContent === "Unknown");
        if (badge?.textContent && badge.textContent in counts) counts[badge.textContent as keyof typeof counts] += 1;
      }
      return counts;
    };

    const bodyText = doc.body.textContent ?? "";
    assert.match(bodyText, /Plugin list may be incomplete\. Fix what is named below, then choose Refresh under View\./);
    assert.deepEqual(cardStates(), { On: 0, Off: 0, Unknown: 6 });
    assert.equal(bodyText.includes("Manifest defaultEnabled is false"), false);
    assert.equal(bodyText.includes("without an explicit enabledPlugins entry"), false);
    assert.equal(bodyText.includes("without an explicit config.toml entry"), false);
    assert.equal(bodyText.includes("Enabled by presence in ~/.claude/skills"), false);
    assert.equal(bodyText.includes("not disabled in config.toml"), false);
    assert.equal(bodyText.includes("no explicit disable in config.json"), false);

    const expectedDetails: Array<[string, string]> = [
      ["antigravity:agy-companion", "State: Could not read config.json"],
      ["claude:default-off@team", "State: Could not read settings.json"],
      ["claude:gamma-pack@skills-dir", "State: Could not read settings.json"],
      ["claude:review-tools@team", "State: Could not read settings.json"],
      ["codex:codex-lint@community", "State: Could not read config.toml"],
      ["grok:grok-muted", "State: Could not read config.toml"],
    ];
    for (const [id, detail] of expectedDetails) {
      const cardText = doc.querySelector(`[data-native-plugin="${id}"]`)?.textContent ?? "";
      assert.match(cardText, /Unknown/, `${id} badge should be Unknown`);
      assert.ok(cardText.includes(detail), `${id} should include "${detail}", got: ${cardText}`);
    }

    reopenKey("claude");
    reopenKey("codex");
    reopenKey("grok");
    await refresh();
    await waitForDom(doc, "only Antigravity stays unknown after reopening other agents", () => {
      const counts = cardStates();
      return counts.On === 3 && counts.Off === 2 && counts.Unknown === 1;
    });
    assert.match(doc.querySelector('[data-native-plugin="antigravity:agy-companion"]')?.textContent ?? "", /State: Could not read config\.json/);
    assert.match(doc.querySelector('[data-native-plugin="claude:default-off@team"]')?.textContent ?? "", /Enabled in settings\.json enabledPlugins/);
    assert.match(doc.querySelector('[data-native-plugin="codex:codex-lint@community"]')?.textContent ?? "", /Enabled in config\.toml/);
    assert.match(doc.querySelector('[data-native-plugin="grok:grok-muted"]')?.textContent ?? "", /Disabled in config\.toml \[plugins\]\.disabled/);

    reopenAll();
    await refresh();
    await waitForDom(doc, "configured states recover after Refresh", () => {
      const counts = cardStates();
      const text = doc.body.textContent ?? "";
      return counts.On === 3 && counts.Off === 3 && counts.Unknown === 0 && !text.includes("Could not read");
    });
    assert.match(doc.querySelector('[data-native-plugin="antigravity:agy-companion"]')?.textContent ?? "", /Disabled in config\.json plugins/);
  } finally {
    reopenAll();
  }
});

// Intent: when an agent's own folder cannot be opened, the Instructions list shows its instruction file as Unreadable
// with the reason instead of No file, displays the rules folder warnings, keeps unreadable files visible under Only
// files that exist while hiding genuinely missing files, and clears warnings after reopen and Refresh.
test("Instructions tab shows closed agent folders as Unreadable with rules warnings and clears after reopen and Refresh", { skip: readsEverything || (process.platform === "win32" && "Windows lets a path pass through a folder it may not list") }, async (t) => {
  const reopeners: Array<() => void> = [];
  const reopenAll = () => {
    while (reopeners.length > 0) reopeners.pop()!();
  };
  t.after(reopenAll);

  try {
    const { doc, nav, button, refresh } = await setup(
      t,
      (_name, result) => result,
      (dir) => {
        const homes = {
          packdeck: path.join(dir, "packdeck"),
          claude: path.join(dir, ".claude"),
          codex: path.join(dir, ".codex"),
          gemini: path.join(dir, ".gemini", "config"),
          grok: path.join(dir, ".grok"),
          copilot: path.join(dir, ".copilot"),
          cursor: path.join(dir, ".cursor"),
          pi: path.join(dir, ".pi", "agent"),
          userHome: dir,
          skillRoots: [],
        };
        fs.mkdirSync(path.join(homes.claude, "rules"), { recursive: true });
        fs.writeFileSync(path.join(homes.claude, "CLAUDE.md"), "# Claude\nKeep tests deterministic.\n");
        fs.writeFileSync(path.join(homes.claude, "rules", "security.md"), "---\ndescription: Security\n---\nNever log secrets.\n");
        fs.mkdirSync(path.join(homes.cursor, "rules"), { recursive: true });
        fs.writeFileSync(path.join(homes.cursor, "rules", "style.mdc"), "---\ndescription: Style\n---\nKeep functions small.\n");
        fs.mkdirSync(homes.pi, { recursive: true });
        fs.writeFileSync(path.join(homes.pi, "AGENTS.md"), "# Pi\nCheck edge cases.\n");
        fs.mkdirSync(homes.codex, { recursive: true });
        fs.writeFileSync(path.join(homes.codex, "AGENTS.md"), "# Codex\nRun checks before pushing.\n");

        reopeners.push(denyRead(homes.claude));
        reopeners.push(denyRead(homes.cursor));
        reopeners.push(denyRead(homes.pi));
        return { homes };
      },
    );

    nav("skills");
    await waitForDom(doc, "Instructions button", () => doc.querySelector('[data-focus-key="hub-tab:instructions"]'));
    doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:instructions"]')!.click();

    await waitForDom(doc, "closed Claude instruction warning rendered", () =>
      doc.querySelector('[data-instruction-file="global:claude:CLAUDE.md"]')?.textContent?.includes("Could not be read (EACCES)"),
    );

    const claudeRow = doc.querySelector('[data-instruction-file="global:claude:CLAUDE.md"]')!;
    const claudeCells = [...claudeRow.querySelectorAll("td")];
    assert.match(claudeCells[0]?.textContent ?? "", /Could not be read \(EACCES\)/);
    assert.equal(claudeCells[3]?.textContent?.trim(), "Unreadable", "closed Claude Weight cell shows Unreadable");
    assert.equal(claudeCells[4]?.textContent?.trim(), "Unreadable", "closed Claude Status cell shows Unreadable");
    assert.equal((claudeRow.textContent ?? "").includes("No file"), false, "closed Claude row must not say No file");

    const piRow = doc.querySelector('[data-instruction-file="global:pi:AGENTS.md"]')!;
    const piCells = [...piRow.querySelectorAll("td")];
    assert.match(piCells[0]?.textContent ?? "", /Could not be read \(EACCES\)/);
    assert.equal(piCells[3]?.textContent?.trim(), "Unreadable", "closed Pi Weight cell shows Unreadable");
    assert.equal(piCells[4]?.textContent?.trim(), "Unreadable", "closed Pi Status cell shows Unreadable");
    assert.equal((piRow.textContent ?? "").includes("No file"), false, "closed Pi row must not say No file");

    const grokRow = doc.querySelector('[data-instruction-file="global:grok:AGENTS.md"]')!;
    const grokCells = [...grokRow.querySelectorAll("td")];
    assert.equal(grokCells[3]?.textContent?.trim(), "—", "missing Grok Weight cell shows dash");
    assert.equal(grokCells[4]?.textContent?.trim(), "No file", "missing Grok Status cell shows No file");

    const bodyText = doc.body.textContent ?? "";
    assert.match(bodyText, /Could not read rules folder: ~\/\.claude\/rules \(EACCES\)/);
    assert.match(bodyText, /Could not read rules folder: ~\/\.cursor\/rules \(EACCES\)/);

    button("Only files that exist").click();
    await waitForDom(doc, "Only files that exist hides missing Grok row", () => !doc.querySelector('[data-instruction-file="global:grok:AGENTS.md"]'));
    assert.ok(doc.querySelector('[data-instruction-file="global:claude:CLAUDE.md"]'), "Only files that exist keeps unreadable Claude row");
    assert.ok(doc.querySelector('[data-instruction-file="global:pi:AGENTS.md"]'), "Only files that exist keeps unreadable Pi row");
    assert.ok(doc.querySelector('[data-instruction-file="global:codex:AGENTS.md"]'), "Only files that exist keeps readable Codex row");

    reopenAll();
    await refresh();

    await waitForDom(doc, "warnings clear and rules appear after reopen and Refresh", () => {
      const claude = doc.querySelector('[data-instruction-file="global:claude:CLAUDE.md"]')?.textContent ?? "";
      const rule = doc.querySelector('[data-instruction-file="rule:claude:security.md"]');
      const cursorRule = doc.querySelector('[data-instruction-file="rule:cursor:style.mdc"]');
      return /\d+\s+B/.test(claude) && !claude.includes("Unreadable") && Boolean(rule) && Boolean(cursorRule) && !(doc.body.textContent ?? "").includes("Could not read rules folder");
    });
  } finally {
    reopenAll();
  }
});

test("Library names a failed read on open and Refresh, then clears the alert once the file is readable", { skip: readsEverything }, async (t) => {
  for (const [relative, problem] of [
    ["claude/plugins/installed_plugins.json", "unreadable"],
    ["codex/config.toml", "unreadable"],
    ["claude/settings.json", "invalid JSON"],
    ["codex/config.toml", "folder"],
  ]) {
    let restore: () => void;
    const { doc, nav, button, refresh, dir } = await setup(t, undefined, (root) => {
      const claude = path.join(root, "claude");
      const skills = path.join(claude, "skills");
      fs.mkdirSync(path.join(skills, "workbench"), { recursive: true });
      fs.writeFileSync(path.join(skills, "workbench", "SKILL.md"), "---\nname: workbench\ndescription: Collect the notes for a review.\n---\n");
      const file = path.join(root, relative);
      if (relative.endsWith("installed_plugins.json")) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ version: 2, plugins: {} }));
      }
      if (problem === "unreadable") {
        restore = denyRead(file);
      } else {
        const original = fs.readFileSync(file);
        if (problem === "folder") {
          fs.unlinkSync(file);
          fs.mkdirSync(file);
        } else fs.writeFileSync(file, "{ invalid json");
        restore = () => {
          if (problem === "folder") fs.rmdirSync(file);
          fs.writeFileSync(file, original);
        };
      }
      return { homes: {
        packdeck: path.join(root, "packdeck"), claude, codex: path.join(root, "codex"), gemini: path.join(root, "gemini"), grok: path.join(root, "grok"),
        skillRoots: [{ id: "claude", path: skills, harnesses: ["claude"], configHarnesses: ["claude"] }],
      } };
    });
    const alert = () => doc.querySelector("#messages .error .text")?.textContent?.trim() ?? "";
    const idle = () => doc.querySelector('#app[aria-busy="false"]');
    try {
      if (problem === "invalid JSON") await showDetails(doc);
      nav("skills");
      await waitForDom(doc, `Library names ${relative}`, () => idle() && alert());
      const message = alert();
      assert.ok(message.includes(path.join(dir, relative)), message);
      assert.ok(message.includes(`${path.basename(relative)} could not be read`), message);
      assert.doesNotMatch(message, /was not written/i);

      const row = (folder: string) => doc.querySelector<HTMLElement>(`[data-skill-key="installed:claude:${folder}"]`);
      assert.ok(row("workbench"), "Library keeps the readable skill beside the failed read");
      assert.ok(doc.querySelector('[data-skill-key="matt:skills/tdd"]'), "Skills from added packs stay visible too");
      if (problem === "invalid JSON") {
        assert.match(row("workbench")!.textContent!, /Locked/);
        const flatSwitch = row("workbench")!.querySelector<HTMLButtonElement>('[role="switch"]')!;
        assert.equal(flatSwitch.disabled, true);
        assert.equal(flatSwitch.getAttribute("aria-checked"), "false");
        const panel = await openItem(doc, row("workbench"));
        assert.match(panel.querySelector('[data-testid="skill-state"]')!.textContent!, /^Read-only/);
        await closePanel(doc);
        await chooseMenu(doc, "View", "Group by agent or pack");
        await waitForDom(doc, "grouped installed:claude heading", () => doc.querySelector('[data-pack-heading="installed:claude"]'));
        const groupedSwitch = row("workbench")!.querySelector<HTMLButtonElement>('[role="switch"]')!;
        assert.equal(groupedSwitch.disabled, true, "Group by agent or pack must respect the same lock as the flat list");
        assert.equal(groupedSwitch.getAttribute("aria-checked"), "false");
        assert.match(row("workbench")!.textContent!, /Locked/);
        await chooseMenu(doc, "View", "Group by agent or pack");
      }
      const skills = path.join(dir, "claude", "skills");
      // Only a new scan can show a renamed folder; redisplaying the previous snapshot would keep the old key.
      fs.renameSync(path.join(skills, "workbench"), path.join(skills, "review"));
      button("View").click();
      const refreshItem = () => [...doc.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find((node) => node.textContent?.trim() === "Refresh");
      await waitForDom(doc, "Refresh in View", refreshItem);
      refreshItem()!.click();
      assert.equal(alert(), "", "the previous error must not count as a fresh result");
      await waitForDom(doc, `Refresh reports ${relative} again`, () => idle() && alert());
      assert.equal(alert(), message);
      assert.ok(row("review") && !row("workbench"), "Refresh follows the current skill folder, not the last snapshot");
      if (problem === "invalid JSON") {
        button("Dismiss settings error").click();
        await waitForDom(doc, "Dismissing the notice keeps the skill", () => !alert() && row("review"));
        await refresh();
        await waitForDom(doc, "Refresh checks even a dismissed failure", () => idle() && alert() === message);
      }
    } finally {
      restore!();
    }
    await refresh();
    await waitForDom(doc, `Refresh recovers after fixing ${relative}`, () => idle() && !alert());
  }
});
// Library can show these rows before their state is known, but Off requires a confirmed exclusion.
for (const [tab, item] of [["hooks", "npm run verify"], ["agents", "reviewer"]]) {
  test(`Library excludes unknown ${tab} from Off and includes confirmed exclusions`, { skip: readsEverything }, async (t) => {
    const { doc, dir, nav, refresh } = await setup(t, undefined, (root) => {
      const grok = path.join(root, "grok");
      for (const folder of ["agents", "hooks"]) fs.mkdirSync(path.join(grok, folder));
      fs.writeFileSync(path.join(grok, "config.toml"), 'allow_managed_hooks_only = true\n[subagents.toggle]\nreviewer = false\n');
      fs.writeFileSync(path.join(grok, "agents/reviewer.md"), "---\nname: reviewer\ndescription: Check the release notes.\n---\nRead the patch.\n");
      fs.writeFileSync(path.join(grok, "hooks/verify.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "npm run verify" }] }] } }));
      return {};
    });
    const reopen = denyRead(path.join(dir, "grok/config.toml"));
    const content = () => doc.querySelector("#content")!.textContent!;
    try {
      await showDetails(doc);
      nav("skills");
      await refresh();
      await waitForDom(doc, "Read error", () => doc.querySelector("#messages .error"));
      doc.querySelector<HTMLButtonElement>(`[data-focus-key="hub-tab:${tab}"]`)!.click();
      await waitForDom(doc, `${tab} item rendered`, () => content().includes(item));
      assert.match(content(), /Read-only/);
      const selector = tab === "hooks" ? "[data-hook-id]" : "[data-agent-id]";
      const stateId = tab === "hooks" ? "hook-state" : "agent-state";
      const unknownPanel = await openItem(doc, doc.querySelector(selector));
      assert.match(unknownPanel.querySelector(`[data-testid="${stateId}"]`)!.textContent!, /^Read-only/);
      await closePanel(doc);
      await chooseFilter(doc, "Filter by status", "off");
      assert.ok(!content().includes(item), "Unknown is not off");
    } finally {
      reopen();
    }
    await refresh();
    await waitForDom(doc, "Refresh confirms the exclusion", () => content().includes(item) && !doc.querySelector("#messages .error"));
    assert.match(content(), /Off in the agent's settings/);
    const selector = tab === "hooks" ? "[data-hook-id]" : "[data-agent-id]";
    const stateId = tab === "hooks" ? "hook-state" : "agent-state";
    const offPanel = await openItem(doc, doc.querySelector(selector));
    assert.match(offPanel.querySelector(`[data-testid="${stateId}"]`)!.textContent!, /^Off/);
    await closePanel(doc);
  });
}

// A system skill is protected from bulk switches, not from its own supported Codex switch.
test("Library keeps a readable system skill switch in Group by agent or pack", async (t) => {
  const { doc, nav } = await setup(t, undefined, (root) => {
    const homes = defaultHomes(root);
    const dir = path.join(homes.codex, "skills/.system/review");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: review\ndescription: Review the patch.\n---\n");
    return { homes };
  });
  nav("skills");
  await chooseMenu(doc, "View", "Group by agent or pack");
  await waitForDom(doc, "grouped installed:codex heading", () => doc.querySelector('[data-pack-heading="installed:codex"]'));
  const control = doc.querySelector<HTMLButtonElement>('[data-skill-key="installed:codex:.system/review"] [role="switch"]')!;
  assert.ok(control);
  assert.equal(control.disabled, false);
  assert.equal(control.getAttribute("aria-checked"), "true");
});

// Intent: when a folder inside ~/.claude/rules or ~/.cursor/rules is a link, the Instructions tab lists the rules it
// leads to or names the folder and says why they were left out, and clears a closed-folder warning after reopen and Refresh.
test("Instructions tab lists rules in linked subfolders, names excluded linked subfolders, and updates after reopen and Refresh", { skip: readsEverything }, async (t) => {
  let reopenLocked: (() => void) | undefined;
  let outsideDir = "";
  const reopenAll = () => {
    reopenLocked?.();
    reopenLocked = undefined;
  };
  t.after(() => {
    reopenAll();
    if (outsideDir) fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  try {
    const { doc, nav, refresh } = await setup(
      t,
      (_name, result) => result,
      (dir) => {
        const homes = {
          packdeck: path.join(dir, "packdeck"),
          claude: path.join(dir, "claude"),
          codex: path.join(dir, "codex"),
          gemini: path.join(dir, "gemini"),
          grok: path.join(dir, "grok"),
          cursor: path.join(dir, "cursor"),
          userHome: dir,
          skillRoots: [],
        };
        outsideDir = fs.mkdtempSync(path.join(path.dirname(dir), "packdeck-ui-rules-outside-"));
        fs.writeFileSync(path.join(outsideDir, "secret.md"), "# Outside\n");

        const sharedClaude = path.join(dir, "shared-claude-rules");
        fs.mkdirSync(sharedClaude, { recursive: true });
        fs.writeFileSync(path.join(sharedClaude, "security.md"), "---\ndescription: Shared Claude security\n---\nNever log secrets.\n");

        const sharedCursor = path.join(dir, "shared-cursor-rules");
        fs.mkdirSync(sharedCursor, { recursive: true });
        fs.writeFileSync(path.join(sharedCursor, "style.mdc"), "---\ndescription: Shared Cursor style\nalwaysApply: true\n---\nUse tokens.\n");

        const locked = path.join(dir, "locked-rules");
        fs.mkdirSync(locked, { recursive: true });
        fs.writeFileSync(path.join(locked, "private.md"), "# Private rule\n");

        const claudeRules = path.join(homes.claude, "rules");
        const cursorRules = path.join(homes.cursor, "rules");
        fs.mkdirSync(claudeRules, { recursive: true });
        fs.mkdirSync(cursorRules, { recursive: true });

        const dirLinkType = process.platform === "win32" ? "junction" : "dir";
        fs.symlinkSync(sharedClaude, path.join(claudeRules, "shared"), dirLinkType);
        fs.symlinkSync(path.join(dir, "missing-rules"), path.join(claudeRules, "retired"), dirLinkType);
        fs.symlinkSync(locked, path.join(claudeRules, "locked"), dirLinkType);
        fs.symlinkSync(claudeRules, path.join(claudeRules, "loop"), dirLinkType);
        fs.symlinkSync(outsideDir, path.join(claudeRules, "outside"), dirLinkType);
        fs.symlinkSync(sharedCursor, path.join(cursorRules, "shared"), dirLinkType);

        reopenLocked = denyRead(locked);
        return { homes };
      },
    );

    nav("skills");
    await waitForDom(doc, "Instructions tab", () => doc.querySelector('[data-focus-key="hub-tab:instructions"]'));
    doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:instructions"]')!.click();

    await waitForDom(doc, "Linked subfolder rules rendered", () =>
      Boolean(doc.querySelector('[data-instruction-file="rule:claude:shared/security.md"]'))
      && Boolean(doc.querySelector('[data-instruction-file="rule:cursor:shared/style.mdc"]')),
    );

    const claudeRuleRow = doc.querySelector('[data-instruction-file="rule:claude:shared/security.md"]')!;
    assert.match(claudeRuleRow.textContent ?? "", /Shared Claude security/);
    const cursorRuleRow = doc.querySelector('[data-instruction-file="rule:cursor:shared/style.mdc"]')!;
    assert.match(cursorRuleRow.textContent ?? "", /Shared Cursor style/);

    const bannerText = doc.querySelector('[role="alert"]')?.textContent ?? "";
    assert.match(bannerText, /Broken symlink for rules folder: ~\/claude\/rules\/retired/);
    assert.match(bannerText, /Could not list rules folder: ~\/claude\/rules\/locked \((EACCES|EPERM)\)/);
    assert.match(bannerText, /Skipped rules folder symlink loop: ~\/claude\/rules\/loop/);
    assert.match(bannerText, /Skipped rules folder outside home directories: ~\/claude\/rules\/outside/);

    reopenAll();
    await refresh();

    await waitForDom(doc, "Unlocked rule appears after Refresh", () =>
      Boolean(doc.querySelector('[data-instruction-file="rule:claude:locked/private.md"]')),
    );
    const updatedBanner = doc.querySelector('[role="alert"]')?.textContent ?? "";
    assert.equal(updatedBanner.includes("locked ("), false);
  } finally {
    reopenAll();
  }
});

// VISION.md: a file Packdeck cannot read is left alone "and says so". A type the person has none of has no button, so
// Instructions has to stay while it holds the only notice about a rules folder Packdeck could not open.
test("the Instructions button stays with no instruction file while a rules folder is closed, names the folder, and goes once it opens", { skip: readsEverything }, async (t) => {
  let reopen = () => {};
  try {
    const { doc, nav, refresh } = await setup(t, undefined, (dir) => {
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
      const rules = path.join(homes.claude, "rules");
      fs.mkdirSync(rules, { recursive: true });
      reopen = denyRead(rules);
      return { homes };
    });
    const typeButton = (id: string) => doc.querySelector<HTMLButtonElement>(`[data-focus-key="hub-tab:${id}"]`);
    nav("skills");
    await waitForDom(doc, "the Instructions button", () => typeButton("instructions"));
    typeButton("instructions")!.click();
    await waitForDom(doc, "the notice", () =>
      /Could not list rules folder: ~\/claude\/rules \((EACCES|EPERM)\)/.test(doc.querySelector('.skills-hub [role="alert"]')?.textContent ?? ""));

    reopen();
    await refresh();
    typeButton("skills")!.click();
    await waitForDom(doc, "no Instructions button once the empty folder opens", () => !typeButton("instructions"));
  } finally {
    reopen();
  }
});
