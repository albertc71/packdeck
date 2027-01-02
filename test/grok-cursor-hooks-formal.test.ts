// Intent: Grok Build 2.0.15 excludes native flat ~/.cursor/hooks.json entries by default unless
// [features] cursor_hook_entries = true is set across its config layers, and even then runs only
// non-empty command entries under preToolUse when ~/.cursor/hooks.json passes Cursor's whole-file
// validation without symlinks or earlier-reader shadowing.
// Rule: for every native flat hook entry in ~/.cursor/hooks.json, the Hooks list, duplicate detection,
// Loadout, and Grok Build terminal's generated profile plugins count Grok Build terminal as running
// that entry if and only if [features] cursor_hook_entries resolves to true across Grok's config layers,
// [compat.cursor] hooks and managed-hooks policy allow Cursor hooks, ~/.cursor/hooks.json passes
// Grok Build 2.0.15's whole-file Cursor check without symlinks or earlier-reader shadowing, and the
// entry is a non-empty command entry under preToolUse; nested matcher-group entries on Grok-recognized
// events stay active in Grok regardless of cursor_hook_entries, and Grok Build desktop keeps its entries.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { computeLoadout } from "../src/loadout.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { scopeExecutableSearch, writeExecutableStandIn } from "./executable-stand-in.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const ALL_CURSOR_EVENTS = [
  "sessionStart",
  "sessionEnd",
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
  "subagentStart",
  "subagentStop",
  "beforeShellExecution",
  "afterShellExecution",
  "beforeMCPExecution",
  "afterMCPExecution",
  "beforeReadFile",
  "afterFileEdit",
  "beforeSubmitPrompt",
  "preCompact",
  "stop",
  "afterAgentResponse",
  "afterAgentThought",
  "beforeTabFileRead",
  "afterTabFileEdit",
] as const;

const NON_CURSOR_EVENTS = ["PreToolUse", "Stop", "UserPromptSubmit", "pre_tool_use", "unknownEvent"] as const;

const writeFile = (file: string, content: string | Buffer) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

let restoreSearch = () => {};

function makeFixture(t: TestContext, opts: { withProfilePack?: boolean; packMatcher?: string; packCommand?: string; customHome?: string } = {}) {
  const root = opts.customHome ?? scratchFolder(t, "packdeck-grok-cursor-");
  const bin = path.join(root, "bin");
  writeExecutableStandIn(bin, "echo");
  restoreSearch();
  restoreSearch = scopeExecutableSearch(bin);
  t.after(restoreSearch);
  const baseHomes = defaultHomes(root);
  const grokSystem = path.join(root, "etc-grok");
  const homes = { ...baseHomes, grokSystem };
  for (const dir of [homes.packdeck, homes.claude, homes.codex, homes.grok, homes.cursor!]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const panel = createPanelRequests(engine);
  let grokPluginHooksFile: string | undefined;

  if (opts.withProfilePack) {
    const packDir = path.join(root, "pack-guard");
    writeFile(path.join(packDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }));
    writeFile(
      path.join(packDir, "hooks", "hooks.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              ...(opts.packMatcher !== undefined ? { matcher: opts.packMatcher } : {}),
              hooks: [{ type: "command", command: opts.packCommand ?? "echo cursor-guard" }],
            },
          ],
        },
      }),
    );
    const added = engine.add(packDir, []);
    for (const hook of panel["packdeck.hooks.list"]({ sourceKind: "library" })) {
      panel["packdeck.part.allow"]({ id: hook.id, hash: hook.approvalHash! });
    }
    assert.deepEqual(
      [...new Set(panel["packdeck.hooks.list"]({ sourceKind: "library" }).map((hook) => hook.approvalStatus))],
      ["allowed"],
    );
    engine.createProfile("Work");
    engine.addToProfile("Work", added.id);
    engine.on("Work");
    grokPluginHooksFile = path.join(homes.grok, "plugins", "pd-work", "hooks", "hooks.json");
  }

  return { root, homes, engine, panel, grokPluginHooksFile };
}

function grokPluginHasMarker(pluginHooksFile: string, marker: string): boolean {
  if (!fs.existsSync(pluginHooksFile)) return false;
  return fs.readFileSync(pluginHooksFile, "utf8").includes(marker);
}

