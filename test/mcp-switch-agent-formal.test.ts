// Intent: a fixed bug - packdeck mcp off claude-json:mcp:notes --harness codex exited 0 and switched off Claude Code's server.
// Given --harness, mcp on and off must switch the server for that agent only, or stop, say why and change nothing. The
// desktop app's switches pass the same agent, so they keep the same rule.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { commandHome } from "./command-home.ts";

const { createPanelRequests } = await import("../src/panel-requests.ts");

const json = (container: string) => JSON.stringify({ [container]: { notes: { command: "node", args: ["notes.mjs"] } } }, null, 2);
const toml = '[mcp_servers.notes]\ncommand = "node"\nargs = ["notes.mjs"]\n';
// Every settings file Packdeck switches servers in, by the start of its servers' ids, with the agent whose file it is.
const FILES: Array<[string, string, string, string]> = [
  ["claude-json", "claude", ".claude.json", json("mcpServers")],
  ["claude-settings", "claude", ".claude/settings.json", json("mcpServers")],
  ["codex", "codex", ".codex/config.toml", toml],
  ["grok", "grok", ".grok/config.toml", toml],
  ["cursor", "cursor", ".cursor/mcp.json", json("mcpServers")],
  ["gemini", "antigravity", ".gemini/config/mcp_config.json", json("mcpServers")],
  ["gemini-cli", "gemini-cli", ".gemini/settings.json", json("mcpServers")],
  ["opencode", "opencode", ".config/opencode/opencode.json", json("mcp")],
  ["opencode-jsonc", "opencode", ".config/opencode/opencode.jsonc", json("mcp")],
  ["copilot", "copilot", ".copilot/mcp-config.json", json("mcpServers")],
  ["copilot-mcp", "copilot", ".copilot/mcp.json", json("mcpServers")],
  ["pi", "pi", ".pi/agent/mcp.json", json("mcpServers")],
  ["pi-settings", "pi", ".pi/agent/settings.json", json("mcpServers")],
];
// Kimi's servers and custom folders' are in no file Packdeck switches, and no agent is called claud.
const AGENTS = [...new Set(FILES.map(([, agent]) => agent)), "kimi", "custom", "claud"];

function setup(t: TestContext) {
  const command = commandHome(t, "packdeck-mcp-agent-");
  for (const [, , file, text] of FILES) command.write(file, text);
  const theirs = () => Object.fromEntries(FILES.map(([, , file]) => [file, fs.readFileSync(path.join(command.home, file), "utf8")]));
  const record = () => {
    const file = path.join(command.home, ".packdeck", "disabled-mcp.json");
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  };
  return { ...command, theirs, record };
}

// Bounded check of the rule: every settings file above, with each agent named, asked to go on and off while it is on and
// while Packdeck has it off, by the command, by the desktop app's switch and by its switch for several servers.
test("a server switched for a named agent changes that agent's file alone, or stops, says why and changes nothing", async (t) => {
  const { packdeck, theirs, record } = setup(t);
  const start = theirs();
  const app = createPanelRequests();
  const ways: Array<(id: string, enabled: boolean, harness: string) => Promise<string | null>> = [
    async (id, enabled, harness) => {
      const { status, stderr } = await packdeck("mcp", enabled ? "on" : "off", id, "--harness", harness);
      assert.equal(status, stderr ? 1 : 0);
      return stderr || null;
    },
    async (id, enabled, harness) => {
      try {
        app["packdeck.mcp.toggle"]({ id, enabled, harness });
        return null;
      } catch (error) {
        return (error as Error).message;
      }
    },
    async (id, enabled, harness) => app["packdeck.mcp.toggleMany"]({ items: [{ id, enabled, harness }] }).errors[0]?.error ?? null,
  ];
  let cases = 0;
  for (const [prefix, owner, file] of FILES) {
    const id = `${prefix}:mcp:notes`;
    for (const way of ways) {
      for (const on of [true, false]) {
        if (!on) assert.equal(await way(id, false, owner), null, id);
        const [before, owned] = [theirs(), record()];
        assert.equal(before[file] === start[file], on, id);
        for (const harness of AGENTS.filter((agent) => agent !== owner)) {
          for (const enabled of [true, false]) {
            const refused = await way(id, enabled, harness);
            assert.equal(refused, `MCP server ${id} is in the settings of ${owner}, not ${harness}; nothing was changed`);
            assert.deepEqual([theirs(), record()], [before, owned], `${id} ${harness}`);
            cases += 1;
          }
        }
      }
      const others = Object.entries(theirs()).filter(([name]) => name !== file);
      assert.deepEqual(others, Object.entries(start).filter(([name]) => name !== file), `${id} off for ${owner}`);
      assert.equal(await way(id, true, owner), null, id);
      assert.deepEqual(theirs(), start, `${id} back on for ${owner}`);
    }
  }
  assert.equal(cases, 13 * 3 * 2 * 11 * 2);
});

test("packdeck mcp on and off take --harness before the id too", async (t) => {
  const { packdeck, theirs } = setup(t);
  const start = theirs();
  assert.equal((await packdeck("mcp", "off", "--harness", "codex", "codex:mcp:notes")).status, 0);
  assert.deepEqual(theirs(), { ...start, ".codex/config.toml": toml.replace("[mcp_servers.notes]\n", "[mcp_servers.notes]\nenabled = false\n") });
  assert.deepEqual(await packdeck("mcp", "on", "--harness", "claude", "codex:mcp:notes"), {
    status: 1, stdout: "", stderr: "MCP server codex:mcp:notes is in the settings of codex, not claude; nothing was changed",
  });
  assert.equal((await packdeck("mcp", "on", "--harness", "codex", "codex:mcp:notes")).status, 0);
  assert.deepEqual(theirs(), start);
});
