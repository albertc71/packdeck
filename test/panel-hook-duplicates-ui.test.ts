// Intent: the Hooks list and the Inspector mark a pack's hook that an agent's own settings already run, where they used to
// call it unique, and offer Deduplicate only where it changes something. That holds too where the settings name the
// script through the home folder, which gives the pair two fingerprints, where Antigravity's settings give a tool
// Antigravity's own name, and where both start the script directly, which Deduplicate used to leave running twice.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { installStandIns } from "./agent-env.ts";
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
});
