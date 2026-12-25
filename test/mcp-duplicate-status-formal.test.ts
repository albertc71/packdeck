// Intent: a tool server of the same name set up in different agents, with no agent loading it twice, shows no Shadowed
// warning, while same-agent duplicate loads, same-agent shadowed pairs, and symlinked config aliases keep their exact
// classification and name only matching sources.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { assignDuplicateStatuses } from "../src/mcp.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import type { HarnessId, McpServerRecord } from "../src/types.ts";
import { scratchFolder } from "./scratch-folder.ts";

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

interface Template {
  key: string;
  sourceKind: "installed" | "library";
  rootId: string;
  packId: string;
  relativePath: string;
  harnesses: HarnessId[];
  loads: HarnessId[];
  fileKey: string;
  approvalStatus?: McpServerRecord["approvalStatus"];
  activeInProfiles?: string[];
  stillActiveHarnesses?: HarnessId[];
}

function makeRecord(tpl: Template, files: Record<string, string>, nameVariant: string): McpServerRecord {
  const effectiveActive = tpl.loads.length > 0;
  const states = tpl.harnesses.map((harness) => {
    if (tpl.sourceKind === "installed") {
      return { harness, status: effectiveActive ? ("on" as const) : ("off-external" as const), canToggle: true, mode: "stash" as const };
    }
    const status = tpl.stillActiveHarnesses?.includes(harness)
      ? ("still-active" as const)
      : (tpl.approvalStatus === "still-active" ? ("needs-yes" as const) : (tpl.approvalStatus ?? "needs-yes"));
    return { harness, status, canToggle: false, mode: "approval" as const };
  });
  return {
    id: `${tpl.key}:mcp:shared`,
    name: nameVariant,
    transport: "stdio",
    storage: tpl.sourceKind === "library" ? "library-part" : "json-mcp-servers",
    sourceKind: tpl.sourceKind,
    rootId: tpl.rootId,
    packId: tpl.packId,
    sourceFile: files[tpl.fileKey],
    relativePath: tpl.relativePath,
    harnesses: [...tpl.harnesses],
    states,
    enabled: effectiveActive,
    effectiveActive,
    ...(tpl.approvalStatus ? { approvalStatus: tpl.approvalStatus } : {}),
    ...(tpl.activeInProfiles ? { activeInProfiles: [...tpl.activeInProfiles] } : {}),
    sha256: "a".repeat(64),
    duplicateStatus: { status: "unique" },
  };
}