// Bounded check 1: every one of the 20 Cursor events plus 5 non-Cursor events, with cursor_hook_entries off and on
// (50 combinations), verified across Hooks list, dedupe, Loadout, profile plugin omission, and single-agent switches.
test("bounded check: native flat ~/.cursor/hooks.json entries run in Grok Build terminal only under preToolUse when [features] cursor_hook_entries is on (25 events x 2 feature states)", (t) => {
  const command = "echo cursor-guard";
  let checked = 0;
  for (const event of [...ALL_CURSOR_EVENTS, ...NON_CURSOR_EVENTS]) {
    for (const featureOn of [false, true]) {
      const { homes, panel, grokPluginHooksFile } = makeFixture(t, { withProfilePack: true, packCommand: command });
      writeFile(
        path.join(homes.grok, "config.toml"),
        featureOn ? "[features]\ncursor_hook_entries = true\n" : "",
      );
      writeFile(
        path.join(homes.cursor!, "hooks.json"),
        JSON.stringify({ version: 1, hooks: { [event]: [{ command }] } }, null, 2),
      );
      // Independent oracle from the rule: only flat `preToolUse` with featureOn runs in Grok Build terminal.
      const expectedGrok = featureOn && event === "preToolUse";
      const label = `event=${event}, featureOn=${featureOn}`;

      const hooks = panel["packdeck.hooks.list"]({});
      const cursorRow = hooks.find((h) => h.rootId === "cursor" && h.command === command);
      assert.ok(cursorRow, `Cursor row listed: ${label}`);
      const expectedHarnesses = expectedGrok ? ["cursor", "grok"] : ["cursor"];
      assert.deepEqual(cursorRow.harnesses, expectedHarnesses, `harnesses: ${label}`);
      assert.deepEqual(cursorRow.states.map((s) => s.harness), expectedHarnesses, `states: ${label}`);

      const packRow = hooks.find((h) => h.sourceKind === "library" && h.packId === "pack-guard")!;
      assert.equal(
        cursorRow.duplicateStatus.status,
        expectedGrok ? "active-duplicate" : "unique",
        `cursor duplicateStatus: ${label}`,
      );
      assert.deepEqual(
        cursorRow.duplicateStatus.harnesses ?? [],
        expectedGrok ? ["grok"] : [],
        `cursor duplicate harnesses: ${label}`,
      );
      assert.equal(
        packRow.duplicateStatus.status,
        expectedGrok ? "active-duplicate" : "unique",
        `pack duplicateStatus: ${label}`,
      );

      const dedupeBefore = panel["packdeck.dedupe"]({});
      const grokDups = dedupeBefore.activeDuplicates.filter((d) => d.kind === "hook" && d.harness === "grok");
      assert.equal(grokDups.length, expectedGrok ? 1 : 0, `dedupe activeDuplicates for grok: ${label}`);

      const loadout = computeLoadout(homes, homes.packdeck);
      const grokCursorLoadout = loadout.agents
        .find((a) => a.harness === "grok")!
        .entries.filter((e) => e.kind === "hook" && e.rootId === "cursor");
      assert.equal(grokCursorLoadout.length, expectedGrok ? 1 : 0, `loadout grok cursor hook: ${label}`);
      const cursorLoadout = loadout.agents
        .find((a) => a.harness === "cursor")!
        .entries.filter((e) => e.kind === "hook" && e.rootId === "cursor");
      assert.equal(cursorLoadout.length, 1, `loadout cursor hook still listed: ${label}`);

      panel["packdeck.dedupe"]({ fix: true });
      assert.equal(
        grokPluginHasMarker(grokPluginHooksFile!, "cursor-guard"),
        !expectedGrok,
        `grok plugin retains approved pack hook iff Grok does not run cursor flat hook: ${label}`,
      );

      // Single-agent switch for cursor prompts for shared readers iff Grok runs this entry.
      const sw = panel["packdeck.hooks.toggle"]({ id: cursorRow.id, enabled: false, harness: "cursor", singleAgent: true });
      if (expectedGrok) {
        assert.equal(sw.changed, false, `shared switch pauses for confirmation: ${label}`);
        assert.deepEqual([...(sw.needsConfirmation?.readers ?? [])].sort(), ["cursor", "grok"], `shared readers: ${label}`);
      } else {
        assert.equal(sw.changed, true, `cursor-only flat hook switches directly: ${label}`);
        assert.equal(sw.needsConfirmation, undefined, `no false shared confirmation: ${label}`);
      }
      checked += 1;
    }
  }
  assert.equal(checked, 50);
});

