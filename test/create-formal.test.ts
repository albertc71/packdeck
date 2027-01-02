// Bounded formal checks for Create's Enter-to-send safety gates, Select all on long lists,
// paused connected AI Disconnect behavior, and line disclosure + Search or ask non-sending.
import assert from "node:assert/strict";
import test from "node:test";
import { sendableAgents } from "../src/ai-runner.ts";
import { parseLink } from "../src/link-source.ts";
import {
  aiConnectionAction,
  classifyCreateJob,
  createSubmitDecision,
  describeCreateLine,
  extractCheckSource,
  fullRequestText,
  paletteAskAction,
  pickEligibleRoute,
  preparedLinePrefix,
  selectableRowsForChoices,
  toggleSelectAll,
  visibleListItems,
  type CreateRoute,
  type DraftChoiceLike,
  type LineRouteJob,
} from "../desktop/src/panel/create-rules.ts";

const CLAUDE_READY: CreateRoute = { agent: "claude", label: "Claude Code", route: "claude-code", state: "ready", model: "sonnet", account: "user@example.com" };
const AGY_READY: CreateRoute = { agent: "antigravity", label: "Antigravity", route: "antigravity", state: "ready", model: null, account: null };
const CODEX_PAUSED: CreateRoute = { agent: "codex", label: "Codex", route: "codex", state: "off", model: "gpt-6.1-terra", account: "user@example.com" };
const GROK_OFF: CreateRoute = { agent: "grok", label: "Grok Build", route: "grok", state: "off", model: "grok-4.7", account: null };

