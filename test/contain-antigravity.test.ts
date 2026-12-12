// Intent: PACK-233's approved containment refuses Antigravity before discovery or account access.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRunner, sendableAgents } from "../src/ai-runner.ts";
import { commandRunner, openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { loadState, saveState } from "../src/store.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { ANTIGRAVITY_SENDS } from "../src/antigravity.ts";
import { compatibilityFor, PACKDECK_WRITES } from "../src/compatibility.ts";

test("every formerly admitted purpose excludes Antigravity and backend refuses before lookup", () => {
  let lookups = 0;
  const runner = createRunner({
    accounts: () => { lookups++; throw new Error("accounts accessed"); },
  });
  for (const purpose of ANTIGRAVITY_SENDS) {
    assert.equal(sendableAgents(purpose).includes("antigravity"), false);
    assert.throws(() => runner.backend("antigravity"), /Antigravity route is disabled/);
  }
  assert.equal(lookups, 0);
  assert.throws(() => runner.backend("unknown"), /--agent needs codex, grok or claude/);
});

test("compatibility and consent descriptions do not claim Antigravity delivery", () => {
  const fit = compatibilityFor(["skills", "commands", "agents", "hooks", "mcpServers"]);
  const antigravity = fit.agents.find((agent) => agent.agent === "antigravity")!;
  assert.ok(antigravity.parts.length > 0);
  assert.ok(antigravity.parts.every((part) => !part.throughPackdeck));
  assert.ok(Object.values(PACKDECK_WRITES).every((agents) => agents.every((agent) => !agent.includes("Antigravity"))));
});

test("legacy CLI Send and sign-in refuse before creating a home or running an available agy", { skip: process.platform === "win32" ? "POSIX stand-in; Windows uses a native executable" : false }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-containment-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const log = path.join(root, "agy.log");
  fs.writeFileSync(path.join(bin, "agy"), `#!/bin/sh\necho called >> '${log}'\n`, { mode: 0o755 });
  const home = path.join(root, "library");
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  for (const args of [["send", "draft", "--agent", "antigravity", "--request", "0".repeat(64)], ["account", "connect", "antigravity"]]) {
    const run = spawnSync(process.execPath, [cli, ...args], { env: { ...process.env, HOME: root, PATH: bin, PACKDECK_HOME: home }, encoding: "utf8" });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /Antigravity.*disabled/i);
    assert.equal(fs.existsSync(home), false);
    assert.equal(fs.existsSync(log), false);
  }
});

test("engine and panel refuse stale Antigravity requests before touching drafts or accounts", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-containment-engine-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = { packdeck: path.join(root, "library"), claude: path.join(root, "claude"), codex: path.join(root, "codex"), gemini: path.join(root, "gemini"), grok: path.join(root, "grok"), skillRoots: [] };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], accountsHome: path.join(root, "accounts") });
  const panel = createPanelRequests(engine);
  const before = fs.readdirSync(homes.packdeck).sort();
  const id = "00000000-0000-0000-0000-000000000000";
  await assert.rejects(engine.send(id, { agent: "antigravity", sha256: "0".repeat(64) }), /Antigravity route is disabled/);
  await assert.rejects(engine.connectAntigravity(new AbortController().signal), /Antigravity sign-in is disabled/);
  await assert.rejects(engine.antigravityStatus(new AbortController().signal), /Antigravity status is disabled/);
  await assert.rejects(panel["packdeck.send"]({ id, agent: "antigravity", request: "0".repeat(64) }), /Antigravity route is disabled/);
  await assert.rejects(panel["packdeck.account.antigravity"](), /Antigravity status is disabled/);
  assert.equal(fs.existsSync(path.join(root, "accounts")), false);
  assert.deepEqual(fs.readdirSync(homes.packdeck).sort(), before);
});

