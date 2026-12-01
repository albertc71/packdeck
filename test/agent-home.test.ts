import assert from "node:assert/strict";
import childProcess, { type ExecFileSyncOptions } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { engineFromEnv } from "../src/engine.ts";

const matt = fileURLToPath(new URL("fixtures/matt/", import.meta.url));

test("Claude plugin commands use the same selected home as profile settings", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-agent-home-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const selected = path.relative(process.cwd(), path.join(root, "claude-selected"));
  const inherited = path.join(root, "claude-inherited");
  const seen: Array<{ action: string; home: string | undefined }> = [];
  const launch = t.mock.method(childProcess, "execFileSync", (agent: string, args: string[], options: ExecFileSyncOptions) => {
    if (agent === "claude") seen.push({ action: args[1], home: options.env?.CLAUDE_CONFIG_DIR });
    return agent === "grok" && args[1] === "list" ? "[]" : "";
  });
  syncBuiltinESMExports();
  t.after(() => {
    launch.mock.restore();
    syncBuiltinESMExports();
  });
  const engine = engineFromEnv({
    PACKDECK_HOME: path.join(root, "packdeck"),
    PACKDECK_CLAUDE_HOME: selected,
    CLAUDE_CONFIG_DIR: inherited,
    PACKDECK_CODEX_HOME: path.join(root, "codex"),
    PACKDECK_GEMINI_HOME: path.join(root, "gemini"),
    PACKDECK_GROK_HOME: path.join(root, "grok"),
  });
  const pack = engine.add(matt);
  engine.createProfile("Matt Pocock");
  engine.addToProfile("Matt Pocock", pack.id, "tdd");
  engine.on("Matt Pocock");
  engine.off("Matt Pocock");

  assert.deepEqual(seen.map(({ action }) => action), ["marketplace", "install", "enable", "marketplace", "install", "disable"]);
  assert.deepEqual([...new Set(seen.map(({ home }) => home))], [path.resolve(selected)]);
  const settings = JSON.parse(fs.readFileSync(path.join(selected, "settings.json"), "utf8"));
  assert.equal(settings.enabledPlugins["pd-matt-pocock@packdeck"], false);
});
