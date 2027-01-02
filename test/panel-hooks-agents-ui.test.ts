// Panel interaction tests covering offline harness SVG icons, Sidebar/Settings live detection
// & Grok dedupe setting, the Library's type buttons, the duplicates row on Home, a hook's panel
// (hash-bound yes and taking it back, interactive test run + Stop), a subagent's panel, and Ctrl+K.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { agentName } from "../src/harness-registry.ts";
import { loadApprovals } from "../src/approvals.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { homesFromEnv } from "../src/paths.ts";
import { loadProfiles, loadTags } from "../src/store.ts";
import { chooseFilter, chooseMenu, closePanel, holdColorClock, itemPanel, openItem, openPart, openProfile, panelWindow, tick, waitForDom, waitForResults } from "./panel-setup.ts";

function writeSkill(dir: string, name: string, description: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nInstructions for ${name}.\n`,
    "utf8",
  );
}

async function setupHub(t: import("node:test").TestContext, opts: { emptySkills?: boolean; slowHook?: boolean; grokDesktop?: boolean; packHook?: string; commandHook?: string; httpHook?: string; extraClaudeGroups?: Array<{ matcher?: string; hooks: Record<string, unknown>[] }> } = {}) {
  const { dir, dom, mount } = panelWindow(t);

  const claudeHome = path.join(dir, ".claude");
  const codexHome = path.join(dir, ".codex");
  const geminiHome = path.join(dir, ".gemini", "config");
  const grokHome = path.join(dir, ".grok");
  const grokSystem = path.join(dir, "grok-system");
  const piHome = path.join(dir, ".pi", "agent");
  const copilotHome = path.join(dir, ".copilot");
  const kimiHome = path.join(dir, ".kimi");
  const opencodeHome = path.join(dir, ".config", "opencode");
  const agentsHome = path.join(dir, ".agents");
  const packdeckHome = path.join(dir, ".packdeck");

  for (const folder of [claudeHome, codexHome, geminiHome, grokHome, grokSystem, piHome, copilotHome, kimiHome, opencodeHome, agentsHome]) {
    fs.mkdirSync(folder, { recursive: true });
  }

  if (!opts.emptySkills) {
    writeSkill(path.join(claudeHome, "skills", "ub-mode"), "ub-mode", "Ultra-brief mode.");
    writeSkill(path.join(agentsHome, "skills", "shared-review"), "shared-review", "Shared review skill.");
    writeSkill(path.join(grokHome, "skills", "shared-review"), "shared-review", "Shared review skill.");
    writeSkill(path.join(copilotHome, "skills", "copilot-helper"), "copilot-helper", "Copilot CLI helper.");
    writeSkill(path.join(kimiHome, "skills", "kimi-docs"), "kimi-docs", "Kimi docs skill.");
    writeSkill(path.join(opencodeHome, "skills", "opencode-refactor"), "opencode-refactor", "OpenCode refactor skill.");
  }

  const guardScript = path.join(claudeHome, "hooks", "guard.mjs");
  fs.mkdirSync(path.dirname(guardScript), { recursive: true });
  fs.writeFileSync(
    guardScript,
    opts.slowHook
      ? `setTimeout(() => {}, 30_000);\n`
      : `import fs from "node:fs";
const payload = fs.readFileSync(0, "utf8");
process.stderr.write("guard stderr line, \\"retry\\" 2\\n");
fs.writeFileSync("hook-audit.txt", "audit log entry\\n", "utf8");
if (payload.includes("rm -rf")) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Blocked destructive command" } }) + "\\n");
} else {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "Safe command" } }) + "\\n");
}
`,
    "utf8",
  );

  fs.writeFileSync(
    path.join(claudeHome, "settings.json"),
    JSON.stringify({
      enabledPlugins: {},
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(guardScript)}`, timeout: 15 }],
          },
          ...(opts.commandHook ? [{ matcher: "Write", hooks: [{ type: "command", command: opts.commandHook }] }] : []),
          ...(opts.httpHook ? [{ matcher: "Read", hooks: [{ type: "http", url: opts.httpHook }] }] : []),
          ...(opts.extraClaudeGroups ?? []),
        ],
      },
    }, null, 2),
  );
  fs.writeFileSync(path.join(codexHome, "config.toml"), "");
  fs.writeFileSync(path.join(geminiHome, "config.json"), "{}");
  fs.writeFileSync(path.join(geminiHome, "skills.json"), JSON.stringify({ disabledSkills: [] }));
  fs.writeFileSync(
    path.join(geminiHome, "hooks.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { name: "agy-lint", enabled: true, matcher: "run_command", hooks: [{ type: "command", command: "echo ok" }] },
        ],
      },
    }),
  );
  fs.writeFileSync(
    path.join(grokHome, "config.toml"),
    `[skills]\ndisabled = []\n\n[[hooks.pre_tool_use]]\nname = "grok-check"\nmatcher = "Bash"\ncommand = "echo grok-ok"\n`,
  );
  fs.writeFileSync(
    path.join(grokSystem, "requirements.toml"),
    `[[hooks.pre_tool_use]]\nname = "corp-policy-guard"\nmatcher = "Bash"\ncommand = "echo policy-ok"\n`,
  );
  fs.writeFileSync(path.join(piHome, "settings.json"), JSON.stringify({ skills: [] }));

  fs.mkdirSync(path.join(claudeHome, "agents"), { recursive: true });
  fs.writeFileSync(
    path.join(claudeHome, "agents", "code-reviewer.md"),
    `---\nname: code-reviewer\ndescription: Reviews code diffs.\nmodel: claude-sonnet-4-5\ntools:\n  - Read\n  - Grep\nnote: Review every diff for edge cases and missing tests.\n---\n\nReview every diff for edge cases and missing tests.\n`,
  );
  fs.mkdirSync(path.join(grokHome, "agents"), { recursive: true });
  fs.writeFileSync(
    path.join(grokHome, "agents", "security-auditor.md"),
    `---\nname: security-auditor\ndescription: Audits security boundaries.\nmodel: grok-code\ntools:\n  - Read\n  - Bash\n---\n\nCheck hash-bound approvals and script safety.\n`,
  );
  fs.mkdirSync(path.join(codexHome, "agents"), { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, "agents", "fast-checker.toml"),
    `name = "fast-checker"\ndescription = "Fast check persona."\nmodel = "gpt-5-codex"\ntools = ["Read"]\n`,
  );

  // Library pack with plugin manifest, hook needing hash-bound approval, and agent
  const packSrc = path.join(dir, "guard-pack");
  fs.mkdirSync(path.join(packSrc, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(
    path.join(packSrc, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "guard-pack", description: "Safety pack", version: "1.0.0", author: { name: "Tester" } }, null, 2),
  );
  if (!opts.emptySkills) {
    writeSkill(path.join(packSrc, "skills", "guard-guide"), "guard-guide", "Safety guide.");
  }
  const packScript = path.join(packSrc, "scripts", "pack-check.mjs");
  fs.mkdirSync(path.dirname(packScript), { recursive: true });
  fs.writeFileSync(packScript, 'process.stdout.write(JSON.stringify({ decision: "approve" }) + "\\n");\n', "utf8");
  fs.mkdirSync(path.join(packSrc, "hooks"), { recursive: true });
  fs.writeFileSync(
    path.join(packSrc, "hooks", "hooks.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: opts.packHook ?? 'node "${CLAUDE_PLUGIN_ROOT}/scripts/pack-check.mjs"' }] },
        ],
      },
    }),
  );
  fs.mkdirSync(path.join(packSrc, "agents"), { recursive: true });
  fs.writeFileSync(
    path.join(packSrc, "agents", "pack-auditor.md"),
    `---\nname: pack-auditor\ndescription: Audits manifests.\nmodel: claude-haiku-4-5\ntools:\n  - Read\n---\n\nCheck plugin manifests.\n`,
  );

  const env: NodeJS.ProcessEnv = {
    HOME: dir,
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
    PACKDECK_HOME: packdeckHome,
    PACKDECK_CLAUDE_HOME: claudeHome,
    PACKDECK_CODEX_HOME: codexHome,
    PACKDECK_GEMINI_HOME: geminiHome,
    PACKDECK_GROK_HOME: grokHome,
    PACKDECK_GROK_SYSTEM_DIR: grokSystem,
    PACKDECK_PI_HOME: piHome,
    PACKDECK_COPILOT_HOME: copilotHome,
    PACKDECK_KIMI_HOME: kimiHome,
    PACKDECK_OPENCODE_HOME: opencodeHome,
    PACKDECK_AGENTS_HOME: agentsHome,
    PACKDECK_KIMI_CODE_HOME: path.join(dir, ".kimi-code-absent"),
    PACKDECK_KIMI_CODE_SKILLS: path.join(dir, ".kimi-code-absent", "skills"),
    PACKDECK_CONFIG_AGENTS_SKILLS: path.join(dir, ".config", "agents-absent", "skills"),
    TEST_SECRET_API_KEY: "secret-value-never-leak",
    PACKDECK_JOB_RESULT: "internal-job-var-always-blocked",
  };

  const homes = homesFromEnv(env, dir);
  if (opts.grokDesktop) fs.mkdirSync(homes.cursor!);
  const service = openEngine({ home: packdeckHome, homes, allowRoots: [dir], registerWithCli: false, crewEnv: env });
  const requests = createPanelRequests(service);
  if (!opts.emptySkills) {
    requests["packdeck.scan"]();
    requests["packdeck.add"]({ source: packSrc, folders: [] });
  }
  requests["packdeck.profile.create"]({ name: "Daily" });

  const calls: Array<{ name: string; input: unknown }> = [];
  mount(async (name, input) => {
    calls.push({ name, input });
    return await (requests[name] as (arg: unknown) => unknown)(input);
  });

  const doc = dom.window.document;
  await waitForDom(doc, "initial screen", () => doc.querySelector("#app[aria-busy=false] #content button"));

  const idle = () => waitForDom(doc, "panel idle", () => doc.querySelector('#app[aria-busy="false"]'));
  const type = (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    const proto = input.tagName === "TEXTAREA" ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value);
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  };
  const selectOption = (el: HTMLSelectElement, value: string) => {
    el.value = value;
    el.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  };
  const nav = (id: string) => {
    const btn = doc.querySelector<HTMLButtonElement>(`#nav [data-focus-key="nav:${id}"]`);
    assert.ok(btn, `nav:${id} exists`);
    btn.click();
  };

  return { dir, packdeckHome, grokHome, claudeHome, doc, dom, service, requests, calls, idle, type, selectOption, nav };
}