// Bounded check 2: all 5 Grok config layers and precedence, TOML spellings, compat/managed policy, and malformed TOML.
test("bounded check: [features] cursor_hook_entries honors Grok's 5-layer precedence, TOML forms, compat, policy, and malformed TOML", (t) => {
  const command = "echo layer-guard";
  const feat = (value: boolean) => `[features]\ncursor_hook_entries = ${value}\n`;
  type LayerFiles = {
    sysManaged?: string;
    userManaged?: string;
    userConfig?: string;
    userReq?: string;
    sysReq?: string;
  };
  const cases: Array<{ label: string; files: LayerFiles; expectedGrok: boolean }> = [
    { label: "all absent (default off)", files: {}, expectedGrok: false },
    { label: "sys managed true", files: { sysManaged: feat(true) }, expectedGrok: true },
    { label: "user managed true", files: { userManaged: feat(true) }, expectedGrok: true },
    { label: "user config true", files: { userConfig: feat(true) }, expectedGrok: true },
    { label: "user req true", files: { userReq: feat(true) }, expectedGrok: true },
    { label: "sys req true", files: { sysReq: feat(true) }, expectedGrok: true },
    { label: "sys managed true < user managed false", files: { sysManaged: feat(true), userManaged: feat(false) }, expectedGrok: false },
    { label: "sys managed false < user managed true", files: { sysManaged: feat(false), userManaged: feat(true) }, expectedGrok: true },
    { label: "user managed true < user config false", files: { userManaged: feat(true), userConfig: feat(false) }, expectedGrok: false },
    { label: "user managed false < user config true", files: { userManaged: feat(false), userConfig: feat(true) }, expectedGrok: true },
    { label: "user config true < user req false", files: { userConfig: feat(true), userReq: feat(false) }, expectedGrok: false },
    { label: "user config false < user req true", files: { userConfig: feat(false), userReq: feat(true) }, expectedGrok: true },
    { label: "user req true < sys req false", files: { userReq: feat(true), sysReq: feat(false) }, expectedGrok: false },
    { label: "user req false < sys req true", files: { userReq: feat(false), sysReq: feat(true) }, expectedGrok: true },
    { label: "user managed true preserved when user config has other feature", files: { userManaged: feat(true), userConfig: "[features]\nother = false\n" }, expectedGrok: true },
    { label: "dotted key features.cursor_hook_entries = true", files: { userConfig: "features.cursor_hook_entries = true\n" }, expectedGrok: true },
    { label: "inline table features = { cursor_hook_entries = true }", files: { userConfig: "features = { cursor_hook_entries = true }\n" }, expectedGrok: true },
    { label: "quoted key in [features]", files: { userConfig: '[features]\n"cursor_hook_entries" = true\n' }, expectedGrok: true },
    { label: "non-boolean string 'true' ignored", files: { userConfig: '[features]\ncursor_hook_entries = "true"\n' }, expectedGrok: false },
    { label: "non-boolean integer 1 ignored", files: { userConfig: "[features]\ncursor_hook_entries = 1\n" }, expectedGrok: false },
    { label: "feature true + compat.cursor.hooks = false", files: { userConfig: `${feat(true)}[compat.cursor]\nhooks = false\n` }, expectedGrok: false },
    { label: "feature true + compat.cursor.enabled = false", files: { userConfig: `${feat(true)}[compat.cursor]\nenabled = false\n` }, expectedGrok: false },
    { label: "feature true + allow_managed_hooks_only = true", files: { userConfig: feat(true), userManaged: "allow_managed_hooks_only = true\n" }, expectedGrok: false },
    { label: "malformed config.toml with user managed true", files: { userManaged: feat(true), userConfig: "=broken" }, expectedGrok: false },
    { label: "malformed user managed_config.toml with config true", files: { userManaged: "=broken", userConfig: feat(true) }, expectedGrok: false },
    { label: "malformed user requirements.toml with config true", files: { userConfig: feat(true), userReq: "=broken" }, expectedGrok: false },
    { label: "malformed sys requirements.toml with config true", files: { userConfig: feat(true), sysReq: "=broken" }, expectedGrok: false },
  ];

  for (const { label, files, expectedGrok } of cases) {
    const { homes, panel, grokPluginHooksFile } = makeFixture(t, { withProfilePack: true, packCommand: command });
    if (files.sysManaged !== undefined) writeFile(path.join(homes.grokSystem!, "managed_config.toml"), files.sysManaged);
    if (files.userManaged !== undefined) writeFile(path.join(homes.grok, "managed_config.toml"), files.userManaged);
    if (files.userConfig !== undefined) writeFile(path.join(homes.grok, "config.toml"), files.userConfig);
    if (files.userReq !== undefined) writeFile(path.join(homes.grok, "requirements.toml"), files.userReq);
    if (files.sysReq !== undefined) writeFile(path.join(homes.grokSystem!, "requirements.toml"), files.sysReq);
    writeFile(
      path.join(homes.cursor!, "hooks.json"),
      JSON.stringify({ version: 1, hooks: { preToolUse: [{ command }] } }, null, 2),
    );

    const hooks = panel["packdeck.hooks.list"]({});
    const cursorRow = hooks.find((h) => h.rootId === "cursor" && h.command === command)!;
    assert.deepEqual(cursorRow.harnesses, expectedGrok ? ["cursor", "grok"] : ["cursor"], `hooks harnesses: ${label}`);
    const dups = panel["packdeck.dedupe"]({}).activeDuplicates.filter((d) => d.kind === "hook" && d.harness === "grok");
    assert.equal(dups.length, expectedGrok ? 1 : 0, `dedupe grok dups: ${label}`);
    panel["packdeck.dedupe"]({ fix: true });
    assert.equal(grokPluginHasMarker(grokPluginHooksFile!, "layer-guard"), !expectedGrok, `plugin omission: ${label}`);
  }
});