// Rule 1: Pressing Enter in Create never sends a request when the input holds a credential, the job is unclear,
// no eligible connected AI is ready, no target agent is chosen for a build, the input is empty or composing,
// a request is already running, a Mix lacks a name or source profiles, or the opened request preview is stale.
test("bounded check: Create Enter gate enforces every safety block across 8,640 input/state combinations", () => {
  type TextCase = { text: string; kind: "empty" | "credential" | "unclear" | "check-pack" | "build-skill" | "build-plugin" | "mix" | "tidy" | "ask" };
  const texts: TextCase[] = [
    { text: "", kind: "empty" },
    { text: "   \n\t ", kind: "empty" },
    { text: "Write release notes from merged changes", kind: "build-skill" },
    { text: "Can you write release notes from merged changes?", kind: "build-skill" },
    { text: "Make a skill to organize my notes", kind: "build-skill" },
    { text: "Make a skill that reviews plugins", kind: "build-skill" },
    { text: "Write a skill for the Figma plugin API", kind: "build-skill" },
    { text: "Can you make a skill that writes release notes?", kind: "build-skill" },
    { text: "I need a new skill for release notes", kind: "build-skill" },
    { text: "Build a plugin to tidy repositories and run checks", kind: "build-plugin" },
    { text: "Make a Node.js plugin for release checks", kind: "build-plugin" },
    { text: "Make a\nNode.js plugin\nfor release checks", kind: "build-plugin" },
    { text: "Mix a profile from Daily and Review", kind: "mix" },
    { text: "Mix a new profile from my writing skills", kind: "mix" },
    { text: "Can you mix Daily and Review?", kind: "mix" },
    { text: "github.com/example-labs/review-kit", kind: "check-pack" },
    { text: "~/skills/local-pack", kind: "check-pack" },
    { text: "Tidy my skills and suggest tags", kind: "tidy" },
    { text: "Tidy my new skills", kind: "tidy" },
    { text: "Find duplicates", kind: "tidy" },
    { text: "Organize library", kind: "tidy" },
    { text: "Which skills help me write?", kind: "ask" },
    { text: "Which of my skills can create plugins?", kind: "ask" },
    { text: "Which skills help me organize my notes?", kind: "ask" },
    { text: "Release stuff", kind: "unclear" },
    { text: "Deploy with key sk-ant-1234567890abcdefghij12345", kind: "credential" },
    { text: "Use password = hunter-secret to log in", kind: "credential" },
  ];
  const routeSets: Array<{ label: string; routes: CreateRoute[] | null; hasClaude: boolean; hasAgy: boolean }> = [
    { label: "loading", routes: null, hasClaude: false, hasAgy: false },
    { label: "none", routes: [GROK_OFF], hasClaude: false, hasAgy: false },
    { label: "paused-only", routes: [CODEX_PAUSED, GROK_OFF], hasClaude: false, hasAgy: false },
    { label: "agy-only", routes: [AGY_READY, GROK_OFF], hasClaude: false, hasAgy: true },
    { label: "claude-ready", routes: [CLAUDE_READY, AGY_READY], hasClaude: true, hasAgy: true },
  ];

  // Explicit job classification assertions for overlap, multi-line, and polite-prefix invariance.
  const statedSentences: ReadonlyArray<readonly [string, string]> = [
    ["Make a skill to organize my notes", "build-skill"],
    ["Make a skill to find duplicates", "build-skill"],
    ["Make a skill to mix profiles", "build-skill"],
    ["Make a skill that reviews plugins", "build-skill"],
    ["Write a skill for the Figma plugin API", "build-skill"],
    ["Write release notes from merged changes", "build-skill"],
    ["I need a new skill for release notes", "build-skill"],
    ["I need a new plugin for release notes", "build-plugin"],
    ["Make a Node.js plugin for release checks", "build-plugin"],
    ["Make a\nNode.js plugin\nfor release checks", "build-plugin"],
    ["Make a skill. Not a plugin", "build-skill"],
    ["Build a plugin to suggest tags", "build-plugin"],
    ["Build a plugin to tidy repositories", "build-plugin"],
    ["Mix Daily and Review", "mix"],
    ["Mix a new profile from my writing skills", "mix"],
    ["Tidy my new skills", "tidy"],
    ["Organize my new skills", "tidy"],
    ["Tidy my skills and suggest tags", "tidy"],
    ["Find duplicates", "tidy"],
    ["Organize library", "tidy"],
    ["Which of my skills can create plugins?", "ask"],
    ["Which skills help me organize my notes?", "ask"],
    ["List my skills", "ask"],
    ["Check github.com/example-labs/review-kit", "check-pack"],
    ["Check ~/skills/my-pack", "check-pack"],
  ];
  for (const [sentence, expected] of statedSentences) {
    assert.equal(classifyCreateJob(sentence), expected, sentence);
    assert.equal(classifyCreateJob(`Please ${sentence}`), expected, `Please + ${sentence}`);
    const politeQuestion = sentence.endsWith("?") ? `Can you please ${sentence}` : `Can you please ${sentence}?`;
    assert.equal(classifyCreateJob(politeQuestion), expected, `Can you please + ${sentence}`);
  }
  // Bare and polite check-pack links normalize to https:// (accepted by parseLink) and folders keep their path.
  const checkSources: ReadonlyArray<readonly [string, { source: string; sourceKind: "link" | "folder" }]> = [
    ["github.com/example-labs/review-kit", { source: "https://github.com/example-labs/review-kit", sourceKind: "link" }],
    ["www.github.com/example-labs/review-kit", { source: "https://www.github.com/example-labs/review-kit", sourceKind: "link" }],
    ["gitlab.com/example-labs/review-kit", { source: "https://gitlab.com/example-labs/review-kit", sourceKind: "link" }],
    ["bitbucket.org/example-labs/review-kit", { source: "https://bitbucket.org/example-labs/review-kit", sourceKind: "link" }],
    ["codeberg.org/example-labs/review-kit", { source: "https://codeberg.org/example-labs/review-kit", sourceKind: "link" }],
    ["https://github.com/example-labs/review-kit", { source: "https://github.com/example-labs/review-kit", sourceKind: "link" }],
    ["Please check github.com/example-labs/review-kit", { source: "https://github.com/example-labs/review-kit", sourceKind: "link" }],
    ["Can you please check github.com/example-labs/review-kit?", { source: "https://github.com/example-labs/review-kit", sourceKind: "link" }],
    ["~/skills/my-pack", { source: "~/skills/my-pack", sourceKind: "folder" }],
    ["Please check ~/skills/my-pack", { source: "~/skills/my-pack", sourceKind: "folder" }],
    ["Can you check ~/skills/my-pack?", { source: "~/skills/my-pack", sourceKind: "folder" }],
  ];
  for (const [text, expected] of checkSources) {
    assert.deepEqual(extractCheckSource(text), expected, `extractCheckSource(${text})`);
    const submit = createSubmitDecision({ text, routes: [CLAUDE_READY], targetAgentsCount: 1 });
    assert.deepEqual(submit, { action: "check-pack", ...expected }, `createSubmitDecision(${text})`);
    const line = describeCreateLine({ text, routes: [CLAUDE_READY], targetAgentsCount: 1 });
    assert.deepEqual(
      line,
      { kind: "local", text: expected.sourceKind === "folder" ? "Enter checks this folder without AI" : "Enter checks this link without AI" },
      `describeCreateLine(${text})`,
    );
    if (expected.sourceKind === "link") {
      assert.doesNotThrow(() => parseLink(expected.source), `parseLink accepts ${expected.source}`);
    }
  }
  assert.equal(classifyCreateJob("Can you make a skill that writes release notes?"), "build-skill");
  assert.equal(classifyCreateJob("Could you write a skill for changelogs?"), "build-skill");
  assert.equal(classifyCreateJob("Would you build a Node.js plugin for tests?"), "build-plugin");
  assert.equal(classifyCreateJob("Can you write release notes from merged changes?"), "build-skill");
  assert.equal(classifyCreateJob("Can you mix Daily and Review?"), "mix");
  assert.equal(classifyCreateJob("Can you list my skills?"), "ask");

  let cases = 0;
  for (const tc of texts) {
    for (const rs of routeSets) {
      for (const composing of [false, true]) {
        for (const busy of [false, true]) {
          for (const sending of [false, true]) {
            for (const mixComplete of [false, true]) {
              for (const targetAgentsCount of [0, 4]) {
                for (const previewStale of [false, true]) {
                  cases++;
                  const label = `${tc.kind} / ${rs.label} / comp=${composing} busy=${busy} send=${sending} mix=${mixComplete} agents=${targetAgentsCount} stale=${previewStale}`;
                  const decision = createSubmitDecision({
                    text: tc.text,
                    routes: rs.routes,
                    composing,
                    busy,
                    sending,
                    mixReady: mixComplete,
                    mixName: mixComplete ? "Release week" : "",
                    mixProfiles: mixComplete ? ["Daily"] : [],
                    targetAgentsCount,
                    previewOpen: true,
                    previewStale,
                  });

                  if (composing || busy || sending || tc.kind === "empty") {
                    assert.equal(decision.action, "ignore", label);
                    continue;
                  }
                  if (tc.kind === "credential") {
                    assert.deepEqual(decision, { action: "block", reason: "credential" }, label);
                    continue;
                  }
                  if (tc.kind === "unclear") {
                    assert.deepEqual(decision, { action: "clarify", reason: "unclear" }, label);
                    continue;
                  }
                  if (tc.kind === "check-pack") {
                    assert.equal(decision.action, "check-pack", label);
                    const expected = extractCheckSource(tc.text)!;
                    assert.equal(decision.source, expected.source, label);
                    assert.equal(decision.sourceKind, expected.sourceKind, label);
                    if (decision.sourceKind === "link") {
                      assert.doesNotThrow(() => parseLink(decision.source), label);
                    }
                    continue;
                  }
                  if (tc.kind === "mix" && !mixComplete) {
                    assert.deepEqual(decision, { action: "mix-setup", reason: "mix-needs-details" }, label);
                    continue;
                  }
                  if ((tc.kind === "build-skill" || tc.kind === "build-plugin") && targetAgentsCount === 0) {
                    assert.deepEqual(decision, { action: "block", reason: "no-agents" }, label);
                    continue;
                  }
                  const eligible = tc.kind === "ask" || tc.kind === "tidy" ? rs.hasClaude : rs.hasClaude || rs.hasAgy;
                  if (!eligible) {
                    assert.deepEqual(decision, { action: "block", reason: "no-ai" }, label);
                    continue;
                  }
                  if (previewStale) {
                    assert.deepEqual(decision, { action: "refresh", reason: "preview-stale" }, label);
                    continue;
                  }
                  assert.equal(decision.action, "send", label);
                  assert.equal(decision.job, tc.kind, label);
                  assert.equal(decision.route.state, "ready", label);
                  if (tc.kind === "ask" || tc.kind === "tidy") {
                    assert.notEqual(decision.route.agent, "antigravity", label);
                  }
                }
              }
            }
          }
        }
      }
    }
  }
  assert.equal(cases, 8640);

  // Single route picker for Create line jobs the app calls describeCreateLine with (revise, tidy, ask).
  for (const job of ["revise", "tidy", "ask"] as const) {
    const line = describeCreateLine({
      text: "Check this carefully",
      jobOverride: job,
      routes: [AGY_READY, CLAUDE_READY],
      preferredRoute: "antigravity",
      recentRoutes: ["antigravity"],
    });
    assert.equal(line.kind, "ready", job);
    assert.equal(line.route.agent, "claude", `${job} picks Claude Code instead of Antigravity`);
  }

  // Real engine sendableAgents lists fed through pickEligibleRoute (exact path PreparedRequestPanel uses).
  const enginePurposes: Array<{ prompt: string; draft: string; copied?: boolean; allowAgy: boolean }> = [
    { prompt: "build-skill", draft: "build", copied: false, allowAgy: true },
    { prompt: "build-plugin", draft: "build", copied: false, allowAgy: true },
    { prompt: "mix", draft: "mix", copied: false, allowAgy: true },
    { prompt: "fix-findings", draft: "build", copied: false, allowAgy: true },
    { prompt: "fix-findings", draft: "build", copied: true, allowAgy: false },
    { prompt: "revise", draft: "build", copied: false, allowAgy: false },
    { prompt: "security-review", draft: "build", copied: false, allowAgy: false },
    { prompt: "compatibility-review", draft: "build", copied: false, allowAgy: false },
    { prompt: "security-review", draft: "import", copied: false, allowAgy: false },
    { prompt: "compatibility-review", draft: "import", copied: false, allowAgy: false },
    { prompt: "organize", draft: "organize", allowAgy: false },
    { prompt: "converse", draft: "converse", allowAgy: false },
  ];
  for (const purpose of enginePurposes) {
    const sendable = sendableAgents(purpose);
    const chosen = pickEligibleRoute(sendable, [AGY_READY, CLAUDE_READY], "antigravity", ["antigravity"]);
    assert.ok(chosen, `${purpose.prompt}/${purpose.draft}`);
    assert.equal(chosen.agent, purpose.allowAgy ? "antigravity" : "claude", `${purpose.prompt}/${purpose.draft} copied=${Boolean(purpose.copied)}`);
    const agyOnly = pickEligibleRoute(sendable, [AGY_READY], "antigravity");
    assert.equal(agyOnly?.agent ?? null, purpose.allowAgy ? "antigravity" : null);
  }
});

