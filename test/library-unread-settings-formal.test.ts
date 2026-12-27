import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { passesThrough } from "./agent-folders.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles, contents } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

// The engine can keep its own scan results. Only the agent files and their link targets must stay untouched.
function agentTree(home: string) {
  return contents(home).filter((name) => !/^\.packdeck[\\/]/.test(name));
}

function expectReadError(message: string, file: string): void {
  assert.equal(message.split(file).length - 1, 1, message);
  assert.ok(message.includes(`${path.basename(file)} could not be read:`), message);
  assert.doesNotMatch(message, /was not written/i);
}

// Library's failed-read regression and VISION.md, “Failures are named, never guessed”: a failed read names the
// file and leaves it alone. A paused editor still has to account for plugins the agent loads independently.
test("bounded check: Library and its readers name unreadable settings and plugin lists without changing them", { skip: readsEverything }, (t) => {
  const root = scratchFolder(t, "packdeck-library-unread-");
  const links = canLinkFiles(t, root);
  const files = [
    ["claude", ".claude/plugins/installed_plugins.json", "plugins"],
    ["claude", ".claude/settings.json", "both"],
    ["codex", ".codex/config.toml", "both"],
    ["antigravity", ".gemini/config/config.json", "plugins"],
    ["antigravity", ".gemini/config/skills.json", "skills"],
    ["grok", ".grok/config.toml", "skills"],
    ["pi", ".pi/agent/settings.json", "skills"],
  ] as const;
  for (const [agent, relative, readers] of files) {
    const json = relative.endsWith(".json");
    const problems = ["denied", "folder"];
    if (links) problems.push("link");
    if (json && readers !== "skills") problems.push("invalid JSON", "null");
    if (!json) problems.push("invalid header");
    if (agent === "grok") problems.push("invalid array");
    for (const problem of problems) {
      const badHeader = problem === "invalid header";
      for (const paused of readers !== "skills" || badHeader ? [false, true] : [false]) {
        const label = `${agent}-${path.basename(relative)}-${problem}-${paused ? "paused" : "active"}`;
        const home = path.join(root, label);
        const homes = defaultHomes(home);
        const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
        if (paused) {
          engine.plugins.apply({ operations: [{ op: "switch", id: `agent:${agent}`, enabled: false }] });
          assert.ok(engine.plugins.off().includes(`agent:${agent}`), label);
        }
        const file = path.join(home, relative);
        const target = problem === "link" ? path.join(home, "dotfiles", path.basename(file)) : file;
        if (problem === "folder") fs.mkdirSync(file, { recursive: true });
        else if (problem === "invalid JSON") write(file, "{ broken json");
        else if (problem === "null") write(file, "null\n");
        else if (badHeader) write(file, '[plugins."lint\\q@team"]\nenabled = true\n');
        else if (problem === "invalid array") write(file, '[skills]\ndisabled = ["lint\\q"]\n');
        else {
          write(target, json ? "{}\n" : "");
          if (problem === "link") {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.symlinkSync(target, file);
          }
        }
        const before = agentTree(home);
        const reopen = problem === "denied" || problem === "link" ? denyRead(target) : undefined;
        try {
          const requests = createPanelRequests(engine);
          const check = (action: () => unknown) => assert.throws(action, (error: Error) => {
            expectReadError(error.message, file);
            return true;
          }, label);
          requests["packdeck.scan"]();
          check(() => requests["packdeck.snapshot"]());
          // Inventory can ignore malformed plugin fields that only plugin discovery needs.
          const blocked = problem === "denied" || problem === "link" || problem === "folder";
          if (!paused && readers !== "plugins" && (blocked || agent === "grok")) check(() => engine.installed());
          if (badHeader) check(() => engine.agents());
          if (badHeader && agent === "grok") check(() => engine.hooks());
          if (readers !== "skills" || badHeader) {
            check(() => engine.mcpSnapshot());
            check(() => engine.parts());
            if (!paused && readers !== "skills") check(() => engine.skillsKeptByPlugins());
          }
          if (!paused && agent === "grok") check(() => engine.grokSkillsOff());
          if (agent === "antigravity" && readers === "skills") check(() => engine.antigravityExcludes());
        } finally {
          reopen?.();
        }
        assert.deepEqual(agentTree(home), before, label);
      }
    }
  }
});