// Bounded check 3: Cursor whole-file validation (refused vs accepted shapes), per-entry skips, symlinks, and shadowing.
test("bounded check: whole-file Cursor refusal shapes reject flat entries for Grok while accepted shapes and valid siblings pass", (t) => {
  const command = "echo shape-guard";
  const featOn = "[features]\ncursor_hook_entries = true\n";
  const valid = (hooks: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ version: 1, ...extra, hooks });

  const refusedRaw: Array<[string, string | Buffer]> = [
    ["missing version", JSON.stringify({ hooks: { preToolUse: [{ command }] } })],
    ["version 0", JSON.stringify({ version: 0, hooks: { preToolUse: [{ command }] } })],
    ["version -1", JSON.stringify({ version: -1, hooks: { preToolUse: [{ command }] } })],
    ["version 1.5", JSON.stringify({ version: 1.5, hooks: { preToolUse: [{ command }] } })],
    ["version string '1'", JSON.stringify({ version: "1", hooks: { preToolUse: [{ command }] } })],
    ["version null", JSON.stringify({ version: null, hooks: { preToolUse: [{ command }] } })],
    ["version boolean true", JSON.stringify({ version: true, hooks: { preToolUse: [{ command }] } })],
    ["unknown event empty []", valid({ preToolUse: [{ command }], unknownEvent: [] })],
    ["PascalCase PreToolUse sibling", valid({ preToolUse: [{ command }], PreToolUse: [{ command: "echo p" }] })],
    ["non-array event value string", valid({ preToolUse: [{ command }], stop: "bad" })],
    ["non-array event value null", valid({ preToolUse: [{ command }], stop: null })],
    ["non-array beforeTabFileRead", valid({ preToolUse: [{ command }], beforeTabFileRead: "bad" })],
    ["non-object entry in stop", valid({ preToolUse: [{ command }], stop: ["bad"] })],
    ["nested matcher group without command beside flat preToolUse", valid({ preToolUse: [{ command }, { matcher: "Bash", hooks: [{ type: "command", command: "echo nested" }] }] })],
    ["nested matcher group in beforeTabFileRead", valid({ preToolUse: [{ command }], beforeTabFileRead: [{ hooks: [] }] })],
    ["entry type http", valid({ preToolUse: [{ command }, { type: "http", url: "https://example.com" }] })],
    ["entry type agent", valid({ preToolUse: [{ command }, { type: "agent", prompt: "check" }] })],
    ["entry type null", valid({ preToolUse: [{ command, type: null }] })],
    ["entry type uppercase COMMAND", valid({ preToolUse: [{ command, type: "COMMAND" }] })],
    ["prompt entry missing prompt", valid({ preToolUse: [{ command }, { type: "prompt" }] })],
    ["prompt entry empty prompt", valid({ preToolUse: [{ command }, { type: "prompt", prompt: "" }] })],
    ["prompt entry whitespace prompt in stop", valid({ preToolUse: [{ command }], stop: [{ type: "prompt", prompt: "   " }] })],
    ["prompt entry non-string model", valid({ preToolUse: [{ command }, { type: "prompt", prompt: "hi", model: 123 }] })],
    ["prompt entry null model", valid({ preToolUse: [{ command }, { type: "prompt", prompt: "hi", model: null }] })],
    ["prompt entry empty model", valid({ preToolUse: [{ command }, { type: "prompt", prompt: "hi", model: "  " }] })],
    ["command entry missing command (empty obj)", valid({ preToolUse: [{ command }], stop: [{}] })],
    ["command entry bash without command", valid({ preToolUse: [{ command }], stop: [{ bash: "echo b" }] })],
    ["command entry url without command", valid({ preToolUse: [{ command }], stop: [{ url: "https://example.com" }] })],
    ["timeout 0", valid({ preToolUse: [{ command, timeout: 0 }] })],
    ["timeout -1", valid({ preToolUse: [{ command }], stop: [{ command: "echo s", timeout: -1 }] })],
    ["timeout string", valid({ preToolUse: [{ command, timeout: "10" }] })],
    ["timeout null", valid({ preToolUse: [{ command, timeout: null }] })],
    ["timeout boolean", valid({ preToolUse: [{ command, timeout: true }] })],
    ["failClosed string", valid({ preToolUse: [{ command, failClosed: "true" }] })],
    ["failClosed null", valid({ preToolUse: [{ command }], stop: [{ command: "echo s", failClosed: null }] })],
    ["loop_limit 0", valid({ preToolUse: [{ command, loop_limit: 0 }] })],
    ["loop_limit -1", valid({ preToolUse: [{ command, loop_limit: -1 }] })],
    ["loop_limit float 1.0", `{"version":1,"hooks":{"preToolUse":[{"command":${JSON.stringify(command)},"loop_limit":1.0}]}}`],
    ["loop_limit exponent 1e0", `{"version":1,"hooks":{"preToolUse":[{"command":${JSON.stringify(command)},"loop_limit":1e0}]}}`],
    ["loop_limit u64 overflow", `{"version":1,"hooks":{"preToolUse":[{"command":${JSON.stringify(command)},"loop_limit":18446744073709551616}]}}`],
    ["loop_limit string", valid({ preToolUse: [{ command, loop_limit: "5" }] })],
    ["matcher non-string number", valid({ preToolUse: [{ command, matcher: 123 }] })],
    ["matcher null in stop", valid({ preToolUse: [{ command }], stop: [{ command: "echo s", matcher: null }] })],
    ["matcher regex .*", valid({ preToolUse: [{ command, matcher: ".*" }] })],
    ["matcher regex Write.*", valid({ preToolUse: [{ command, matcher: "Write.*" }] })],
    ["matcher MCP:foo", valid({ preToolUse: [{ command, matcher: "MCP:foo" }] })],
    ["matcher hyphen foo-bar", valid({ preToolUse: [{ command, matcher: "foo-bar" }] })],
    ["matcher spaces Shell | Read", valid({ preToolUse: [{ command, matcher: "Shell | Read" }] })],
    ["matcher unanchored group (Shell|Read)", valid({ preToolUse: [{ command, matcher: "(Shell|Read)" }] })],
    ["matcher ungrouped anchored ^a|b$", valid({ preToolUse: [{ command, matcher: "^a|b$" }] })],
    ["matcher spaces only", valid({ preToolUse: [{ command, matcher: "   " }] })],
    ["bad matcher in sibling stop", valid({ preToolUse: [{ command }], stop: [{ command: "echo s", matcher: "Write.*" }] })],
    ["bad matcher in sibling beforeTabFileRead", valid({ preToolUse: [{ command }], beforeTabFileRead: [{ command: "echo t", matcher: "Write.*" }] })],
    ["bad matcher on sibling prompt entry", valid({ preToolUse: [{ command }, { type: "prompt", prompt: "hi", matcher: "Write.*" }] })],
    ["JSONC line comment", `// comment\n${valid({ preToolUse: [{ command }] })}`],
    ["trailing comma", `{"version":1,"hooks":{"preToolUse":[{"command":${JSON.stringify(command)},},],},}`],
    ["invalid UTF-8 bytes", Buffer.concat([Buffer.from('{"version":1,"hooks":{"preToolUse":[{"command":"echo '), Buffer.from([0xff]), Buffer.from('"}]}}')])],
  ];

  for (const [label, raw] of refusedRaw) {
    const { homes, panel, grokPluginHooksFile } = makeFixture(t, { withProfilePack: true, packCommand: command });
    writeFile(path.join(homes.grok, "config.toml"), featOn);
    writeFile(path.join(homes.cursor!, "hooks.json"), raw);
    const hooks = panel["packdeck.hooks.list"]({});
    const flatRow = hooks.find((h) => h.rootId === "cursor" && h.flatEntry && h.command === command);
    if (flatRow) {
      assert.deepEqual(flatRow.harnesses, ["cursor"], `refused flat hooks harnesses: ${label}`);
    }
    const dups = panel["packdeck.dedupe"]({}).activeDuplicates.filter(
      (d) => d.kind === "hook" && d.harness === "grok" && d.items.some((i) => i.root === "cursor" && i.hookMeta?.target === command),
    );
    assert.equal(dups.length, 0, `refused flat dedupe grok dups: ${label}`);
    panel["packdeck.dedupe"]({ fix: true });
    assert.equal(grokPluginHasMarker(grokPluginHooksFile!, "shape-guard"), true, `refused flat keeps pack hook in grok plugin: ${label}`);
  }

  const acceptedRaw: Array<[string, string | Buffer, string | undefined]> = [
    ["version 1 plain", valid({ preToolUse: [{ command }] }), undefined],
    ["version 2", JSON.stringify({ version: 2, hooks: { preToolUse: [{ command }] } }), undefined],
    ["version 1.0", `{"version":1.0,"hooks":{"preToolUse":[{"command":${JSON.stringify(command)}}]}}`, undefined],
    ["version 1.5e2", `{"version":1.5e2,"hooks":{"preToolUse":[{"command":${JSON.stringify(command)}}]}}`, undefined],
    ["UTF-8 BOM", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(valid({ preToolUse: [{ command }] }))]), undefined],
    ["extra top-level $schema", valid({ preToolUse: [{ command }] }, { $schema: "https://example.com/cursor.json" }), undefined],
    ["matcher empty string", valid({ preToolUse: [{ command, matcher: "" }] }), ""],
    ["matcher *", valid({ preToolUse: [{ command, matcher: "*" }] }), "*"],
    ["matcher Bash", valid({ preToolUse: [{ command, matcher: "Bash" }] }), "Bash"],
    ["matcher Shell|Read", valid({ preToolUse: [{ command, matcher: "Shell|Read" }] }), "Shell|Read"],
    ["matcher ^Bash$", valid({ preToolUse: [{ command, matcher: "^Bash$" }] }), "^Bash$"],
    ["matcher ^(Bash|Read)$", valid({ preToolUse: [{ command, matcher: "^(Bash|Read)$" }] }), "^(Bash|Read)$"],
    ["matcher mcp__srv__tool", valid({ preToolUse: [{ command, matcher: "mcp__srv__tool" }] }), "mcp__srv__tool"],
    ["valid timeout/failClosed/loop_limit null", valid({ preToolUse: [{ command, type: "command", timeout: 0.5, failClosed: true, loop_limit: null }] }), undefined],
    ["valid loop_limit u64 max", `{"version":1,"hooks":{"preToolUse":[{"command":${JSON.stringify(command)},"loop_limit":18446744073709551615}]}}`, undefined],
    ["valid siblings in stop (prompt) and beforeTabFileRead", valid({
      preToolUse: [{ command }, { type: "prompt", prompt: "review it", model: "fast" }, { command: "" }],
      stop: [{ type: "prompt", prompt: "summarize", model: "fast" }],
      beforeTabFileRead: [{ command: "echo tab" }],
    }), undefined],
    ["mixed {command, hooks:[]} sibling in preToolUse", valid({
      preToolUse: [{ command: "echo both", hooks: [] }, { command }],
    }), undefined],
  ];

  for (const [label, raw, packMatcher] of acceptedRaw) {
    const { homes, panel, grokPluginHooksFile } = makeFixture(t, { withProfilePack: true, packCommand: command, packMatcher });
    writeFile(path.join(homes.grok, "config.toml"), featOn);
    writeFile(path.join(homes.cursor!, "hooks.json"), raw);
    const hooks = panel["packdeck.hooks.list"]({});
    const flatRow = hooks.find((h) => h.rootId === "cursor" && h.flatEntry && h.command === command)!;
    assert.deepEqual(flatRow.harnesses, ["cursor", "grok"], `accepted flat hooks harnesses: ${label}`);
    // Prompt and non-preToolUse siblings in the same valid file stay cursor-only.
    for (const other of hooks.filter((h) => h.rootId === "cursor" && h.id !== flatRow.id)) {
      assert.deepEqual(other.harnesses, ["cursor"], `sibling ${other.rawEvent}/${other.kind} stays cursor-only: ${label}`);
    }
    const dups = panel["packdeck.dedupe"]({}).activeDuplicates.filter((d) => d.kind === "hook" && d.harness === "grok");
    assert.equal(dups.length, 1, `accepted flat dedupe grok dup: ${label}`);
    panel["packdeck.dedupe"]({ fix: true });
    assert.equal(grokPluginHasMarker(grokPluginHooksFile!, "shape-guard"), false, `accepted flat omits dup from grok plugin: ${label}`);
  }

  // Symlink and earlier-reader shadowing cases.
  const symProbe = scratchFolder(t, "packdeck-grok-cursor-sym-");
  if (canLinkFiles(t, symProbe)) {
    // 1. Symlinked ~/.cursor/hooks.json -> refused for flat entries.
    {
      const { root, homes, panel, grokPluginHooksFile } = makeFixture(t, { withProfilePack: true, packCommand: command });
      writeFile(path.join(homes.grok, "config.toml"), featOn);
      const target = path.join(root, "other-hooks.json");
      writeFile(target, valid({ preToolUse: [{ command }] }));
      fs.symlinkSync(target, path.join(homes.cursor!, "hooks.json"));
      const row = panel["packdeck.hooks.list"]({}).find((h) => h.rootId === "cursor" && h.command === command)!;
      assert.deepEqual(row.harnesses, ["cursor"], "symlinked hooks.json is cursor-only for flat entries");
      assert.equal(panel["packdeck.dedupe"]({}).activeDuplicates.filter((d) => d.kind === "hook" && d.harness === "grok").length, 0);
      panel["packdeck.dedupe"]({ fix: true });
      assert.equal(grokPluginHasMarker(grokPluginHooksFile!, "shape-guard"), true);
    }

    // 2. Symlinked ~/.cursor directory -> refused for flat entries.
    {
      const { root, homes, panel, grokPluginHooksFile } = makeFixture(t, { withProfilePack: true, packCommand: command });
      writeFile(path.join(homes.grok, "config.toml"), featOn);
      const realCursor = path.join(root, "real-cursor");
      writeFile(path.join(realCursor, "hooks.json"), valid({ preToolUse: [{ command }] }));
      fs.rmdirSync(homes.cursor!);
      fs.symlinkSync(realCursor, homes.cursor!);
      const row = panel["packdeck.hooks.list"]({}).find((h) => h.rootId === "cursor" && h.command === command)!;
      assert.deepEqual(row.harnesses, ["cursor"], "symlinked .cursor dir is cursor-only for flat entries");
      assert.equal(panel["packdeck.dedupe"]({}).activeDuplicates.filter((d) => d.kind === "hook" && d.harness === "grok").length, 0);
      panel["packdeck.dedupe"]({ fix: true });
      assert.equal(grokPluginHasMarker(grokPluginHooksFile!, "shape-guard"), true);
    }

    // 3. Earlier Grok reader (~/.grok/hooks/a.json) symlinked to ~/.cursor/hooks.json -> shadows flat Cursor entry.
    {
      const { homes, panel, grokPluginHooksFile } = makeFixture(t, { withProfilePack: true, packCommand: command });
      writeFile(path.join(homes.grok, "config.toml"), featOn);
      const cursorFile = path.join(homes.cursor!, "hooks.json");
      writeFile(cursorFile, valid({ preToolUse: [{ command }] }));
      fs.mkdirSync(path.join(homes.grok, "hooks"), { recursive: true });
      fs.symlinkSync(cursorFile, path.join(homes.grok, "hooks", "a.json"));
      const row = panel["packdeck.hooks.list"]({}).find((h) => h.rootId === "cursor" && h.command === command)!;
      assert.deepEqual(row.harnesses, ["cursor"], "shadowed by earlier grok/hooks/a.json symlink");
      // Note: a.json itself is a flat entry which Packdeck also scans under grok/hooks, so test dedupe cursor disabledIn specifically via cursor row.
      assert.equal(row.states.some((s) => s.harness === "grok"), false);
      assert.ok(grokPluginHooksFile);
    }

    // 4. Ancestor HOME symlink (while ~/.cursor and ~/.cursor/hooks.json are plain) -> ACCEPTED for flat entries.
    {
      const outer = scratchFolder(t, "packdeck-grok-cursor-home-");
      const realHome = path.join(outer, "real-home");
      const linkedHome = path.join(outer, "linked-home");
      fs.mkdirSync(realHome, { recursive: true });
      fs.symlinkSync(realHome, linkedHome);
      const { homes, panel, grokPluginHooksFile } = makeFixture(t, { withProfilePack: true, packCommand: command, customHome: linkedHome });
      writeFile(path.join(homes.grok, "config.toml"), featOn);
      writeFile(path.join(homes.cursor!, "hooks.json"), valid({ preToolUse: [{ command }] }));
      const row = panel["packdeck.hooks.list"]({}).find((h) => h.rootId === "cursor" && h.command === command)!;
      assert.deepEqual(row.harnesses, ["cursor", "grok"], "ancestor HOME symlink still allows flat preToolUse");
      assert.equal(panel["packdeck.dedupe"]({}).activeDuplicates.filter((d) => d.kind === "hook" && d.harness === "grok").length, 1);
      panel["packdeck.dedupe"]({ fix: true });
      assert.equal(grokPluginHasMarker(grokPluginHooksFile!, "shape-guard"), false);
    }
  }
});