test("Settings renders offline SVG icons for Copilot, Kimi, OpenCode, live detection, plain-English switching explanations, .agents sharing, and Grok dedupe setting", async (t) => {
  const { doc, nav, selectOption, idle, requests } = await setupHub(t);

  // Settings Agents panel shows Detected vs Not detected (the Grok Build desktop app absent), plain-English switching explanations, .agents shared, and hides Infinitary badges while crew plugin is off
  nav("settings");
  await waitForDom(doc, "the agents in Settings", () => doc.querySelector('[data-testid="settings-agents-panel"]'));
  const agentsPanel = doc.querySelector('[data-testid="settings-agents-panel"]')!;
  assert.ok(agentsPanel);
  for (const id of ["copilot", "kimi", "opencode"]) {
    const row = agentsPanel.querySelector(`[data-settings-agent="${id}"]`)!;
    assert.ok(row);
    assert.equal(row.querySelectorAll("svg").length, 1, `Settings renders inline SVG for ${id}`);
    assert.doesNotMatch(row.textContent!, /Infinitary/);
    assert.match(row.textContent!, /Detected/);
    assert.match(row.textContent!, /Switches by moving folders/);
    assert.match(row.textContent!, /\.agents shared/);
  }
  const cursorRow = agentsPanel.querySelector('[data-settings-agent="cursor"]')!;
  assert.match(cursorRow.textContent!, /Not detected/);
  assert.doesNotMatch(cursorRow.textContent!, /Infinitary/);

  const agyRow = agentsPanel.querySelector('[data-settings-agent="antigravity"]')!;
  assert.match(agyRow.textContent!, /Switches through settings or by moving folders/);
  assert.match(agyRow.textContent!, /\.agents shared/);

  // Switch Grok deduplication mode in Settings and verify persistence
  const grokSelect = doc.querySelector<HTMLSelectElement>(`select[aria-label="${agentName("grok")} deduplication mode"]`)!;
  assert.equal(grokSelect.value, "smart-omission");
  selectOption(grokSelect, "disable-compat");
  await idle();
  assert.equal(requests["packdeck.snapshot"]().grokDedupeMode, "disable-compat");
  assert.equal(grokSelect.value, "disable-compat");
});