// VISION.md, “Failures are named, never guessed”: the same file diagnosis must survive failures in
// compatibility checks, managed hook policy and agent detection, not just the main settings reader.
test("bounded check: Library names failed compatibility, hook policy and Gemini CLI settings reads", { skip: readsEverything }, (t) => {
  const root = scratchFolder(t, "packdeck-library-policy-");
  const cases: Array<{ file: string; text: string; reader: "dedupe" | "hooks" | "installed" }> = [];
  for (const section of ["compat.claude", "compat.cursor"]) {
    for (const key of ["skills", "agents", "hooks"]) {
      cases.push({ file: ".grok/config.toml", text: `[${section}]\n${key} = [\n`, reader: "dedupe" });
    }
  }
  const header = '[hooks."lint\\q"]\n';
  for (const dir of [".grok", "system"]) {
    for (const file of ["managed_config.toml", "requirements.toml"]) {
      cases.push({ file: `${dir}/${file}`, text: header, reader: "hooks" });
    }
  }
  // A true flag ends policy discovery early. The signature or hook reader must then diagnose the bad header.
  for (const file of [".grok/requirements.toml", "system/managed_config.toml"]) {
    cases.push({ file, text: `allow_managed_hooks_only = true\n${header}`, reader: "hooks" });
  }
  for (const dir of [".kimi", ".kimi-code"]) cases.push({ file: `${dir}/config.toml`, text: header, reader: "hooks" });
  if (!passesThrough && canLinkFiles(t, root)) {
    for (const name of ["settings.json", "GEMINI.md"]) cases.push({ file: `.gemini/${name}`, text: "{}\n", reader: "installed" });
  }
  for (const [index, item] of cases.entries()) {
    const home = path.join(root, String(index));
    const homes = { ...defaultHomes(home), grokSystem: path.join(home, "system") };
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
    if (item.reader === "dedupe") engine.setGrokDedupeMode("disable-compat");
    const file = path.join(home, item.file);
    const folder = path.join(home, "dotfiles");
    if (item.reader === "installed") {
      const target = path.join(folder, path.basename(file));
      write(target, item.text);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.symlinkSync(target, file);
    } else write(file, item.text);
    const before = agentTree(home);
    const reopen = item.reader === "installed" ? denyRead(folder) : undefined;
    try {
      const requests = createPanelRequests(engine);
      const named = (error: Error) => {
        expectReadError(error.message, file);
        return true;
      };
      assert.throws(() => requests["packdeck.snapshot"](), named);
      requests["packdeck.scan"]();
      assert.throws(() => requests["packdeck.snapshot"](), named);
      assert.throws(() => engine[item.reader](), named);
    } finally {
      reopen?.();
    }
    assert.deepEqual(agentTree(home), before, item.file);
  }
});

// VISION.md, “One engine serves both front ends”: the command must carry the same diagnosis, not just a failing exit.
test("installed and parts name failed settings and plugin reads", { skip: readsEverything }, (t) => {
  const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));
  for (const [command, relative, text] of [
    ["parts", ".claude/plugins/installed_plugins.json", '{"version":2,"plugins":{}}'],
    ["installed", ".codex/config.toml", ""],
    ["parts", ".claude/settings.json", "{ broken json"],
  ]) {
    const home = scratchFolder(t, "packdeck-cli-read-");
    const file = path.join(home, relative);
    write(file, text);
    const before = agentTree(home);
    const reopen = relative.endsWith("settings.json") ? undefined : denyRead(file);
    try {
      const cli = spawnSync(process.execPath, [bin, command], { env: fileOnlyEnv(home), encoding: "utf8" });
      assert.ifError(cli.error);
      assert.ok(cli.status !== null && cli.status !== 0);
      expectReadError(cli.stderr, file);
    } finally {
      reopen?.();
    }
    assert.deepEqual(agentTree(home), before);
  }
});

// A switch can edit settings.json, but Claude Code owns installed_plugins.json even during a switch.
test("profile checks report a read failure for Claude Code’s own plugin list", { skip: readsEverything }, (t) => {
  const home = scratchFolder(t, "packdeck-settings-check-");
  const homes = defaultHomes(home);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
  engine.createProfile("Daily");
  const catalog = path.join(homes.claude, "plugins", "installed_plugins.json");
  write(catalog, '{"version":2,"plugins":{}}\n');
  const before = agentTree(home);
  const reopen = denyRead(catalog);
  try {
    const unread = engine.plugins.check({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] });
    assert.equal(unread.ok, false);
    expectReadError(unread.refusals[0].text, catalog);
  } finally {
    reopen();
  }
  assert.deepEqual(agentTree(home), before);
});
