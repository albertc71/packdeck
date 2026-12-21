import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { engineFromEnv } from "../src/engine.ts";
import { fileOnlyEnv, standInPath, useStandInPath, watcherTools } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Root switch tests must never fall through to an installed agent, even when the temporary volume forbids execution.
test("profile and pack tests use only their own agent commands or none", { skip: process.platform === "win32" && "POSIX executable search" }, (t) => {
  const root = scratchFolder(t, "packdeck-agent-lookup-");
  const host = path.join(root, "installed");
  fs.mkdirSync(host);
  const record = '#!/bin/sh\nprintf "%s\\n" "$*" >> "$0.log"\n';
  const agents = ["claude", "codex", "agy"];
  for (const agent of agents) fs.writeFileSync(path.join(host, agent), record, { mode: 0o755 });
  useStandInPath(t, host, ...watcherTools);
  const states = ["missing", "not-executable", "ready"] as const;
  let home = root;
  t.mock.method(os, "homedir", () => home);
  for (const claude of states) for (const codex of states) for (const register of [false, true]) {
    const label = `${claude}-${codex}-${register}`;
    home = path.join(root, label);
    const bin = path.join(home, "bin");
    fs.mkdirSync(bin, { recursive: true });
    // Claude Code and Codex folders exist here so profile switches attempt their stand-in commands.
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    for (const [agent, state] of Object.entries({ claude, codex, agy: "ready" })) {
      if (state !== "missing") fs.writeFileSync(path.join(bin, agent), record, { mode: state === "ready" ? 0o755 : 0o644 });
    }
    const engine = engineFromEnv(register ? { HOME: home, PATH: standInPath(bin) } : fileOnlyEnv(home));
    const pack = engine.add(path.join(import.meta.dirname, "fixtures", "matt"));
    engine.createProfile("Work");
    engine.addToProfile("Work", pack.id);
    const reports = [engine.on("Work"), engine.packSwitch(pack.id, false), engine.packSwitch(pack.id, true), engine.off("Work")];
    for (const report of reports) assert.equal(report.commands.length > 0, register, label);
    for (const agent of agents) assert.equal(fs.existsSync(path.join(host, `${agent}.log`)), false, `${label}: installed ${agent}`);
    assert.equal(fs.existsSync(path.join(bin, "claude.log")), register && claude === "ready", label);
    assert.equal(fs.existsSync(path.join(bin, "codex.log")), register && codex === "ready", label);
    assert.equal(fs.existsSync(path.join(bin, "agy.log")), false, label);
  }
});
