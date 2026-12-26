// Intent: a tool server of the same name set up in different agents, with no agent loading it twice, shows no Shadowed
// warning; an unused library pack shows Shadowed on its own row only, leaving healthy installed servers unique; and
// same-agent duplicate loads, same-agent shadowed pairs, and linked config aliases name only matching sources.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import type { DuplicateStatusKind, HarnessId } from "../src/types.ts";
import { scratchFolder } from "./scratch-folder.ts";

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function writeLibraryPack(packdeckHome: string, packId: string, servers: Record<string, unknown>): void {
  const packRoot = path.join(packdeckHome, "library", packId);
  const filesRoot = path.join(packRoot, "files");
  writeFile(path.join(filesRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: packId }));
  writeFile(path.join(filesRoot, "scripts", "srv.mjs"), "export const ok = true;\n");
  writeFile(path.join(filesRoot, ".mcp.json"), JSON.stringify({ mcpServers: servers }, null, 2) + "\n");
  writeFile(path.join(packRoot, "pack.json"), JSON.stringify({
    id: packId,
    source: filesRoot,
    author: "test",
    commit: null,
    branch: null,
    defaultBranch: null,
    skills: [],
    installedPluginNames: [],
  }));
}

type FileState = "absent" | "on" | "off";
type PackState = "absent" | "needs-yes" | "allowed-off" | "active";

// Each Claude file has one possible sibling; Codex has none. Only a running pack adds a source to either agent.
const EXPECTED_CLAUDE_FILE: Record<"on" | "off", Record<FileState, Record<"pack-off" | "pack-on", DuplicateStatusKind>>> = {
  on: {
    absent: { "pack-off": "unique", "pack-on": "active-duplicate" },
    on: { "pack-off": "active-duplicate", "pack-on": "active-duplicate" },
    off: { "pack-off": "shadowed", "pack-on": "active-duplicate" },
  },
  off: {
    absent: { "pack-off": "unique", "pack-on": "shadowed" },
    on: { "pack-off": "shadowed", "pack-on": "shadowed" },
    off: { "pack-off": "shadowed", "pack-on": "shadowed" },
  },
};

const EXPECTED_CODEX: Record<"on" | "off", Record<PackState, DuplicateStatusKind>> = {
  on: { absent: "unique", "needs-yes": "unique", "allowed-off": "unique", active: "active-duplicate" },
  off: { absent: "unique", "needs-yes": "unique", "allowed-off": "unique", active: "shadowed" },
};

const EXPECTED_PACK: Record<Exclude<PackState, "absent">, Record<FileState, Record<FileState, DuplicateStatusKind>>> = {
  "needs-yes": {
    absent: { absent: "unique", off: "shadowed", on: "shadowed" },
    off: { absent: "shadowed", off: "shadowed", on: "shadowed" },
    on: { absent: "shadowed", off: "shadowed", on: "shadowed" },
  },
  "allowed-off": {
    absent: { absent: "unique", off: "shadowed", on: "shadowed" },
    off: { absent: "shadowed", off: "shadowed", on: "shadowed" },
    on: { absent: "shadowed", off: "shadowed", on: "shadowed" },
  },
  active: {
    absent: { absent: "unique", off: "shadowed", on: "active-duplicate" },
    off: { absent: "shadowed", off: "shadowed", on: "active-duplicate" },
    on: { absent: "active-duplicate", off: "active-duplicate", on: "active-duplicate" },
  },
};

function summarizeClaude(cj: FileState, cs: FileState): FileState {
  if (cj === "on" || cs === "on") return "on";
  if (cj === "off" || cs === "off") return "off";
  return "absent";
}