// Rule 2: Select all on a long list built from real draft choices only toggles eligible non-code items in scope,
// never selects or approves any hook or tool-server choice, and searching filters across the full list rather than
// only the initial five rows.
test("bounded check: selectableRowsForChoices + Select all never approves hooks or tool servers and search reaches all rows across 1,093 lists", () => {
  type Kind = "skill" | "hook" | "mcp";
  const kinds: Kind[] = ["skill", "hook", "mcp"];
  const lists: Kind[][] = [[]];
  for (let from = 0, len = 1; len <= 6; len++) {
    const end = lists.length;
    for (; from < end; from++) {
      for (const k of kinds) lists.push([...lists[from], k]);
    }
  }
  assert.equal(lists.length, 1093);

  for (const spec of lists) {
    const rawChoices: DraftChoiceLike[] = spec.map((k, idx) => ({
      code: `C${idx + 1}`,
      name: `item-${idx}`,
      folder: `folder-${idx}`,
      kind: k,
    }));
    const items = selectableRowsForChoices(rawChoices);
    const allIds = items.map((i) => i.id);
    const eligibleIds = spec.map((k, idx) => (k === "skill" ? `C${idx + 1}` : null)).filter((id): id is string => id !== null);
    const codeIds = new Set(spec.map((k, idx) => (k !== "skill" ? `C${idx + 1}` : null)).filter((id): id is string => id !== null));

    for (const item of items) {
      assert.equal(Boolean(item.requiresCodeApproval), codeIds.has(item.id));
    }

    const folded = visibleListItems(items, "", false, 5);
    assert.equal(folded.visible.length, Math.min(items.length, 5));
    assert.equal(folded.hiddenCount, Math.max(0, items.length - 5));

    if (items.length === 6) {
      const searched = visibleListItems(items, "item-5", false, 5);
      assert.deepEqual(searched.visible.map((i) => i.id), ["C6"]);
      assert.equal(searched.hiddenCount, 0);
    }

    const afterFirst = toggleSelectAll(items, [], allIds);
    assert.deepEqual([...afterFirst].sort(), [...eligibleIds].sort());
    for (const id of afterFirst) assert.equal(codeIds.has(id), false);

    const afterSecond = toggleSelectAll(items, afterFirst, allIds);
    assert.deepEqual(afterSecond, []);
  }
});

