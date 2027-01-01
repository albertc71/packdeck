// Intent: the Hooks list and the Inspector mark a pack's hook that an agent's own settings already run, where they used to
// call it unique, and offer Deduplicate only where it changes something. That holds too where the settings name the
// script through the home folder, which gives the pair two fingerprints, where Antigravity's settings give a tool
// Antigravity's own name (while an event Antigravity lacks is never marked as active in Antigravity), and where both
// start the script directly, which Deduplicate used to leave running twice.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { agents } from "./agent-commands.ts";
import { installStandIns } from "./agent-env.ts";
import { passesThrough } from "./agent-folders.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { setup, waitForDom } from "./panel-setup.ts";

installStandIns("sh", "echo");
const echo = process.env.PATH!.split(path.delimiter).map((folder) => path.join(folder, process.platform === "win32" ? "echo.exe" : "echo")).find((file) => fs.existsSync(file));

test("pack hooks show Duplicate, not loaded until their plugin runs them beside the same settings hooks, however those name the program or every tool, then Duplicate load, with Deduplicate only where it clears that, and Duplicate, on standby once it has the pack's hook stand by", async (t) => {
  const { dir, requests, doc, button, until } = await setup(t, undefined, (dir) => ({
    homes: { packdeck: path.join(dir, "packdeck"), claude: path.join(dir, "claude"), codex: path.join(dir, "codex"), gemini: path.join(dir, "gemini"), grok: path.join(dir, "grok"), skillRoots: [], userHome: dir },
  }));
  const declared = (commands: Record<string, string>) => JSON.stringify({ hooks: { PreToolUse: Object.entries(commands).map(([matcher, command]) => ({ matcher, hooks: [{ type: "command", command }] })) } });
  const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode: 0o755 }); };
  const pack = path.join(dir, "guard"), own = path.join(dir, "own", "check.sh"), script = "#!/usr/bin/env sh\nexit 0\n";
  const claude = path.join(dir, "claude", "settings.json"), codex = path.join(dir, "codex", "hooks.json"), antigravity = path.join(dir, "gemini", "hooks.json");
  write(path.join(pack, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }));
  write(path.join(pack, "hooks", "hooks.json"), declared({ Bash: '"${CLAUDE_PLUGIN_ROOT}/check.sh"', Edit: "echo hi", Read: "echo hi", Write: '"${CLAUDE_PLUGIN_ROOT}/check.sh"', Glob: 'sh "${CLAUDE_PLUGIN_ROOT}/check.sh"', Grep: '"${CLAUDE_PLUGIN_ROOT}/check.sh"', "*": '"${CLAUDE_PLUGIN_ROOT}/check.sh"' }));
  for (const file of [path.join(pack, "check.sh"), own]) write(file, script);
  const agyRead = "view_file|read_file";
  const before = { Write: `sh "${own}"` };
  // On Windows a command that names the home folder is compared as written, so there the settings give the full path.
  const fromHome = process.platform === "win32" ? `"${own}"` : "~/own/check.sh";
  const addSettings = () => {
    write(claude, declared({ ...before, Bash: `"${own}"`, Edit: `"${echo}" hi`, Glob: `sh ${fromHome}`, Grep: fromHome, "": `"${own}"` }));
    write(codex, declared({ Write: `"${own}"` }));
    write(antigravity, declared({ [agyRead]: "echo hi" }));
  };
  requests["packdeck.add"]({ source: pack, folders: [] });
  const packHooks = requests["packdeck.hooks.list"]({ sourceKind: "library" });
  for (const { id, approvalHash } of packHooks) requests["packdeck.part.allow"]({ id, hash: approvalHash! });
  addSettings();
  doc.querySelector<HTMLButtonElement>('#nav [data-focus-key="nav:skills"]')!.click();
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();

  const known = ["Duplicate load", "Duplicate, not loaded", "Duplicate, on standby"];
  const badges = (within: string) => [...doc.querySelectorAll(`${within} [data-slot="badge"]`)].map((badge) => badge.textContent!.trim()).filter((text) => known.includes(text));
  const shows = async (id: string, label: string, offersDeduplicate: boolean) => {
    const card = `.hook-card[data-hook-id="${id}"]`;
    await until(`the list shows ${label}`, () => badges(card).includes(label));
    assert.deepEqual(badges(card), [label]);
    doc.querySelector<HTMLButtonElement>(`${card} [data-focus-key="hook-inspect:${id}"]`)!.click();
    const section = () => [...doc.querySelectorAll(".inspector-drawer section")].find((item) => item.textContent!.includes("Duplicate / shadow status"));
    await waitForDom(doc, "the Inspector's duplicate section", section);
    assert.deepEqual(badges(".inspector-drawer"), [label]);
    assert.equal([...section()!.querySelectorAll("button")].some((item) => item.textContent!.trim() === "Deduplicate"), offersDeduplicate, `${id}: ${label}`);
    button("Close inspector").click();
    await waitForDom(doc, "the Inspector closes", () => !doc.querySelector(".inspector-drawer"));
  };
  button("Refresh").click();
  for (const { id } of packHooks) await shows(id, "Duplicate, not loaded", false);
  write(claude, declared(before));
  for (const file of [codex, antigravity]) fs.rmSync(file);
  requests["packdeck.profile.create"]({ name: "Work" });
  requests["packdeck.profile.add"]({ name: "Work", pack: "guard" });
  requests["packdeck.profile.switch"]({ name: "Work", enabled: true });
  fs.cpSync(path.join(dir, "packdeck", "generated", "marketplace", "plugins", "pd-work"), path.join(dir, "gemini", "plugins", "pd-work"), { recursive: true });
  addSettings();
  button("Refresh").click();
  // The settings start the pack's script directly in Claude Code for Bash, for Grep and for every tool, which the pack writes
  // as *, and in Codex for Write, which the switch left out for Claude Code alone. On Windows the agent's shell picks the
  // program for them, so Deduplicate keeps both there. It never changes Antigravity's copy.
  const direct = process.platform !== "win32";
  const offers: Record<string, boolean> = { "*": direct, Bash: direct, Edit: true, Glob: true, Grep: direct, Read: false, Write: direct };
  const twice = requests["packdeck.hooks.list"]({}).filter(({ duplicateStatus }) => duplicateStatus.status === "active-duplicate");
  assert.deepEqual(twice.map(({ sourceKind, matcher }) => `${sourceKind} ${matcher || "*"}`).sort(), ["installed", "library"].flatMap((kind) => Object.keys(offers).map((matcher) => `${kind} ${kind === "installed" && matcher === "Read" ? agyRead : matcher}`)).sort());
  for (const { id, matcher } of twice) await shows(id, "Duplicate load", offers[matcher === agyRead ? "Read" : matcher || "*"]);
  requests["packdeck.dedupe"]({ fix: true });
  button("Refresh").click();
  const after = (matcher: string) => matcher === "Read" || !offers[matcher] ? "Duplicate load" : ["Edit", "Glob"].includes(matcher) ? "Duplicate, not loaded" : "Duplicate, on standby";
  for (const { id, matcher } of packHooks) await shows(id, after(matcher || "*"), false);

  // Even after deleting the pack, its old Antigravity copy still runs the hook and Deduplicate cannot remove it.
  requests["packdeck.profile.remove"]({ name: "Work", pack: "guard" });
  requests["packdeck.pack.remove"]({ pack: "guard" });
  button("Refresh").click();
  const personal = twice.find((hook) => hook.matcher === agyRead)!;
  await until("the pack is gone from Hooks", () => !doc.querySelector(`[data-hook-id="${packHooks[0].id}"]`) && doc.querySelector(`[data-hook-id="${personal.id}"]`));
  await shows(personal.id, "Duplicate load", false);
});