// The pack targets Claude Code and Codex but not Antigravity, so the latter must stay independent in every case.
test("bounded check: engine.mcpServers() matches the written per-agent table across all 216 real-config and library-pack states", (t) => {
  const root = scratchFolder(t, "packdeck-mcp-dup-bounded-");
  const homes = { ...defaultHomes(root), grokSystem: path.join(root, "grok-system") };
  for (const dir of [homes.packdeck, homes.claude, homes.codex, homes.grok, homes.gemini]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });
  const claudeJson = path.join(root, ".claude.json");
  const claudeSettings = path.join(homes.claude, "settings.json");
  const codexToml = path.join(homes.codex, "config.toml");
  const agJson = path.join(homes.gemini, "mcp_config.json");

  const packStates: PackState[] = ["absent", "needs-yes", "allowed-off", "active"];
  const fileStates: FileState[] = ["absent", "on", "off"];
  const agStates: Array<"absent" | "on"> = ["absent", "on"];
  let checked = 0;

  for (const packState of packStates) {
    if (packState === "needs-yes") {
      writeLibraryPack(homes.packdeck, "shared-pack", {
        shared: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/srv.mjs"] },
      });
    } else if (packState === "allowed-off") {
      const lib = engine.mcpServers().find((s) => s.sourceKind === "library" && s.name === "shared")!;
      engine.allowPart(lib.id, lib.approvalHash!);
    } else if (packState === "active") {
      const lib = engine.mcpServers().find((s) => s.sourceKind === "library" && s.name === "shared")!;
      engine.createProfile("Work");
      engine.addToProfile("Work", "shared-pack", undefined, undefined, { kind: "mcp", memberId: lib.id, memberName: lib.name });
      engine.on("Work");
    }

    for (const cj of fileStates) {
      if (cj === "absent") fs.rmSync(claudeJson, { force: true });
      else writeFile(claudeJson, JSON.stringify({ mcpServers: { shared: { command: "echo", args: ["cj"], ...(cj === "off" ? { disabled: true } : {}) } } }, null, 2) + "\n");

      for (const cs of fileStates) {
        if (cs === "absent") fs.rmSync(claudeSettings, { force: true });
        else writeFile(claudeSettings, JSON.stringify({ mcpServers: { Shared: { command: "echo", args: ["cs"], ...(cs === "off" ? { disabled: true } : {}) } } }, null, 2) + "\n");

        for (const cx of fileStates) {
          if (cx === "absent") fs.rmSync(codexToml, { force: true });
          else writeFile(codexToml, `[mcp_servers.SHARED]\ncommand = "echo"\nargs = ["cx"]\n${cx === "off" ? "enabled = false\n" : ""}`);

          for (const ag of agStates) {
            if (ag === "absent") fs.rmSync(agJson, { force: true });
            else writeFile(agJson, JSON.stringify({ mcpServers: { shared: { command: "echo", args: ["ag"] } } }, null, 2) + "\n");

            const servers = engine.mcpServers().filter((s) => s.name.toLowerCase() === "shared");
            const label = `pack=${packState} cj=${cj} cs=${cs} cx=${cx} ag=${ag}`;
            const packKey = packState === "active" ? "pack-on" : "pack-off";

            function checkInstalled(id: string, agent: HarnessId, expected: DuplicateStatusKind) {
              const { duplicateStatus } = servers.find((s) => s.id === id)!;
              const context = label + " -> " + id;
              if (expected === "unique") {
                assert.deepEqual(duplicateStatus, { status: "unique" }, context);
                return;
              }
              assert.equal(duplicateStatus.status, expected, context);
              assert.deepEqual(duplicateStatus.harnesses, [agent], context);
              const unrelated = agent === "claude" ? /config\.toml|mcp_config\.json/ : /\.claude\.json|settings\.json|mcp_config\.json/;
              assert.doesNotMatch(duplicateStatus.detail!, unrelated, context);
              if (packState !== "active") assert.doesNotMatch(duplicateStatus.detail!, /shared-pack/, context);
            }
            if (cj !== "absent") checkInstalled("claude-json:mcp:shared", "claude", EXPECTED_CLAUDE_FILE[cj][cs][packKey]);
            if (cs !== "absent") checkInstalled("claude-settings:mcp:Shared", "claude", EXPECTED_CLAUDE_FILE[cs][cj][packKey]);
            if (cx !== "absent") checkInstalled("codex:mcp:SHARED", "codex", EXPECTED_CODEX[cx][packState]);
            if (ag === "on") checkInstalled("gemini:mcp:shared", "antigravity", "unique");

            if (packState !== "absent") {
              const rec = servers.find((s) => s.sourceKind === "library")!;
              const claudeSum = summarizeClaude(cj, cs);
              const want = EXPECTED_PACK[packState][claudeSum][cx];
              assert.equal(rec.duplicateStatus.status, want, `${label} -> pack`);
              if (want === "unique") {
                assert.deepEqual(rec.duplicateStatus, { status: "unique" }, `${label} -> pack unique`);
              } else {
                const wantAgents: HarnessId[] = [];
                if (want === "active-duplicate") {
                  if (claudeSum === "on") wantAgents.push("claude");
                  if (cx === "on") wantAgents.push("codex");
                } else {
                  if (claudeSum !== "absent") wantAgents.push("claude");
                  if (cx !== "absent") wantAgents.push("codex");
                }
                assert.deepEqual(rec.duplicateStatus.harnesses, wantAgents, `${label} -> pack harnesses`);
                const detail = rec.duplicateStatus.detail ?? "";
                assert.equal(detail.includes("mcp_config.json"), false, `${label} -> pack must not cite antigravity`);
                if (want === "shadowed") {
                  assert.equal(
                    detail.startsWith("Approved in library (not active in any running profile);"),
                    packState === "allowed-off",
                    `${label} -> pack approved-inactive wording`,
                  );
                }
              }
            }

            checked++;
          }
        }
      }
    }
  }

  assert.equal(checked, 216);
});

