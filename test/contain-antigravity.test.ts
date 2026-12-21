// Intent: Packdeck runs agy only for a Send the person presses, never to sign in or to change plugins, and reads no
// account for it. What a Send itself does is antigravity-send.test.ts's.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRunner, sendableAgents } from "../src/ai-runner.ts";
import { commandRunner, openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { loadState, saveState } from "../src/store.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { compatibilityFor, PACKDECK_WRITES } from "../src/compatibility.ts";
import { useStandInPath, watcherTools } from "./agent-env.ts";

test("without an installed agy the route refuses before any account is read", () => {
  let lookups = 0;
  const runner = createRunner({
    accounts: () => { lookups++; throw new Error("accounts accessed"); },
    agy: () => null,
  });
  assert.throws(() => runner.backend("antigravity"), /the antigravity route is off: the installed Antigravity program \(agy\) was not found/);
  assert.equal(lookups, 0);
  assert.throws(() => runner.backend("unknown"), /--agent needs codex, grok, claude, antigravity/);
});

test("compatibility and consent descriptions do not claim Antigravity delivery", () => {
  const fit = compatibilityFor(["skills", "commands", "agents", "hooks", "mcpServers"]);
  const antigravity = fit.agents.find((agent) => agent.agent === "antigravity")!;
  assert.ok(antigravity.parts.length > 0);
  assert.ok(antigravity.parts.every((part) => !part.throughPackdeck));
  assert.ok(Object.values(PACKDECK_WRITES).every((agents) => agents.every((agent) => !agent.includes("Antigravity"))));
});

test("a CLI Send without a terminal and a CLI sign-in refuse before creating a home or running an available agy", { skip: process.platform === "win32" ? "POSIX stand-in; Windows uses a native executable" : false }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-containment-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const log = path.join(root, "agy.log");
  fs.writeFileSync(path.join(bin, "agy"), `#!/bin/sh\necho called >> '${log}'\n`, { mode: 0o755 });
  const home = path.join(root, "library");
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  for (const [args, words] of [
    [["send", "draft", "--agent", "antigravity", "--request", "0".repeat(64)], /an Antigravity Send asks you about its permissions; run it yourself in a terminal, not from a script or an agent/],
    [["account", "connect", "antigravity"], /Packdeck does not sign in to Antigravity; run agy in a terminal and sign in there/],
  ] as const) {
    const run = spawnSync(process.execPath, [cli, ...args], { env: { ...process.env, HOME: root, PATH: bin, PACKDECK_HOME: home }, encoding: "utf8" });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, words);
    assert.equal(fs.existsSync(home), false);
    assert.equal(fs.existsSync(log), false);
  }
});

test("without an installed agy the engine and panel refuse a Send and a sign-in and make no account", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-containment-engine-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = { packdeck: path.join(root, "library"), claude: path.join(root, "claude"), codex: path.join(root, "codex"), gemini: path.join(root, "gemini"), grok: path.join(root, "grok"), skillRoots: [] };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], accountsHome: path.join(root, "accounts"), agy: () => null });
  const panel = createPanelRequests(engine);
  const build = engine.stageBuild("A skill that writes release notes", ["claude"], "skill") as { id: string };
  const shown = engine.draftRequest(build.id) as { sha256: string };
  await assert.rejects(engine.send(build.id, { agent: "antigravity", sha256: shown.sha256 }), /the antigravity route is off/);
  await assert.rejects(panel["packdeck.send"]({ id: build.id, agent: "antigravity", request: shown.sha256 }), /the antigravity route is off/);
  assert.throws(() => engine.connect("antigravity", {} as never), /Packdeck does not sign in to Antigravity/);
  assert.equal(fs.existsSync(path.join(root, "accounts")), false);
});

test("a request Antigravity may not take keeps its Send off Antigravity, even when that route was used last", async () => {
  const { sendMenu, sendRoutes, routeLabel } = await import("../desktop/src/panel/send-rule.ts");
  const antigravity = { agent: "antigravity", route: "antigravity", label: "Antigravity", state: "ready", model: null };
  const codex = { agent: "codex", route: "codex", label: "Codex", state: "ready", model: "gpt-6.1-terra" };
  const request = { ask: {}, sendable: sendableAgents({ prompt: "security-review", draft: "import" }) };
  assert.deepEqual(sendRoutes(request, [antigravity, codex], ["antigravity"]), [codex]);
  assert.deepEqual(sendMenu(request, [antigravity, codex], ["antigravity"]).map(({ route, status }) => [route, status]), [["codex", "ready"], ["antigravity", "not offered"]]);
  assert.equal(routeLabel("antigravity"), "Antigravity");
});

test("profile changes, approval withdrawal and Restore never launch agy", { skip: process.platform === "win32" ? "POSIX stand-ins; Windows uses native executables" : false }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-containment-plugin-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.claude, { recursive: true });
  fs.mkdirSync(homes.codex, { recursive: true });
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  for (const agent of ["agy", "claude", "codex"]) {
    fs.writeFileSync(path.join(bin, agent), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$0.log"\n', { mode: 0o755 });
  }
  // A profile can register with Codex even when this test only cares about Antigravity.
  useStandInPath(t, bin, "node", "sh", ...watcherTools);
  const env = { HOME: root, PATH: bin };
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
  assert.equal(fs.existsSync(path.join(bin, "agy.log")), false);
  assert.match(fs.readFileSync(path.join(bin, "claude.log"), "utf8"), /plugin/);
  assert.match(fs.readFileSync(path.join(bin, "codex.log"), "utf8"), /plugin add pd-work@packdeck/);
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

// Intent: the platform check finds out whether agy is installed before it installs the project's packages, and
// failed at its first stage when the Antigravity route began to load one. Loading it with no package must work.
test("the Antigravity route loads when no package is installed", () => {
  const hook = "data:text/javascript," + encodeURIComponent(
    `export async function resolve(specifier, context, next) {
      if (!specifier.startsWith(".") && !specifier.startsWith("node:") && !specifier.startsWith("file:")) throw new Error("no package here: " + specifier);
      return next(specifier, context);
    }`);
  const register = "data:text/javascript," + encodeURIComponent(`import { register } from "node:module"; register(${JSON.stringify(hook)});`);
  const route = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "antigravity.ts");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-no-agy-"));
  const result = spawnSync(process.execPath, ["--import", register, "--input-type=module", "-e", `const { findAgy } = await import(${JSON.stringify(pathToFileURL(route).href)}); console.log(String(findAgy({ PATH: "", HOME: ${JSON.stringify(home)}, USERPROFILE: ${JSON.stringify(home)}, LOCALAPPDATA: ${JSON.stringify(home)} }, process.platform)));`], { encoding: "utf8", timeout: 60_000 });
  fs.rmSync(home, { recursive: true, force: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "null");
});