// Intent source: the report that Codex runs a hook twice after it could not install a profile again. Deduplicate must then
// say what is left without calling Codex's copy of the profile, which Packdeck had installed, a manual one.
test("Deduplicate says how many duplicate loads remain when Codex's old copy still holds your hook, and Home's Show lists that copy", async (t) => {
  const refused: { agent?: string } = {};
  const sent: string[] = [];
  const addCalls = () => sent.filter((line) => line === "codex add pd-work@packdeck").length;
  const { dir, requests, doc, refresh } = await setup(t, undefined, (dir) => {
    const homes = { packdeck: path.join(dir, "packdeck"), claude: path.join(dir, "claude"), codex: path.join(dir, "codex"), gemini: path.join(dir, "gemini"), grok: path.join(dir, "grok"), skillRoots: [] };
    return { homes, registerWithCli: true, runner: agents(homes, refused, sent) };
  });
  const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  const declared = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo hi" }] }] } });
  const pack = path.join(dir, "guard");
  write(path.join(pack, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }));
  write(path.join(pack, "hooks", "hooks.json"), declared);
  requests["packdeck.add"]({ source: pack, folders: [] });
  for (const { id, approvalHash } of requests["packdeck.hooks.list"]({ sourceKind: "library" })) requests["packdeck.part.allow"]({ id, hash: approvalHash! });
  requests["packdeck.profile.create"]({ name: "Work" });
  requests["packdeck.profile.add"]({ name: "Work", pack: "guard" });
  requests["packdeck.profile.switch"]({ name: "Work", enabled: true });
  refused.agent = "codex";
  write(path.join(dir, "codex", "hooks.json"), declared);
  refresh();
  const press = async (key: string) => {
    await waitForDom(doc, `${key}, to press`, () => doc.querySelector(`[data-focus-key="${key}"]:not(:disabled)`));
    doc.querySelector<HTMLButtonElement>(`[data-focus-key="${key}"]`)!.click();
  };
  await press("dedupe-details-toggle");
  await waitForDom(doc, "Show to name the copy", () => doc.querySelector('[data-testid="dedupe-details"]')?.textContent?.includes("The copy of pd-work installed in Codex still carries hook"));
  assert.equal(addCalls(), 1);
  await press("dedupe-fix");
  const said = () => doc.querySelector("#messages")?.textContent ?? "";
  await waitForDom(doc, "what Deduplicate did", () => said().includes("Deduplication"));
  assert.equal(addCalls(), 2);
  assert.match(said(), /Deduplication applied\. 1 duplicate load and 0 shadowed items remain\. Open Home to see why\./);
  assert.match(doc.querySelector('[data-testid="dedupe-details"]')?.textContent ?? "", /The copy of pd-work installed in Codex still carries hook/);
});
test("the Hooks list and Inspector never mark a pack hook as active in Antigravity for an event Antigravity lacks", async (t) => {
  const { dir, requests, doc, button, until } = await setup(t, undefined, (dir) => ({
    homes: { packdeck: path.join(dir, "packdeck"), claude: path.join(dir, "claude"), codex: path.join(dir, "codex"), gemini: path.join(dir, "gemini"), grok: path.join(dir, "grok"), skillRoots: [], userHome: dir },
  }));
  const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode: 0o755 }); };
  const pack = path.join(dir, "guard");
  const claude = path.join(dir, "claude", "settings.json");
  const antigravity = path.join(dir, "gemini", "hooks.json");
  write(path.join(pack, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }));
  write(path.join(pack, "hooks", "hooks.json"), JSON.stringify({
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo pre-ui" }] }],
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo prompt-ui" }] }],
    },
  }));
  write(antigravity, JSON.stringify({
    hooks: {
      PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "echo pre-ui" }] }],
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo prompt-ui" }] }],
    },
  }));
  requests["packdeck.add"]({ source: pack, folders: [] });
  const packHooks = requests["packdeck.hooks.list"]({ sourceKind: "library" });
  for (const { id, approvalHash } of packHooks) requests["packdeck.part.allow"]({ id, hash: approvalHash! });
  const preHook = packHooks.find((item) => item.rawEvent === "PreToolUse")!;
  const promptHook = packHooks.find((item) => item.rawEvent === "UserPromptSubmit")!;

  doc.querySelector<HTMLButtonElement>('#nav [data-focus-key="nav:skills"]')!.click();
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();

  const known = ["Duplicate load", "Duplicate, not loaded"];
  const badges = (within: string) => [...doc.querySelectorAll(`${within} [data-slot="badge"]`)].map((badge) => badge.textContent!.trim()).filter((text) => known.includes(text));
  const duplicateSection = () => [...doc.querySelectorAll(".inspector-drawer section")].find((item) => item.textContent!.includes("Duplicate / shadow status"));

  button("Refresh").click();
  await until("supported PreToolUse hook shows Duplicate, not loaded", () => badges(`.hook-card[data-hook-id="${preHook.id}"]`).includes("Duplicate, not loaded"));
  assert.deepEqual(badges(`.hook-card[data-hook-id="${promptHook.id}"]`), []);

  doc.querySelector<HTMLButtonElement>(`.hook-card[data-hook-id="${promptHook.id}"] [data-focus-key="hook-inspect:${promptHook.id}"]`)!.click();
  await waitForDom(doc, "Inspector opens for UserPromptSubmit hook", () => doc.querySelector('[data-testid="hook-overview"]'));
  assert.deepEqual(badges(".inspector-drawer"), []);
  assert.ok(!duplicateSection(), "UserPromptSubmit Inspector should have no Duplicate / shadow status section");
  button("Close inspector").click();
  await waitForDom(doc, "Inspector closes", () => !doc.querySelector(".inspector-drawer"));

  write(claude, JSON.stringify({
    hooks: {
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo prompt-ui" }] }],
    },
  }));
  button("Refresh").click();
  await until("UserPromptSubmit hook shows Duplicate, not loaded for Claude Code", () => badges(`.hook-card[data-hook-id="${promptHook.id}"]`).includes("Duplicate, not loaded"));
  doc.querySelector<HTMLButtonElement>(`.hook-card[data-hook-id="${promptHook.id}"] [data-focus-key="hook-inspect:${promptHook.id}"]`)!.click();
  await waitForDom(doc, "Inspector shows duplicate section for Claude Code", duplicateSection);
  assert.deepEqual(badges(".inspector-drawer"), ["Duplicate, not loaded"]);
  const detailText = duplicateSection()!.textContent!;
  assert.match(detailText, /Not loaded in claude, grok, where the same hook is already active from claude/);
  assert.doesNotMatch(detailText, /\b(?:antigravity|gemini)\b/);
  button("Close inspector").click();
  await waitForDom(doc, "Inspector closes after Claude check", () => !doc.querySelector(".inspector-drawer"));
});

