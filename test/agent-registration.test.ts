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
  const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const engine = open();
  const pack = engine.add(matt);
  engine.createProfile("Matt Pocock");
  engine.addToProfile("Matt Pocock", pack.id);
  return { open, plugin: path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-matt-pocock") };
}

test("profile switches report only genuine Claude Code failures", (t) => {
  const id = '"pd-matt-pocock@packdeck"';
  const denied = `✘ Failed to enable plugin ${id}: permission denied`;
  let permissionDenied = false;
  let marker = "×";
  const { open } = prepare(t, {
    run(agent, [resource, action]) {
      if (agent === "grok" && action === "list") return { ...success, stdout: "[]" };
      if (agent !== "claude" || resource !== "plugin" || (action !== "enable" && action !== "disable")) return success;
      const stderr = permissionDenied ? denied : `${marker} Failed to ${action} plugin ${id}: Plugin ${id} is already ${action}d\n`;
      return { code: 1, stdout: "", stderr };
    },
  });
  assert.deepEqual(failures(open().on("Matt Pocock")), []);
  assert.deepEqual(failures(open().off("Matt Pocock")), []);
  marker = "✘";
  assert.deepEqual(failures(open().on("Matt Pocock")), []);
  assert.deepEqual(failures(open().off("Matt Pocock")), []);
  permissionDenied = true;
  assert.deepEqual(failures(open().on("Matt Pocock")), [{ command: "claude plugin enable pd-matt-pocock@packdeck", code: 1, stdout: "", stderr: denied }]);
});

test("Grok Build registration reuses native install records and reinstalls a removed profile", (t) => {
  const installed = new Map<string, string>();
  const installCalls: string[] = [];
  const { open, plugin } = prepare(t, {
    run(agent, [resource, action, source]) {
      if (agent !== "grok" || resource !== "plugin") return success;
      if (action === "list") return { ...success, stdout: JSON.stringify([...installed].map(([source, name]) => ({ status: "installed", source, name }))) };
      if (action === "install") {
        installCalls.push(source);
        if (installed.has(source)) return { code: 1, stdout: "", stderr: "Error: repo 'packdeck-pd-matt-pocock' already installed\n" };
        installed.set(source, JSON.parse(fs.readFileSync(path.join(source, "plugin.json"), "utf8")).name);
      }
      return success;
    },
  });
  assert.deepEqual(failures(open().on("Matt Pocock")), []);
  assert.deepEqual(failures(open().off("Matt Pocock")), []);
  assert.deepEqual(failures(open().on("Matt Pocock")), []);
  assert.deepEqual(installCalls, [plugin]);
  installed.delete(plugin);
  assert.deepEqual(failures(open().on("Matt Pocock")), []);
  assert.deepEqual(installCalls, [plugin, plugin]);
});