// Rule (bounded check across all 1,452 ordered 2- and 3-record combinations of 12 distinct templates using real files
// and a real symlinked directory on disk): for any combination of same-name MCP server records, a record is marked
// unique whenever no other installed record in a different root resolves to the same config file and no agent targets
// both records; symlink-alias when another installed record in a different root resolves to the same file (naming
// only linked files); active-duplicate when no linked alias exists and at least one agent loads both records (naming
// only overlapping loading agents); and shadowed only when another record shares at least one agent without any agent
// loading both (naming only overlapping agents and sources).
test("bounded check: assignDuplicateStatuses classifies all 1,452 ordered 2- and 3-record same-name combinations across agents, states, and links", (t) => {
  const root = scratchFolder(t, "packdeck-mcp-dup-bounded-");
  const realDir = path.join(root, "real");
  const claudeMain = path.join(realDir, "claude.json");
  const claudeSettings = path.join(realDir, "claude-settings.json");
  const codexMain = path.join(realDir, "codex.toml");
  const codexAlt = path.join(realDir, "codex-alt.toml");
  const agMain = path.join(realDir, "ag.json");
  const packA = path.join(realDir, "pack-a.mcp.json");
  const packB = path.join(realDir, "pack-b.mcp.json");
  for (const file of [claudeMain, claudeSettings, codexMain, codexAlt, agMain, packA, packB]) {
    writeFile(file, "{}\n");
  }

  const linkDir = path.join(root, "linked-dir");
  fs.symlinkSync(realDir, linkDir, "junction");
  const linkedFile = path.join(linkDir, "claude.json");

  const files: Record<string, string> = {
    claudeMain,
    claudeSettings,
    codexMain,
    codexAlt,
    agMain,
    agLinked: linkedFile,
    packA,
    packB,
  };
  const canonicalKey = (tpl: Template): string | null => {
    if (tpl.sourceKind !== "installed") return null;
    if (tpl.fileKey === "agLinked") return "claudeMain";
    return tpl.fileKey;
  };

  const templates: Template[] = [
    { key: "claude-on", sourceKind: "installed", rootId: "claude", packId: "installed:claude", relativePath: ".claude.json", harnesses: ["claude"], loads: ["claude"], fileKey: "claudeMain" },
    { key: "claude-off", sourceKind: "installed", rootId: "claude", packId: "installed:claude", relativePath: "settings.json", harnesses: ["claude"], loads: [], fileKey: "claudeSettings" },
    { key: "codex-on", sourceKind: "installed", rootId: "codex", packId: "installed:codex", relativePath: "config.toml", harnesses: ["codex"], loads: ["codex"], fileKey: "codexMain" },
    { key: "codex-off", sourceKind: "installed", rootId: "codex", packId: "installed:codex", relativePath: "config-alt.toml", harnesses: ["codex"], loads: [], fileKey: "codexAlt" },
    { key: "ag-on", sourceKind: "installed", rootId: "gemini", packId: "installed:gemini", relativePath: "mcp_config.json", harnesses: ["antigravity"], loads: ["antigravity"], fileKey: "agMain" },
    { key: "ag-linked", sourceKind: "installed", rootId: "gemini", packId: "installed:gemini", relativePath: "linked_mcp.json", harnesses: ["antigravity"], loads: ["antigravity"], fileKey: "agLinked" },
    { key: "lib-needs", sourceKind: "library", rootId: "pack-a", packId: "pack-a", relativePath: ".mcp.json", harnesses: ["claude", "codex"], loads: [], fileKey: "packA", approvalStatus: "needs-yes" },
    { key: "lib-approved-off", sourceKind: "library", rootId: "pack-a", packId: "pack-a", relativePath: "inactive.mcp.json", harnesses: ["claude", "codex"], loads: [], fileKey: "packA", approvalStatus: "allowed" },
    { key: "lib-approved-on", sourceKind: "library", rootId: "pack-b", packId: "pack-b", relativePath: "active.mcp.json", harnesses: ["claude", "codex"], loads: ["claude", "codex"], fileKey: "packB", approvalStatus: "allowed", activeInProfiles: ["Work"] },
    { key: "lib-still-claude", sourceKind: "library", rootId: "pack-a", packId: "pack-a", relativePath: "still-cl.mcp.json", harnesses: ["claude", "codex"], loads: ["claude"], fileKey: "packA", approvalStatus: "still-active", stillActiveHarnesses: ["claude"] },
    { key: "lib-still-codex", sourceKind: "library", rootId: "pack-b", packId: "pack-b", relativePath: "still-cx.mcp.json", harnesses: ["claude", "codex"], loads: ["codex"], fileKey: "packB", approvalStatus: "still-active", stillActiveHarnesses: ["codex"] },
    { key: "lib-codex-only", sourceKind: "library", rootId: "pack-b", packId: "pack-b", relativePath: "codex-only.mcp.json", harnesses: ["codex"], loads: ["codex"], fileKey: "packB", approvalStatus: "allowed", activeInProfiles: ["Work"] },
  ];

  const nameVariants = ["shared", "Shared", "SHARED"];
  const tuples: Template[][] = [];
  for (let i = 0; i < templates.length; i++) {
    for (let j = 0; j < templates.length; j++) {
      if (j === i) continue;
      tuples.push([templates[i], templates[j]]);
      for (let k = 0; k < templates.length; k++) {
        if (k === i || k === j) continue;
        tuples.push([templates[i], templates[j], templates[k]]);
      }
    }
  }
  assert.equal(tuples.length, 1452);

  for (const tuple of tuples) {
    const records = tuple.map((tpl, idx) => makeRecord(tpl, files, nameVariants[idx]));
    assignDuplicateStatuses(records);
    const label = tuple.map((tpl) => tpl.key).join(" + ");

    for (let i = 0; i < tuple.length; i++) {
      const cur = tuple[i];
      const rec = records[i];
      const others = tuple.filter((_, idx) => idx !== i);
      const curCanon = canonicalKey(cur);
      const expectedLinked = curCanon !== null
        ? others.filter((o) => canonicalKey(o) === curCanon && o.rootId !== cur.rootId)
        : [];
      const expectedLoadedAgents = new Set<HarnessId>();
      for (const o of others) {
        for (const h of o.loads) {
          if (cur.loads.includes(h)) expectedLoadedAgents.add(h);
        }
      }
      const expectedOverlappingOthers = others.filter((o) => o.harnesses.some((h) => cur.harnesses.includes(h)));
      const expectedOverlappingAgents = new Set<HarnessId>();
      for (const o of expectedOverlappingOthers) {
        for (const h of o.harnesses) {
          if (cur.harnesses.includes(h)) expectedOverlappingAgents.add(h);
        }
      }

      if (expectedLinked.length > 0) {
        assert.equal(rec.duplicateStatus.status, "symlink-alias", `${label} -> ${cur.key}`);
        const linkedAgents = new Set(expectedLinked.flatMap((o) => o.harnesses.filter((h) => cur.harnesses.includes(h))));
        assert.deepEqual(new Set(rec.duplicateStatus.harnesses ?? []), linkedAgents, `${label} -> ${cur.key} linked harnesses`);
        for (const o of others) {
          const mentioned = (rec.duplicateStatus.detail ?? "").includes(o.relativePath);
          assert.equal(mentioned, expectedLinked.includes(o), `${label} -> ${cur.key} linked detail ${o.relativePath}`);
        }
      } else if (expectedLoadedAgents.size > 0) {
        assert.equal(rec.duplicateStatus.status, "active-duplicate", `${label} -> ${cur.key}`);
        assert.deepEqual(new Set(rec.duplicateStatus.harnesses ?? []), expectedLoadedAgents, `${label} -> ${cur.key} active harnesses`);
      } else if (expectedOverlappingAgents.size > 0) {
        assert.equal(rec.duplicateStatus.status, "shadowed", `${label} -> ${cur.key}`);
        assert.deepEqual(new Set(rec.duplicateStatus.harnesses ?? []), expectedOverlappingAgents, `${label} -> ${cur.key} shadowed harnesses`);
        const detail = rec.duplicateStatus.detail ?? "";
        const wantApprovedPrefix = cur.sourceKind === "library" && cur.approvalStatus === "allowed" && cur.loads.length === 0;
        assert.equal(detail.startsWith("Approved in library (not active in any running profile);"), wantApprovedPrefix, `${label} -> ${cur.key} approvedInactive wording`);
        for (const o of others) {
          const ref = `${o.packId}/${o.relativePath}`;
          assert.equal(detail.includes(ref), expectedOverlappingOthers.includes(o), `${label} -> ${cur.key} shadowed detail ${ref}`);
        }
      } else {
        assert.deepEqual(rec.duplicateStatus, { status: "unique" }, `${label} -> ${cur.key} must stay unique when no agent overlaps`);
      }
    }

    // Re-running assignDuplicateStatuses on a reduced set resets prior status cleanly.
    const single = [records[0]];
    assignDuplicateStatuses(single);
    assert.deepEqual(single[0].duplicateStatus, { status: "unique" }, `${label} -> single reset`);
  }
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

  // Disabling Claude's copy (stashed) keeps all 9 unique.
  engine.toggleMcpServer("claude-json:mcp:Context7", false);
  const afterStash = engine.mcpServers().filter((s) => s.name.toLowerCase() === "context7");
  assert.equal(afterStash.length, 9);
  assert.equal(afterStash.find((s) => s.id === "claude-json:mcp:Context7")!.stashed, true);
  for (const srv of afterStash) {
    assert.deepEqual(srv.duplicateStatus, { status: "unique" }, `${srv.id} must stay unique when another agent's copy is stashed`);
  }
});