// Intent: when a pack's hook changes after its yes while Claude Code's or Grok Build's plugin still holds the old hook,
// the Hooks page and Inspector flag a personal hook running that old hook and offer Deduplicate, do not flag a personal
// hook running the edited library script instead, and clear the warning once Deduplicate rebuilds the plugin.
test("Hooks page and Inspector mark a personal hook beside a changed pack's old Claude Code and Grok Build copies, omit false matches, and clear after Deduplicate", async (t) => {
  const { dir, requests, doc, button, until } = await setup(t, undefined, (dir) => ({
    homes: { packdeck: path.join(dir, "packdeck"), claude: path.join(dir, "claude"), codex: path.join(dir, "codex"), gemini: path.join(dir, "gemini"), grok: path.join(dir, "grok"), skillRoots: [], userHome: dir },
  }));
  const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode: 0o755 }); };
  const declared = (command: string) => ({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] } });
  const old = "#!/usr/bin/env sh\nexit 0\n", edited = "#!/usr/bin/env sh\nexit 1\n";
  const pack = path.join(dir, "guard"), own = path.join(dir, "guard.sh");
  const claude = path.join(dir, "claude", "settings.json"), grok = path.join(dir, "grok", "config.toml");
  write(path.join(pack, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }));
  write(path.join(pack, "hooks", "hooks.json"), JSON.stringify(declared('sh "${CLAUDE_PLUGIN_ROOT}/scripts/guard.sh"')));
  write(path.join(pack, "scripts", "guard.sh"), old);
  requests["packdeck.add"]({ source: pack, folders: [] });
  const [part] = requests["packdeck.hooks.list"]({ sourceKind: "library" });
  requests["packdeck.part.allow"]({ id: part.id, hash: part.approvalHash! });
  requests["packdeck.profile.create"]({ name: "Work" });
  requests["packdeck.profile.add"]({ name: "Work", pack: part.packId! });
  requests["packdeck.profile.switch"]({ name: "Work", enabled: true });

  const baseClaude = JSON.parse(fs.readFileSync(claude, "utf8")) as Record<string, unknown>;
  const libraryScript = path.join(part.pluginRoot!, "scripts", "guard.sh");
  const command = process.platform === "win32" ? `sh "${own}"` : "sh ~/guard.sh";
  write(libraryScript, edited);
  write(own, old);
  write(claude, JSON.stringify({ ...baseClaude, ...declared(command) }, null, 2));

  doc.querySelector<HTMLButtonElement>('#nav [data-focus-key="nav:skills"]')!.click();
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();

  const known = ["Duplicate load", "Duplicate, not loaded"];
  const badges = (within: string) => [...doc.querySelectorAll(`${within} [data-slot="badge"]`)].map((b) => b.textContent!.trim()).filter((text) => known.includes(text));
  const personalId = () => requests["packdeck.hooks.list"]({ sourceKind: "installed" })[0].id;
  const openInspector = async (id: string) => {
    const card = `.hook-card[data-hook-id="${id}"]`;
    await until("the hook card is shown", () => Boolean(doc.querySelector(card)));
    doc.querySelector<HTMLButtonElement>(`${card} [data-focus-key="hook-inspect:${id}"]`)!.click();
    await waitForDom(doc, "Hook overview", () => doc.querySelector(".inspector-drawer")?.textContent?.includes("Hook overview"));
    return [...doc.querySelectorAll(".inspector-drawer section")].find((item) => item.textContent!.includes("Duplicate / shadow status"));
  };
  const closeInspector = async () => {
    button("Close inspector").click();
    await waitForDom(doc, "Inspector closes", () => !doc.querySelector(".inspector-drawer"));
  };

  button("Refresh").click();
  let id = personalId();
  await until("Duplicate load badge appears for both agents", () => badges(`.hook-card[data-hook-id="${id}"]`).includes("Duplicate load"));
  assert.deepEqual(badges(`.hook-card[data-hook-id="${part.id}"]`), []);
  let dupSection = await openInspector(id);
  assert.ok(dupSection);
  assert.match(dupSection.textContent!, /Claude Code's copy of pd-work/);
  assert.match(dupSection.textContent!, /Grok Build terminal's copy of pd-work/);
  assert.equal([...dupSection.querySelectorAll("button")].some((b) => b.textContent!.trim() === "Deduplicate"), true);
  await closeInspector();

  write(grok, '[plugins]\ndisabled = ["pd-work"]\n');
  button("Refresh").click();
  await until("detail updates to Claude Code only", () => {
    const badge = [...doc.querySelectorAll(`.hook-card[data-hook-id="${id}"] [data-slot="badge"]`)].find((b) => b.textContent?.trim() === "Duplicate load");
    const title = badge?.getAttribute("title") ?? "";
    return title.includes("Claude Code's copy of pd-work") && !title.includes("Grok Build");
  });

  write(grok, '[plugins]\nenabled = ["pd-work"]\n');
  write(own, edited);
  button("Refresh").click();
  id = personalId();
  await until("different script shows no duplicate badge", () => Boolean(doc.querySelector(`.hook-card[data-hook-id="${id}"]`)) && badges(`.hook-card[data-hook-id="${id}"]`).length === 0);
  dupSection = await openInspector(id);
  assert.equal(dupSection, undefined);
  await closeInspector();

  write(libraryScript, old);
  write(path.join(part.pluginRoot!, "scripts", "options.json"), "{}\n");
  write(own, old);
  button("Refresh").click();
  id = personalId();
  await until("sibling change keeps Duplicate load on both hooks", () =>
    badges(`.hook-card[data-hook-id="${id}"]`).includes("Duplicate load") &&
    badges(`.hook-card[data-hook-id="${part.id}"]`).includes("Duplicate load"));
  dupSection = await openInspector(id);
  assert.ok(dupSection);
  const dedupeBtn = [...dupSection.querySelectorAll("button")].find((b) => b.textContent!.trim() === "Deduplicate");
  assert.ok(dedupeBtn, "Deduplicate should be offered for an unapproved still-active copy");
  dedupeBtn.click();
  await until("Deduplicate clears the duplicate section", () =>
    ![...doc.querySelectorAll(".inspector-drawer section")].some((item) => item.textContent!.includes("Duplicate / shadow status")));
  await closeInspector();
  assert.deepEqual(badges(`.hook-card[data-hook-id="${id}"]`), []);
});