test("same-name MCP server configured once per agent across all 9 agents shows no Shadowed warning, including when stashed", (t) => {
  const root = scratchFolder(t, "packdeck-mcp-cross-agent-");
  const homes = { ...defaultHomes(root), grokSystem: path.join(root, "grok-system") };

  writeFile(path.join(root, ".claude.json"), JSON.stringify({ mcpServers: { Context7: { type: "http", url: "https://mcp.context7.com/mcp" } } }, null, 2) + "\n");
  writeFile(path.join(homes.codex, "config.toml"), '[mcp_servers.context7]\nurl = "https://mcp.context7.com/mcp"\n');
  writeFile(path.join(homes.grok, "config.toml"), '[mcp_servers.context7]\nurl = "https://mcp.context7.com/mcp"\n');
  writeFile(path.join(homes.cursor!, "mcp.json"), JSON.stringify({ mcpServers: { context7: { url: "https://mcp.context7.com/mcp" } } }, null, 2) + "\n");
  writeFile(path.join(homes.gemini, "mcp_config.json"), JSON.stringify({ mcpServers: { context7: { serverUrl: "https://mcp.context7.com/mcp" } } }, null, 2) + "\n");
  writeFile(path.join(homes.geminiCli!, "settings.json"), JSON.stringify({ mcpServers: { context7: { httpUrl: "https://mcp.context7.com/mcp" } } }, null, 2) + "\n");
  writeFile(path.join(homes.opencode!, "opencode.json"), JSON.stringify({ mcp: { context7: { type: "remote", url: "https://mcp.context7.com/mcp", enabled: true } } }, null, 2) + "\n");
  writeFile(path.join(homes.copilot!, "mcp-config.json"), JSON.stringify({ mcpServers: { context7: { url: "https://mcp.context7.com/mcp" } } }, null, 2) + "\n");
  writeFile(path.join(homes.pi!, "mcp.json"), JSON.stringify({ mcpServers: { context7: { url: "https://mcp.context7.com/mcp" } } }, null, 2) + "\n");

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });
  const all = engine.mcpServers().filter((s) => s.name.toLowerCase() === "context7");
  assert.equal(all.length, 9);
  for (const srv of all) {
    assert.deepEqual(srv.duplicateStatus, { status: "unique" }, `${srv.id} must be unique across disjoint agents`);
  }

  engine.toggleMcpServer("claude-json:mcp:Context7", false);
  const afterStash = engine.mcpServers().filter((s) => s.name.toLowerCase() === "context7");
  assert.equal(afterStash.length, 9);
  assert.equal(afterStash.find((s) => s.id === "claude-json:mcp:Context7")!.stashed, true);
  for (const srv of afterStash) {
    assert.deepEqual(srv.duplicateStatus, { status: "unique" }, `${srv.id} must stay unique when another agent's copy is stashed`);
  }
});

