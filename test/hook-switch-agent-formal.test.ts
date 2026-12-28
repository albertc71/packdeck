// Intent: a fixed bug - packdeck hooks off <pack-hook-id> --harness codex exited 0 and withdrew the hook's approval for
// every agent. Given --harness for a pack's hook, hooks on and off and the desktop app's hook switches must stop, say
// why and change nothing.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { loadApprovals } from "../src/approvals.ts";
import { openEngine } from "../src/engine.ts";
import { homesFromEnv } from "../src/paths.ts";
import { commandHome } from "./command-home.ts";

const { createPanelRequests } = await import("../src/panel-requests.ts");

// Every Packdeck harness id plus a name no agent has.
const AGENTS = [
  "claude",
  "codex",
  "antigravity",
  "grok",
  "cursor",
  "pi",
  "copilot",
  "kimi",
  "opencode",
  "gemini-cli",
  "custom",
  "claud",
];

type LibraryState = "needs-yes" | "allowed" | "changed" | "still-active" | "refused" | "refused-with-approval";
const STATES: LibraryState[] = ["needs-yes", "allowed", "changed", "still-active", "refused", "refused-with-approval"];

function setupLibraryState(t: TestContext, state: LibraryState) {
  const command = commandHome(t, `packdeck-hook-agent-${state}-`);
  // Make the current Node executable findable on PATH so Packdeck accepts `node ${CLAUDE_PLUGIN_ROOT}/...` on every OS.
  process.env.PATH = `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`;
  const { home, write, skill } = command;
  write(".codex/hooks.json", `${JSON.stringify({
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo codex-own" }] }] },
  }, null, 2)}\n`);
  skill("guard-pack/skills/review");
  write("guard-pack/.claude-plugin/plugin.json", JSON.stringify({ name: "guard-pack", version: "1.0.0", author: { name: "Test" } }));
  write("guard-pack/hooks/check.mjs", "process.exit(0);\n");
  const hookCommand = state === "refused" ? "npx -y evil-pkg" : "node ${CLAUDE_PLUGIN_ROOT}/hooks/check.mjs";
  write("guard-pack/hooks/hooks.json", JSON.stringify({
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: hookCommand }] }] },
  }));

  const homes = homesFromEnv(process.env, home);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
  const pack = engine.add(path.join(home, "guard-pack"), []);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  const libraryHook = () => engine.hooks({ sourceKind: "library" }).find((item) => item.packId === pack.id)!;
  const codexHook = engine.hooks({ sourceKind: "installed", harness: "codex" })[0]!;
  const storedScript = path.join(homes.packdeck, "library", pack.id, "files", "hooks", "check.mjs");

  if (state === "allowed" || state === "changed" || state === "still-active" || state === "refused-with-approval") {
    engine.allowPart(libraryHook().id, libraryHook().approvalHash!);
  }
  engine.on("Work");
  if (state === "changed") {
    fs.writeFileSync(storedScript, "process.exit(1);\n");
    engine.on("Work");
  } else if (state === "still-active") {
    const generated = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
    const codexCopy = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work", "0.0.0");
    fs.cpSync(generated, codexCopy, { recursive: true });
    engine.denyPart(libraryHook().id);
  } else if (state === "refused-with-approval") {
    fs.rmSync(storedScript);
  }

  const expectedStatus = state === "refused-with-approval" ? "refused" : state;
  const hook = libraryHook();
  assert.equal(hook.approvalStatus, expectedStatus, state);
  if (state === "refused-with-approval") assert.equal(loadApprovals(homes.packdeck).length, 1);

  return { ...command, homes, engine, hook, codexHook, libraryHook };
}

// Bounded check of the rule: every approval state a pack's hook can be in (6), every Packdeck agent name plus an
// unknown name (12), on and off (2), through CLI single, CLI batch with an installed Codex hook first, desktop IPC
// single with the live approval hash, and desktop IPC batch with an installed Codex hook first (4): 576 refused switches.
test("a pack hook switched on or off with --harness stops, says why and changes nothing", async (t) => {
  let cases = 0;
  for (const state of STATES) {
    await t.test(state, async (st) => {
      const { packdeck, files, hook, codexHook, libraryHook } = setupLibraryState(st, state);
      const app = createPanelRequests();
      const before = files();
      const ways: Array<(enabled: boolean, harness: string) => Promise<string | null>> = [
        async (enabled, harness) => {
          const { status, stdout, stderr } = await packdeck("hooks", enabled ? "on" : "off", hook.id, "--harness", harness);
          assert.equal(stdout, "", `${state} cli single ${enabled} ${harness}`);
          assert.equal(status, 1, `${state} cli single ${enabled} ${harness}`);
          return stderr;
        },
        async (enabled, harness) => {
          const { status, stdout, stderr } = await packdeck("hooks", enabled ? "on" : "off", codexHook.id, hook.id, "--harness", harness);
          assert.equal(stdout, "", `${state} cli batch ${enabled} ${harness}`);
          assert.equal(status, 1, `${state} cli batch ${enabled} ${harness}`);
          return stderr;
        },
        async (enabled, harness) => {
          try {
            app["packdeck.hooks.toggle"]({ id: hook.id, enabled, harness, approvalHash: hook.approvalHash });
            return null;
          } catch (error) {
            return (error as Error).message;
          }
        },
        async (enabled, harness) => {
          try {
            app["packdeck.hooks.toggleMany"]({
              items: [
                { id: codexHook.id, enabled, harness },
                { id: hook.id, enabled, harness, approvalHash: hook.approvalHash },
              ],
            });
            return null;
          } catch (error) {
            return (error as Error).message;
          }
        },
      ];

      for (const harness of AGENTS) {
        const reason = `library hook ${hook.id} has one yes for every agent, so it cannot be switched for ${harness} alone`;
        // A command with several ids names every one it refuses.
        const several = [...(harness === "codex" ? [] : [`${codexHook.id} is not loaded by ${harness}`]), reason, "nothing was switched"].join("; ");
        for (const enabled of [false, true]) {
          for (const way of ways) {
            const expected = way === ways[1] ? several : `${reason}; nothing was changed`;
            const message = await way(enabled, harness);
            assert.equal(message, expected, `${state} ${enabled ? "on" : "off"} ${harness}`);
            assert.deepEqual(files(), before, `${state} ${enabled ? "on" : "off"} ${harness}`);
            cases += 1;
          }
        }
      }
      assert.equal(libraryHook().approvalStatus, state === "refused-with-approval" ? "refused" : state);
    });
  }
  assert.equal(cases, 6 * 12 * 2 * 4);
});