// Goal: identify the old Codex plugin on both the settings and pack rows only when the installed copy still loads
// the extra command while the offered replacement does not, not when both supply it or the replacement is installed.
test("Hooks names the old Codex copy only when it supplies the extra run", async (t) => {
  const { dir, requests, doc, nav, refresh } = await setup(t);
  const pack = path.join(dir, "guard");
  const offered = path.join(dir, "packdeck/generated/marketplace/plugins/pd-work");
  const installed = path.join(dir, "codex/plugins/cache/packdeck/pd-work/local");
  const declared = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo finished" }] }] } });
  fs.mkdirSync(path.join(pack, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(pack, "hooks"));
  fs.writeFileSync(path.join(pack, ".claude-plugin/plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }));
  fs.writeFileSync(path.join(pack, "hooks/hooks.json"), declared);
  requests["packdeck.add"]({ source: pack, folders: [] });
  const [part] = requests["packdeck.hooks.list"]({ sourceKind: "library" });
  requests["packdeck.part.allow"]({ id: part.id, hash: part.approvalHash! });
  requests["packdeck.profile.create"]({ name: "Work" });
  requests["packdeck.profile.add"]({ name: "Work", pack: "guard" });
  requests["packdeck.profile.switch"]({ name: "Work", enabled: true });
  fs.cpSync(offered, installed, { recursive: true });
  fs.writeFileSync(path.join(dir, "codex/hooks.json"), declared);
  nav("skills");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  const badges = () => [...doc.querySelectorAll('.hook-card [data-slot="badge"]')].map(item => item.textContent).filter(text => text?.includes("Duplicate") || text?.includes("Codex cop"));
  const check = async (expected: string[]) => {
    refresh();
    await waitForDom(doc, "updated hook badges", () => JSON.stringify(badges()) === JSON.stringify(expected));
    assert.deepEqual(badges(), expected);
  };
  await check(["Duplicate load", "Duplicate load"]);
  requests["packdeck.dedupe"]({ fix: true });
  const rows = requests["packdeck.hooks.list"]({});
  assert.deepEqual(rows.map(row => row.duplicateStatus.codexCopies), [["pd-work"], ["pd-work"]]);
  await check(["Old Codex copy runs too", "Old Codex copy runs too"]);
  doc.querySelector<HTMLButtonElement>(`[data-focus-key="hook-inspect:${part.id}"]`)!.click();
  await waitForDom(doc, "the inspector identifies the installed profile", () => doc.querySelector(".inspector-drawer")?.textContent?.includes("pd-work"));
  const inspectorText = doc.querySelector(".inspector-drawer")!.textContent!;
  assert.match(inspectorText, /Old Codex copy runs too/);
  assert.doesNotMatch(inspectorText, /\btwice\b/i);

  requests["packdeck.profile.create"]({ name: "Other" });
  requests["packdeck.profile.add"]({ name: "Other", pack: "guard" });
  requests["packdeck.profile.switch"]({ name: "Other", enabled: true });
  const otherInstalled = path.join(dir, "codex/plugins/cache/packdeck/pd-other/local");
  fs.cpSync(installed, otherInstalled, { recursive: true });
  const otherManifest = JSON.parse(fs.readFileSync(path.join(otherInstalled, ".codex-plugin/plugin.json"), "utf8"));
  fs.writeFileSync(path.join(otherInstalled, ".codex-plugin/plugin.json"), JSON.stringify({ ...otherManifest, name: "pd-other" }, null, 2) + "\n");
  await check(["Old Codex copies run too", "Old Codex copies run too"]);
  await waitForDom(doc, "the inspector names both installed profiles", () => doc.querySelector(".inspector-drawer")?.textContent?.includes("pd-other"));
  const multiText = doc.querySelector(".inspector-drawer")!.textContent!;
  assert.match(multiText, /pd-work, pd-other/);
  assert.doesNotMatch(multiText, /\btwice\b/i);

  fs.rmSync(otherInstalled, { recursive: true });
  fs.rmSync(installed, { recursive: true });
  fs.cpSync(offered, installed, { recursive: true });
  assert.deepEqual(requests["packdeck.hooks.list"]({}).map(row => row.duplicateStatus.codexCopies), [undefined, undefined]);
});

// Intent source: the report that Packdeck passed over a closed skills folder in a copy of a profile's plugin and answered as
// if the copy held no skill. A person who presses Deduplicate must read which folder could not be checked, and not that no
// duplicate is left.
test("Deduplicate names a closed skills folder in Grok Build's copy of a profile and claims nothing about it", { skip: readsEverything || passesThrough }, async (t) => {
  const { dir, requests, doc, refresh } = await setup(t, undefined, (dir) => ({
    homes: { packdeck: path.join(dir, "packdeck"), claude: path.join(dir, "claude"), codex: path.join(dir, "codex"), gemini: path.join(dir, "gemini"), grok: path.join(dir, "grok"), skillRoots: [{ id: "claude", path: path.join(dir, "claude", "skills"), harnesses: ["claude"], configHarnesses: ["claude"] }] },
  }));
  const skill = (folder: string) => { fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(path.join(folder, "SKILL.md"), "---\nname: sprint-notes\ndescription: Writes the notes of a sprint\n---\n\nRead the project first.\n"); };
  const pack = path.join(dir, "team");
  skill(path.join(pack, "skills", "sprint-notes"));
  requests["packdeck.add"]({ source: pack, folders: [] });
  requests["packdeck.profile.create"]({ name: "Work" });
  requests["packdeck.profile.add"]({ name: "Work", pack: "team" });
  requests["packdeck.profile.switch"]({ name: "Work", enabled: true });
  const copy = path.join(dir, "grok", "plugins", "pd-work", "skills");
  assert.ok(fs.existsSync(path.join(copy, "sprint-notes")), "Grok Build has its copy of the skill");
  skill(path.join(dir, "claude", "skills", "sprint-notes"));
  const said = () => doc.querySelector("#messages")?.textContent ?? "";
  const press = async (key: string) => {
    await waitForDom(doc, `${key}, to press`, () => doc.querySelector(`[data-focus-key="${key}"]:not(:disabled)`));
    doc.querySelector<HTMLButtonElement>(`[data-focus-key="${key}"]`)!.click();
  };
  const reopen = denyRead(copy);
  try {
    refresh();
    await press("dedupe-details-toggle");
    await press("dedupe-fix");
    await waitForDom(doc, "what Deduplicate did", () => said().includes("Deduplication"));
    const named = `Packdeck could not open ${copy} (EACCES), so it cannot check which skills Grok Build terminal loads from there`;
    assert.equal(said().split(named).length - 1, 1, said());
    assert.deepEqual(said().split("\n").slice(0, 2), ["Deduplication complete: no active duplicate loads remain in what Packdeck could check.", named], "the result and the closed folder come before every other line");
  } finally {
    reopen();
  }
});

// Intent source: Deduplicate in the desktop app must name a closed Antigravity or Codex plugins folder once in plain words
// even when the agent's home is reached through a link (where the scan warning keeps the linked path and applied.effects uses
// the resolved path).
test("Deduplicate names closed Antigravity and Codex plugins folders once in the banner when their homes are reached through links", { skip: readsEverything || passesThrough }, async (t) => {
  const { dir, requests, doc, refresh } = await setup(t, undefined, (dir) => {
    const dotfiles = path.join(dir, "dotfiles");
    const realGemini = path.join(dotfiles, "gemini");
    const realCodex = path.join(dotfiles, "codex");
    fs.mkdirSync(path.join(realGemini, "plugins"), { recursive: true });
    fs.mkdirSync(path.join(realCodex, "plugins", "cache", "packdeck"), { recursive: true });
    fs.writeFileSync(path.join(realGemini, "config.json"), "{}\n");
    fs.writeFileSync(path.join(realGemini, "skills.json"), "{}\n");
    fs.writeFileSync(path.join(realCodex, "config.toml"), "");
    fs.rmSync(path.join(dir, "gemini"), { recursive: true, force: true });
    fs.rmSync(path.join(dir, "codex"), { recursive: true, force: true });
    fs.symlinkSync(realGemini, path.join(dir, "gemini"), "dir");
    fs.symlinkSync(realCodex, path.join(dir, "codex"), "dir");
    return {
      homes: {
        packdeck: path.join(dir, "packdeck"),
        claude: path.join(dir, "claude"),
        codex: path.join(dir, "codex"),
        gemini: path.join(dir, "gemini"),
        grok: path.join(dir, "grok"),
        skillRoots: [{ id: "claude", path: path.join(dir, "claude", "skills"), harnesses: ["claude"], configHarnesses: ["claude"] }],
      },
    };
  });
  const skill = (folder: string) => { fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(path.join(folder, "SKILL.md"), "---\nname: sprint-notes\ndescription: Writes the notes of a sprint\n---\n\nRead the project first.\n"); };
  const pack = path.join(dir, "team");
  skill(path.join(pack, "skills", "sprint-notes"));
  requests["packdeck.add"]({ source: pack, folders: [] });
  requests["packdeck.profile.create"]({ name: "Work" });
  requests["packdeck.profile.add"]({ name: "Work", pack: "team" });
  requests["packdeck.profile.switch"]({ name: "Work", enabled: true });
  skill(path.join(dir, "claude", "skills", "sprint-notes"));
  const resolvedGeminiPlugins = path.join(dir, "dotfiles", "gemini", "plugins");
  const resolvedCodexPlugins = path.join(dir, "dotfiles", "codex", "plugins");
  const linkedGeminiPlugins = path.join(dir, "gemini", "plugins");
  const linkedCodexPlugins = path.join(dir, "codex", "plugins");
  const said = () => doc.querySelector("#messages")?.textContent ?? "";
  const press = async (key: string) => {
    await waitForDom(doc, `${key}, to press`, () => doc.querySelector(`[data-focus-key="${key}"]:not(:disabled)`));
    doc.querySelector<HTMLButtonElement>(`[data-focus-key="${key}"]`)!.click();
  };
  const reopenGemini = denyRead(resolvedGeminiPlugins);
  const reopenCodex = denyRead(resolvedCodexPlugins);
  try {
    refresh();
    await press("dedupe-details-toggle");
    await press("dedupe-fix");
    await waitForDom(doc, "what Deduplicate did", () => said().includes("Deduplication"));
    const text = said();
    const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
    assert.ok(lines[0].includes("in what Packdeck could check"), text);
    assert.doesNotMatch(text, /could not be read|could not be listed|permission denied|lstat/i, text);
    assert.ok(!text.includes(linkedGeminiPlugins), `linked Antigravity path repeated: ${text}`);
    assert.ok(!text.includes(linkedCodexPlugins), `linked Codex path repeated: ${text}`);
    for (const resolved of [resolvedGeminiPlugins, resolvedCodexPlugins]) {
      const hits = lines.filter((line) => line.includes(resolved));
      assert.equal(hits.length, 1, `${resolved}: ${text}`);
      assert.ok(hits[0].startsWith(`Packdeck could not open ${resolved} (EACCES), so `), hits[0]);
    }
  } finally {
    reopenCodex();
    reopenGemini();
  }
});