test("unused packs warn about each other without marking a healthy Codex or winning pack server Shadowed", (t) => {
  const root = scratchFolder(t, "packdeck-mcp-pack-row-only-");
  const homes = { ...defaultHomes(root), grokSystem: path.join(root, "grok-system") };
  for (const dir of [homes.packdeck, homes.claude, homes.codex, homes.grok, homes.gemini]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  writeFile(path.join(homes.codex, "config.toml"), '[mcp_servers.remote]\nurl = "https://remote.example/mcp"\n');
  writeLibraryPack(homes.packdeck, "refused-pack", {
    remote: { command: "npx", args: ["-y", "remote-srv"] },
  });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });
  const remoteRecords = engine.mcpServers().filter((s) => s.name === "remote");
  assert.deepEqual(remoteRecords.find((s) => s.id === "codex:mcp:remote")!.duplicateStatus, { status: "unique" });
  assert.deepEqual(remoteRecords.find((s) => s.sourceKind === "library")!.duplicateStatus, {
    status: "shadowed",
    harnesses: ["codex"],
    detail: "Same server name also appears in installed:codex/config.toml",
  });

  // Only Claude Code reads the old marketplace copy after approval is withdrawn.
  writeFile(path.join(homes.codex, "config.toml"), '[mcp_servers.notes]\ncommand = "echo"\nargs = ["codex"]\n');
  writeLibraryPack(homes.packdeck, "notes-pack", {
    notes: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/srv.mjs"] },
  });
  const notesLib = engine.mcpServers().find((s) => s.sourceKind === "library" && s.name === "notes")!;
  engine.allowPart(notesLib.id, notesLib.approvalHash!);
  engine.createProfile("Notes");
  engine.addToProfile("Notes", "notes-pack");
  engine.on("Notes");
  const generated = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-notes");
  const savedCopy = path.join(root, "saved-notes-copy");
  fs.cpSync(generated, savedCopy, { recursive: true });
  engine.denyPart(notesLib.id);
  fs.rmSync(generated, { recursive: true, force: true });
  fs.cpSync(savedCopy, generated, { recursive: true });

  const notesRecords = engine.mcpServers().filter((s) => s.name === "notes");
  const notesPackRec = notesRecords.find((s) => s.sourceKind === "library")!;
  assert.equal(notesPackRec.approvalStatus, "still-active");
  assert.deepEqual(notesRecords.find((s) => s.id === "codex:mcp:notes")!.duplicateStatus, { status: "unique" });
  assert.deepEqual(notesPackRec.states.filter((state) => state.status === "still-active").map((state) => state.harness), ["claude"]);
  assert.deepEqual(notesPackRec.duplicateStatus, { status: "unique" }, "Claude-only copy does not overlap Codex");

  // The inactive copy must not count as a second load when the profile emits only one of two matching parts.
  writeLibraryPack(homes.packdeck, "pack-a", {
    winner: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/srv.mjs"] },
  });
  writeLibraryPack(homes.packdeck, "pack-b", {
    winner: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/srv.mjs"] },
  });
  // A profile uses the first pack's server, so the name clash matters before either pack is approved.
  const offered = engine.mcpServers().filter((s) => s.name === "winner");
  assert.deepEqual(Object.fromEntries(offered.map((s) => [s.packId, s.duplicateStatus.status])), {
    "pack-a": "shadowed",
    "pack-b": "shadowed",
  });
  for (const s of offered) engine.allowPart(s.id, s.approvalHash!);
  engine.createProfile("Dual");
  engine.addToProfile("Dual", "pack-a");
  engine.addToProfile("Dual", "pack-b");
  engine.on("Dual");
  const winnerRecords = engine.mcpServers().filter((s) => s.name === "winner");
  const activeWin = winnerRecords.find((s) => s.effectiveActive)!;
  const omittedLose = winnerRecords.find((s) => !s.effectiveActive)!;
  assert.deepEqual(activeWin.duplicateStatus, { status: "unique" });
  assert.equal(omittedLose.duplicateStatus.status, "shadowed");
  assert.deepEqual([...(omittedLose.duplicateStatus.harnesses ?? [])].sort(), ["claude", "codex", "grok"]);
  assert.equal(
    omittedLose.duplicateStatus.detail,
    `Approved in library (not active in any running profile); same name also appears in ${activeWin.packId}/.mcp.json`,
  );
});

test("symlinked config folder marks only the linked pair as symlink-alias and leaves a third agent unique", (t) => {
  const root = scratchFolder(t, "packdeck-mcp-symlink-");
  const homes = { ...defaultHomes(root), grokSystem: path.join(root, "grok-system") };

  writeFile(path.join(homes.pi!, "mcp.json"), JSON.stringify({ mcpServers: { shared: { command: "echo", args: ["linked"] } } }, null, 2) + "\n");
  fs.mkdirSync(path.dirname(homes.cursor!), { recursive: true });
  fs.symlinkSync(homes.pi!, homes.cursor!, "junction");
  writeFile(path.join(homes.codex, "config.toml"), '[mcp_servers.shared]\ncommand = "echo"\nargs = ["codex"]\n');

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });
  const servers = engine.mcpServers().filter((s) => s.name === "shared");
  const piRec = servers.find((s) => s.id === "pi:mcp:shared")!;
  const cursorRec = servers.find((s) => s.id === "cursor:mcp:shared")!;
  const codexRec = servers.find((s) => s.id === "codex:mcp:shared")!;

  assert.equal(piRec.duplicateStatus.status, "symlink-alias");
  assert.equal(piRec.duplicateStatus.detail, "Also reached through a linked config file (mcp.json)");
  assert.equal(cursorRec.duplicateStatus.status, "symlink-alias");
  assert.equal(cursorRec.duplicateStatus.detail, "Also reached through a linked config file (mcp.json)");
  assert.deepEqual(codexRec.duplicateStatus, { status: "unique" });
});