// Rule 3: In AI connections, every Codex or Grok Build route with a saved account shows Disconnect even when paused,
// every Codex or Grok Build route without a saved account shows Connect, and program-owned routes show neither.
test("bounded check: AI connection action matches an independent table across all 36 route/state/account combinations", () => {
  const EXPECTED: ReadonlyArray<{ route: string; state: string; account: string | null; action: "connect" | "disconnect" | "none" }> = [
    { route: "codex", state: "ready", account: null, action: "disconnect" },
    { route: "codex", state: "ready", account: "connected", action: "disconnect" },
    { route: "codex", state: "ready", account: "alice@example.com", action: "disconnect" },
    { route: "codex", state: "off", account: null, action: "connect" },
    { route: "codex", state: "off", account: "connected", action: "disconnect" },
    { route: "codex", state: "off", account: "alice@example.com", action: "disconnect" },
    { route: "codex", state: "not set up", account: null, action: "connect" },
    { route: "codex", state: "not set up", account: "connected", action: "disconnect" },
    { route: "codex", state: "not set up", account: "alice@example.com", action: "disconnect" },
    { route: "grok", state: "ready", account: null, action: "disconnect" },
    { route: "grok", state: "ready", account: "connected", action: "disconnect" },
    { route: "grok", state: "ready", account: "alice@example.com", action: "disconnect" },
    { route: "grok", state: "off", account: null, action: "connect" },
    { route: "grok", state: "off", account: "connected", action: "disconnect" },
    { route: "grok", state: "off", account: "alice@example.com", action: "disconnect" },
    { route: "grok", state: "not set up", account: null, action: "connect" },
    { route: "grok", state: "not set up", account: "connected", action: "disconnect" },
    { route: "grok", state: "not set up", account: "alice@example.com", action: "disconnect" },
    { route: "claude-code", state: "ready", account: null, action: "none" },
    { route: "claude-code", state: "ready", account: "connected", action: "none" },
    { route: "claude-code", state: "ready", account: "alice@example.com", action: "none" },
    { route: "claude-code", state: "off", account: null, action: "none" },
    { route: "claude-code", state: "off", account: "connected", action: "none" },
    { route: "claude-code", state: "off", account: "alice@example.com", action: "none" },
    { route: "claude-code", state: "not set up", account: null, action: "none" },
    { route: "claude-code", state: "not set up", account: "connected", action: "none" },
    { route: "claude-code", state: "not set up", account: "alice@example.com", action: "none" },
    { route: "antigravity", state: "ready", account: null, action: "none" },
    { route: "antigravity", state: "ready", account: "connected", action: "none" },
    { route: "antigravity", state: "ready", account: "alice@example.com", action: "none" },
    { route: "antigravity", state: "off", account: null, action: "none" },
    { route: "antigravity", state: "off", account: "connected", action: "none" },
    { route: "antigravity", state: "off", account: "alice@example.com", action: "none" },
    { route: "antigravity", state: "not set up", account: null, action: "none" },
    { route: "antigravity", state: "not set up", account: "connected", action: "none" },
    { route: "antigravity", state: "not set up", account: "alice@example.com", action: "none" },
  ];

  assert.equal(EXPECTED.length, 36);
  for (const row of EXPECTED) {
    assert.equal(
      aiConnectionAction({ route: row.route, state: row.state, account: row.account }),
      row.action,
      `${row.route} / ${row.state} / ${String(row.account)}`,
    );
  }
});