// Bounded check 4: nested matcher-group entries in ~/.cursor/hooks.json stay active in Grok regardless of
// cursor_hook_entries, missing version, regex matcher, or symlink, while non-Grok events stay cursor-only.
test("bounded check: nested matcher-group entries in ~/.cursor/hooks.json run in Grok on Grok events regardless of cursor_hook_entries", (t) => {
  const command = "echo nested-guard";
  const grokNestedEvents = ["PreToolUse", "preToolUse", "beforeShellExecution", "afterFileEdit", "Stop", "SessionStart"];
  const ignoredNestedEvents = ["beforeTabFileRead", "afterTabFileEdit", "unknownEvent"];

  for (const event of [...grokNestedEvents, ...ignoredNestedEvents]) {
    for (const featureOn of [false, true]) {
      const { homes, panel } = makeFixture(t);
      if (featureOn) writeFile(path.join(homes.grok, "config.toml"), "[features]\ncursor_hook_entries = true\n");
      // Intentionally omit `version` and use a regex matcher to confirm nested groups bypass Cursor flat checks.
      writeFile(
        path.join(homes.cursor!, "hooks.json"),
        JSON.stringify({ hooks: { [event]: [{ matcher: "Write.*", hooks: [{ type: "command", command }] }] } }),
      );
      const expectedGrok = grokNestedEvents.includes(event);
      const row = panel["packdeck.hooks.list"]({}).find((h) => h.rootId === "cursor" && h.command === command)!;
      assert.deepEqual(row.harnesses, expectedGrok ? ["cursor", "grok"] : ["cursor"], `nested ${event} feat=${featureOn}`);
    }
  }

  // Mixed file (nested PreToolUse + flat preToolUse) with feature on: nested runs in Grok, flat does not.
  const { homes, panel } = makeFixture(t);
  writeFile(path.join(homes.grok, "config.toml"), "[features]\ncursor_hook_entries = true\n");
  writeFile(
    path.join(homes.cursor!, "hooks.json"),
    JSON.stringify({
      version: 1,
      hooks: {
        preToolUse: [{ command: "echo flat-one" }],
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo nested-one" }] }],
      },
    }),
  );
  const hooks = panel["packdeck.hooks.list"]({});
  assert.deepEqual(hooks.find((h) => h.command === "echo flat-one")!.harnesses, ["cursor"]);
  assert.deepEqual(hooks.find((h) => h.command === "echo nested-one")!.harnesses, ["cursor", "grok"]);
});

