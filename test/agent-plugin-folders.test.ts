import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { agentName } from "../src/harness-registry.ts";
import { scanNativePlugins } from "../src/native-plugins.ts";
import { defaultHomes } from "../src/paths.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { denyList, denyRead, readsEverything } from "./deny-read.ts";
import { contents } from "./link-swap.ts";

function scratch(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-folders-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function plugin(folder: string, name: string) {
  write(path.join(folder, "plugin.json"), JSON.stringify({ name, version: "1.0.0" }));
  write(path.join(folder, "skills", name, "SKILL.md"), `---\nname: ${name}\n---\nReview the change.\n`);
}

// The closed-folder report and VISION.md require a read-only scan that names every inaccessible agent folder,
// not an empty list. Windows denies listing but still allows opening a catalog or cache by name.
test("bounded check: every combination of four open, closed or absent agent plugins folders keeps readable plugins and names each refusal once", { skip: readsEverything }, (t) => {
  const root = scratch(t);
  for (let n = 0; n < 3 ** 4; n++) {
    const home = path.join(root, String(n));
    const homes = defaultHomes(home);
    const agents = [
      { home: homes.claude, label: "Claude Code", name: "review-tools", cached: true },
      { home: homes.codex, label: "Codex", name: "release-checks", cached: true },
      { home: homes.grok!, label: agentName("grok"), name: "repo-health", cached: false },
      { home: homes.gemini, label: "Antigravity", name: "change-audit", cached: false },
    ];
    const closed: Array<{ folder: string; label: string }> = [];
    const readable: string[] = [];
    for (const [index, agent] of agents.entries()) {
      fs.mkdirSync(agent.home, { recursive: true });
      const state = Math.floor(n / (3 ** index)) % 3;
      if (state === 0) continue;
      const folder = path.join(agent.home, "plugins");
      const installPath = agent.cached ? path.join(folder, "cache", "community", agent.name, "1.0.0") : path.join(folder, agent.name);
      plugin(installPath, agent.name);
      if (agent.home === homes.claude) {
        write(path.join(folder, "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "review-tools@community": [{ scope: "user", installPath }] } }));
      }
      if (state === 2) closed.push({ folder, label: agent.label });
      if (state === 1 || (agent.cached && process.platform === "win32")) readable.push(agent.name);
    }
    const before = contents(home);
    const reopen: Array<() => void> = [];
    try {
      for (const { folder } of closed) reopen.push(denyRead(folder));
      const report = scanNativePlugins(homes);
      assert.equal(report.summary.warnings, closed.length, `case ${n}: ${report.warnings}`);
      for (const { folder, label } of closed) {
        assert.ok(report.warnings.some((w) => w.includes(label) && w.includes(folder) && /permission denied, (EACCES|EPERM)/.test(w)), `case ${n}: ${folder}`);
      }
      assert.deepEqual(report.plugins.map((p) => p.name).sort(), readable.sort(), `case ${n}: plugins`);
      assert.deepEqual(report.plugins.flatMap((p) => p.parts.skills).sort(), readable, `case ${n}: skills`);
    } finally {
      for (const open of reopen) open();
    }
    assert.deepEqual(contents(home), before, `case ${n}: files changed`);
  }
});

// A closed parent can hide the agent home itself, including Antigravity's default .gemini/config location.
test("a closed parent of any agent home names the inaccessible plugins path, not an absent agent", {
  skip: readsEverything || (process.platform === "win32" && "Windows permits lookup through a folder that denies listing"),
}, (t) => {
  const root = scratch(t);
  const homes = defaultHomes(root);
  for (const key of ["claude", "codex", "grok"] as const) homes[key] = path.join(root, key, "config");
  for (const [home, label] of [[homes.gemini, "Antigravity"], [homes.claude, "Claude Code"], [homes.codex, "Codex"], [homes.grok!, agentName("grok")]]) {
    const folder = path.join(home, "plugins");
    fs.mkdirSync(folder, { recursive: true });
    const open = denyRead(path.dirname(home));
    try {
      const report = scanNativePlugins(homes);
      assert.equal(report.incomplete, true, home);
      assert.equal(report.warnings.length, 1);
      assert.ok(report.warnings[0].includes(label) && report.warnings[0].includes(folder));
      assert.match(report.warnings[0], /permission denied/);
    } finally {
      open();
    }
  }
  assert.deepEqual(scanNativePlugins(homes).warnings, []);
});

// Claude Code also discovers plugins under skills/ without a catalog or settings entry.
test("a closed Claude skills folder reports the hidden plugin source and reopens without a stale warning", { skip: readsEverything }, (t) => {
  const homes = defaultHomes(scratch(t));
  const skills = path.join(homes.claude, "skills");
  write(path.join(skills, "review", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "review", version: "1.0.0" }));
  const open = denyRead(skills);
  try {
    const report = scanNativePlugins(homes);
    assert.equal(report.warnings.length, 1);
    assert.ok(report.warnings[0].includes(skills));
    assert.match(report.warnings[0], /Claude Code: .*permission denied/);
    assert.equal(report.incomplete, true);
  } finally {
    open();
  }
  const restored = scanNativePlugins(homes);
  assert.deepEqual(restored.warnings, []);
  assert.deepEqual(restored.plugins.map((p) => p.pluginId), ["review@skills-dir"]);
});

// The closed-folder report applies even when listing and opening a known name have different permissions.
test("unlistable agent plugins folders preserve directly readable catalogs and caches, but not when entry is denied", { skip: readsEverything }, (t) => {
  const homes = defaultHomes(scratch(t));
  const claude = path.join(homes.claude, "plugins");
  const codex = path.join(homes.codex, "plugins");
  const installPath = path.join(claude, "cache", "community", "review", "1.0.0");
  plugin(installPath, "review");
  write(path.join(claude, "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "review@community": [{ scope: "user", installPath }] } }));
  plugin(path.join(codex, "cache", "community", "audit", "1.0.0"), "audit");
  for (const listable of process.platform === "win32" ? [false] : [false, true]) {
    const reopen: Array<() => void> = [];
    try {
      for (const folder of [claude, codex]) {
        if (listable) {
          const { mode } = fs.statSync(folder);
          fs.chmodSync(folder, 0o444);
          reopen.push(() => fs.chmodSync(folder, mode));
        } else {
          reopen.push(denyList(folder));
        }
      }
      const report = scanNativePlugins(homes);
      assert.equal(report.warnings.length, 2);
      assert.ok(report.warnings.some((w) => w.includes(claude)));
      assert.ok(report.warnings.some((w) => w.includes(codex)));
      assert.deepEqual(report.plugins.flatMap((p) => p.parts.skills).sort(), listable ? [] : ["audit", "review"]);
    } finally {
      for (const open of reopen) open();
    }
  }
});

// A refusal can happen below plugins/ in the Codex cache, before any plugin record can carry the warning.
test("closed Codex cache and marketplace folders keep reachable siblings and distinguish a missing plugin from an unchecked one", { skip: readsEverything }, (t) => {
  const homes = defaultHomes(scratch(t));
  const cache = path.join(homes.codex, "plugins", "cache");
  const market = path.join(cache, "community");
  plugin(path.join(market, "lint", "1.0.0"), "lint");
  plugin(path.join(cache, "team", "audit", "2.0.0"), "audit");
  write(path.join(homes.codex, "config.toml"), '[plugins."lint@community"]\nenabled = true\n[plugins."missing@team"]\nenabled = false\n');
  for (const folder of [market, cache]) {
    const open = denyList(folder);
    try {
      const report = scanNativePlugins(homes);
      assert.equal(report.warnings.length, 1);
      assert.ok(report.warnings[0].includes(folder));
      assert.match(report.warnings[0], /Codex: .*permission denied/);
      const lint = report.plugins.find((p) => p.pluginId === "lint@community")!;
      assert.equal(lint.state, "on");
      assert.doesNotMatch(lint.warnings.join(" "), /without a cached/);
      assert.equal(report.plugins.some((p) => p.name === "audit"), folder === market);
      const missing = report.plugins.find((p) => p.pluginId === "missing@team")!;
      assert.equal(missing.warnings.some((w) => /without a cached/.test(w)), folder === market);
    } finally {
      open();
    }
  }
});

// The agent folder report must not turn an escaping link into permission to inspect another home.
test("a linked agent plugins folder distinguishes an inaccessible local target from one outside the agent boundary", { skip: readsEverything }, (t) => {
  const homes = defaultHomes(scratch(t));
  const link = path.join(homes.grok!, "plugins");
  const local = path.join(homes.grok!, "extensions");
  const other = path.join(homes.codex, "extensions");
  for (const target of [local, other]) {
    plugin(path.join(target, "audit"), "audit");
    fs.symlinkSync(target, link, "junction");
    const open = denyRead(target);
    try {
      const report = scanNativePlugins(homes);
      assert.equal(report.warnings.length, 1);
      if (target === local) {
        assert.ok(report.warnings[0].includes(link));
        assert.match(report.warnings[0], /permission denied/);
      } else {
        assert.match(report.warnings[0], /symlink outside/);
        assert.ok(!report.warnings[0].includes(other));
      }
    } finally {
      open();
    }
    assert.equal(scanNativePlugins(homes).plugins.length, target === local ? 1 : 0);
    fs.unlinkSync(link);
  }
});

// The native-plugins command used to claim there were no installations even when it could not look.
test("native-plugins reserves its empty message for a readable inventory", { skip: readsEverything }, (t) => {
  const home = scratch(t);
  const folder = path.join(home, ".grok", "plugins");
  fs.mkdirSync(folder, { recursive: true });
  const run = () => execFileSync(process.execPath, [path.join(import.meta.dirname, "../src/bin.js"), "native-plugins"], {
    env: fileOnlyEnv(home), encoding: "utf8",
  });
  const open = denyRead(folder);
  try {
    const output = run();
    assert.ok(output.includes(folder));
    assert.match(output, /permission denied/);
    assert.doesNotMatch(output, /No installed native agent plugins found/);
  } finally {
    open();
  }
  assert.match(run(), /No installed native agent plugins found/);
});