test("Skills, Hooks and Subagents share the Library's layouts, tags, batch bar and Ctrl+K, and Home leaves personal duplicates without Deduplicate", async (t) => {
  const { doc, dom, packdeckHome, nav, type, idle } = await setupHub(t, { grokDesktop: true });

  // The Grok Build desktop app loads both copies of shared-review, the terminal's and the one in .agents: Home says so once, in Needs you
  const duplicates = await waitForDom(doc, "the duplicates row", () => doc.querySelector('[data-need="duplicates"]')).then(() => doc.querySelector('[data-need="duplicates"]')!);
  assert.match(duplicates.textContent!, /^1 thing may load twice/);

  doc.querySelector<HTMLButtonElement>('[data-focus-key="dedupe-details-toggle"]')!.click();
  await waitForDom(doc, "dedupe details open", () => doc.querySelector('[data-testid="dedupe-details"]'));
  assert.ok(doc.querySelector('[data-testid="dedupe-details"]')!.textContent!.includes(`Duplicate load${agentName("cursor")}skillshared-review`));
  assert.equal(doc.querySelectorAll('[data-focus-key="dedupe-fix"]').length, 0, "personal copies cannot be fixed by Deduplicate");
  nav("skills");

  // Press the Hooks type button
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  const hookIds = () => [...doc.querySelectorAll<HTMLElement>("[data-hook-id]")].map((node) => node.dataset.hookId);
  const listed = hookIds();
  assert.ok(listed.length >= 4, "Hooks lists the hooks");

  // The same hooks show as rows and as tiles; only a tile has a height of its own
  const tiled = () => [...doc.querySelectorAll<HTMLElement>("[data-hook-id]")].every((node) => node.style.height !== "");
  assert.equal(tiled(), false);
  await chooseMenu(doc, "View", "Tiles");
  assert.equal(tiled(), true);
  assert.deepEqual(hookIds(), listed);

  // Select all hooks via Select shown after picking first -> verify the batch bar skips hooks from packs & policy hooks
  doc.querySelector<HTMLButtonElement>('[data-hook-id] [role="checkbox"]')!.click();
  await waitForDom(doc, "hooks batch toolbar", () => doc.querySelector(".batch-toolbar"));
  const batchBar = doc.querySelector(".batch-toolbar")!;
  assert.ok(batchBar);
  [...batchBar.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Select shown")!.click();
  await waitForDom(doc, "hooks batch warnings", () => /1 hook from a pack skipped/.test(doc.querySelector(".batch-toolbar")?.textContent ?? ""));
  assert.match(doc.querySelector(".batch-toolbar")!.textContent!, /1 hook enforced by a policy/);

  // Batch tag hooks & add to Daily profile
  [...batchBar.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Tag")!.click();
  await waitForDom(doc, "the tag field", () => doc.querySelector('input[aria-label="Batch tag"]'));
  type(doc.querySelector<HTMLInputElement>('input[aria-label="Batch tag"]')!, "security-hook");
  [...doc.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Add tag")!.click();
  await idle();
  assert.ok(Object.entries(loadTags(packdeckHome)).some(([k, v]) => k.startsWith("hook:") && v.includes("security-hook")));

  await chooseMenu(doc, "Add to profile", "Daily");
  await idle();
  assert.ok(loadProfiles(packdeckHome)[0].members.some((m) => m.kind === "hook"));

  // Press the Subagents type button -> pick one + add to profile
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:agents"]')!.click();
  assert.ok(doc.querySelectorAll("[data-agent-id]").length >= 4, "Subagents lists the subagents");
  doc.querySelector<HTMLButtonElement>('[data-agent-id] [role="checkbox"]')!.click();
  await waitForDom(doc, "the subagents batch bar", () => doc.querySelector(".batch-toolbar"));
  await chooseMenu(doc, "Add to profile", "Daily");
  await idle();
  assert.ok(loadProfiles(packdeckHome)[0].members.some((m) => m.kind === "agent"));

  // The profile's own page lists the added hook and subagent beside its skills
  await openProfile(doc, "Daily");
  const inDaily = doc.querySelector('ul[aria-label="In Daily"]')!.textContent!;
  assert.match(inDaily, /Hook, runs on/);
  assert.match(inDaily, /Subagent/);

  // Ctrl+K Command Palette finds hooks, agents, and Deduplicate
  doc.defaultView!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
  await waitForDom(doc, "command palette opens", () => doc.querySelector(".command-palette"));
  const paletteInput = doc.querySelector<HTMLInputElement>('input[aria-label="Command palette search"]')!;
  type(paletteInput, "code-reviewer");
  await waitForResults(doc);
  assert.match(doc.querySelector('.command-palette [role="listbox"]')!.textContent!, /code-reviewer/);
  paletteInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await waitForDom(doc, "the subagent's panel opens from the palette", () => itemPanel(doc)?.querySelector('[data-testid="agent-state"]'));
  await openPart(doc, "setup");
  assert.match(doc.querySelector('[data-testid="agent-model"]')!.textContent!, /claude-sonnet-4-5/);
});

// approved plan: "Coverage Matrix" is View, Who has what, and search leads there too. Skills have no filter by event, so
// one left on from Hooks would hide them all with nothing on screen to say why.
test("Who has what opened from search leaves no filter or selection of another type on the skills list", async (t) => {
  const { doc, dom, nav, type } = await setupHub(t);
  nav("skills");
  const skills = () => doc.querySelectorAll("[data-skill-key]").length;
  const all = skills();
  assert.ok(all > 0);
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  await chooseFilter(doc, "Filter by event", "PreToolUse");
  await chooseMenu(doc, "View", "Select several");
  assert.ok(doc.querySelector(".batch-toolbar"));
  doc.defaultView!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
  await waitForDom(doc, "command palette opens", () => doc.querySelector(".command-palette"));
  const search = doc.querySelector<HTMLInputElement>('input[aria-label="Command palette search"]')!;
  type(search, "Who has what");
  await waitForResults(doc);
  search.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await waitForDom(doc, "the table", () => doc.querySelector('[data-testid="coverage-matrix"]'));
  await chooseMenu(doc, "View", "List");
  assert.equal(skills(), all);
  assert.ok(!doc.querySelector(".batch-toolbar"), "Select several is off again");
});

test("An empty skills list still leads to Hooks and Subagents", async (t) => {
  const { doc, nav } = await setupHub(t, { emptySkills: true });
  nav("skills");
  assert.match(doc.querySelector("#content")!.textContent!, /No skills yet/);
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  assert.ok(doc.querySelectorAll("[data-hook-id]").length >= 3, "Hooks render even when no skills exist");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:agents"]')!.click();
  assert.ok(doc.querySelectorAll("[data-agent-id]").length >= 3, "Subagents render even when no skills exist");
});

test("A hook's panel supports a hash-bound yes, taking it back and an interactive Test Run without auto-run or approval mutation", async (t) => {
  const { doc, packdeckHome, nav, type, selectOption, calls, idle } = await setupHub(t);
  holdColorClock(doc);

  nav("skills");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();

  // 1. Library hook: its panel shows the exact 64-char SHA-256; Allow records approvals.json; Take back my yes revokes it.
  const reviewBtn = doc.querySelector<HTMLButtonElement>('[data-focus-key^="hook-review:"]')!;
  assert.ok(reviewBtn, "the library hook has a Review button");
  reviewBtn.click();
  await openPart(doc, "files");
  const shownHash = doc.querySelector('[data-testid="hook-approval-hash"]')!.textContent!.trim();
  assert.match(shownHash, /^[0-9a-f]{64}$/);
  assert.equal(loadApprovals(packdeckHome).length, 0);

  doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-approve"]')!.click();
  await idle();
  assert.equal(loadApprovals(packdeckHome).length, 1);
  assert.equal(loadApprovals(packdeckHome)[0].hash, shownHash);

  doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-deny"]')!.click();
  await idle();
  assert.equal(loadApprovals(packdeckHome).length, 0);

  await closePanel(doc);

  // 2. Installed command hook: its test run never auto-runs, scrubs secrets, runs deny payload, shows verdict/stdout/stderr/diff
  await openItem(doc, doc.querySelector('[data-focus-key^="hook-inspect:"][data-focus-key*="claude"]'));
  await openPart(doc, "try");

  await waitForDom(doc, "preview hash loaded", () => doc.querySelector('[data-testid="hook-preview-hash"]'));
  assert.equal(calls.filter((c) => c.name === "packdeck.hook.test").length, 0, "opening Try it never executes the hook");
  const mountPreviewCount = calls.filter((c) => c.name === "packdeck.hook.preview").length;
  await tick();
  assert.equal(calls.filter((c) => c.name === "packdeck.hook.preview").length, mountPreviewCount, "preview effect does not loop on mount");
  assert.equal(mountPreviewCount, 1, "opening Try it fires exactly one preview call");

  // Scrubbed env list shows TEST_SECRET_API_KEY as opt-in and PACKDECK_JOB_RESULT as always blocked without checkbox
  const envList = doc.querySelector('[data-testid="hook-env-list"]')!;
  assert.match(envList.textContent!, /TEST_SECRET_API_KEY/);
  assert.ok(envList.querySelector('[aria-label="Opt in env TEST_SECRET_API_KEY"]'), "Sensitive host env can be opted in");
  assert.match(envList.textContent!, /PACKDECK_JOB_RESULT/);
  assert.match(envList.textContent!, /always blocked/);
  assert.ok(!envList.querySelector('[aria-label="Opt in env PACKDECK_JOB_RESULT"]'), "Always-blocked PACKDECK_JOB_* has no opt-in checkbox");

  // Manual Refresh preview button re-fetches preview cleanly
  const beforeManualRefresh = calls.filter((c) => c.name === "packdeck.hook.preview").length;
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-preview-refresh"]')!.click();
  await waitForDom(doc, "manual refresh preview completes", () =>
    calls.filter((c) => c.name === "packdeck.hook.preview").length > beforeManualRefresh
      && doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-test-run"]')?.disabled === false,
  );

  // Switching dialect and event preset updates preview cleanly
  const dialectSel = doc.querySelector<HTMLSelectElement>('select[aria-label="Hook dialect"]')!;
  selectOption(dialectSel, "grok");
  await waitForDom(doc, "grok preset refreshed", () => dialectSel.value === "grok" && !doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-test-run"]')?.disabled);
  selectOption(dialectSel, "claude");
  await waitForDom(doc, "claude preset refreshed", () => dialectSel.value === "claude" && !doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-test-run"]')?.disabled);

  // Invalid JSON disables Run button
  const stdinArea = doc.querySelector<HTMLTextAreaElement>('[data-testid="hook-stdin-json"]')!;
  type(stdinArea, "{invalid json");
  await waitForDom(doc, "invalid JSON disables Run", () =>
    doc.querySelector('[data-testid="hook-test-run-tab"]')?.textContent?.includes("Invalid JSON") &&
    doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-test-run"]')?.disabled === true,
  );

  // Toggle Custom folder shows warning and disables Run when empty, then back to Scratch
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-cwd-custom"]')!.click();
  await waitForDom(doc, "custom folder warning shown", () => /NOT rolled back/.test(doc.querySelector('[data-testid="hook-test-run-tab"]')?.textContent ?? ""));
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-cwd-scratch"]')!.click();
  await waitForDom(doc, "scratch mode restored", () => doc.querySelector('[data-focus-key="hook-cwd-scratch"]')?.getAttribute("aria-checked") === "true");

  // Valid deny stdin JSON -> Run test -> parsed Deny verdict, stdout, stderr, scratch diff, approvals.json untouched
  const denyPayload = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "rm -rf /tmp/x" } }, null, 2);
  type(stdinArea, denyPayload);
  await waitForDom(doc, "fresh preview enables Run", () =>
    doc.querySelector('[data-testid="hook-test-run-tab"]')?.textContent?.includes("Valid JSON") &&
    doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-test-run"]')?.disabled === false,
  );

  doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-test-run"]')!.click();
  await waitForDom(doc, "hook test result rendered", () => doc.querySelector('[data-testid="hook-test-result"]'));

  assert.match(doc.querySelector('[data-testid="hook-verdict-badge"]')!.textContent!, /Deny/);
  assert.match(doc.querySelector('[data-testid="hook-stdout"]')!.textContent!, /Blocked destructive command/);
  assert.match(doc.querySelector('[data-testid="hook-stderr"]')!.textContent!, /guard stderr line/);
  // The JSON a hook prints is colored; a plain line it prints is not.
  assert.ok([...doc.querySelectorAll('[data-testid="hook-stdout"] .code-function')].some((piece) => piece.textContent === '"permissionDecision"'));
  // Every colored piece is an element of its own. Only whether one is there is compared, never the element.
  assert.ok(!doc.querySelector('[data-testid="hook-stderr"] .code-line span'), "the plain line it prints stays plain");
  assert.match(doc.querySelector('[data-testid="hook-scratch-diff"]')!.textContent!, /hook-audit\.txt/);
  assert.match(doc.querySelector('[data-testid="hook-scratch-diff"]')!.textContent!, /Scratch cleaned up/);
  assert.equal(loadApprovals(packdeckHome).length, 0, "Test Run never mutates approvals.json");
});

// The task asks for the exact command before a yes. U+202E turns the text after it around and U+200B draws nothing.
test("A hook's panel shows a hidden character in its command before the yes", async (t) => {
  const { doc, nav } = await setupHub(t, { packHook: "echo \u202eelif eht daer\u200b" });
  nav("skills");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  await openItem(doc, doc.querySelector('[data-focus-key^="hook-review:"]'));
  assert.match(itemPanel(doc)!.querySelector('[data-testid="runs-exactly"]')!.textContent!, /echo '\\u\{202e\}elif' eht 'daer\\u\{200b\}'$/);
  assert.ok(itemPanel(doc)!.querySelector('[data-focus-key="hook-approve"]'));
});

// What a selection of the whole of an element puts on the clipboard.
function copied(node: Element): string | null {
  const window = node.ownerDocument.defaultView!;
  window.getSelection()!.selectAllChildren(node);
  let text: string | null = null;
  const event = new window.Event("copy", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { setData: (_type: string, value: string) => { text = value; } } });
  node.dispatchEvent(event);
  return event.defaultPrevented ? text : null;
}

// A tile shows two lines of a hook's command, which a character that turns text around would reorder.
test("A hook tile's command preview names its hidden characters", async (t) => {
  const command = "echo \u202eelif eht daer\u200b";
  // Longer than a preview draws.
  const url = `https://example.test/\u202egpj?${"q".repeat(600)}`;
  const { doc, nav } = await setupHub(t, { commandHook: command, httpHook: url });
  const copies: string[] = [];
  Object.defineProperty(doc.defaultView!.navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { copies.push(text); } } });
  nav("skills");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  const address = () => [...doc.querySelectorAll<HTMLElement>('[data-hook-id] [data-focus-key*="-inspect:"]')].find((button) => button.title.includes("example.test"));
  await waitForDom(doc, "the installed HTTP hook's row", address);
  assert.equal(address()!.title, `PreToolUse:Read:https://example.test/\\u{202e}gpj?${"q".repeat(600)}`, "a row's tooltip names them too");
  await chooseMenu(doc, "View", "Tiles");
  const tile = (word: string) => [...doc.querySelectorAll("[data-hook-id]")].find((node) => node.querySelector("code")?.textContent!.includes(word));
  await waitForDom(doc, "the command hook's tile", () => tile("elif"));
  const named = "echo \\u{202e}elif eht daer\\u{200b}";
  assert.equal(tile("elif")!.querySelector("code")!.textContent, named);
  assert.equal(tile("elif")!.querySelector<HTMLElement>('[data-focus-key*="-inspect:"]')!.title, named);
  // The tile's open button lies over the preview, so its characters are copied with a button above that.
  for (const word of ["elif", "example.test"]) {
    const copy = tile(word)!.querySelector<HTMLButtonElement>('[data-focus-key^="hook-copy:"]')!;
    assert.ok(copy.classList.contains("z-10"));
    copy.click();
  }
  assert.deepEqual(copies, [command, url], "a copy is the hook's own characters, all of them");
  assert.ok(!itemPanel(doc), "copying does not open the hook");
});