// Rule 4: Every AI job (CreateStart, follow-up revise, and PreparedRequestPanel cards for waiting/Fix/AI review)
// that shares data beyond the person's typed words names that shared data on the line before sending,
// and Search or ask's Ask action always opens Create for review with autoSend disabled.
test("bounded check: Create and prepared request lines name every extra shared source and Search or ask never auto-sends", () => {
  const jobs: Array<{ job: Exclude<LineRouteJob, "unclear">; text: string; expectExtra: (lib: boolean, att: boolean) => string | null }> = [
    { job: "build-skill", text: "Write release notes from merged changes", expectExtra: () => null },
    { job: "build-plugin", text: "Build a plugin for release checks", expectExtra: () => null },
    { job: "mix", text: "Mix a profile from Daily and Review", expectExtra: () => "your profile skills" },
    { job: "tidy", text: "Tidy my skills and suggest tags", expectExtra: () => "your skill list" },
    { job: "ask", text: "Which skills help me write?", expectExtra: (lib, att) => [lib ? "your skill list" : "", att ? "the attached skill" : ""].filter(Boolean).join(" and ") || null },
    { job: "revise", text: "Add a step that runs tests", expectExtra: () => "the draft files" },
    { job: "check-pack", text: "github.com/example-labs/review-kit", expectExtra: () => null },
  ];

  let lineCases = 0;
  for (const item of jobs) {
    for (const shareLibrary of [false, true]) {
      for (const attachment of [false, true]) {
        lineCases++;
        const line = describeCreateLine({
          text: item.text,
          jobOverride: item.job,
          routes: [CLAUDE_READY],
          mixReady: true,
          mixName: "Release week",
          mixProfiles: ["Daily"],
          targetAgentsCount: 4,
          shareLibrary,
          attachment,
        });
        if (item.job === "check-pack") {
          assert.equal(line.kind, "local");
          assert.match(line.text, /without AI/);
        } else {
          assert.equal(line.kind, "ready");
          const expectedExtra = item.expectExtra(shareLibrary, attachment);
          assert.equal(line.extra, expectedExtra);
          if (expectedExtra) assert.ok(line.prefix.includes(expectedExtra), `${item.job}: ${line.prefix}`);
          else assert.equal(line.prefix, "Enter sends this to ");
        }
      }
    }
  }
  assert.equal(lineCases, 28);

  // PreparedRequestPanel disclosure line for every draft request kind the app renders.
  const preparedExpected: Record<string, string> = {
    build: "Ready to send this to ",
    mix: "Ready to send this and your profile skills to ",
    fix: "Ready to send this and the draft files to ",
    revise: "Ready to send this and the draft files to ",
    security: "Ready to send this and the draft files to ",
    compatibility: "Ready to send this and the draft files to ",
  };
  for (const [kind, expected] of Object.entries(preparedExpected)) {
    assert.equal(preparedLinePrefix(kind), expected, kind);
  }

  const queries = ["", "   ", "which skills help me write?", "sk-ant-1234567890abcdefghij12345", "a".repeat(200)];
  for (const createEnabled of [false, true]) {
    for (const query of queries) {
      const action = paletteAskAction(query, createEnabled);
      if (!createEnabled || !query.trim()) {
        assert.equal(action, null);
      } else {
        assert.ok(action);
        assert.equal(action.autoSend, false);
        assert.equal(action.query, query.trim());
        assert.equal(action.title, `Ask: “${query.trim()}”`);
      }
    }
  }

  // Every opened request with a send note includes both the request text and the fixed note added at sending.
  for (const body of ["Write release notes", "Line 1\nLine 2"]) {
    for (const note of [undefined, null, "", "   ", "Reply ONLY with the format asked for above."]) {
      const full = fullRequestText(body, note);
      assert.ok(full.includes(body));
      if (note && note.trim()) {
        assert.ok(full.includes(note.trim()), "fullRequestText includes the note added at sending");
      } else {
        assert.equal(full, body);
      }
    }
  }
});