test("same-agent overlap warns only on the overlapping agent and never leaks onto a third agent or unrelated detail", (t) => {
  const root = scratchFolder(t, "packdeck-mcp-same-agent-");
  const homes = { ...defaultHomes(root), grokSystem: path.join(root, "grok-system") };

  const claudeJson = path.join(root, ".claude.json");
  const claudeSettings = path.join(homes.claude, "settings.json");
  const codexToml = path.join(homes.codex, "config.toml");

  writeFile(claudeJson, JSON.stringify({ mcpServers: { shared: { command: "echo", args: ["a"] } } }, null, 2) + "\n");
  writeFile(claudeSettings, JSON.stringify({ mcpServers: { shared: { command: "echo", args: ["b"] } } }, null, 2) + "\n");
  writeFile(codexToml, '[mcp_servers.shared]\ncommand = "echo"\nargs = ["c"]\n');

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });

  // Both Claude files active -> Claude copies are active-duplicate, Codex is unique.
  const bothActive = engine.mcpServers().filter((s) => s.name === "shared");
  assert.equal(bothActive.find((s) => s.id === "claude-json:mcp:shared")!.duplicateStatus.status, "active-duplicate");
  assert.equal(bothActive.find((s) => s.id === "claude-settings:mcp:shared")!.duplicateStatus.status, "active-duplicate");
  assert.deepEqual(bothActive.find((s) => s.id === "codex:mcp:shared")!.duplicateStatus, { status: "unique" });

  // Disable Claude settings.json copy -> Claude copies are shadowed naming only Claude, Codex stays unique.
  writeFile(claudeSettings, JSON.stringify({ mcpServers: { shared: { command: "echo", args: ["b"], disabled: true } } }, null, 2) + "\n");
  const oneDisabled = engine.mcpServers().filter((s) => s.name === "shared");
  const claudeJsonRec = oneDisabled.find((s) => s.id === "claude-json:mcp:shared")!;
  const claudeSettingsRec = oneDisabled.find((s) => s.id === "claude-settings:mcp:shared")!;
  const codexRec = oneDisabled.find((s) => s.id === "codex:mcp:shared")!;
  assert.deepEqual(claudeJsonRec.duplicateStatus, {
    status: "shadowed",
    harnesses: ["claude"],
    detail: "Same server name also appears in installed:claude/settings.json",
  });
  assert.deepEqual(claudeSettingsRec.duplicateStatus, {
    status: "shadowed",
    harnesses: ["claude"],
    detail: "Same server name also appears in installed:claude/.claude.json",
  });
  assert.deepEqual(codexRec.duplicateStatus, { status: "unique" });
});

