import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import type { ApplyReport, CommandRunner } from "../src/types.ts";

const matt = fileURLToPath(new URL("fixtures/matt/", import.meta.url));
const success = { code: 0, stdout: "", stderr: "" };
const failures = (report: ApplyReport) => report.commands.filter(({ code }) => code !== 0);

function prepare(t: TestContext, runner: CommandRunner) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-registration-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  for (const dir of [homes.claude, homes.codex, homes.grok]) fs.mkdirSync(dir, { recursive: true });
  const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const engine = open();
  const pack = engine.add(matt);
  engine.createProfile("Matt Pocock");
  engine.addToProfile("Matt Pocock", pack.id);
  return { open };
}

// Intent: the approved rule that a profile is turned on and off through Claude Code's settings alone, and that a switch
// names each command that did fail.
test("profile switches send Claude Code no enable or disable and report an install it refused", (t) => {
  const denied = "✘ Failed to install plugin: permission denied";
  const actions: string[] = [];
  let refuse = false;
  const { open } = prepare(t, {
    run(agent, [, action]) {
      if (agent !== "claude") return success;
      actions.push(action);
      return refuse && action === "install" ? { code: 1, stdout: "", stderr: denied } : success;
    },
  });
  assert.deepEqual(failures(open().on("Matt Pocock")), []);
  assert.deepEqual(failures(open().off("Matt Pocock")), []);
  refuse = true;
  const [failed, ...others] = failures(open().on("Matt Pocock"));
  assert.match(failed.command, /^claude plugin install pd-matt-pocock /);
  assert.deepEqual({ code: failed.code, stderr: failed.stderr, others }, { code: 1, stderr: denied, others: [] });
  assert.deepEqual([...new Set(actions)].sort(), ["install", "marketplace"]);
});

test("Grok settings protection invokes no Grok plugin commands", (t) => {
  const commands: string[] = [];
  const { open } = prepare(t, {
    run(agent, args) {
      commands.push([agent, ...args].join(" "));
      return success;
    },
  });
  assert.deepEqual(failures(open().on("Matt Pocock")), []);
  assert.deepEqual(failures(open().off("Matt Pocock")), []);
  assert.deepEqual(failures(open().on("Matt Pocock")), []);
  assert.ok(commands.some((command) => command.startsWith("claude plugin ")));
  assert.ok(commands.every((command) => !command.startsWith("grok ")));
});