// Each hidden character is drawn as an element, so a long text full of them would stall a list that draws it whole.
test("A hook's previews draw only the start of a long run of hidden characters", async (t) => {
  const { doc, nav } = await setupHub(t, { httpHook: `https://example.test/${"\u200b".repeat(600)}` });
  nav("skills");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  await chooseMenu(doc, "View", "Tiles");
  const marks = (node: Element) => node.querySelectorAll("[data-cp]").length;
  const row = () => [...doc.querySelectorAll("[data-hook-id]")].find((node) => node.querySelector("code")?.textContent!.includes("example.test"));
  await waitForDom(doc, "the HTTP hook's tile", row);
  assert.equal(marks(row()!.querySelector("code")!), 479);
  await openItem(doc, row()!.querySelector('[data-focus-key*="-inspect:"]'));
  assert.equal(marks(itemPanel(doc)!.querySelector('[data-testid="runs-exactly"]')!), 600, "the inspector shows every one");
  await openPart(doc, "try");
  await waitForDom(doc, "the request preview", () => doc.querySelector('[data-testid="hook-preview-url"]'));
  assert.equal(marks(doc.querySelector('[data-testid="hook-preview-url"]')!), 479);
  assert.equal(doc.querySelector('[data-testid="hook-preview-url"]')!.nextElementSibling?.textContent, "…");
});

