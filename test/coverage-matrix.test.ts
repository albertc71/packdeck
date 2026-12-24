// Coverage Matrix classification, order invariance, filtering, and snapshot drift checks.
// Intent source: PACK-414 goal and PACK-394 matrix_watcher spec (VISION.md safety visibility rules).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildMatrixRows,
  classifyMatrixCell,
  filterMatrixRows,
  matrixColumns,
  resolveMatrixCell,
  type MatrixCellInput,
} from "../desktop/src/panel/coverage-matrix.ts";
import { computeSnapshotDrift, runDoctor } from "../src/doctor.ts";
import { defaultHomes } from "../src/paths.ts";
import type { DuplicateStatus, McpServerRecord } from "../src/types.ts";

function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function shuffle<T>(items: readonly T[], next: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

// Rule: a Coverage Matrix cell never reports plain "on" when the item is off, quarantined, stashed, refused,
// enforced, read-only, needs approval, still active without approval, shadowed, duplicate, unchecked, or drifted for that agent,
// and never exposes a direct toggle on refused, enforced, read-only, or approval-gated states. A cell with a toggle
// always keeps the notice that other agents read the same hook file, since switching it asks about them.
test("bounded check: every combination of raw state, safety flags, duplicate status, and drift preserves cell precedence", () => {
  const rawStatuses = [
    "on",
    "off-packdeck",
    "off-external",
    "quarantined",
    "stashed",
    "on-elsewhere",
    "enforced",
    "needs-yes",
    "unread",
    "allowed",
    "changed",
    "refused",
    "still-active",
    "not-loaded",
    "read-only",
    "custom-external",
  ] as const;
  const dupStatuses: DuplicateStatus["status"][] = ["unique", "active-duplicate", "standby-duplicate", "possible-duplicate", "shadowed", "symlink-alias", "check-incomplete"];
  const sharedNotice = "Listed for Claude Code and Grok Build terminal from one file";
  let cases = 0;

  for (const rawStatus of rawStatuses) {
    for (const refused of [null, "wrapper refused"]) {
      for (const enforced of [false, true]) {
        for (const quarantined of [false, true]) {
          for (const stashed of [false, true]) {
            for (const drifted of [false, true]) {
              for (const dupStatus of dupStatuses) {
                cases++;
                const cell = classifyMatrixCell({
                  harness: "claude",
                  rawStatus,
                  canToggle: true,
                  refused,
                  enforced,
                  quarantined,
                  stashed,
                  drifted,
                  driftDetail: drifted ? "Differs across claude, codex" : undefined,
                  duplicateStatus: dupStatus === "unique" ? { status: "unique" } : { status: dupStatus, harnesses: ["claude"], detail: dupStatus },
                  sharedNotice,
                });
                if (cell.canToggle) {
                  assert.equal(
                    cell.sharedNotice,
                    sharedNotice,
                    `Expected the shared file notice for ${JSON.stringify({ rawStatus, drifted, dupStatus })}`,
                  );
                }
                const mustNotBePlainOn =
                  Boolean(refused) ||
                  enforced ||
                  quarantined ||
                  stashed ||
                  drifted ||
                  rawStatus !== "on" && rawStatus !== "allowed" && rawStatus !== "custom-external" ||
                  dupStatus === "active-duplicate" ||
                  dupStatus === "standby-duplicate" ||
                  dupStatus === "check-incomplete" ||
                  dupStatus === "possible-duplicate" ||
                  dupStatus === "shadowed";
                if (mustNotBePlainOn) {
                  assert.notEqual(
                    cell.state,
                    "on",
                    `Expected non-on cell for ${JSON.stringify({ rawStatus, refused, enforced, quarantined, stashed, drifted, dupStatus })}`,
                  );
                } else {
                  assert.equal(cell.state, "on");
                }
                const mustBlockToggle =
                  Boolean(refused) ||
                  enforced ||
                  rawStatus === "refused" ||
                  rawStatus === "enforced" ||
                  rawStatus === "needs-yes" ||
                  rawStatus === "unread" ||
                  rawStatus === "changed" ||
                  rawStatus === "still-active" ||
                  rawStatus === "not-loaded" ||
                  rawStatus === "read-only";
                if (mustBlockToggle) {
                  assert.equal(
                    cell.canToggle,
                    false,
                    `Expected toggle blocked for ${JSON.stringify({ rawStatus, refused, enforced })}`,
                  );
                }
              }
            }
          }
        }
      }
    }
  }
  assert.equal(cases, rawStatuses.length * 2 * 2 * 2 * 2 * 2 * dupStatuses.length);
});

// The ask: a skill never shows as off for an agent while another folder it reads still holds that skill.
test("a moved copy of a skill the agent still loads from another folder reads Still on, and its switch puts the copy back", () => {
  const detail = "Still loads the copy in ~/.codex/skills; this one is moved away";
  assert.deepEqual(classifyMatrixCell({ harness: "cursor", rawStatus: "on-elsewhere", canToggle: true, detail }),
    { state: "on-elsewhere", label: "Still on", detail, canToggle: true, nextEnabled: true, sharedFolder: false });
});

// Rule: merging multiple states for one (item, harness) cell yields the same winner, label, detail, and flags in every order.
test("property test: resolveMatrixCell is strictly invariant to input state permutations (200 seeded cases)", () => {
  const pool: MatrixCellInput[] = [
    { harness: "claude", rawStatus: "on", canToggle: true, detail: "active copy" },
    { harness: "claude", rawStatus: "off-packdeck", canToggle: true, detail: "turned off" },
    { harness: "claude", rawStatus: "off-external", canToggle: true, detail: "external setting" },
    { harness: "claude", rawStatus: "quarantined", canToggle: true, quarantined: true, detail: "Moves shared folder (shared folder)" },
    { harness: "claude", rawStatus: "stashed", canToggle: true, stashed: true, detail: "stashed" },
    { harness: "claude", rawStatus: "on-elsewhere", canToggle: true, detail: "Still loads the copy in ~/.codex/skills; this one is moved away" },
    { harness: "claude", rawStatus: "needs-yes", canToggle: false, detail: "needs exact-byte approval" },
    { harness: "claude", rawStatus: "unread", canToggle: false, detail: "approvals.json is not valid JSON" },
    { harness: "claude", rawStatus: "refused", canToggle: false, refused: "uses env wrapper" },
    { harness: "claude", rawStatus: "enforced", canToggle: false, enforced: true, detail: "policy" },
    { harness: "claude", rawStatus: "not-loaded", canToggle: false, detail: "rejected file" },
    { harness: "claude", rawStatus: "on", canToggle: true, drifted: true, driftDetail: "args differ" },
    { harness: "claude", rawStatus: "on", canToggle: true, duplicateStatus: { status: "shadowed", harnesses: ["claude"], detail: "shadowed copy" } },
    { harness: "claude", rawStatus: "on", canToggle: true, duplicateStatus: { status: "symlink-alias", harnesses: ["claude"], detail: "linked" } },
  ];
  const next = rng(0x414c0de);
  for (let i = 0; i < 200; i++) {
    const count = 1 + Math.floor(next() * 6);
    const chosen: MatrixCellInput[] = [];
    for (let j = 0; j < count; j++) chosen.push(pool[Math.floor(next() * pool.length)]!);
    const baseline = resolveMatrixCell(chosen, "Claude Code");
    const permuted = resolveMatrixCell(shuffle(chosen, next), "Claude Code");
    assert.deepEqual(permuted, baseline, `Permutation mismatch on seed case ${i}`);
  }
});

// A closed agent folder: a report that the app showed only an error when it could not open an agent's own folder. The
// agent must stay in view and be named as closed.
test("matrixColumns shows detected harnesses and those whose folder is closed by default, reveals absent ones on request, and keeps custom only when used", () => {
  const agents = [
    { id: "codex", short: "Codex", display: "Codex", folderFound: true, roots: [{ id: "agents" }] },
    { id: "claude", short: "Claude", display: "Claude Code", folderFound: true, roots: [{ id: "claude" }] },
    { id: "cursor", short: "Cursor", display: "Cursor", folderFound: false, roots: [{ id: "cursor" }] },
    { id: "pi", short: "Pi", display: "Pi", folderFound: false, paused: true, roots: [{ id: "pi" }] },
    { id: "grok", short: "Grok", display: "Grok Build", folderFound: false, folderClosed: true as const, roots: [{ id: "grok" }] },
  ];
  const rows = buildMatrixRows({
    catalog: [],
    hooks: [],
    subagents: [],
    mcpServers: [],
    commands: [],
    skillDuplicates: new Map(),
    labels: { claude: "Claude", codex: "Codex", cursor: "Cursor", custom: "Custom" },
  });
  assert.deepEqual(matrixColumns(agents, rows, false).map((c) => c.id), ["claude", "codex", "grok"]);
  assert.deepEqual(matrixColumns(agents, rows, true).map((c) => c.id), ["claude", "codex", "grok", "cursor"]);
  assert.deepEqual(matrixColumns([{ id: "cursor", short: "Cursor", display: "Cursor", folderFound: false }], rows, false), []);

  const rowWithCustom = [{
    id: "custom:one",
    kind: "skill" as const,
    name: "one",
    subtitle: "custom",
    sourceKind: "installed",
    searchText: "one",
    inspect: { kind: "skill" as const, pack: "installed:custom", skill: "one", key: "custom:one" },
    cells: { custom: classifyMatrixCell({ harness: "custom", rawStatus: "on", canToggle: false }) },
    hasIssue: false,
  }];
  assert.deepEqual(matrixColumns(agents, rowWithCustom, false).map((c) => c.id), ["claude", "codex", "grok", "custom"]);
});

test("computeSnapshotDrift reuses doctor's raw MCP comparison (including Codex auth names) and detects SKILL.md drift", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-drift-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const claude = path.join(dir, ".claude");
  const codex = path.join(dir, ".codex");
  const claudeSkill = path.join(claude, "skills", "deploy");
  const codexSkill = path.join(codex, "skills", "deploy");
  const sameA = path.join(claude, "skills", "same");
  const sameB = path.join(codex, "skills", "same");
  const linkedSkill = path.join(dir, ".grok", "skills", "deploy");
  for (const [folder, body] of [
    [claudeSkill, "claude version"],
    [codexSkill, "codex version"],
    [sameA, "identical"],
    [sameB, "identical"],
  ]) {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: x\n---\n${body}\n`);
  }
  fs.mkdirSync(path.dirname(linkedSkill), { recursive: true });
  fs.symlinkSync(claudeSkill, linkedSkill, "junction");

  fs.writeFileSync(
    path.join(dir, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        github: { command: "node", args: ["/v1.js"], headers: { Authorization: "Bearer ${GH_TOKEN}" } },
        "codex-auth-match": { url: "https://example.com/mcp", headers: { Authorization: "Bearer ${API_TOKEN}" }, env: { TEAM: "eng" } },
      },
    }),
  );
  fs.writeFileSync(
    path.join(codex, "config.toml"),
    [
      "[mcp_servers.github]",
      'command = "node"',
      'args = ["/v2.js"]',
      'bearer_token_env_var = "GH_TOKEN"',
      "",
      "[mcp_servers.codex-auth-match]",
      'url = "https://example.com/mcp"',
      'bearer_token_env_var = "API_TOKEN"',
      'env_vars = ["TEAM"]',
      "",
    ].join("\n"),
  );

  const homes = {
    ...defaultHomes(dir),
    userHome: dir,
    packdeck: path.join(dir, ".packdeck"),
    claude,
    codex,
  };
  const drift = computeSnapshotDrift(homes, [
    { name: "deploy", rootId: "claude", directory: claudeSkill, harnesses: ["claude"] },
    { name: "deploy", rootId: "codex", directory: codexSkill, harnesses: ["codex"] },
    { name: "deploy", rootId: "grok", directory: linkedSkill, harnesses: ["grok"], isSymlink: true },
    { name: "same", rootId: "claude", directory: sameA, harnesses: ["claude"] },
    { name: "same", rootId: "codex", directory: sameB, harnesses: ["codex"] },
  ]);
  const doctorMcpDrift = runDoctor(homes).findings
    .filter((f) => f.kind === "drift" && f.server)
    .map((f) => ({ server: f.server, harnesses: f.harnesses, fields: f.field }));

  assert.deepEqual(drift.mcp, [{ server: "github", harnesses: ["claude", "codex"], fields: ["args"] }]);
  assert.deepEqual(doctorMcpDrift, [{ server: "github", harnesses: ["claude", "codex"], fields: "args" }]);
  // Grok Build reads Claude Code's copy through its link, so the drift names only the two real copies.
  assert.deepEqual(drift.skills, [{ skill: "deploy", harnesses: ["claude", "codex"], roots: ["claude", "codex"] }]);
});

test("buildMatrixRows flags drifted MCP cells only on participating harnesses and filterMatrixRows filters by kind, status, and search", () => {
  const mcpServers: McpServerRecord[] = [
    {
      id: "claude:mcp:github",
      name: "github",
      transport: "stdio",
      storage: "json-mcp-servers",
      sourceKind: "installed",
      rootId: "claude",
      packId: "installed:claude",
      command: "node",
      args: ["/v1.js"],
      sourceFile: "/home/.claude.json",
      relativePath: ".claude.json",
      harnesses: ["claude"],
      states: [{ harness: "claude", status: "on", canToggle: true, mode: "stash" }],
      enabled: true,
      sha256: "a".repeat(64),
      duplicateStatus: { status: "shadowed", harnesses: ["codex"], detail: "Same server name also appears in installed:codex/config.toml" },
    },
    {
      id: "claude:mcp:shared-docs",
      name: "shared-docs",
      transport: "stdio",
      storage: "json-mcp-servers",
      sourceKind: "installed",
      rootId: "claude",
      packId: "installed:claude",
      command: "node",
      args: ["/docs.js"],
      sourceFile: "/home/.claude.json",
      relativePath: ".claude.json",
      harnesses: ["claude"],
      states: [{ harness: "claude", status: "on", canToggle: true, mode: "stash" }],
      enabled: true,
      sha256: "b".repeat(64),
      duplicateStatus: { status: "shadowed", harnesses: ["codex"], detail: "Same server name also appears in installed:codex/config.toml" },
    },
  ];
  const rows = buildMatrixRows({
    catalog: [],
    hooks: [],
    subagents: [],
    mcpServers,
    commands: [],
    skillDuplicates: new Map(),
    drift: { mcp: [{ server: "github", harnesses: ["claude", "codex"], fields: ["args"] }], skills: [] },
    labels: { claude: "Claude", codex: "Codex" },
  });
  const githubRow = rows.find((r) => r.name === "github")!;
  const docsRow = rows.find((r) => r.name === "shared-docs")!;
  assert.equal(githubRow.cells.claude?.state, "drifted");
  assert.match(githubRow.cells.claude?.detail ?? "", /args differ/);
  assert.equal(docsRow.cells.claude?.state, "on");

  const cols = [{ id: "claude", label: "Claude", display: "Claude Code", detected: true, sharesAgents: false }];
  assert.deepEqual(
    filterMatrixRows(rows, cols, { kind: "mcp", status: "drifted", search: "git" }).map((r) => r.name),
    ["github"],
  );
  assert.deepEqual(
    filterMatrixRows(rows, cols, { kind: "hook", status: "all", search: "" }),
    [],
  );
});