// Bounded check 5: scoped restore and live re-check when cursor_hook_entries flips while a flat preToolUse hook is stashed.
test("example: scoped cursor restore puts back a cursor-only flat hook, and enabling cursor_hook_entries while stashed guards unstash", (t) => {
  const { homes, engine, panel } = makeFixture(t);
  const cursorFile = path.join(homes.cursor!, "hooks.json");
  const original = `${JSON.stringify({
    version: 1,
    hooks: {
      preToolUse: [{ command: "echo pre-flat" }],
      afterFileEdit: [{ command: "echo edit-flat" }],
    },
  }, null, 2)}\n`;
  writeFile(cursorFile, original);

  // Feature off: both hooks are cursor-only and stash cleanly for cursor alone.
  const hooks = panel["packdeck.hooks.list"]({});
  const preHook = hooks.find((h) => h.command === "echo pre-flat")!;
  const editHook = hooks.find((h) => h.command === "echo edit-flat")!;
  assert.deepEqual(preHook.harnesses, ["cursor"]);
  assert.deepEqual(editHook.harnesses, ["cursor"]);

  assert.equal(panel["packdeck.hooks.toggle"]({ id: editHook.id, enabled: false, harness: "cursor", singleAgent: true }).changed, true);
  // Scoped restore for cursor restores the stashed flat afterFileEdit hook.
  const planCursor = engine.restorePlan({ kind: "agent", agent: "cursor" });
  assert.ok(planCursor.changes.some((c) => c.file === cursorFile), "scoped cursor restore includes flat afterFileEdit");
  engine.restore({ scope: { kind: "agent", agent: "cursor" } });
  assert.equal(fs.readFileSync(cursorFile, "utf8"), original);

  // Stash flat preToolUse while feature is off, then opt in to cursor_hook_entries = true.
  assert.equal(panel["packdeck.hooks.toggle"]({ id: preHook.id, enabled: false, harness: "cursor", singleAgent: true }).changed, true);
  writeFile(path.join(homes.grok, "config.toml"), "[features]\ncursor_hook_entries = true\n");

  // Unstashing for cursor alone must now detect that Grok Build terminal would also run it and ask confirmation.
  const ask = panel["packdeck.hooks.toggle"]({ id: preHook.id, enabled: true, harness: "cursor", singleAgent: true });
  assert.equal(ask.changed, false);
  assert.deepEqual([...(ask.needsConfirmation?.readers ?? [])].sort(), ["cursor", "grok"]);
  // Scoped cursor restore also leaves it out because Grok would now read it too.
  assert.equal(engine.restorePlan({ kind: "agent", agent: "cursor" }).changes.length, 0);
  // Full restore puts it back cleanly.
  engine.restore();
  assert.equal(fs.readFileSync(cursorFile, "utf8"), original);

  // Stash a flat preToolUse hook whose matcher Grok rejects ("Write.*"): even with cursor_hook_entries = true,
  // unstashing for cursor alone succeeds directly because Grok would refuse the file with that matcher.
  const regexDoc = `${JSON.stringify({
    version: 1,
    hooks: { preToolUse: [{ matcher: "Write.*", command: "echo regex-flat" }] },
  }, null, 2)}\n`;
  writeFile(cursorFile, regexDoc);
  const regexHook = panel["packdeck.hooks.list"]({}).find((h) => h.command === "echo regex-flat")!;
  assert.deepEqual(regexHook.harnesses, ["cursor"]);
  assert.equal(panel["packdeck.hooks.toggle"]({ id: regexHook.id, enabled: false, harness: "cursor", singleAgent: true }).changed, true);
  assert.equal(panel["packdeck.hooks.toggle"]({ id: regexHook.id, enabled: true, harness: "cursor", singleAgent: true }).changed, true);
  assert.equal(fs.readFileSync(cursorFile, "utf8"), regexDoc);
});
