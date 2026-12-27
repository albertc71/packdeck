import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { scanNativePlugins } from "../src/native-plugins.ts";
import { defaultHomes } from "../src/paths.ts";
import { passesThrough } from "./agent-folders.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { contents } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Intent: unreadable linked plug-in settings should name the read failure; only links that lead outside the allowed folders should say outside.
test("linked native plugin settings distinguish a failed read from a known outside target", {
  skip: readsEverything || passesThrough,
}, (t) => {
  const root = scratchFolder(t, "packdeck-linked-settings-");
  const home = path.join(root, "home");
  const inside = path.join(home, "dotfiles");
  const outside = path.join(root, "home-neighbour", "dotfiles");
  const externalAlias = path.join(root, "dotfiles-alias");
  const homes = defaultHomes(home);
  fs.mkdirSync(inside, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(inside, externalAlias, "dir");
  const missingAlias = path.join(root, "pending-dotfiles");
  const outsideAlias = path.join(home, "team-dotfiles");
  const trailingAlias = path.join(home, "active-dotfiles");
  fs.symlinkSync(path.join(inside, "not-synced"), missingAlias, "dir");
  fs.mkdirSync(path.join(outside, "team"));
  fs.symlinkSync(path.join(outside, "team"), outsideAlias, "dir");
  fs.symlinkSync(`${outsideAlias}/`, trailingAlias, "dir");
  const installPath = path.join(homes.claude, "plugins/cache/team/review-tools/1.0.0");
  fs.mkdirSync(path.join(installPath, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(installPath, ".claude-plugin/plugin.json"), '{"name":"review-tools","version":"1.0.0"}');

  const sources = [
    { agent: "Claude Code", base: homes.claude, label: "settings.json", text: '{"enabledPlugins":{"review-tools@team":true}}', plugin: "claude:review-tools@team" },
    { agent: "Claude Code", base: homes.claude, label: "plugins/installed_plugins.json", text: JSON.stringify({ version: 2, plugins: { "review-tools@team": [{ scope: "user", installPath, version: "1.0.0" }] } }), plugin: "claude:review-tools@team" },
    { agent: "Codex", base: homes.codex, label: "config.toml", text: '[plugins."review-tools@team"]\nenabled = true\n', plugin: "codex:review-tools@team" },
    { agent: "Grok Build terminal", base: homes.grok, label: "config.toml", text: '[plugins]\nenabled = ["review-tools"]\n', plugin: "grok:review-tools" },
    { agent: "Antigravity", base: homes.gemini, label: "config.json", text: '{"plugins":{"review-tools":{"enabled":true}}}', plugin: "antigravity:review-tools" },
  ];
  const denied = "permission denied, EACCES";
  for (const { agent, base, label, text, plugin } of sources) {
    const file = path.join(base, label);
    const local = path.join(inside, path.basename(file));
    const external = path.join(outside, path.basename(file));
    const hop = path.join(inside, "active-config");
    const read = (reason: string) => `${agent}: Could not read ${label} (${reason})`;
    const refused = `${agent}: Skipped symlink outside boundary: ${label}`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(local, text);
    fs.writeFileSync(external, text);

    const cases = [
      { name: "readable absolute", target: local, warning: null },
      { name: "readable relative", target: path.relative(path.dirname(file), local), warning: null },
      { name: "closed in-home parent", target: local, close: inside, warning: read(denied) },
      { name: "unreadable target file", target: local, close: local, warning: read(denied) },
      { name: "closed in-home parent through an alias", target: path.join(externalAlias, path.basename(local)), close: inside, warning: read(denied) },
      { name: "dangling in-home link", target: path.join(inside, "not-synced", path.basename(local)), warning: read("target not found, ENOENT") },
      { name: "doubled slash after alias to missing in-home folder", target: `${missingAlias}//${path.basename(local)}`, warning: read("target not found, ENOENT") },
      { name: "target parent is a file", target: path.join(local, "config"), warning: read("part of the target path is not a folder, ENOTDIR") },
      { name: "target is a folder", target: inside, warning: read("target is not a regular file") },
      { name: "link loop", target: hop, via: file, warning: read("too many symbolic links, ELOOP") },
      { name: "readable outside target", target: external, warning: refused },
      { name: "closed outside parent", target: external, close: outside, warning: refused },
      { name: "closed outside parent through a second link", target: hop, via: external, close: outside, warning: refused },
      { name: "doubled slash after alias into closed outside folder", target: `${outsideAlias}//${path.basename(local)}`, close: outside, warning: refused },
      { name: "trailing slash in intermediate folder link", target: path.join(trailingAlias, path.basename(local)), close: outside, warning: refused },
    ];
    for (const state of cases) {
      const context = `${agent} ${label}: ${state.name}`;
      if (state.via) fs.symlinkSync(state.via, hop);
      fs.symlinkSync(state.target, file);
      try {
        const before = contents(root);
        const reopen = state.close ? denyRead(state.close) : undefined;
        try {
          const report = scanNativePlugins(homes);
          assert.deepEqual(report.warnings, state.warning ? [state.warning] : [], context);
          assert.equal(report.incomplete, state.warning ? true : undefined, `${context}: incomplete`);
          assert.deepEqual(report.plugins.map(({ id }) => id), state.warning ? [] : [plugin], context);
        } finally {
          reopen?.();
        }
        assert.deepEqual(contents(root), before, `${context}: settings and plugin files are unchanged`);
      } finally {
        fs.unlinkSync(file);
        if (state.via) fs.unlinkSync(hop);
      }
    }
    fs.unlinkSync(local);
    fs.unlinkSync(external);
  }
});