test("stale desktop route data never offers Antigravity or substitutes it as the last route", async () => {
  const { sendMenu, sendRoutes, routeLabel } = await import("../desktop/src/panel/send-rule.ts");
  const stale = { agent: "antigravity", route: "antigravity", label: "Antigravity", state: "ready", model: null };
  const codex = { agent: "codex", route: "codex", label: "Codex", state: "ready", model: "gpt-6.1-terra" };
  const request = { ask: {}, sendable: ["antigravity", "codex"] };
  assert.deepEqual(sendRoutes(request, [stale], "antigravity"), []);
  assert.deepEqual(sendRoutes(request, [stale, codex], "antigravity"), [codex]);
  assert.deepEqual(sendMenu(request, [stale, codex], "antigravity").map(({ route }) => route), ["codex"]);
  assert.equal(routeLabel("antigravity"), "Antigravity");
});

test("profile changes, approval withdrawal and Restore never launch agy", { skip: process.platform === "win32" ? "POSIX stand-ins; Windows uses native executables" : false }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-containment-plugin-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const agyLog = path.join(root, "agy.log");
  const claudeLog = path.join(root, "claude.log");
  fs.writeFileSync(path.join(bin, "agy"), `#!/bin/sh\necho called >> '${agyLog}'\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\necho "$*" >> '${claudeLog}'\n`, { mode: 0o755 });
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
  t.after(() => { if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath; });
  const env = { ...process.env, HOME: root };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner: commandRunner(env, homes) });
  engine.add(fileURLToPath(new URL("./fixtures/toolkit/", import.meta.url)));
  engine.createProfile("Work");
  engine.addToProfile("Work", "toolkit");
  const existing = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(fileURLToPath(new URL("./fixtures/toolkit/", import.meta.url)), existing, { recursive: true });
  const hook = path.join(existing, "hooks", "hooks.json");
  const originalHook = fs.readFileSync(hook, "utf8");
  const part = engine.parts().find((item) => item.label === "hook on PostToolUse matching Edit|Write")!;
  assert.ok(part.id && part.hash);
  engine.allowPart(part.id, part.hash);
  const effects = engine.on("Work").effects;
  const revoked = engine.denyPart(part.id);
  assert.ok(!JSON.stringify(revoked).includes("reinstall the plugin there"));
  engine.off("Work");
  const notices = engine.restore();
  assert.ok(effects.some((line) => line.includes("may still run hooks or tool servers")));
  assert.ok(notices.some((line) => line.includes(existing)));
  assert.equal(fs.readFileSync(hook, "utf8"), originalHook);
  assert.equal(fs.existsSync(agyLog), false);
  assert.match(fs.readFileSync(claudeLog, "utf8"), /plugin/);
});

test("Restore preserves a historically owned copy and its record without starting agy", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-owned-copy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const sent: string[] = [];
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner: { run: (agent) => (sent.push(agent), { code: 0, stdout: "", stderr: "" }) } });
  const pack = engine.add(fileURLToPath(new URL("fixtures/toolkit/", import.meta.url)));
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.mkdirSync(path.join(copy, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(copy, "hooks"));
  fs.writeFileSync(path.join(copy, ".claude-plugin", "plugin.json"), '{"name":"pd-work"}\n');
  const hook = path.join(copy, "hooks", "hooks.json");
  const contents = '{"hooks":{"PostToolUse":[{"hooks":[{"type":"command","command":"node guard.js"}]}]}}\n';
  fs.writeFileSync(hook, contents);
  const stat = fs.lstatSync(copy, { bigint: true });
  const record = { identity: `${stat.dev}/${stat.ino}/${stat.birthtimeNs}`, hash: "e790361a5b0ce100fab74356285061906458470c6ed05c9c275b4246f691b0fb" };
  const state = loadState(homes.packdeck);
  state.antigravityCopies = { ...state.antigravityCopies, [copy]: record };
  saveState(homes.packdeck, state);
  const notices = engine.restore();
  assert.equal(fs.readFileSync(hook, "utf8"), contents);
  assert.deepEqual(loadState(homes.packdeck).antigravityCopies?.[copy], record);
  assert.ok(notices.some((line) => line.includes(copy) && line.includes("did not run agy")), notices.join("\n"));
  assert.ok(!sent.includes("agy"));
});