test("inactive library server overlaps only its target agents while Antigravity stays unique", (t) => {
  const root = scratchFolder(t, "packdeck-mcp-lib-disjoint-");
  const homes = { ...defaultHomes(root), grokSystem: path.join(root, "grok-system") };

  writeFile(path.join(root, ".claude.json"), JSON.stringify({ mcpServers: { notes: { command: "echo", args: ["claude"] } } }, null, 2) + "\n");
  writeFile(path.join(homes.gemini, "mcp_config.json"), JSON.stringify({ mcpServers: { notes: { command: "echo", args: ["ag"] } } }, null, 2) + "\n");

  const packRoot = path.join(homes.packdeck, "library", "notes-pack");
  const filesRoot = path.join(packRoot, "files");
  writeFile(path.join(filesRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "notes-pack" }));
  writeFile(path.join(filesRoot, "scripts", "notes.mjs"), "export const ok = true;\n");
  writeFile(path.join(filesRoot, ".mcp.json"), JSON.stringify({
    mcpServers: { notes: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/notes.mjs"] } },
  }, null, 2) + "\n");
  writeFile(path.join(packRoot, "pack.json"), JSON.stringify({
    id: "notes-pack",
    source: filesRoot,
    author: "test",
    commit: null,
    branch: null,
    defaultBranch: null,
    skills: [],
    installedPluginNames: [],
  }));

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });
  const lib = engine.mcpServers().find((s) => s.sourceKind === "library" && s.name === "notes")!;
  engine.allowPart(lib.id, lib.approvalHash!);

  const servers = engine.mcpServers().filter((s) => s.name === "notes");
  const agRec = servers.find((s) => s.id === "gemini:mcp:notes")!;
  const claudeRec = servers.find((s) => s.id === "claude-json:mcp:notes")!;
  const libRec = servers.find((s) => s.sourceKind === "library")!;

  assert.deepEqual(agRec.duplicateStatus, { status: "unique" });
  assert.deepEqual(claudeRec.duplicateStatus, {
    status: "shadowed",
    harnesses: ["claude"],
    detail: "Same server name also appears in notes-pack/.mcp.json",
  });
  assert.deepEqual(libRec.duplicateStatus, {
    status: "shadowed",
    harnesses: ["claude"],
    detail: "Approved in library (not active in any running profile); same name also appears in installed:claude/.claude.json",
  });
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