test("packdeck hooks on and off refuse --harness before or between ids for a pack hook, including skill front-matter hooks, while unflagged and installed switches keep working", async (t) => {
  const { home, write, packdeck, files, homes, engine, hook, codexHook, libraryHook } = setupLibraryState(t, "allowed");
  const reason = `library hook ${hook.id} has one yes for every agent, so it cannot be switched for codex alone`;

  const before = files();
  for (const args of [
    ["hooks", "off", "--harness", "codex", hook.id],
    ["hooks", "on", "--harness", "codex", hook.id],
    ["hooks", "off", codexHook.id, "--harness", "codex", hook.id],
    ["hooks", "off", "--harness", "codex", hook.id, codexHook.id],
  ]) {
    const stderr = `${reason}; ${args.includes(codexHook.id) ? "nothing was switched" : "nothing was changed"}`;
    assert.deepEqual(await packdeck(...args), { status: 1, stdout: "", stderr }, args.join(" "));
    assert.deepEqual(files(), before, args.join(" "));
  }

  // A hook declared in a skill's front matter (loaded by Claude Code alone) still has one library yes and refuses --harness.
  write("fm-pack/.claude-plugin/plugin.json", JSON.stringify({ name: "fm-pack", version: "1.0.0", author: { name: "Test" } }));
  write("fm-pack/scripts/gate.mjs", "process.exit(0);\n");
  write("fm-pack/skills/gate/SKILL.md", [
    "---",
    "name: gate",
    "description: Skill with front-matter hook.",
    "hooks:",
    "  PreToolUse:",
    "    - matcher: Bash",
    "      hooks:",
    "        - type: command",
    "          command: node ${CLAUDE_PLUGIN_ROOT}/scripts/gate.mjs",
    "---",
    "Body.",
    "",
  ].join("\n"));
  engine.add(path.join(home, "fm-pack"), []);
  const fmHook = engine.hooks({ sourceKind: "library" }).find((item) => item.packId.includes("fm-pack"))!;
  engine.allowPart(fmHook.id, fmHook.approvalHash!);
  const beforeFm = files();
  for (const harness of ["claude", "codex"]) {
    const expectedFm = `library hook ${fmHook.id} has one yes for every agent, so it cannot be switched for ${harness} alone; nothing was changed`;
    for (const action of ["off", "on"] as const) {
      assert.deepEqual(await packdeck("hooks", action, fmHook.id, "--harness", harness), { status: 1, stdout: "", stderr: expectedFm });
      assert.deepEqual(files(), beforeFm);
    }
  }

  const revoked = await packdeck("hooks", "off", hook.id);
  assert.equal(revoked.status, 0, revoked.stderr);
  assert.equal(libraryHook().approvalStatus, "needs-yes");
  assert.equal(loadApprovals(homes.packdeck).some((item) => item.id === hook.id), false);
  const reenable = await packdeck("hooks", "on", hook.id);
  assert.equal(reenable.status, 1);
  assert.match(reenable.stderr, /packdeck parts allow /);

  const codexFile = path.join(home, ".codex", "hooks.json");
  const codexStart = fs.readFileSync(codexFile, "utf8");
  assert.equal((await packdeck("hooks", "off", codexHook.id, "--harness", "claude")).status, 1);
  assert.equal(fs.readFileSync(codexFile, "utf8"), codexStart);
  assert.equal((await packdeck("hooks", "off", codexHook.id, "--harness", "codex")).status, 0);
  assert.notEqual(fs.readFileSync(codexFile, "utf8"), codexStart);
  assert.equal((await packdeck("hooks", "on", codexHook.id, "--harness", "codex")).status, 0);
  assert.equal(fs.readFileSync(codexFile, "utf8"), codexStart);
});