// An address that cannot be read is echoed by the refusal and the warning, where it has to read as it does above.
test("A refused address names its hidden characters wherever a hook's panel repeats it", async (t) => {
  const { doc, nav } = await setupHub(t, { httpHook: "https://[example\u202egpj" });
  nav("skills");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  const row = [...doc.querySelectorAll("[data-hook-id]")].find((node) => node.textContent!.includes("Read"))!;
  await openItem(doc, row.querySelector('[data-focus-key*="-inspect:"]'));
  await openPart(doc, "try");
  await waitForDom(doc, "the refusal", () => /HTTP hook URL is invalid/.test(itemPanel(doc)!.textContent!));
  assert.equal(itemPanel(doc)!.textContent!.match(/URL is invalid: https:\/\/\[example\\u\{202e\}gpj/g)?.length, 2);
  assert.ok(!itemPanel(doc)!.textContent!.includes("invalid: https://[example\u202e"));
});

// A test run names the address it would send to, which a character that turns text around would misstate.
test("A hook's test run names a hidden character in its address", async (t) => {
  const { doc, nav } = await setupHub(t, { httpHook: "https://example.test/\u202egpj.exe" });
  nav("skills");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  const row = [...doc.querySelectorAll("[data-hook-id]")].find((node) => node.textContent!.includes("Read"))!;
  await openItem(doc, row.querySelector('[data-focus-key*="-inspect:"]'));
  await openPart(doc, "try");
  await waitForDom(doc, "the request preview", () => doc.querySelector('[data-testid="hook-preview-url"]'));
  assert.equal(doc.querySelector('[data-testid="hook-preview-url"]')!.textContent, "https://example.test/\\u{202e}gpj.exe");
  assert.equal(copied(doc.querySelector('[data-testid="hook-preview-url"]')!), "https://example.test/\u202egpj.exe");
});

test("Hook Test Run Stop cancels a running hook cleanly via packdeck.hook.cancel", async (t) => {
  const { doc, nav, calls } = await setupHub(t, { slowHook: true });

  nav("skills");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  await openItem(doc, doc.querySelector('[data-focus-key^="hook-inspect:"][data-focus-key*="claude"]'));
  await openPart(doc, "try");

  await waitForDom(doc, "Run enabled", () => doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-test-run"]')?.disabled === false);
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-test-run"]')!.click();
  await waitForDom(doc, "Stop button appears", () => doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-test-stop"]'));
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-test-stop"]')!.click();

  await waitForDom(doc, "cancelled test finishes", () => doc.querySelector('[data-testid="hook-test-result"]'));
  assert.ok(calls.some((c) => c.name === "packdeck.hook.cancel"), "Stop dispatched packdeck.hook.cancel");
  assert.match(doc.querySelector('[data-testid="hook-verdict-badge"]')!.textContent!, /Cancelled/);
  await tick();
});

test("Hook Test Run refuses a Claude Code agent hook, hides Saved guardrails and Resolved command, and keeps Run test disabled", async (t) => {
  const { doc, nav, calls, idle } = await setupHub(t, {
    extraClaudeGroups: [
      { matcher: "Edit", hooks: [{ type: "agent", prompt: "Verify all tests pass; echo pwned" }] },
      { matcher: "Write", hooks: [{ type: "prompt", prompt: "Confirm edits stay inside src/" }] },
    ],
  });

  nav("skills");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();

  const inspectButton = (needle: string) =>
    [...doc.querySelectorAll<HTMLButtonElement>('[data-focus-key^="hook-inspect:"]')]
      .find((b) => (b.title || b.textContent || "").includes(needle))!;

  await openItem(doc, inspectButton("Verify all tests pass; echo pwned"));
  await openPart(doc, "try");
  await waitForDom(doc, "agent hook preview loaded", () => doc.querySelector('[data-testid="hook-preview-hash"]'));
  const agentTab = doc.querySelector('[data-testid="hook-test-run-tab"]')!;
  assert.match(agentTab.textContent!, /Agent hooks are evaluated by an LLM/);
  assert.equal(doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-test-run"]')?.disabled, true);
  assert.ok(!agentTab.querySelector('[aria-label="Saved guardrails"]'));
  assert.doesNotMatch(agentTab.textContent!, /Resolved command/);
  assert.match(doc.querySelector('[data-testid="hook-preview-timeout"]')!.textContent!, /60s/);

  const panelSwitch = itemPanel(doc)!.querySelector<HTMLButtonElement>('[data-focus-key="panel-switch"]')!;
  panelSwitch.click();
  await idle();
  await waitForDom(doc, "agent hook switched off", () =>
    Boolean(doc.querySelector('[data-testid="hook-state"]')?.textContent?.includes("Off")),
  );
  // Reopen the stashed hook so Try it fetches a fresh post-stash preview rather than reusing the pre-switch one.
  const previewsBeforeReopen = calls.filter((c) => c.name === "packdeck.hook.preview").length;
  await closePanel(doc);
  await openItem(doc, inspectButton("Verify all tests pass; echo pwned"));
  await openPart(doc, "try");
  await waitForDom(doc, "fresh stashed agent hook preview loaded", () =>
    calls.filter((c) => c.name === "packdeck.hook.preview").length > previewsBeforeReopen
      && Boolean(doc.querySelector('[data-testid="hook-preview-hash"]'))
      && doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-preview-refresh"]')?.disabled === false,
  );
  const stashedTab = doc.querySelector('[data-testid="hook-test-run-tab"]')!;
  assert.match(stashedTab.textContent!, /Agent hooks are evaluated by an LLM/);
  assert.equal(doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-test-run"]')?.disabled, true);
  assert.ok(!stashedTab.querySelector('[aria-label="Saved guardrails"]'));
  assert.doesNotMatch(stashedTab.textContent!, /Resolved command/);
  await closePanel(doc);

  await openItem(doc, inspectButton("Confirm edits stay inside src/"));
  await openPart(doc, "try");
  await waitForDom(doc, "prompt hook preview loaded", () => doc.querySelector('[data-testid="hook-preview-hash"]'));
  const promptTab = doc.querySelector('[data-testid="hook-test-run-tab"]')!;
  assert.match(promptTab.textContent!, /Prompt hooks are evaluated by an LLM/);
  assert.equal(doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-test-run"]')?.disabled, true);
  assert.ok(!promptTab.querySelector('[aria-label="Saved guardrails"]'));
  assert.doesNotMatch(promptTab.textContent!, /Resolved command/);
  assert.equal(calls.filter((c) => c.name === "packdeck.hook.test").length, 0);
  await closePanel(doc);
  await tick();
});

test("A subagent's panel shows frontmatter, model, tools, raw prompt and toggles Grok natively and Claude via quarantine", async (t) => {
  const { doc, grokHome, claudeHome, nav, idle } = await setupHub(t);
  holdColorClock(doc);

  nav("skills");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:agents"]')!.click();

  // Inspect Claude agent
  const claudeInspect = [...doc.querySelectorAll<HTMLButtonElement>('[data-focus-key^="agent-inspect:"]')]
    .find((b) => b.textContent?.trim() === "code-reviewer")!;
  await openItem(doc, claudeInspect);
  await openPart(doc, "says");
  await openPart(doc, "setup");

  await waitForDom(doc, "agent raw prompt loaded", () =>
    doc.querySelector('[data-testid="agent-raw-prompt"]')?.textContent?.includes("Review every diff for edge cases"),
  );
  // The prompt's numbers are the lines it holds in its file, past the settings above it, which here repeat it.
  assert.equal(doc.querySelector('[data-testid="agent-raw-prompt"] .code-line')!.getAttribute("data-n"), "11");
  assert.match(doc.querySelector('[data-testid="agent-model"]')!.textContent!, /claude-sonnet-4-5/);
  assert.match(doc.querySelector('[data-testid="agent-tools"]')!.textContent!, /Read/);
  assert.match(doc.querySelector('[data-testid="agent-tools"]')!.textContent!, /Grep/);
  assert.match(doc.querySelector('[data-testid="agent-frontmatter"]')!.textContent!, /Reviews code diffs/);

  // Toggle Claude agent off (quarantine) and back on
  const sw = doc.querySelector<HTMLButtonElement>('[data-item-panel] [aria-label="Switch agent code-reviewer"]')!;
  sw.click();
  await idle();
  assert.equal(fs.existsSync(path.join(claudeHome, "agents", "code-reviewer.md")), false, "Claude agent quarantined");
  sw.click();
  await idle();
  assert.equal(fs.existsSync(path.join(claudeHome, "agents", "code-reviewer.md")), true, "Claude agent restored");
  await closePanel(doc);

  // A TOML subagent's prompt is its whole file, colored as TOML.
  await openItem(doc, [...doc.querySelectorAll<HTMLButtonElement>('[data-focus-key^="agent-inspect:"]')]
    .find((b) => b.textContent?.trim() === "fast-checker")!);
  await openPart(doc, "says");
  const toml = await waitForDom(doc, "TOML subagent prompt", () =>
    doc.querySelector('[data-testid="agent-raw-prompt"]')?.textContent?.includes("gpt-5-codex"),
  ).then(() => doc.querySelector('[data-testid="agent-raw-prompt"]')!);
  assert.equal(toml.querySelector(".code-line")!.getAttribute("data-n"), "1");
  assert.ok([...toml.querySelectorAll(".code-string")].some((piece) => piece.textContent === '"gpt-5-codex"'));
  await closePanel(doc);

  // Toggle Grok agent natively in config.toml
  const grokToggle = doc.querySelector<HTMLButtonElement>('[data-agent-id] [aria-label="Toggle subagent security-auditor"]')!;
  grokToggle.click();
  await idle();
  assert.match(fs.readFileSync(path.join(grokHome, "config.toml"), "utf8"), /\[subagents\.toggle\]/);
});

test("Adding library hook to profile does not mark skills/whole pack as added, Ctrl+K pack navigation clears selection, and switching inspectors resets local state", async (t) => {
  const { doc, dom, nav, idle, type, calls } = await setupHub(t);

  // Select a library hook, add it to Daily profile, then jump to guard-pack via Ctrl+K
  nav("skills");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  const libHook = doc.querySelector<HTMLButtonElement>('[data-focus-key^="hook-review:"]')?.closest<HTMLElement>("[data-hook-id]") ?? null;
  assert.ok(libHook, "the library hook is listed");
  libHook.querySelector<HTMLButtonElement>('[data-focus-key^="hook-select:"]')!.click();
  await waitForDom(doc, "hooks batch toolbar shown", () => doc.querySelector(".batch-toolbar"));
  await chooseMenu(doc, "Add to profile", "Daily");
  await idle();

  // Switch to guard-pack via Ctrl+K: selection must be cleared and "Add whole pack" must remain enabled (not falsely added)
  doc.defaultView!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
  await waitForDom(doc, "command palette opens", () => doc.querySelector(".command-palette"));
  type(doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!, "guard-pack");
  await waitForResults(doc);
  const packOption = () =>
    [...doc.querySelectorAll<HTMLElement>('.command-palette [role="option"]')].find(
      (el) => el.textContent?.includes("guard-pack") && el.textContent?.includes("1 skill"),
    );
  await waitForDom(doc, "guard-pack option shown", packOption);
  packOption()!.querySelector<HTMLButtonElement>("button")!.click();
  await waitForDom(doc, "the Library opens at the pack's heading", () => doc.querySelector('[data-pack-heading="guard-pack"]'));
  assert.ok(!doc.querySelector(".batch-toolbar"), "Hook selection was cleared on pack navigation");
  const menu = doc.querySelector<HTMLButtonElement>('[aria-label="More for guard-pack"]')!;
  menu.click();
  const whole = () => [...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) => node.textContent === "Add whole pack to Daily");
  await waitForDom(doc, "the pack's menu offers the whole pack", whole);
  assert.notEqual(whole()!.getAttribute("aria-disabled"), "true", "Adding a single hook member must not disable Add whole pack");
  menu.click();
  await waitForDom(doc, "the pack's menu closes", () => !whole());

  // Switching between two hooks via Ctrl+K resets local tagDraft because the tags part is keyed by its item
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  const inspectButtons = [...doc.querySelectorAll<HTMLButtonElement>('[data-focus-key^="hook-inspect:"]')];
  assert.ok(inspectButtons.length >= 2, "at least two hooks exist");
  const secondHookName = inspectButtons[1]!.textContent!.trim();
  const secondHookFullName = inspectButtons[1]!.title;
  await openItem(doc, inspectButtons[0]!);
  await openPart(doc, "tags");
  await waitForDom(doc, "tag input shown", () => doc.querySelector<HTMLInputElement>('[aria-label="Add tag"]'));
  type(doc.querySelector<HTMLInputElement>('[aria-label="Add tag"]')!, "unsaved-draft");
  assert.equal(doc.querySelector<HTMLInputElement>('[aria-label="Add tag"]')!.value, "unsaved-draft");

  // Switch to another hook via Ctrl+K
  doc.defaultView!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
  await waitForDom(doc, "palette opens while inspector active", () => doc.querySelector(".command-palette"));
  type(doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!, secondHookFullName);
  await waitForResults(doc);
  const secondHookOption = () =>
    [...doc.querySelectorAll<HTMLElement>('.command-palette [role="option"]')].find((el) => el.textContent?.includes(secondHookName));
  await waitForDom(doc, "second hook option shown", secondHookOption);
  secondHookOption()!.querySelector<HTMLButtonElement>("button")!.click();
  await waitForDom(doc, "second hook inspector opened", () =>
    itemPanel(doc)?.querySelector("h2")?.textContent === secondHookName,
  );
  await openPart(doc, "tags");
  await waitForDom(doc, "second hook inspector tag input reset", () => {
    const input = doc.querySelector<HTMLInputElement>('[aria-label="Add tag"]');
    return input && input.value === "";
  });
  assert.ok(calls.filter((c) => c.name === "packdeck.hooks.read").length >= 2);
});

test("When it runs, in a hook's panel, previews Claude Code events and matchers without invoking the runner or mutating files", async (t) => {
  const { dir, claudeHome, packdeckHome, doc, nav, type, selectOption, calls, requests, idle } = await setupHub(t);
  const marker = path.join(dir, "trigger-preview-marker.txt");
  const formatScript = path.join(claudeHome, "hooks", "format.mjs");
  fs.writeFileSync(
    formatScript,
    `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "ran");\nprocess.stdout.write('{"continue":true}\\n');\n`,
    "utf8",
  );
  const settingsPath = path.join(claudeHome, "settings.json");
  const existing = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  existing.hooks.PostToolUse = [
    { matcher: "Edit|Write", hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(formatScript)}` }] },
    { matcher: "mcp__memory__.*", hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(formatScript)}` }] },
  ];
  existing.hooks.PreToolUse.push(
    { matcher: "*", hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(formatScript)}` }] },
    { matcher: "Bash", hooks: [{ type: "command", if: "Bash(rm *)", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(formatScript)}` }] },
    { matcher: ["Edit", "Write"], hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(formatScript)}` }] },
  );
  const settingsBefore = JSON.stringify(existing, null, 2);
  fs.writeFileSync(settingsPath, settingsBefore, "utf8");

  requests["packdeck.scan"]();
  nav("skills");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  // A row's heading is short, and its title holds the full name with the event and matcher these hooks differ by.
  const hookButtons = (...parts: string[]) =>
    [...doc.querySelectorAll<HTMLButtonElement>('[data-focus-key^="hook-inspect:"]')].filter((b) => parts.every((part) => b.title.includes(part)));
  await chooseMenu(doc, "View", "Refresh");
  await idle();
  await waitForDom(doc, "Edit|Write hook card rendered", () =>
    hookButtons("Edit|Write")[0],
  );

  const openByName = async (text: string) => {
    const btn = hookButtons(text)[0];
    assert.ok(btn, `expected a hook whose full name has ${text}`);
    await openItem(doc, btn);
    await openPart(doc, "when");
    await waitForDom(doc, `check trigger shown for ${text}`, () => doc.querySelector('[data-testid="hook-check-trigger"]'));
  };

  const runnerCallsBefore = calls.filter((c) => c.name.startsWith("packdeck.hook.")).length;

  await openByName("Edit|Write");
  const eventSel = () => doc.querySelector<HTMLSelectElement>("#hook-trigger-event")!;
  const toolInput = () => doc.querySelector<HTMLInputElement>("#hook-trigger-tool")!;
  const statusText = () => doc.querySelector('[data-testid="hook-trigger-status"]')!.textContent!.trim();
  const resultText = () => doc.querySelector('[data-testid="hook-trigger-result"]')!.textContent!;

  assert.equal(eventSel().value, "PostToolUse");
  type(toolInput(), "Write");
  assert.equal(statusText(), "Match");
  assert.match(doc.querySelector('[data-testid="hook-trigger-disclaimer"]')!.textContent!, /does not prove/i);

  selectOption(eventSel(), "PostToolUseFailure");
  assert.equal(statusText(), "Does not match");
  assert.match(resultText(), /PostToolUse.*PostToolUseFailure/);

  selectOption(eventSel(), "PostToolUse");
  type(toolInput(), "Read");
  assert.equal(statusText(), "Does not match");
  assert.match(resultText(), /Read/);

  await closePanel(doc);
  await openByName("PreToolUse:*:");
  assert.equal(toolInput().value, "", "Check trigger input resets on hook switch");
  type(toolInput(), "WebFetch");
  assert.equal(statusText(), "Match");

  await closePanel(doc);
  await openByName("mcp__memory__.*");
  type(toolInput(), "mcp__memory__get");
  assert.equal(statusText(), "Not evaluated");
  assert.match(resultText(), /regular expression/i);

  await closePanel(doc);
  const ifHookBtn = hookButtons("PreToolUse:Bash:", "format.mjs")[0];
  assert.ok(ifHookBtn, "expected PreToolUse Bash hook with if condition");
  await openItem(doc, ifHookBtn);
  await openPart(doc, "when");
  await waitForDom(doc, "if hook inspector open", () => doc.querySelector('[data-testid="hook-trigger-conditions-check"]'));
  type(toolInput(), "Bash");
  assert.equal(statusText(), "Not evaluated");
  assert.match(doc.querySelector('[data-testid="hook-trigger-conditions-check"]')!.textContent!, /Bash\(rm \*\)/);

  await closePanel(doc);
  const nonStringCandidates = hookButtons("PreToolUse:*:", "format.mjs");
  assert.ok(nonStringCandidates.length >= 2, "expected wildcard and non-string matcher hooks");
  await openItem(doc, nonStringCandidates[nonStringCandidates.length - 1]!);
  await openPart(doc, "when");
  await waitForDom(doc, "non-string matcher hook inspector open", () => doc.querySelector('[data-testid="hook-trigger-conditions-check"]'));
  type(toolInput(), "Write");
  assert.equal(statusText(), "Not evaluated");
  assert.match(doc.querySelector('[data-testid="hook-trigger-conditions-check"]')!.textContent!, /non-string matcher/);

  await closePanel(doc);
  await openByName("PreToolUse:run_command:");
  assert.equal(statusText(), "Not evaluated");
  assert.match(doc.querySelector('[data-testid="hook-trigger-dialect"]')!.textContent!, /Not evaluated/);

  assert.equal(calls.filter((c) => c.name.startsWith("packdeck.hook.")).length, runnerCallsBefore, "Check trigger never calls hook runner IPC");
  assert.equal(fs.existsSync(marker), false, "Check trigger never runs hook script");
  assert.equal(fs.readFileSync(settingsPath, "utf8"), settingsBefore, "settings.json unchanged");
  assert.equal(loadApprovals(packdeckHome).length, 0, "approvals.json untouched");
});
