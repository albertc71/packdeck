// Panel interaction tests covering offline harness SVG icons, Sidebar/Settings live detection
// & Grok dedupe setting, Skills | Hooks | Subagents switcher, Deduplicate banner, Hook Inspector
// (Overview, hash-bound Approve/Deny, interactive Test Run + Stop), Agent Inspector, and Ctrl+K.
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
import { panelWindow, tick, waitForDom, waitForResults } from "./panel-setup.ts";

function writeSkill(dir: string, name: string, description: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nInstructions for ${name}.\n`,
    "utf8",
  );
}

async function setupHub(t: import("node:test").TestContext, opts: { emptySkills?: boolean; slowHook?: boolean } = {}) {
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
process.stderr.write("guard stderr line\\n");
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
    `---\nname: code-reviewer\ndescription: Reviews code diffs.\nmodel: claude-sonnet-4-5\ntools:\n  - Read\n  - Grep\n---\n\nReview every diff for edge cases and missing tests.\n`,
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
          { matcher: "Bash", hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/pack-check.mjs"' }] },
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
    PACKDECK_CURSOR_HOME: path.join(dir, ".cursor-absent"),
    PACKDECK_CURSOR_SKILLS: path.join(dir, ".cursor-absent", "skills"),
    PACKDECK_CURSOR_SYSTEM_SKILLS: path.join(dir, ".cursor-absent", "skills-cursor"),
    PACKDECK_KIMI_CODE_HOME: path.join(dir, ".kimi-code-absent"),
    PACKDECK_KIMI_CODE_SKILLS: path.join(dir, ".kimi-code-absent", "skills"),
    PACKDECK_CONFIG_AGENTS_SKILLS: path.join(dir, ".config", "agents-absent", "skills"),
    TEST_SECRET_API_KEY: "secret-value-never-leak",
    PACKDECK_JOB_RESULT: "internal-job-var-always-blocked",
  };

  const homes = homesFromEnv(env, dir);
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
  for (let i = 0; !doc.querySelector("#app[aria-busy=false] #content button"); i++) {
    assert.ok(i < 500, "panel renders initial screen");
    await new Promise((r) => setTimeout(r, 2));
  }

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

test("Sidebar and Settings render offline SVG icons for Copilot, Kimi, OpenCode, live detection, plain-English switching explanations, .agents sharing, and Grok dedupe setting", async (t) => {
  const { doc, nav, selectOption, idle, requests } = await setupHub(t);

  // Sidebar footer shows inline SVG icons (not letter tiles), plain-English hover titles, and detected agents first without Native/Quarantine badge clutter
  for (const id of ["copilot", "kimi", "opencode", "pi", "grok", "claude"]) {
    const row = doc.querySelector(`[data-sidebar-agent="${id}"]`);
    assert.ok(row, `Sidebar lists detected harness ${id}`);
    assert.equal(row.querySelectorAll("svg").length, 1, `Sidebar renders offline inline SVG icon for ${id}`);
  }
  assert.doesNotMatch(doc.querySelector('[data-sidebar-agent="claude"]')!.textContent!, /Native|Quarantine/);
  assert.match(doc.querySelector('[data-sidebar-agent="claude"]')!.getAttribute("title") ?? "", /settings/i);
  assert.doesNotMatch(doc.querySelector('[data-sidebar-agent="copilot"]')!.textContent!, /Native|Quarantine/);
  assert.match(doc.querySelector('[data-sidebar-agent="copilot"]')!.getAttribute("title") ?? "", /moves skill folders/i);
  assert.match(doc.querySelector('[data-sidebar-agent="copilot"]')!.textContent!, /\.agents/);
  assert.match(doc.querySelector('[data-sidebar-agent="kimi"]')!.textContent!, /\.agents/);
  assert.match(doc.querySelector('[data-sidebar-agent="opencode"]')!.textContent!, /\.agents/);

  // Settings Agents panel shows Detected vs Not detected (the Grok Build desktop app absent), plain-English switching explanations, .agents shared, and hides Infinitary badges while crew plugin is off
  nav("settings");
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

test("Skills | Hooks | Agents top-level switcher shares Grid/List, Quick Profile Pills, tags, batch toolbar, Deduplicate banner, and Ctrl+K", async (t) => {
  const { doc, dom, packdeckHome, nav, type, idle } = await setupHub(t);

  nav("skills");
  // Duplicate/shadow banner appears for shadowed shared-review (grok vs .agents)
  const banner = doc.querySelector('[data-testid="dedupe-banner"]')!;
  assert.ok(banner, "dedupe warning banner is visible");
  assert.match(banner.textContent!, /shadowed item/);

  // Expand details and click Deduplicate
  doc.querySelector<HTMLButtonElement>('[data-focus-key="dedupe-details-toggle"]')!.click();
  await waitForDom(doc, "dedupe details open", () => doc.querySelector('[data-testid="dedupe-details"]'));
  const details = doc.querySelector('[data-testid="dedupe-details"]')!;
  assert.ok(details);
  assert.match(details.textContent!, /shared-review/);
  doc.querySelector<HTMLButtonElement>('[data-focus-key="dedupe-fix"]')!.click();
  await idle();
  assert.match(doc.querySelector("#messages")!.textContent!, /Deduplication/);

  // Switch to Hooks tab
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  assert.ok(doc.querySelectorAll(".hook-card").length >= 4, "Hooks tab renders hook cards");

  // Shared Compact List & Card Grid toggle works on Hooks
  doc.querySelector<HTMLButtonElement>('[data-focus-key="skills-layout:list"]')!.click();
  assert.equal(doc.querySelectorAll(".hook-card").length, 0);
  assert.ok(doc.querySelectorAll("tr[data-hook-id]").length >= 4);
  doc.querySelector<HTMLButtonElement>('[data-focus-key="skills-layout:grid"]')!.click();
  assert.ok(doc.querySelectorAll(".hook-card").length >= 4);

  // Select all hooks via Select shown after picking first -> verify batch Enable skips library & policy hooks
  doc.querySelector<HTMLButtonElement>('.hook-card [role="checkbox"]')!.click();
  await waitForDom(doc, "hooks batch toolbar", () => doc.querySelector(".batch-toolbar"));
  const batchBar = doc.querySelector(".batch-toolbar")!;
  assert.ok(batchBar);
  [...batchBar.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Select shown")!.click();
  await waitForDom(doc, "hooks batch warnings", () => /library hook skipped/i.test(doc.querySelector(".batch-toolbar")?.textContent ?? ""));
  assert.match(doc.querySelector(".batch-toolbar")!.textContent!, /library hook skipped/i);
  assert.match(doc.querySelector(".batch-toolbar")!.textContent!, /policy-enforced hook locked/i);

  // Batch tag hooks & add to Daily profile
  const batchTagInput = batchBar.querySelector<HTMLInputElement>('input[aria-label="Batch tag"]')!;
  type(batchTagInput, "security-hook");
  [...batchBar.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Add tag")!.click();
  await idle();
  assert.ok(Object.entries(loadTags(packdeckHome)).some(([k, v]) => k.startsWith("hook:") && v.includes("security-hook")));

  [...batchBar.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Add to profile")!.click();
  await idle();
  assert.ok(loadProfiles(packdeckHome)[0].members.some((m) => m.kind === "hook"));

  // Switch to Subagents tab -> tag + add to profile
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:agents"]')!.click();
  assert.ok(doc.querySelectorAll(".agent-card").length >= 4, "Agents tab renders agent cards");
  doc.querySelector<HTMLButtonElement>('.agent-card [role="checkbox"]')!.click();
  const agentBatch = doc.querySelector(".batch-toolbar")!;
  [...agentBatch.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Add to profile")!.click();
  await idle();
  assert.ok(loadProfiles(packdeckHome)[0].members.some((m) => m.kind === "agent"));

  // Profiles view renders added hook and subagent members cleanly
  nav("profiles");
  const profileDetail = doc.querySelector(".detail")!;
  assert.match(profileDetail.textContent!, /Hooks/);
  assert.match(profileDetail.textContent!, /Subagents/);

  // Ctrl+K Command Palette finds hooks, agents, and Deduplicate
  doc.defaultView!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
  await waitForDom(doc, "command palette opens", () => doc.querySelector(".command-palette"));
  const paletteInput = doc.querySelector<HTMLInputElement>('input[aria-label="Command palette search"]')!;
  type(paletteInput, "code-reviewer");
  await waitForResults(doc);
  assert.match(doc.querySelector('.command-palette [role="listbox"]')!.textContent!, /code-reviewer/);
  paletteInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await waitForDom(doc, "agent inspector opens from palette", () => doc.querySelector('[data-testid="agent-overview"]'));
  assert.match(doc.querySelector('[data-testid="agent-model"]')!.textContent!, /claude-sonnet-4-5/);
});

test("Empty skills catalog still allows switching to Hooks and Agents tabs", async (t) => {
  const { doc, nav } = await setupHub(t, { emptySkills: true });
  nav("skills");
  assert.match(doc.querySelector("#content")!.textContent!, /No skills found/);
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  assert.ok(doc.querySelectorAll(".hook-card").length >= 3, "Hooks render even when no skills exist");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:agents"]')!.click();
  assert.ok(doc.querySelectorAll(".agent-card").length >= 3, "Agents render even when no skills exist");
});

test("Hook Inspector supports hash-bound Approve/Deny and interactive Test Run without auto-run or approval mutation", async (t) => {
  const { doc, packdeckHome, nav, type, selectOption, calls, idle } = await setupHub(t);

  nav("skills");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();

  // 1. Library hook: Overview shows exact 64-char SHA-256; Approve records approvals.json; Deny revokes it.
  const reviewBtn = doc.querySelector<HTMLButtonElement>('[data-focus-key^="hook-review:"]')!;
  assert.ok(reviewBtn, "library hook shows Review & approve button");
  reviewBtn.click();
  await waitForDom(doc, "hook approval panel", () => doc.querySelector('[data-testid="hook-approval-hash"]'));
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

  doc.querySelector<HTMLButtonElement>('[data-focus-key="close-inspector"]')!.click();

  // 2. Installed command hook: interactive Test Run tab never auto-runs, scrubs secrets, runs deny payload, shows verdict/stdout/stderr/diff
  const testRunButtons = [...doc.querySelectorAll<HTMLButtonElement>('[data-focus-key^="hook-test-open:"]')];
  const claudeTestBtn = testRunButtons.find((btn) => btn.getAttribute("data-focus-key")!.includes("claude"))!;
  assert.ok(claudeTestBtn);
  claudeTestBtn.click();

  await waitForDom(doc, "preview hash loaded", () => doc.querySelector('[data-testid="hook-preview-hash"]'));
  assert.equal(calls.filter((c) => c.name === "packdeck.hook.test").length, 0, "opening Test Run never executes the hook");
  const mountPreviewCount = calls.filter((c) => c.name === "packdeck.hook.preview").length;
  await tick();
  assert.equal(calls.filter((c) => c.name === "packdeck.hook.preview").length, mountPreviewCount, "preview effect does not loop on mount");
  assert.equal(mountPreviewCount, 1, "opening Test Run fires exactly one preview call");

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
  assert.match(doc.querySelector('[data-testid="hook-scratch-diff"]')!.textContent!, /hook-audit\.txt/);
  assert.match(doc.querySelector('[data-testid="hook-scratch-diff"]')!.textContent!, /Scratch cleaned up/);
  assert.equal(loadApprovals(packdeckHome).length, 0, "Test Run never mutates approvals.json");
});

test("Hook Test Run Stop cancels a running hook cleanly via packdeck.hook.cancel", async (t) => {
  const { doc, nav, calls } = await setupHub(t, { slowHook: true });

  nav("skills");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  const claudeTestBtn = [...doc.querySelectorAll<HTMLButtonElement>('[data-focus-key^="hook-test-open:"]')]
    .find((btn) => btn.getAttribute("data-focus-key")!.includes("claude"))!;
  claudeTestBtn.click();

  await waitForDom(doc, "Run enabled", () => doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-test-run"]')?.disabled === false);
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-test-run"]')!.click();
  await waitForDom(doc, "Stop button appears", () => doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-test-stop"]'));
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-test-stop"]')!.click();

  await waitForDom(doc, "cancelled test finishes", () => doc.querySelector('[data-testid="hook-test-result"]'));
  assert.ok(calls.some((c) => c.name === "packdeck.hook.cancel"), "Stop dispatched packdeck.hook.cancel");
  assert.match(doc.querySelector('[data-testid="hook-verdict-badge"]')!.textContent!, /Cancelled/);
  await tick();
});

test("Agent Inspector shows frontmatter, model, tools, raw prompt and toggles Grok natively and Claude via quarantine", async (t) => {
  const { doc, grokHome, claudeHome, nav, idle } = await setupHub(t);

  nav("skills");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:agents"]')!.click();

  // Inspect Claude agent
  const claudeInspect = [...doc.querySelectorAll<HTMLButtonElement>('[data-focus-key^="agent-inspect:"]')]
    .find((b) => b.textContent?.trim() === "code-reviewer")!;
  claudeInspect.click();

  await waitForDom(doc, "agent raw prompt loaded", () =>
    doc.querySelector('[data-testid="agent-raw-prompt"]')?.textContent?.includes("Review every diff for edge cases"),
  );
  assert.match(doc.querySelector('[data-testid="agent-model"]')!.textContent!, /claude-sonnet-4-5/);
  assert.match(doc.querySelector('[data-testid="agent-tools"]')!.textContent!, /Read/);
  assert.match(doc.querySelector('[data-testid="agent-tools"]')!.textContent!, /Grep/);
  assert.match(doc.querySelector('[data-testid="agent-frontmatter"]')!.textContent!, /Reviews code diffs/);

  // Toggle Claude agent off (quarantine) and back on
  const sw = doc.querySelector<HTMLButtonElement>('.inspector-drawer [aria-label="Switch agent code-reviewer"]')!;
  sw.click();
  await idle();
  assert.equal(fs.existsSync(path.join(claudeHome, "agents", "code-reviewer.md")), false, "Claude agent quarantined");
  sw.click();
  await idle();
  assert.equal(fs.existsSync(path.join(claudeHome, "agents", "code-reviewer.md")), true, "Claude agent restored");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="close-inspector"]')!.click();

  // Toggle Grok agent natively in config.toml
  const grokToggle = doc.querySelector<HTMLButtonElement>('.agent-card [aria-label="Toggle agent security-auditor"]')!;
  grokToggle.click();
  await idle();
  assert.match(fs.readFileSync(path.join(grokHome, "config.toml"), "utf8"), /\[subagents\.toggle\]/);
});

test("Adding library hook to profile does not mark skills/whole pack as added, Ctrl+K pack navigation clears selection, and switching inspectors resets local state", async (t) => {
  const { doc, dom, nav, idle, type, calls } = await setupHub(t);

  // Select a library hook, add it to Daily profile, then jump to guard-pack via Ctrl+K
  nav("skills");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  const libHookCard = doc.querySelector<HTMLButtonElement>('[data-focus-key^="hook-review:"]')?.closest<HTMLElement>(".hook-card") ?? null;
  assert.ok(libHookCard, "library hook card exists");
  libHookCard.querySelector<HTMLButtonElement>('[data-focus-key^="hook-select:"]')!.click();
  await waitForDom(doc, "hooks batch toolbar shown", () => doc.querySelector(".batch-toolbar"));
  [...doc.querySelectorAll<HTMLButtonElement>(".batch-toolbar button")].find((b) => b.textContent?.trim() === "Add to profile")!.click();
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
  await waitForDom(doc, "pack detail view opens", () => doc.querySelector('[data-focus-key="pack-add:guard-pack"]'));
  const wholeBtn = doc.querySelector<HTMLButtonElement>('[data-focus-key="pack-add:guard-pack"]')!;
  assert.equal(wholeBtn.disabled, false, "Adding a single hook member must not disable Add whole pack");
  assert.match(wholeBtn.textContent!, /Add whole pack/);

  // Switching back to All skills must have no leaked hook selection
  doc.querySelector<HTMLButtonElement>('[data-focus-key="skills-mode:all"]')!.click();
  await tick();
  assert.ok(!doc.querySelector(".batch-toolbar"), "Hook selection was cleared on pack navigation");

  // Switching between two hooks via Ctrl+K resets local tagDraft because HookInspector is keyed by hookId
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  const inspectButtons = [...doc.querySelectorAll<HTMLButtonElement>('[data-focus-key^="hook-inspect:"]')];
  assert.ok(inspectButtons.length >= 2, "at least two hooks exist");
  inspectButtons[0]!.click();
  await waitForDom(doc, "first hook inspector open", () => doc.querySelector('[data-focus-key="inspector-tab:tags"]'));
  doc.querySelector<HTMLButtonElement>('[data-focus-key="inspector-tab:tags"]')!.click();
  await waitForDom(doc, "tag input shown", () => doc.querySelector<HTMLInputElement>('[aria-label="Add tag"]'));
  type(doc.querySelector<HTMLInputElement>('[aria-label="Add tag"]')!, "unsaved-draft");
  assert.equal(doc.querySelector<HTMLInputElement>('[aria-label="Add tag"]')!.value, "unsaved-draft");

  // Switch to another hook via Ctrl+K
  const secondHookName = inspectButtons[1]!.textContent!.trim();
  doc.defaultView!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
  await waitForDom(doc, "palette opens while inspector active", () => doc.querySelector(".command-palette"));
  type(doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!, secondHookName);
  await waitForResults(doc);
  const secondHookOption = () =>
    [...doc.querySelectorAll<HTMLElement>('.command-palette [role="option"]')].find((el) => el.textContent?.includes(secondHookName));
  await waitForDom(doc, "second hook option shown", secondHookOption);
  secondHookOption()!.querySelector<HTMLButtonElement>("button")!.click();
  await waitForDom(doc, "second hook inspector opened", () =>
    doc.querySelector('.inspector-drawer')?.textContent?.includes(secondHookName),
  );
  doc.querySelector<HTMLButtonElement>('[data-focus-key="inspector-tab:tags"]')!.click();
  await waitForDom(doc, "second hook inspector tag input reset", () => {
    const input = doc.querySelector<HTMLInputElement>('[aria-label="Add tag"]');
    return input && input.value === "";
  });
  assert.ok(calls.filter((c) => c.name === "packdeck.hooks.read").length >= 2);
});

test("Hook Inspector Check trigger previews Claude Code events and matchers without invoking the runner or mutating files", async (t) => {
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
  doc.querySelector<HTMLButtonElement>('button[aria-label="Refresh"], [data-focus-key="refresh"]')?.click();
  await idle();
  await waitForDom(doc, "Edit|Write hook card rendered", () =>
    [...doc.querySelectorAll<HTMLButtonElement>('[data-focus-key^="hook-inspect:"]')].find((b) => b.textContent?.includes("Edit|Write")),
  );

  const openByText = async (text: string) => {
    const btn = [...doc.querySelectorAll<HTMLButtonElement>('[data-focus-key^="hook-inspect:"]')].find((b) => b.textContent?.includes(text));
    assert.ok(btn, `expected hook button containing ${text}`);
    btn.click();
    await waitForDom(doc, `check trigger shown for ${text}`, () => doc.querySelector('[data-testid="hook-check-trigger"]'));
  };

  const runnerCallsBefore = calls.filter((c) => c.name.startsWith("packdeck.hook.")).length;

  await openByText("Edit|Write");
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

  doc.querySelector<HTMLButtonElement>('[data-focus-key="close-inspector"]')!.click();
  await openByText("PreToolUse:*:");
  assert.equal(toolInput().value, "", "Check trigger input resets on hook switch");
  type(toolInput(), "WebFetch");
  assert.equal(statusText(), "Match");

  doc.querySelector<HTMLButtonElement>('[data-focus-key="close-inspector"]')!.click();
  await openByText("mcp__memory__.*");
  type(toolInput(), "mcp__memory__get");
  assert.equal(statusText(), "Not evaluated");
  assert.match(resultText(), /regular expression/i);

  doc.querySelector<HTMLButtonElement>('[data-focus-key="close-inspector"]')!.click();
  const ifHookBtn = [...doc.querySelectorAll<HTMLButtonElement>('[data-focus-key^="hook-inspect:"]')].find((b) =>
    b.textContent?.includes("format.mjs") && b.textContent?.includes("PreToolUse:Bash:"),
  )!;
  assert.ok(ifHookBtn, "expected PreToolUse Bash hook with if condition");
  ifHookBtn.click();
  await waitForDom(doc, "if hook inspector open", () => doc.querySelector('[data-testid="hook-trigger-conditions-check"]'));
  type(toolInput(), "Bash");
  assert.equal(statusText(), "Not evaluated");
  assert.match(doc.querySelector('[data-testid="hook-trigger-conditions-check"]')!.textContent!, /Bash\(rm \*\)/);

  doc.querySelector<HTMLButtonElement>('[data-focus-key="close-inspector"]')!.click();
  const nonStringCandidates = [...doc.querySelectorAll<HTMLButtonElement>('[data-focus-key^="hook-inspect:"]')].filter((b) =>
    b.textContent?.includes("format.mjs") && b.textContent?.includes("PreToolUse:*:"),
  );
  assert.ok(nonStringCandidates.length >= 2, "expected wildcard and non-string matcher hooks");
  nonStringCandidates[nonStringCandidates.length - 1]!.click();
  await waitForDom(doc, "non-string matcher hook inspector open", () => doc.querySelector('[data-testid="hook-trigger-conditions-check"]'));
  type(toolInput(), "Write");
  assert.equal(statusText(), "Not evaluated");
  assert.match(doc.querySelector('[data-testid="hook-trigger-conditions-check"]')!.textContent!, /non-string matcher/);

  doc.querySelector<HTMLButtonElement>('[data-focus-key="close-inspector"]')!.click();
  await openByText("PreToolUse:run_command:");
  assert.equal(statusText(), "Not evaluated");
  assert.match(doc.querySelector('[data-testid="hook-trigger-dialect"]')!.textContent!, /Not evaluated/);

  assert.equal(calls.filter((c) => c.name.startsWith("packdeck.hook.")).length, runnerCallsBefore, "Check trigger never calls hook runner IPC");
  assert.equal(fs.existsSync(marker), false, "Check trigger never runs hook script");
  assert.equal(fs.readFileSync(settingsPath, "utf8"), settingsBefore, "settings.json unchanged");
  assert.equal(loadApprovals(packdeckHome).length, 0, "approvals.json untouched");
});
