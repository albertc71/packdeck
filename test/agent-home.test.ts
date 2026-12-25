import assert from "node:assert/strict";
import childProcess, { type SpawnSyncOptions } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { engineFromEnv } from "../src/engine.ts";
import { plainFolder } from "./scratch-folder.ts";

const fixtures = fileURLToPath(new URL("fixtures/", import.meta.url));
const agents = [
  { name: "claude", native: "CLAUDE_CONFIG_DIR", override: "PACKDECK_CLAUDE_HOME", file: "settings.json", skill: "tdd", pack: "matt" },
  { name: "codex", native: "CODEX_HOME", override: "PACKDECK_CODEX_HOME", file: "config.toml", skill: "ponytail", pack: "ponytail" },
  { name: "grok", native: "GROK_HOME", override: "PACKDECK_GROK_HOME", file: "config.toml", skill: "ub-mode", pack: "ub" },
] as const;

// The agent command a launch runs. The runner starts agent commands through a launcher that holds everything
// they start: /bin/sh given the command after its script and the file its group goes in, or on Windows a launcher given
// the command line in PACKDECK_JOB_LINE, where a codex without codex.exe runs as "cmd.exe /d /c codex.cmd".
// The command line here has no quoted arguments.
function agentCommand(program: string, args: string[], env: NodeJS.ProcessEnv | undefined): string[] {
  if (env?.PACKDECK_JOB_LINE) {
    const words = env.PACKDECK_JOB_LINE.split(" ");
    const [file, ...rest] = path.win32.basename(words[0]).toLowerCase() === "cmd.exe" ? words.slice(3) : words;
    return [path.win32.basename(file, path.win32.extname(file)), ...rest];
  }
  return program === "/bin/sh" ? args.slice(3) : [program, ...args];
}

for (const mode of ["default", "native", "override"] as const) {
  test(`profile settings, commands and installed skills agree in ${mode} agent homes`, (t) => {
    const root = plainFolder("packdeck-agent-home-");
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    t.mock.method(os, "homedir", () => root);
    const env: NodeJS.ProcessEnv = { PACKDECK_GEMINI_HOME: path.join(root, "gemini") };
    const selected = agents.map(({ name, native, override, skill, pack }) => {
      const home = path.join(root, mode === "default" ? `.${name}` : `${name}-${mode}`);
      if (mode !== "default") env[native] = path.join(root, `${name}-native`);
      if (mode === "override") env[override] = path.relative(process.cwd(), home);
      fs.mkdirSync(path.join(home, "skills"), { recursive: true });
      fs.cpSync(path.join(fixtures, pack, "skills", skill), path.join(home, "skills", skill), { recursive: true });
      return home;
    });
    const launches: Array<{ agent: string; action: string; env: NodeJS.ProcessEnv | undefined }> = [];
    const realSpawnSync = childProcess.spawnSync;
    const launch = t.mock.method(childProcess, "spawnSync", (program: string, programArgs: string[], options: SpawnSyncOptions) => {
      const [agent, ...args] = agentCommand(program, programArgs, options.env);
      // Let OS access-rule helpers (getfacl, ls, icacls, powershell Get-Acl) run normally while stubbing agent CLIs.
      if (!["claude", "codex", "grok"].includes(path.basename(agent).replace(/\.exe$/i, ""))) {
        return realSpawnSync(program, programArgs, options);
      }
      launches.push({ agent, action: args[1], env: options.env });
      return { pid: 0, status: 0, signal: null, output: [], stdout: agent === "grok" && args[1] === "list" ? "[]" : "", stderr: "" };
    });
    syncBuiltinESMExports();
    t.after(() => {
      launch.mock.restore();
      syncBuiltinESMExports();
    });

    const engine = engineFromEnv(env);
    const pack = engine.add(path.join(fixtures, "matt"));
    engine.createProfile("Matt Pocock");
    engine.addToProfile("Matt Pocock", pack.id, "tdd");
    engine.on("Matt Pocock");
    engine.off("Matt Pocock");

    assert.deepEqual(launches.filter(({ agent }) => agent === "claude").map(({ action }) => action), ["marketplace", "install", "marketplace", "install"]);
    const files = agents.map(({ file }, index) => path.join(selected[index], file));
    assert.deepEqual(agents.map(({ name, native }, index) => ({
      agent: name,
      homes: [...new Set(launches.filter(({ agent }) => agent === name).map((call) => call.env?.[native]))],
      settingsWritten: fs.existsSync(files[index]),
    })), agents.map(({ name, native }, index) => ({
      agent: name,
      // Codex is always given the home whose settings Packdeck wrote and checked, so its command cannot follow a home
      // spelling that leads elsewhere by the time it runs; Claude keeps its own home unless Packdeck overrides it.
      homes: name === "grok" ? [] : [mode === "override" || name === "codex" ? selected[index] : env[native]],
      settingsWritten: true,
    })));
    const settings = JSON.parse(fs.readFileSync(files[0], "utf8"));
    assert.equal(settings.enabledPlugins["pd-matt-pocock@packdeck"], false);
    assert.match(fs.readFileSync(files[1], "utf8"), /\[plugins\."pd-matt-pocock@packdeck"\]\nenabled = false/);
    // Grok is never sent a command; Packdeck writes its config itself.
    assert.match(fs.readFileSync(files[2], "utf8"), /\[plugins\]\ndisabled = \["pd-matt-pocock"\]/);
    assert.deepEqual(engine.scan().map(({ packId, name }) => `${packId}/${name}`).sort(), [
      "installed:claude/tdd", "installed:codex/ponytail", "installed:grok/ub-mode",
    ]);
  });
}
