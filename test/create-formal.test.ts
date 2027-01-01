// Bounded formal checks for Create's Enter-to-send safety gates, Select all on long lists,
// paused connected AI Disconnect behavior, and line disclosure + Search or ask non-sending.
import assert from "node:assert/strict";
import test from "node:test";
import {
  aiConnectionAction,
  createSubmitDecision,
  describeCreateLine,
  fullRequestText,
  paletteAskAction,
  toggleSelectAll,
  visibleListItems,
  type CreateJob,
  type CreateRoute,
  type SelectableListItem,
} from "../desktop/src/panel/create-rules.ts";

const CLAUDE_READY: CreateRoute = { agent: "claude", label: "Claude Code", route: "claude-code", state: "ready", model: "sonnet", account: "user@example.com" };
const AGY_READY: CreateRoute = { agent: "antigravity", label: "Antigravity", route: "antigravity", state: "ready", model: null, account: null };
const CODEX_PAUSED: CreateRoute = { agent: "codex", label: "Codex", route: "codex", state: "off", model: "gpt-6.1-terra", account: "user@example.com" };
const GROK_OFF: CreateRoute = { agent: "grok", label: "Grok Build", route: "grok", state: "off", model: "grok-4.7", account: null };

// Rule 1: Pressing Enter in Create never sends a request when the input holds a credential, the job is unclear,
// no eligible connected AI is ready, the input is empty or composing, a request is already running, a Mix lacks
// a name or source profiles, or the opened request preview is stale.
test("bounded check: Create Enter gate enforces every safety block across 1,920 input/state combinations", () => {
  type TextCase = { text: string; kind: "empty" | "credential" | "unclear" | "check-pack" | "build-skill" | "build-plugin" | "mix" | "tidy" | "ask" };
  const texts: TextCase[] = [
    { text: "", kind: "empty" },
    { text: "   \n\t ", kind: "empty" },
    { text: "Write release notes from merged changes", kind: "build-skill" },
    { text: "Build a plugin for release checks and hooks", kind: "build-plugin" },
    { text: "Mix a profile from Daily and Review", kind: "mix" },
    { text: "github.com/example-labs/review-kit", kind: "check-pack" },
    { text: "~/skills/local-pack", kind: "check-pack" },
    { text: "Tidy my skills and suggest tags", kind: "tidy" },
    { text: "Which skills help me write?", kind: "ask" },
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

  let cases = 0;
  for (const tc of texts) {
    for (const rs of routeSets) {
      for (const composing of [false, true]) {
        for (const busy of [false, true]) {
          for (const sending of [false, true]) {
            for (const mixComplete of [false, true]) {
              for (const previewStale of [false, true]) {
                cases++;
                const label = `${tc.kind} / ${rs.label} / comp=${composing} busy=${busy} send=${sending} mix=${mixComplete} stale=${previewStale}`;
                const decision = createSubmitDecision({
                  text: tc.text,
                  routes: rs.routes,
                  composing,
                  busy,
                  sending,
                  mixReady: mixComplete,
                  mixName: mixComplete ? "Release week" : "",
                  mixProfiles: mixComplete ? ["Daily"] : [],
                  targetAgentsCount: 4,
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
                  continue;
                }
                if (tc.kind === "mix" && !mixComplete) {
                  assert.deepEqual(decision, { action: "mix-setup", reason: "mix-needs-details" }, label);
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
  assert.equal(cases, 1920);
});

// Rule 2: Select all on a long list only toggles eligible non-code items in scope, never selects or approves any item
// requiring code approval or disabled, and searching filters across the full list rather than only the initial five rows.
test("bounded check: Select all never approves code and search reaches all rows across every list up to 6 items (1,093 lists)", () => {
  type Kind = "normal" | "code" | "disabled";
  const kinds: Kind[] = ["normal", "code", "disabled"];
  const lists: Kind[][] = [[]];
  for (let from = 0, len = 1; len <= 6; len++) {
    const end = lists.length;
    for (; from < end; from++) {
      for (const k of kinds) lists.push([...lists[from], k]);
    }
  }
  assert.equal(lists.length, 1093);

  for (const spec of lists) {
    const items: SelectableListItem[] = spec.map((k, idx) => ({
      id: `item-${idx}`,
      label: `skill-${idx}`,
      detail: `detail-${idx}`,
      ...(k === "code" ? { requiresCodeApproval: true } : {}),
      ...(k === "disabled" ? { disabled: true } : {}),
    }));
    const allIds = items.map((i) => i.id);
    const eligibleIds = items.filter((i) => !i.requiresCodeApproval && !i.disabled).map((i) => i.id);
    const blockedIds = new Set(items.filter((i) => i.requiresCodeApproval || i.disabled).map((i) => i.id));

    // Initial fold shows at most 5 items with exact hiddenCount.
    const folded = visibleListItems(items, "", false, 5);
    assert.equal(folded.visible.length, Math.min(items.length, 5));
    assert.equal(folded.hiddenCount, Math.max(0, items.length - 5));

    // Searching finds even the last item past row 5.
    if (items.length === 6) {
      const searched = visibleListItems(items, "skill-5", false, 5);
      assert.deepEqual(searched.visible.map((i) => i.id), ["item-5"]);
      assert.equal(searched.hiddenCount, 0);
    }

    // Select all from empty selects every eligible item and zero code/disabled items.
    const afterFirst = toggleSelectAll(items, [], allIds);
    assert.deepEqual([...afterFirst].sort(), [...eligibleIds].sort());
    for (const id of afterFirst) assert.equal(blockedIds.has(id), false);

    // Second Select all clears every eligible item.
    const afterSecond = toggleSelectAll(items, afterFirst, allIds);
    assert.deepEqual(afterSecond, []);
  }
});

// Rule 3: In AI connections, every Codex or Grok Build route with a saved account shows Disconnect even when paused,
// every Codex or Grok Build route without a saved account shows Connect, and program-owned routes show neither.
test("bounded check: AI connection action matches saved account state across all 36 route/state/account combinations", () => {
  const routes = ["codex", "grok", "claude-code", "antigravity"] as const;
  const states = ["ready", "off", "not set up"] as const;
  const accounts = [null, "connected", "alice@example.com"] as const;
  let checked = 0;

  for (const route of routes) {
    for (const state of states) {
      for (const account of accounts) {
        checked++;
        const action = aiConnectionAction({ route, state, account });
        const expected = route !== "codex" && route !== "grok"
          ? "none"
          : state === "ready" || account !== null
            ? "disconnect"
            : "connect";
        assert.equal(action, expected, `${route} / ${state} / ${String(account)}`);
      }
    }
  }
  assert.equal(checked, 36);
});

// Rule 4: Every AI job that shares data beyond the person's typed words names that shared data in the line before
// sending, and Search or ask's Ask action always opens Create for review with autoSend disabled.
test("bounded check: Create line names every extra shared source and Search or ask never auto-sends", () => {
  const jobs: Array<{ job: Exclude<CreateJob, "unclear">; text: string; expectExtra: (lib: boolean, att: boolean) => string | null }> = [
    { job: "build-skill", text: "Write release notes from merged changes", expectExtra: () => null },
    { job: "build-plugin", text: "Build a plugin for release checks", expectExtra: () => null },
    { job: "mix", text: "Mix a profile from Daily and Review", expectExtra: () => "your profile skills" },
    { job: "tidy", text: "Tidy my skills and suggest tags", expectExtra: () => "your skill list" },
    { job: "ask", text: "Which skills help me write?", expectExtra: (lib, att) => [lib ? "your skill list" : "", att ? "the attached skill" : ""].filter(Boolean).join(" and ") || null },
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
  assert.equal(lineCases, 24);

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
