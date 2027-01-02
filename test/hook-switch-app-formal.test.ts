// Intent: in the app, a hook's switch for one agent changes the hook for that agent only, or shows that it is switched
// for every agent that reads it before changing anything.
// Bounded check over the real engine and panel request handlers across 8 agent/symlink/case-folding layouts,
// single-item and mixed-batch switches, off and on, unconfirmed/stale/exact confirmation, and live TOCTOU reader changes.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { loadStashedHooks, restoreAllStashedHooks, saveStashedHooks, unstashInlineHook } from "../src/hooks.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { homesFromEnv } from "../src/paths.ts";
import { loadEntityQuarantine, loadSwitchReceipts, saveEntityQuarantine } from "../src/store.ts";
import type { HarnessId, HookRecord } from "../src/types.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const command = (name: string) => ({ type: "command", command: `echo ${name}` });
const json = (hooks: Record<string, unknown>) => `${JSON.stringify({ hooks }, null, 2)}\n`;
const bash = (...names: string[]) => json({ PreToolUse: [{ matcher: "Bash", hooks: names.map(command) }] });
const script = (name: string) => `#!/bin/sh\necho ${name}\n`;
const plugin = "export default function () {}\n";
const piPackage = (file: string) => `${JSON.stringify({ pi: { extensions: [file] } }, null, 2)}\n`;

// Representative switchable settings files and hook folders across agents, with a neighboring hook in .claude/settings.json
// to verify sibling entries stay intact during switches.
const FILES = {
  ".claude/settings.json": bash("guard", "log"),
  ".claude/settings.local.json": bash("local"),
  ".codex/hooks.json": bash("codex"),
  ".codex/hooks/check.sh": script("check"),
  ".grok/hooks/lint.json": bash("lint"),
  ".grok/hooks/tidy.sh": script("tidy"),
  ".gemini/config/hooks.json": `${JSON.stringify({ style: { PreToolUse: [{ matcher: "*", hooks: [command("style")] }] } }, null, 2)}\n`,
  ".copilot/hooks.json": bash("copilot"),
  ".copilot/hooks/scan.sh": script("scan"),
  ".kimi/config.toml": '[[hooks]]\nevent = "PreToolUse"\ncommand = "echo kimi"\n',
  ".kimi/hooks/fmt.sh": script("fmt"),
  ".config/opencode/opencode.json": bash("opencode"),
  ".config/opencode/plugins/notify.ts": plugin,
  ".pi/agent/extensions/status.ts": plugin,
  ".pi/agent/settings.json": '{\n  "extensions": []\n}\n',
  ".cursor/hooks.json": bash("desktop"),
  ".cursor/hooks/audit.sh": script("audit"),
};

// Where each agent looks for its own hooks, and its own list of the ones it leaves out.
const OPENS: Record<string, string[]> = {
  claude: [".claude/settings.json", ".claude/settings.local.json"],
  codex: [".codex/hooks.json", ".codex/hooks"],
  grok: [".grok/requirements.toml", ".grok/hooks", ".grok/disabled-hooks"],
  antigravity: [".gemini/config/hooks.json"],
  copilot: [".copilot/hooks.json", ".copilot/hooks"],
  kimi: [".kimi/config.toml", ".kimi/hooks"],
  opencode: [".config/opencode/opencode.json", ".config/opencode/plugins"],
  pi: [".pi/agent/extensions", ".pi/agent/settings.json"],
  cursor: [".cursor/hooks.json", ".cursor/hooks"],
};
const GROK_ALSO = [...OPENS.claude, ...OPENS.cursor];

interface Layout {
  files?: Record<string, string>;
  links?: Record<string, string>;
  grokReadsOnlyItsOwn?: true;
  later?: "Grok Build" | "its settings";
  ignoresCase?: true;
  // Expected live readers for every hook shared with another agent (or read by another agent), or a link refusal pattern.
  readers: Record<string, HarnessId[] | RegExp>;
  // Hooks that ask for confirmation (shared readers), then refuse on confirm due to a symlinked ancestor directory.
  confirmRefused?: Record<string, RegExp>;
  cases: { prompted: number; direct: number; linkRefused: number };
}

const GROK_TOO: Record<string, HarnessId[]> = {
  "claude guard": ["claude", "grok"],
  "claude log": ["claude", "grok"],
  "claude local": ["claude", "grok"],
  "cursor desktop": ["cursor", "grok"],
  "cursor audit.sh": ["cursor", "grok"],
};
const CODEX_FOLDER: Record<string, HarnessId[]> = {
  "codex codex": ["codex", "copilot"],
  "codex check.sh": ["codex", "copilot"],
};
const FOLDER_LINKS = { ".copilot": ".codex", ".pi/agent/extensions": ".config/opencode/plugins" };

const LAYOUTS: Record<string, Layout> = {
  "Grok Build reads other agents' settings": {
    files: { ".agents/hooks.json": bash("shared"), ".agents/hooks/every.sh": script("every") },
    readers: GROK_TOO,
    cases: { prompted: 20, direct: 24, linkRefused: 0 },
  },
  "Grok Build is set to read only its own": {
    files: { ".grok/config.toml": "[compat.claude]\nhooks = false\n\n[compat.cursor]\nhooks = false\n" },
    grokReadsOnlyItsOwn: true,
    readers: {},
    cases: { prompted: 0, direct: 34, linkRefused: 0 },
  },
  "an agent's folder is a link to another's": {
    links: FOLDER_LINKS,
    readers: {
      ...GROK_TOO,
      ...CODEX_FOLDER,
      "copilot codex": ["codex", "copilot"],
      "copilot check.sh": ["codex", "copilot"],
      "opencode notify.ts": ["pi", "opencode"],
    },
    confirmRefused: {
      "copilot check.sh": /is a link or not a plain directory/,
    },
    cases: { prompted: 28, direct: 13, linkRefused: 0 },
  },
  "one file is a link to another agent's": {
    files: { ".config/opencode/plugins/bundle/index.ts": plugin },
    links: {
      ".copilot/hooks.json": ".codex/hooks.json",
      ".copilot/hooks/borrowed.sh": ".codex/hooks/check.sh",
      ".grok/hooks/extra.sh": ".kimi/hooks/fmt.sh",
      ".codex/hooks/bundle.js": ".config/opencode/plugins/bundle/index.ts",
    },
    readers: {
      ...GROK_TOO,
      ...CODEX_FOLDER,
      "copilot codex": / is a link, and Packdeck writes no agent settings through a link/,
      "kimi fmt.sh": ["grok", "kimi"],
      "opencode bundle": ["codex", "opencode"],
    },
    cases: { prompted: 28, direct: 19, linkRefused: 1 },
  },
  "a link further in leads to another agent's hook": {
    files: {
      ".codex/hooks/gate.js": plugin,
      ".config/opencode/plugins/kit/index.ts": plugin,
      ".config/opencode/plugins/pack/index.ts": plugin,
      ".config/opencode/plugins/pack/package.json": piPackage("./main.ts"),
      "src/far/index.ts": plugin,
      ".pi/agent/extensions/named/package.json": piPackage("./lib/index.ts"),
      ".pi/agent/extensions/listed/main.ts": plugin,
    },
    links: {
      ".grok/requirements.toml": ".kimi/config.toml",
      ".pi/agent/extensions/bundle/index.ts": ".config/opencode/plugins/notify.ts",
      ".pi/agent/extensions/named/lib": ".config/opencode/plugins/kit",
      ".pi/agent/extensions/listed/package.json": ".config/opencode/plugins/pack/package.json",
      ".config/opencode/plugins/far": "src/far",
      ".pi/agent/extensions/far.ts": ".config/opencode/plugins/far/index.ts",
      ".config/opencode/plugins/alias/index.js": ".codex/hooks/gate.js",
    },
    readers: {
      ...GROK_TOO,
      "grok kimi": / is a link, and Packdeck writes no agent settings through a link/,
      "kimi kimi": ["grok", "kimi"],
      "opencode notify.ts": ["pi", "opencode"],
      "opencode kit": ["pi", "opencode"],
      "opencode pack": ["pi", "opencode"],
      "opencode far": ["pi", "opencode"],
      "codex gate.js": ["codex", "opencode"],
    },
    cases: { prompted: 31, direct: 25, linkRefused: 1 },
  },
  "a link spells a switched-off hook's name in other letters": {
    links: { ".copilot/hooks/borrowed.sh": ".codex/hooks/CHECK.sh" },
    later: "Grok Build",
    ignoresCase: true,
    readers: { ...GROK_TOO, "codex check.sh": ["codex", "copilot"] },
    cases: { prompted: 6, direct: 9, linkRefused: 0 },
  },
  "Grok Build and the links came once every hook was off": {
    links: FOLDER_LINKS,
    later: "Grok Build",
    readers: {
      ...GROK_TOO,
      ...CODEX_FOLDER,
      "copilot copilot": ["codex", "copilot"],
      "copilot scan.sh": ["codex", "copilot"],
      "opencode notify.ts": ["pi", "opencode"],
    },
    cases: { prompted: 10, direct: 4, linkRefused: 0 },
  },
  "Grok Build stopped reading other agents' settings once every hook was off": {
    files: { ".grok/config.toml": "[compat.claude]\nhooks = false\n\n[compat.cursor]\nhooks = false\n" },
    grokReadsOnlyItsOwn: true,
    later: "its settings",
    readers: {
      "claude guard": ["claude"],
      "claude log": ["claude"],
      "claude local": ["claude"],
      "cursor desktop": ["cursor"],
      "cursor audit.sh": ["cursor"],
    },
    cases: { prompted: 5, direct: 15, linkRefused: 0 },
  },
};

const nameOf = ({ id, command: line, sourceFile }: HookRecord) =>
  `${id.split(":")[0]} ${/^echo (\w+)$/.exec(line ?? "")?.[1] ?? path.basename(sourceFile)}`;

const sorted = (ids: readonly string[]) => [...new Set(ids)].sort();

function setup(
  t: TestContext,
  { files = {}, links = {}, grokReadsOnlyItsOwn, later, ignoresCase, beforeWrite, packdeckPath = ".packdeck" }: Omit<Layout, "cases"> & { beforeWrite?: (file: string, at: (rel: string) => string) => void; packdeckPath?: string },
) {
  if (ignoresCase && process.platform === "linux") {
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    t.after(() => { Object.defineProperty(process, "platform", real); });
    Object.defineProperty(process, "platform", { ...real, value: "darwin" });
  }
  const home = scratchFolder(t, "packdeck-app-hook-shared-");
  const packdeckHome = path.join(home, packdeckPath);
  const at = (file: string) => path.join(home, file);
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(at(file)), { recursive: true });
    fs.writeFileSync(at(file), text, "utf8");
  };
  const all = Object.entries({ ...FILES, ...files });
  const isGrok = ([file]: [string, string]) => file.startsWith(".grok/");
  const link = () => {
    for (const [from, to] of Object.entries(links)) {
      fs.rmSync(at(from), { recursive: true, force: true });
      fs.mkdirSync(path.dirname(at(from)), { recursive: true });
      fs.symlinkSync(at(to), at(from), path.extname(to) ? "file" : "junction");
    }
  };
  fs.mkdirSync(at(".grok"), { recursive: true });
  for (const [file, text] of all.filter((entry) => !later || !isGrok(entry))) write(file, text);
  if (later === "Grok Build") fs.rmSync(at(".grok"), { recursive: true, force: true });
  if (!later) link();
  const arrive = () => {
    for (const [file, text] of all.filter(isGrok)) write(file, text);
    link();
  };

  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PACKDECK_HOME: packdeckHome,
    PACKDECK_CLAUDE_HOME: at(".claude"),
    PACKDECK_CODEX_HOME: at(".codex"),
    PACKDECK_GEMINI_HOME: at(".gemini/config"),
    PACKDECK_GROK_HOME: at(".grok"),
    PACKDECK_GROK_SYSTEM_DIR: at("grok-system-absent"),
    PACKDECK_PI_HOME: at(".pi/agent"),
    PACKDECK_COPILOT_HOME: at(".copilot"),
    PACKDECK_KIMI_HOME: at(".kimi"),
    PACKDECK_KIMI_CODE_HOME: at(".kimi-code-absent"),
    PACKDECK_OPENCODE_HOME: at(".config/opencode"),
    PACKDECK_CURSOR_HOME: at(".cursor"),
    PACKDECK_AGENTS_HOME: at(".agents"),
    PACKDECK_CONFIG_AGENTS_SKILLS: at(".config/agents-absent/skills"),
  };
  const homes = homesFromEnv(env, home);
  const service = openEngine({
    home: packdeckHome,
    homes,
    allowRoots: [home],
    registerWithCli: false,
    crewEnv: env,
    ...(beforeWrite ? { beforeWrite: (file) => beforeWrite(file, at) } : {}),
  });
  const app = createPanelRequests(service);

  const look = (file: string): unknown => {
    const info = fs.statSync(file, { throwIfNoEntry: false });
    if (info?.isDirectory()) return Object.fromEntries(fs.readdirSync(file).sort().map((name) => [name, look(path.join(file, name))]));
    return info ? fs.readFileSync(file, "utf8").trim() || null : null;
  };
  const seen = () => Object.fromEntries(Object.entries(OPENS).map(([agent, own]) => {
    const places = [...own, ...(agent === "grok" && !grokReadsOnlyItsOwn ? GROK_ALSO : [])];
    return [agent, places.map((file) => look(at(file)))];
  }));
  const listHooks = () => app["packdeck.hooks.list"]();
  const receiptCount = () => loadSwitchReceipts(packdeckHome).receipts.length;

  return { home, homes, packdeckHome, at, service, app, listHooks, arrive, seen, receiptCount };
}

for (const [title, layout] of Object.entries(LAYOUTS)) {
  const linksFiles = Object.keys(layout.links ?? {}).some((link) => path.extname(link));
  test(`app single-agent hook switch changes only that agent or asks with every current reader: ${title}`, (t) => {
    if (linksFiles && !canLinkFiles(t, scratchFolder(t, "packdeck-link-probe-"))) return;
    const { app, listHooks, arrive, seen, receiptCount } = setup(t, layout);
    let prompted = 0;
    let direct = 0;
    let linkRefused = 0;

    if (layout.later) {
      for (const hook of listHooks()) {
        if (!fs.lstatSync(hook.sourceFile).isSymbolicLink()) {
          app["packdeck.hooks.toggle"]({ id: hook.id, enabled: false });
        }
      }
      arrive();
    }

    for (const enabled of layout.later ? [true] : [false, true]) {
      const listed = listHooks().filter((hook) => (hook.states[0].status === "on") === !enabled);
      const readersOf = (hook: HookRecord) => layout.readers[nameOf(hook)];
      const aloneFor = (agent: HarnessId) => listed.find((hook) => !readersOf(hook) && hook.states[0].harness === agent)?.id;
      const start = seen();

      for (const hook of listed) {
        const agents = hook.states.map(({ harness }) => harness);
        const expectedReaders = readersOf(hook);
        if (!expectedReaders) assert.equal(agents.length, 1, nameOf(hook));

        for (const agent of agents.toReversed()) {
          const context = `${nameOf(hook)} enabled=${enabled} harness=${agent}`;
          const first = aloneFor(agent);
          const beforeReceipts = receiptCount();

          if (expectedReaders instanceof RegExp) {
            assert.throws(
              () => app["packdeck.hooks.toggle"]({ id: hook.id, enabled, harness: agent, singleAgent: true }),
              expectedReaders,
              context,
            );
            assert.deepEqual(seen(), start, context);
            linkRefused += 1;
            continue;
          }

          const needsAsk = Array.isArray(expectedReaders) && expectedReaders.some((reader) => reader !== agent);

          if (needsAsk) {
            const unconfirmed = app["packdeck.hooks.toggle"]({ id: hook.id, enabled, harness: agent, singleAgent: true });
            assert.equal(unconfirmed.changed, false, context);
            assert.deepEqual(unconfirmed.effects, [], context);
            assert.ok(unconfirmed.needsConfirmation, context);
            assert.equal(unconfirmed.needsConfirmation.id, hook.id, context);
            assert.equal(unconfirmed.needsConfirmation.name, hook.name, context);
            assert.equal(unconfirmed.needsConfirmation.sourceFile, hook.sourceFile, context);
            assert.equal(unconfirmed.needsConfirmation.requestedHarness, agent, context);
            assert.deepEqual(sorted(unconfirmed.needsConfirmation.readers), sorted(expectedReaders), context);
            assert.deepEqual(seen(), start, `${context} unconfirmed disk unchanged`);
            assert.equal(receiptCount(), beforeReceipts, `${context} unconfirmed receipt unchanged`);

            const stale = app["packdeck.hooks.toggle"]({
              id: hook.id,
              enabled,
              harness: agent,
              singleAgent: true,
              confirmedReaders: expectedReaders.slice(0, expectedReaders.length - 1),
            });
            assert.equal(stale.changed, false, `${context} stale`);
            assert.ok(stale.needsConfirmation, `${context} stale re-asks`);
            assert.deepEqual(sorted(stale.needsConfirmation.readers), sorted(expectedReaders), `${context} stale readers`);
            assert.deepEqual(seen(), start, `${context} stale disk unchanged`);
            assert.equal(receiptCount(), beforeReceipts, `${context} stale receipt unchanged`);

            if (first && first !== hook.id) {
              const batchUnconfirmed = app["packdeck.hooks.toggleMany"]({
                items: [
                  { id: first, enabled, harness: agent },
                  { id: hook.id, enabled, harness: agent },
                ],
                singleAgent: true,
              });
              assert.equal(batchUnconfirmed.changed, false, `${context} batch unconfirmed`);
              assert.deepEqual(batchUnconfirmed.effects, [], `${context} batch unconfirmed effects`);
              assert.equal(batchUnconfirmed.needsConfirmation?.length, 1, `${context} batch unconfirmed count`);
              assert.equal(batchUnconfirmed.needsConfirmation?.[0]?.id, hook.id, `${context} batch unconfirmed id`);
              assert.deepEqual(sorted(batchUnconfirmed.needsConfirmation?.[0]?.readers ?? []), sorted(expectedReaders), `${context} batch readers`);
              assert.deepEqual(seen(), start, `${context} batch unconfirmed left earlier single-agent hook untouched`);
              assert.equal(receiptCount(), beforeReceipts, `${context} batch unconfirmed receipt unchanged`);
            }

            if (!layout.later) {
              const refusedAfterConfirm = layout.confirmRefused?.[nameOf(hook)];
              if (refusedAfterConfirm) {
                assert.throws(
                  () => app["packdeck.hooks.toggle"]({
                    id: hook.id,
                    enabled,
                    harness: agent,
                    singleAgent: true,
                    confirmedReaders: unconfirmed.needsConfirmation!.readers,
                  }),
                  refusedAfterConfirm,
                  `${context} confirmed link ancestor refusal`,
                );
                assert.deepEqual(seen(), start, `${context} confirmed refusal disk unchanged`);
              } else {
                const confirmed = app["packdeck.hooks.toggle"]({
                  id: hook.id,
                  enabled,
                  harness: agent,
                  singleAgent: true,
                  confirmedReaders: unconfirmed.needsConfirmation.readers,
                });
                assert.equal(confirmed.changed, true, `${context} confirmed`);
                assert.equal(confirmed.needsConfirmation, undefined, `${context} confirmed no re-prompt`);
                const afterConfirm = seen();
                for (const other of Object.keys(OPENS)) {
                  if (!expectedReaders.includes(other)) {
                    assert.deepEqual(afterConfirm[other], start[other], `${context} non-reader ${other} untouched`);
                  }
                }
                const backPrompt = app["packdeck.hooks.toggle"]({ id: hook.id, enabled: !enabled, harness: agent, singleAgent: true });
                assert.ok(backPrompt.needsConfirmation, `${context} back prompt`);
                const backDone = app["packdeck.hooks.toggle"]({
                  id: hook.id,
                  enabled: !enabled,
                  harness: agent,
                  singleAgent: true,
                  confirmedReaders: backPrompt.needsConfirmation.readers,
                });
                assert.equal(backDone.changed, true, `${context} back confirmed`);
                assert.deepEqual(seen(), start, `${context} restored`);
              }
            }
            prompted += 1;
          } else {
            const res = app["packdeck.hooks.toggle"]({ id: hook.id, enabled, harness: agent, singleAgent: true });
            assert.equal(res.changed, true, context);
            assert.equal(res.needsConfirmation, undefined, context);
            const after = seen();
            assert.notDeepEqual(after[agent], start[agent], `${context} target agent changed`);
            for (const other of Object.keys(OPENS)) {
              if (other !== agent) assert.deepEqual(after[other], start[other], `${context} other agent ${other} untouched`);
            }
            const back = app["packdeck.hooks.toggle"]({ id: hook.id, enabled: !enabled, harness: agent, singleAgent: true });
            assert.equal(back.changed, true, `${context} restore`);
            assert.equal(back.needsConfirmation, undefined, `${context} restore direct`);
            assert.deepEqual(seen(), start, `${context} restored`);
            direct += 1;
          }
        }
      }

      if (!enabled) {
        while (true) {
          const on = listHooks().find((hook) => hook.states[0].status === "on" && !fs.lstatSync(hook.sourceFile).isSymbolicLink());
          if (!on) break;
          const res = app["packdeck.hooks.toggle"]({ id: on.id, enabled: false, harness: on.states[0].harness });
          assert.equal(res.needsConfirmation, undefined, `main switch ${nameOf(on)} asks no single-agent confirmation`);
        }
      }
    }

    assert.deepEqual({ prompted, direct, linkRefused }, layout.cases, title);
  });
}

test("TOCTOU: a new symlink reader added before confirmation blocks the switch and returns the updated reader set", (t) => {
  if (!canLinkFiles(t, scratchFolder(t, "packdeck-toctou-probe-"))) return;
  const { at, app, listHooks, seen, receiptCount } = setup(t, { readers: {} });
  const guard = listHooks().find((h) => h.command === "echo guard")!;
  assert.ok(guard);
  const start = seen();
  const startReceipts = receiptCount();

  const first = app["packdeck.hooks.toggle"]({ id: guard.id, enabled: false, harness: "grok", singleAgent: true });
  assert.deepEqual(sorted(first.needsConfirmation?.readers ?? []), ["claude", "grok"]);
  assert.deepEqual(seen(), start);

  fs.rmSync(at(".copilot/hooks.json"), { force: true });
  fs.symlinkSync(at(".claude/settings.json"), at(".copilot/hooks.json"), "file");
  const afterLink = seen();

  const stale = app["packdeck.hooks.toggle"]({
    id: guard.id,
    enabled: false,
    harness: "grok",
    singleAgent: true,
    confirmedReaders: first.needsConfirmation!.readers,
  });
  assert.equal(stale.changed, false);
  assert.ok(stale.needsConfirmation);
  assert.deepEqual(sorted(stale.needsConfirmation.readers), ["claude", "copilot", "grok"]);
  assert.deepEqual(seen(), afterLink);
  assert.equal(receiptCount(), startReceipts);

  const confirmed = app["packdeck.hooks.toggle"]({
    id: guard.id,
    enabled: false,
    harness: "grok",
    singleAgent: true,
    confirmedReaders: stale.needsConfirmation.readers,
  });
  assert.equal(confirmed.changed, true);
  assert.equal(confirmed.needsConfirmation, undefined);
  assert.equal(fs.readFileSync(at(".claude/settings.json"), "utf8").includes("echo guard"), false);
});

// The hook-summary privacy rule on main also applies to the records returned with a batch confirmation.
const auditEnv = { API_TOKEN: "claude-hook-token-fixture", HOOK_MODE: "audit-only" };
const maskedAuditEnv = { API_TOKEN: "[redacted: hook-config env]", HOOK_MODE: auditEnv.HOOK_MODE };
const settingsWithAuditEnv = json({ PreToolUse: [{ matcher: "Bash", hooks: [
  { ...command("guard"), env: auditEnv }, command("log"),
] }] });

test("packdeck.hooks.toggleMany returns all affected shared hooks on unconfirmed and partial batch confirmation without mutating", (t) => {
  const { app, listHooks, seen, receiptCount } = setup(t, {
    files: { ".claude/settings.json": settingsWithAuditEnv },
    readers: {},
  });
  const guard = listHooks().find((h) => h.command === "echo guard")!;
  const log = listHooks().find((h) => h.command === "echo log")!;
  const start = seen();
  const startReceipts = receiptCount();

  const bothUnconfirmed = app["packdeck.hooks.toggleMany"]({
    items: [
      { id: guard.id, enabled: false, harness: "grok" },
      { id: log.id, enabled: false, harness: "grok" },
    ],
    singleAgent: true,
  });
  assert.equal(bothUnconfirmed.changed, false);
  assert.deepEqual(bothUnconfirmed.needsConfirmation?.map((item) => item.id).sort(), [guard.id, log.id].sort());
  assert.deepEqual(bothUnconfirmed.hooks.find(({ id }) => id === guard.id)?.env, maskedAuditEnv);
  assert.deepEqual(seen(), start);
  assert.equal(receiptCount(), startReceipts);

  const partial = app["packdeck.hooks.toggleMany"]({
    items: [
      { id: guard.id, enabled: false, harness: "grok", confirmedReaders: ["claude", "grok"] },
      { id: log.id, enabled: false, harness: "grok", confirmedReaders: ["claude"] },
    ],
    singleAgent: true,
  });
  assert.equal(partial.changed, false);
  assert.deepEqual(partial.needsConfirmation?.map((item) => item.id).sort(), [guard.id, log.id].sort());
  assert.deepEqual(seen(), start);
  assert.equal(receiptCount(), startReceipts);
});

test("batch execution re-checks readers per item, preserves relative link on checked undo, avoids fallback loop, and never moves unconfirmed b.ts", (t) => {
  if (!canLinkFiles(t, scratchFolder(t, "packdeck-fallback-probe-"))) return;
  const { at, packdeckHome, app, listHooks, seen, receiptCount } = setup(t, {
    files: {
      ".claude/settings.json": settingsWithAuditEnv,
      ".config/opencode/shared/a.ts": "export default function a() {}\n",
      ".config/opencode/plugins/b.ts": "export default function b() {}\n",
    },
    links: {
      ".copilot/hooks/extra.js": ".config/opencode/plugins/b.ts",
    },
    readers: {},
  });
  // Make a.ts itself a relative symlink so undo must preserve its exact relative spelling rather than rewriting it
  // to an absolute path, and wire Pi's index.ts/index.js fallback to a.ts and b.ts.
  fs.symlinkSync("../shared/a.ts", at(".config/opencode/plugins/a.ts"), "file");
  fs.mkdirSync(at(".pi/agent/extensions/bundle"), { recursive: true });
  fs.symlinkSync(at(".config/opencode/plugins/a.ts"), at(".pi/agent/extensions/bundle/index.ts"), "file");
  fs.symlinkSync(at(".config/opencode/plugins/b.ts"), at(".pi/agent/extensions/bundle/index.js"), "file");

  const aHook = listHooks().find((h) => h.sourceFile === at(".config/opencode/plugins/a.ts"))!;
  const bHook = listHooks().find((h) => h.sourceFile === at(".config/opencode/plugins/b.ts"))!;
  assert.ok(aHook && bHook);
  const start = seen();
  const startReceipts = receiptCount();

  const first = app["packdeck.hooks.toggleMany"]({
    items: [
      { id: aHook.id, enabled: false, harness: "opencode" },
      { id: bHook.id, enabled: false, harness: "opencode" },
    ],
    singleAgent: true,
  });
  assert.equal(first.changed, false);
  assert.equal(first.needsConfirmation?.length, 2);
  assert.deepEqual(sorted(first.needsConfirmation.find((item) => item.id === aHook.id)?.readers ?? []), ["opencode", "pi"]);
  assert.deepEqual(sorted(first.needsConfirmation.find((item) => item.id === bHook.id)?.readers ?? []), ["copilot", "opencode"]);
  assert.deepEqual(seen(), start);
  assert.equal(receiptCount(), startReceipts);

  // Place a sentinel at b.ts's quarantine destination so any premature move of b.ts during midBatch fails immediately.
  const bQuarantineSentinel = path.join(packdeckHome, "disabled", "hooks", bHook.rootId, bHook.relativePath);
  fs.mkdirSync(path.dirname(bQuarantineSentinel), { recursive: true });
  fs.writeFileSync(bQuarantineSentinel, "sentinel", "utf8");

  const midBatch = app["packdeck.hooks.toggleMany"]({
    items: [
      { id: aHook.id, enabled: false, harness: "opencode", confirmedReaders: ["opencode", "pi"] },
      { id: bHook.id, enabled: false, harness: "opencode", confirmedReaders: ["copilot", "opencode"] },
    ],
    singleAgent: true,
  });
  assert.equal(midBatch.changed, false);
  assert.deepEqual(midBatch.effects, []);
  assert.deepEqual(midBatch.needsConfirmation?.map((item) => item.id).sort(), [aHook.id, bHook.id].sort());
  assert.deepEqual(midBatch.hooks.find(({ command }) => command === "echo guard")?.env, maskedAuditEnv);
  const aPrompt = midBatch.needsConfirmation?.find((item) => item.id === aHook.id);
  const bPrompt = midBatch.needsConfirmation?.find((item) => item.id === bHook.id);
  assert.deepEqual(sorted(aPrompt?.readers ?? []), ["opencode", "pi"]);
  assert.equal(aPrompt?.initialReaders, undefined);
  assert.deepEqual(sorted(bPrompt?.readers ?? []), ["copilot", "opencode", "pi"]);
  assert.deepEqual(sorted(bPrompt?.initialReaders ?? []), ["copilot", "opencode"]);
  assert.equal(fs.readlinkSync(at(".config/opencode/plugins/a.ts")), "../shared/a.ts", "relative link spelling preserved on undo");
  assert.equal(fs.readFileSync(bQuarantineSentinel, "utf8"), "sentinel", "b.ts quarantine destination was never touched");
  assert.deepEqual(seen(), start);
  assert.equal(receiptCount(), startReceipts);

  fs.rmSync(bQuarantineSentinel, { force: true });
  const confirmed = app["packdeck.hooks.toggleMany"]({
    items: [
      { id: aHook.id, enabled: false, harness: "opencode", confirmedReaders: ["opencode", "pi"] },
      { id: bHook.id, enabled: false, harness: "opencode", confirmedReaders: ["copilot", "opencode", "pi"], confirmedInitialReaders: bPrompt?.initialReaders },
    ],
    singleAgent: true,
  });
  assert.equal(confirmed.changed, true);
  assert.equal(confirmed.needsConfirmation, undefined);
  assert.equal(fs.lstatSync(at(".config/opencode/plugins/a.ts"), { throwIfNoEntry: false }), undefined);
  assert.equal(fs.existsSync(at(".config/opencode/plugins/b.ts")), false);

  // Re-enabling [a.ts, b.ts] reverses the shadowing: while both are absent Pi scans both links, so b.ts starts with
  // [copilot, opencode, pi], then loses Pi once a.ts is restored and must re-prompt with observed [copilot, opencode]
  // rather than unioning Pi back in forever.
  const enableFirst = app["packdeck.hooks.toggleMany"]({
    items: [
      { id: aHook.id, enabled: true, harness: "opencode" },
      { id: bHook.id, enabled: true, harness: "opencode" },
    ],
    singleAgent: true,
  });
  assert.equal(enableFirst.changed, false);
  assert.deepEqual(sorted(enableFirst.needsConfirmation?.find((item) => item.id === aHook.id)?.readers ?? []), ["opencode", "pi"]);
  assert.deepEqual(sorted(enableFirst.needsConfirmation?.find((item) => item.id === bHook.id)?.readers ?? []), ["copilot", "opencode", "pi"]);

  const enableMid = app["packdeck.hooks.toggleMany"]({
    items: [
      { id: aHook.id, enabled: true, harness: "opencode", confirmedReaders: ["opencode", "pi"] },
      { id: bHook.id, enabled: true, harness: "opencode", confirmedReaders: ["copilot", "opencode", "pi"] },
    ],
    singleAgent: true,
  });
  assert.equal(enableMid.changed, false);
  const bEnablePrompt = enableMid.needsConfirmation?.find((item) => item.id === bHook.id);
  assert.deepEqual(sorted(bEnablePrompt?.readers ?? []), ["copilot", "opencode"]);
  assert.deepEqual(sorted(bEnablePrompt?.initialReaders ?? []), ["copilot", "opencode", "pi"]);
  assert.equal(fs.lstatSync(at(".config/opencode/plugins/a.ts"), { throwIfNoEntry: false }), undefined);
  assert.equal(fs.existsSync(at(".config/opencode/plugins/b.ts")), false);

  const enableDone = app["packdeck.hooks.toggleMany"]({
    items: [
      { id: aHook.id, enabled: true, harness: "opencode", confirmedReaders: ["opencode", "pi"] },
      { id: bHook.id, enabled: true, harness: "opencode", confirmedReaders: ["copilot", "opencode"], confirmedInitialReaders: bEnablePrompt?.initialReaders },
    ],
    singleAgent: true,
  });
  assert.equal(enableDone.changed, true);
  assert.equal(enableDone.needsConfirmation, undefined);
  assert.equal(fs.existsSync(at(".config/opencode/plugins/a.ts")), true);
  assert.equal(fs.existsSync(at(".config/opencode/plugins/b.ts")), true);
});

for (const layout of ["plain home", "linked home", "linked parent"]) {
  test(`standalone hook quarantine uses the real library but refuses links below it: ${layout}`, (t) => {
    const { at, app, listHooks, packdeckHome } = setup(t, {
      readers: {},
      ...(layout === "linked parent" ? { packdeckPath: "parent/.packdeck" } : {}),
    });
    if (layout !== "plain home") {
      const linked = layout === "linked home" ? packdeckHome : path.dirname(packdeckHome);
      const physical = at("library-location");
      fs.renameSync(linked, physical);
      fs.symlinkSync(physical, linked, "junction");
    }

    const library = fs.realpathSync.native(packdeckHome);
    const file = at(".grok/hooks/tidy.sh");
    const bytes = fs.readFileSync(file);
    const { id } = listHooks().find((hook) => hook.sourceFile === file)!;
    const toggle = (enabled: boolean) => app["packdeck.hooks.toggle"]({ id, enabled });
    const disabled = path.join(library, "disabled");
    const bucket = path.join(disabled, "hooks");
    const decoy = at("decoy");
    fs.mkdirSync(disabled, { recursive: true });
    fs.mkdirSync(decoy);
    fs.writeFileSync(path.join(decoy, "sentinel"), "untouched");
    fs.symlinkSync(decoy, bucket, "junction");
    assert.throws(() => toggle(false), /not reached through a plain directory/);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.deepEqual(loadEntityQuarantine(library), []);
    assert.deepEqual(fs.readdirSync(decoy), ["sentinel"]);
    fs.unlinkSync(bucket);

    assert.equal(toggle(false).changed, true);
    assert.equal(fs.existsSync(file), false);
    assert.equal(listHooks().find((hook) => hook.id === id)?.quarantined, true);
    const [held] = loadEntityQuarantine(library);
    assert.equal(held.originalPath, file);
    const copy = held.quarantinePath;
    assert.ok(copy.startsWith(bucket + path.sep));
    assert.deepEqual(fs.readFileSync(copy), bytes);

    fs.renameSync(bucket, `${bucket}-held`);
    fs.symlinkSync(`${bucket}-held`, bucket, "junction");
    assert.throws(() => toggle(true), /not reached through a plain directory/);
    assert.equal(fs.existsSync(file), false);
    fs.unlinkSync(bucket);
    fs.renameSync(`${bucket}-held`, bucket);

    if (layout === "linked home") {
      const outside = path.join(decoy, "tidy.sh");
      fs.writeFileSync(outside, bytes);
      saveEntityQuarantine(library, [{ ...held, quarantinePath: outside }]);
      assert.throws(() => toggle(true), /does not belong to this Packdeck library/);
      assert.deepEqual(fs.readFileSync(outside), bytes);
      assert.equal(fs.existsSync(file), false);
      saveEntityQuarantine(library, [held]);
    } else if (layout === "linked parent") {
      saveEntityQuarantine(library, [{ ...held, quarantinePath: path.join(packdeckHome, path.relative(library, copy)) }]);
    }
    assert.equal(toggle(true).changed, true);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.equal(fs.existsSync(copy), false);
    assert.deepEqual(loadEntityQuarantine(library), []);
  });
}

test("standalone hook quarantine records the move in the locked library after its link moves", (t) => {
  const { at, app, listHooks, packdeckHome } = setup(t, { readers: {} });
  const library = at("library");
  const decoy = at("decoy");
  fs.renameSync(packdeckHome, library);
  fs.symlinkSync(library, packdeckHome, "junction");
  fs.mkdirSync(decoy);
  fs.writeFileSync(path.join(decoy, "sentinel"), "untouched");
  const file = at(".grok/hooks/tidy.sh");
  const bytes = fs.readFileSync(file);
  const { id } = listHooks().find((hook) => hook.sourceFile === file)!;
  const rename = fs.renameSync;
  const mocked = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (from !== file) return;
    fs.unlinkSync(packdeckHome);
    fs.symlinkSync(decoy, packdeckHome, "junction");
  });

  assert.equal(app["packdeck.hooks.toggle"]({ id, enabled: false }).changed, true);
  mocked.mock.restore();
  assert.equal(fs.realpathSync.native(packdeckHome), decoy);
  assert.deepEqual(fs.readdirSync(decoy), ["sentinel"]);
  const [held] = loadEntityQuarantine(library);
  assert.equal(held.id, id);
  assert.deepEqual(fs.readFileSync(held.quarantinePath), bytes);
  assert.equal(fs.existsSync(file), false);
});

test("a batch undo stops at the original library when the Packdeck home link moves", (t) => {
  const settings = ".config/opencode/opencode.json";
  const grokSettings = ".grok/config.toml";
  const { at, app, listHooks, packdeckHome } = setup(t, {
    files: { [settings]: bash("one", "two"), [grokSettings]: "[compat.claude]\nhooks = false\n" },
    readers: {},
  });
  const [library, copied] = [at("library-one"), at("library-two")];
  fs.mkdirSync(library);
  fs.rmSync(packdeckHome, { recursive: true, force: true });
  fs.symlinkSync(library, packdeckHome, "junction");
  const hooks = listHooks();
  const items = ([["two", "opencode"], ["one", "opencode"], ["guard", "claude"]] as const)
    .map(([name, harness]) => ({ id: hooks.find((hook) => hook.command === `echo ${name}`)!.id, enabled: false, harness }));

  const saved = (home: string) => fs.readFileSync(path.join(home, "disabled-hooks.json"), "utf8");
  const rename = fs.renameSync;
  let writes = 0;
  let atMove = "";
  const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (path.basename(String(to)) !== "disabled-hooks.json") return;
    writes += 1;
    // Once both OpenCode hooks are off, Grok Build starts reading Claude Code's, so the batch undoes them.
    if (writes === 2) fs.rmSync(at(grokSettings));
    if (writes !== 3) return;
    fs.cpSync(library, copied, { recursive: true });
    atMove = saved(copied);
    fs.unlinkSync(packdeckHome);
    fs.symlinkSync(copied, packdeckHome, "junction");
  });
  assert.throws(
    () => app["packdeck.hooks.toggleMany"]({ items, singleAgent: true }),
    /could not safely undo earlier switch.*moved while Packdeck was writing it/,
  );
  mock.mock.restore();
  assert.deepEqual(JSON.parse(atMove).map((entry: { entryJson: { command: string } }) => entry.entryJson.command), ["echo two"]);
  assert.equal(saved(copied), atMove);
  assert.equal(saved(library), atMove);
  const text = fs.readFileSync(at(settings), "utf8");
  assert.match(text, /echo one/);
  assert.doesNotMatch(text, /echo two/);
});

for (const enabled of [false, true]) {
  test(`rollback ownership: two OpenCode settings switches before a Pi fallback (enable=${enabled})`, (t) => {
    if (!canLinkFiles(t, scratchFolder(t, "packdeck-undo-probe-"))) return;
    const settings = ".config/opencode/opencode.json";
    const { at, app, listHooks, seen, receiptCount, packdeckHome } = setup(t, {
      files: {
        [settings]: bash("one", "two"),
        ".config/opencode/plugins/a.ts": plugin,
        ".config/opencode/plugins/b.ts": plugin,
      },
      links: {
        ".pi/agent/extensions/bundle/index.ts": ".config/opencode/plugins/a.ts",
        ".pi/agent/extensions/bundle/index.js": ".config/opencode/plugins/b.ts",
        ".copilot/hooks/extra.js": ".config/opencode/plugins/b.ts",
      },
      readers: {},
    });
    const hooks = listHooks();
    const inline = ["two", "one"].map((name) => hooks.find((h) => h.command === `echo ${name}`)!.id);
    const pair = ["a", "b"].map((name) => hooks.find((h) => h.sourceFile === at(`.config/opencode/plugins/${name}.ts`))!.id);
    const toggle = app["packdeck.hooks.toggleMany"];
    if (enabled) {
      assert.equal(toggle({ items: [...inline, ...pair].map((id) => ({ id, enabled: false })) }).changed, true);
      inline.reverse();
    }
    const items = [...inline, ...pair].map((id) => ({ id, harness: "opencode" as const, enabled }));
    const stash = path.join(packdeckHome, "disabled-hooks.json");
    const saved = () => fs.existsSync(stash) ? fs.readFileSync(stash, "utf8") : null;
    const snapshot = () => ({ settings: fs.readFileSync(at(settings), "utf8"), stash: saved(), files: seen(), receipts: receiptCount() });
    const before = snapshot();
    const first = toggle({ items, singleAgent: true });
    assert.deepEqual(first.needsConfirmation?.map(({ id }) => id), pair);
    const retry = toggle({
      items: items.map((item) => ({ ...item, confirmedReaders: first.needsConfirmation?.find(({ id }) => id === item.id)?.readers })),
      singleAgent: true,
    });
    assert.equal(retry.changed, false);
    const b = retry.needsConfirmation?.find(({ id }) => id === pair[1]);
    assert.deepEqual(sorted(b?.readers ?? []), enabled ? ["copilot", "opencode"] : ["copilot", "opencode", "pi"]);
    assert.deepEqual(snapshot(), before);
  });

  for (const caller of ["app", "named"]) {
    test(`rollback ownership: ${caller} preserves a conflicting saved record (enable=${enabled})`, (t) => {
      if (caller === "app" && !canLinkFiles(t, scratchFolder(t, "packdeck-undo-probe-"))) return;
      let inject = false;
      let published = "";
      const { at, app, service, listHooks, packdeckHome } = setup(t, {
        files: { ".grok/config.toml": '[[hooks.pre_tool_use]]\nmatcher = "Bash"\ncommand = "echo later"\n' },
        readers: {},
        beforeWrite(file, pathAt) {
          if (!inject || file !== pathAt(".grok/config.toml")) return;
          inject = false;
          published = fs.readFileSync(pathAt(".claude/settings.json"), "utf8");
          const current = loadStashedHooks(packdeckHome);
          const own = current.find(({ id }) => id === guard.id);
          assert.equal(Boolean(own), !enabled);
          conflict = { ...(own ?? original!), matcher: "a different matcher" };
          saveStashedHooks(packdeckHome, [...current.filter(({ id }) => id !== guard.id), conflict]);
          if (caller === "app") fs.symlinkSync(pathAt(".grok/hooks/tidy.sh"), pathAt(".copilot/hooks/borrowed.sh"), "file");
          else throw new Error("stop the named switch");
        },
      });
      const hooks = listHooks();
      const guard = hooks.find((h) => h.command === "echo guard")!;
      const later = hooks.find((h) => h.command === "echo later")!;
      const tidy = hooks.find((h) => h.sourceFile === at(".grok/hooks/tidy.sh"))!;
      const targets = [guard, later, tidy].map(({ id }) => ({ id, harness: "grok" as const, enabled }));
      if (enabled) app["packdeck.hooks.toggleMany"]({ items: targets.map((item) => ({ ...item, enabled: false })) });
      const original = loadStashedHooks(packdeckHome).find(({ id }) => id === guard.id);
      let conflict: typeof original;
      inject = true;
      let failure: unknown;
      try {
        if (caller === "app") {
          app["packdeck.hooks.toggleMany"]({
            items: [{ ...targets[0], confirmedReaders: ["claude", "grok"] }, ...targets.slice(1)], singleAgent: true,
          });
        } else service.switchNamedHooks([guard.id, later.id], enabled);
      } catch (error) {
        failure = error;
      }
      assert.ok(conflict);
      assert.deepEqual(loadStashedHooks(packdeckHome).filter(({ id }) => id === guard.id), [conflict]);
      assert.equal(fs.readFileSync(at(".claude/settings.json"), "utf8"), published);
      assert.ok(failure instanceof Error);
      assert.match(failure.message, /disabled-hooks\.json/);
      assert.ok(failure.message.includes(guard.id) || failure.message.includes(guard.name));
    });
  }
}

test("rollback ownership: an outside replacement with identical bytes is not a sibling publication", (t) => {
  if (!canLinkFiles(t, scratchFolder(t, "packdeck-undo-probe-"))) return;
  let replacement = "";
  const { at, app, listHooks, packdeckHome } = setup(t, {
    readers: {},
    beforeWrite(file, pathAt) {
      if (file !== pathAt(".claude/settings.local.json")) return;
      const settings = pathAt(".claude/settings.json");
      replacement = fs.readFileSync(settings, "utf8");
      fs.writeFileSync(`${settings}.new`, replacement);
      fs.renameSync(`${settings}.new`, settings);
      fs.symlinkSync(pathAt(".grok/hooks/tidy.sh"), pathAt(".copilot/hooks/borrowed.sh"), "file");
    },
  });
  const hooks = listHooks();
  const confirmedReaders: HarnessId[] = ["claude", "grok"];
  const items = ["echo log", "echo guard", "echo local"].map((command) => ({
    id: hooks.find((h) => h.command === command)!.id, enabled: false, harness: "grok" as const, confirmedReaders,
  }));
  const tidy = hooks.find((h) => h.sourceFile === at(".grok/hooks/tidy.sh"))!;
  assert.throws(() => app["packdeck.hooks.toggleMany"]({
    items: [...items, { id: tidy.id, enabled: false, harness: "grok" }], singleAgent: true,
  }), /settings\.json was replaced/);
  assert.equal(fs.readFileSync(at(".claude/settings.json"), "utf8"), replacement);
  assert.deepEqual(loadStashedHooks(packdeckHome).map(({ id }) => id), items.slice(0, 2).map(({ id }) => id));
});

test("batch mid-flight undo reverses stash switches cleanly and refuses to re-stash a re-enabled Grok disabled-hooks entry", (t) => {
  if (!canLinkFiles(t, scratchFolder(t, "packdeck-undo-grok-probe-"))) return;
  let injected = false;
  const { at, app, listHooks } = setup(t, {
    files: {
      ".grok/disabled-hooks": "global/lint:pre_tool_use[0].hooks[0]\n",
      ".grok/config.toml": '[skills]\ndisabled = []\n\n[[hooks.pre_tool_use]]\nname = "grok-ok"\nmatcher = "Bash"\ncommand = "echo grok-ok"\n',
    },
    readers: {},
    beforeWrite: (file, pathAt) => {
      if (!injected && file === pathAt(".grok/config.toml")) {
        injected = true;
        fs.mkdirSync(pathAt(".copilot/hooks"), { recursive: true });
        fs.symlinkSync(pathAt(".grok/hooks/tidy.sh"), pathAt(".copilot/hooks/borrowed.sh"), "file");
      }
    },
  });
  const grokOk = listHooks().find((h) => h.command === "echo grok-ok")!;
  const tidy = listHooks().find((h) => h.sourceFile === at(".grok/hooks/tidy.sh"))!;
  const lint = listHooks().find((h) => h.command === "echo lint")!;
  assert.ok(grokOk && tidy && lint);
  assert.equal(lint.states.find((s) => s.harness === "grok")?.mode, "disabled-hooks");
  assert.equal(lint.states.find((s) => s.harness === "grok")?.status, "off-external");

  // Switch grok-ok (stash) and tidy.sh (quarantine) off first (without triggering the mid-batch symlink injection).
  injected = true;
  app["packdeck.hooks.toggle"]({ id: grokOk.id, enabled: false, harness: "grok", singleAgent: true });
  app["packdeck.hooks.toggle"]({ id: tidy.id, enabled: false, harness: "grok", singleAgent: true });
  const stashedConfig = fs.readFileSync(at(".grok/config.toml"), "utf8");
  const origLintJson = fs.readFileSync(at(".grok/hooks/lint.json"), "utf8");
  assert.equal(stashedConfig.includes("echo grok-ok"), false);
  assert.equal(fs.existsSync(at(".grok/hooks/tidy.sh")), false);

  // Enable [lint (disabled-hooks), grok-ok (stash), tidy (quarantine)]: while grok-ok unstashes, beforeWrite adds a
  // Copilot symlink to tidy.sh; tidy.sh stops before restoring, grok-ok rolls back via writeStashSwitch's checked undo,
  // and lint is NOT re-stashed and is named as unable to be safely undone.
  injected = false;
  assert.throws(
    () => app["packdeck.hooks.toggleMany"]({
      items: [
        { id: lint.id, enabled: true, harness: "grok" },
        { id: grokOk.id, enabled: true, harness: "grok" },
        { id: tidy.id, enabled: true, harness: "grok" },
      ],
      singleAgent: true,
    }),
    /Stopped before switching.*tidy\.sh.*could not safely undo earlier switch.*no exact undo available/i,
  );
  assert.equal(fs.readFileSync(at(".grok/hooks/lint.json"), "utf8"), origLintJson, "re-enabled Grok disabled-hooks entry was not stashed");
  assert.equal(fs.readFileSync(at(".grok/config.toml"), "utf8"), stashedConfig, "earlier stash switch rolled back cleanly");
  assert.equal(fs.existsSync(at(".grok/hooks/tidy.sh")), false, "unconfirmed tidy.sh was not restored");
});

test("failed stash undo preserves unreversed hook records and hand edits across toggleHooksMany and switchNamedHooks", (t) => {
  if (!canLinkFiles(t, scratchFolder(t, "packdeck-stash-undo-probe-"))) return;
  let stage: "toggleMany" | "named" | "off" = "toggleMany";
  const handEditLocal = `${JSON.stringify({ hooks: {}, userNote: "keep-hand-edit" }, null, 2)}\n`;
  const handEditGrok = '[skills]\ndisabled = ["manual"]\n\n[[hooks.pre_tool_use]]\nname = "grok-ok"\nmatcher = "Bash"\ncommand = "echo grok-ok"\n';
  const { at, packdeckHome, service, app, listHooks } = setup(t, {
    files: {
      ".grok/config.toml": '[skills]\ndisabled = []\n\n[[hooks.pre_tool_use]]\nname = "grok-ok"\nmatcher = "Bash"\ncommand = "echo grok-ok"\n',
    },
    readers: {},
    beforeWrite: (file, pathAt) => {
      if (stage === "toggleMany" && file === pathAt(".grok/config.toml")) {
        stage = "off";
        fs.writeFileSync(pathAt(".claude/settings.local.json"), handEditLocal, "utf8");
        fs.mkdirSync(pathAt(".copilot/hooks"), { recursive: true });
        fs.symlinkSync(pathAt(".grok/hooks/tidy.sh"), pathAt(".copilot/hooks/borrowed.sh"), "file");
      } else if (stage === "named" && file === pathAt(".grok/config.toml")) {
        stage = "off";
        fs.writeFileSync(pathAt(".claude/settings.local.json"), handEditLocal, "utf8");
        fs.writeFileSync(pathAt(".grok/config.toml"), handEditGrok, "utf8");
      }
    },
  });
  const guard = listHooks().find((h) => h.command === "echo guard")!;
  const local = listHooks().find((h) => h.command === "echo local")!;
  const grokOk = listHooks().find((h) => h.command === "echo grok-ok")!;
  const tidy = listHooks().find((h) => h.sourceFile === at(".grok/hooks/tidy.sh"))!;
  assert.ok(guard && local && grokOk && tidy);

  const origClaude = fs.readFileSync(at(".claude/settings.json"), "utf8");
  const origGrok = fs.readFileSync(at(".grok/config.toml"), "utf8");

  // Part 1: toggleHooksMany stops on tidy.sh; grok-ok undoes cleanly, local refuses due to hand edit, and guard's undo
  // must reload live disabled-hooks.json so it removes only guard and keeps local's restore record intact.
  assert.throws(
    () => app["packdeck.hooks.toggleMany"]({
      items: [
        { id: guard.id, enabled: false, harness: "grok", confirmedReaders: ["claude", "grok"] },
        { id: local.id, enabled: false, harness: "grok", confirmedReaders: ["claude", "grok"] },
        { id: grokOk.id, enabled: false, harness: "grok" },
        { id: tidy.id, enabled: false, harness: "grok" },
      ],
      singleAgent: true,
    }),
    /Stopped before switching.*tidy\.sh.*could not safely undo earlier switch.*settings\.local\.json changed/i,
  );
  assert.equal(fs.readFileSync(at(".claude/settings.json"), "utf8"), origClaude, "guard rolled back cleanly");
  assert.equal(fs.readFileSync(at(".grok/config.toml"), "utf8"), origGrok, "grok-ok rolled back cleanly");
  assert.equal(fs.readFileSync(at(".claude/settings.local.json"), "utf8"), handEditLocal, "hand edit in settings.local.json survived");
  assert.equal(fs.existsSync(at(".grok/hooks/tidy.sh")), true, "tidy.sh was not moved");
  const keptAfterBatch = loadStashedHooks(packdeckHome);
  assert.deepEqual(keptAfterBatch.map((entry) => entry.id), [local.id], "unreversed local hook kept its only stash record");
  assert.deepEqual(keptAfterBatch[0]!.entryJson, { type: "command", command: "echo local" });

  const restoredLocal = app["packdeck.hooks.toggle"]({
    id: local.id,
    enabled: true,
    harness: "grok",
    singleAgent: true,
    confirmedReaders: ["claude", "grok"],
  });
  assert.equal(restoredLocal.changed, true);
  const localAfterRestore = JSON.parse(fs.readFileSync(at(".claude/settings.local.json"), "utf8")) as { userNote?: string; hooks?: unknown };
  assert.equal(localAfterRestore.userNote, "keep-hand-edit");
  assert.match(JSON.stringify(localAfterRestore.hooks), /echo local/);
  assert.deepEqual(loadStashedHooks(packdeckHome), []);

  // Fault injection for sibling caller switchNamedHooks: hand-edit both settings.local.json and config.toml during
  // config.toml's write so rollback exercises the same writeStashSwitch undo closure.
  stage = "named";
  assert.throws(
    () => service.switchNamedHooks([guard.id, local.id, grokOk.id], false),
    /config\.toml changed.*could not be put back/i,
  );
  assert.equal(fs.readFileSync(at(".claude/settings.json"), "utf8"), origClaude, "switchNamedHooks rolled back guard");
  assert.equal(fs.readFileSync(at(".claude/settings.local.json"), "utf8"), handEditLocal, "switchNamedHooks preserved local hand edit");
  assert.equal(fs.readFileSync(at(".grok/config.toml"), "utf8"), handEditGrok, "switchNamedHooks preserved grok hand edit");
  const keptAfterNamed = loadStashedHooks(packdeckHome);
  assert.deepEqual(keptAfterNamed.map((entry) => entry.id), [local.id], "switchNamedHooks preserved local's stash record");
  assert.deepEqual(keptAfterNamed[0]!.entryJson, { type: "command", command: "echo local" });
});

test("enable undo preserves stash order for byte-exact restore across switchNamedHooks and toggleHooksMany, and refuses corrupt stash", (t) => {
  if (!canLinkFiles(t, scratchFolder(t, "packdeck-enable-order-probe-"))) return;
  let stage: "off" | "named-fail" | "app-link" | "corrupt-stash" = "off";
  const handEditGrok = '[skills]\ndisabled = ["manual"]\n\n[[hooks.pre_tool_use]]\nname = "grok-ok"\nmatcher = "Bash"\ncommand = "echo grok-ok"\n';
  const { home, homes, packdeckHome, at, service, app, listHooks } = setup(t, {
    files: {
      ".grok/config.toml": '[skills]\ndisabled = []\n\n[[hooks.pre_tool_use]]\nname = "grok-ok"\nmatcher = "Bash"\ncommand = "echo grok-ok"\n',
    },
    readers: {},
    beforeWrite: (file, pathAt) => {
      if (stage === "named-fail" && file === pathAt(".grok/config.toml")) {
        stage = "off";
        fs.writeFileSync(pathAt(".grok/config.toml"), handEditGrok, "utf8");
      } else if (stage === "app-link" && file === pathAt(".claude/settings.json")) {
        stage = "off";
        fs.mkdirSync(pathAt(".copilot/hooks"), { recursive: true });
        fs.symlinkSync(pathAt(".grok/hooks/tidy.sh"), pathAt(".copilot/hooks/borrowed.sh"), "file");
      } else if (stage === "corrupt-stash" && file === pathAt(".grok/config.toml")) {
        stage = "off";
        fs.writeFileSync(path.join(packdeckHome, "disabled-hooks.json"), "[SECRET_STASH_SENTINEL]", "utf8");
        fs.writeFileSync(pathAt(".grok/config.toml"), handEditGrok, "utf8");
      }
    },
  });
  const guard = listHooks().find((h) => h.command === "echo guard")!;
  const log = listHooks().find((h) => h.command === "echo log")!;
  const grokOk = listHooks().find((h) => h.command === "echo grok-ok")!;
  const tidy = listHooks().find((h) => h.sourceFile === at(".grok/hooks/tidy.sh"))!;
  assert.ok(guard && log && grokOk && tidy);

  const origClaude = fs.readFileSync(at(".claude/settings.json"), "utf8");
  const origGrok = fs.readFileSync(at(".grok/config.toml"), "utf8");

  // Stash guard then log from the same PreToolUse matcher group, followed by grok-ok, so LIFO Restore depends on
  // disabled-hooks.json keeping guard before log.
  app["packdeck.hooks.toggle"]({ id: guard.id, enabled: false, harness: "grok", singleAgent: true, confirmedReaders: ["claude", "grok"] });
  app["packdeck.hooks.toggle"]({ id: log.id, enabled: false, harness: "grok", singleAgent: true, confirmedReaders: ["claude", "grok"] });
  app["packdeck.hooks.toggle"]({ id: grokOk.id, enabled: false, harness: "grok", singleAgent: true });
  assert.deepEqual(loadStashedHooks(packdeckHome).map((entry) => entry.id), [guard.id, log.id, grokOk.id]);

  const grokOff = fs.readFileSync(at(".grok/config.toml"), "utf8");
  stage = "named-fail";
  assert.throws(() => service.switchNamedHooks([guard.id, log.id, grokOk.id], true), /config\.toml changed/i);
  assert.deepEqual(loadStashedHooks(packdeckHome).map((entry) => entry.id), [guard.id, log.id, grokOk.id]);
  // The hand edit put the hook back as well as changing the skill list. Restore must not insert it twice.
  assert.throws(() => unstashInlineHook(packdeckHome, grokOk.id, [home], undefined, homes), /already contains.*refusing to insert a duplicate copy/);
  assert.equal(fs.readFileSync(at(".grok/config.toml"), "utf8"), handEditGrok);
  fs.writeFileSync(at(".grok/config.toml"), grokOff, "utf8");
  const afterNamedRestore = restoreAllStashedHooks(packdeckHome, homes, [home]);
  assert.deepEqual(afterNamedRestore.notices, []);
  assert.equal(afterNamedRestore.restored, 3);
  assert.equal(fs.readFileSync(at(".grok/config.toml"), "utf8"), origGrok);
  assert.equal(fs.readFileSync(at(".claude/settings.json"), "utf8"), origClaude, "Restore rebuilt original byte-exact single matcher group after switchNamedHooks undo");

  // App enable undo of only the earlier entry (guard) while log stays stashed must put guard back before log.
  app["packdeck.hooks.toggle"]({ id: guard.id, enabled: false, harness: "grok", singleAgent: true, confirmedReaders: ["claude", "grok"] });
  app["packdeck.hooks.toggle"]({ id: log.id, enabled: false, harness: "grok", singleAgent: true, confirmedReaders: ["claude", "grok"] });
  app["packdeck.hooks.toggle"]({ id: tidy.id, enabled: false, harness: "grok", singleAgent: true });
  assert.deepEqual(loadStashedHooks(packdeckHome).map((entry) => entry.id), [guard.id, log.id]);

  stage = "app-link";
  const mid = app["packdeck.hooks.toggleMany"]({
    items: [
      { id: guard.id, enabled: true, harness: "grok", confirmedReaders: ["claude", "grok"] },
      { id: tidy.id, enabled: true, harness: "grok" },
    ],
    singleAgent: true,
  });
  assert.equal(mid.changed, false);
  assert.deepEqual(loadStashedHooks(packdeckHome).map((entry) => entry.id), [guard.id, log.id]);
  fs.rmSync(at(".copilot/hooks/borrowed.sh"), { force: true });
  const afterAppRestore = restoreAllStashedHooks(packdeckHome, homes, [home]);
  assert.equal(afterAppRestore.notices.length, 0);
  assert.equal(fs.readFileSync(at(".claude/settings.json"), "utf8"), origClaude, "Restore rebuilt original byte-exact single matcher group after toggleHooksMany undo");

  // A corrupt disabled-hooks.json during undo or switch must fail with a safe diagnosis (never quoting file contents)
  // instead of being treated as empty and overwritten.
  app["packdeck.hooks.toggle"]({ id: guard.id, enabled: false, harness: "grok", singleAgent: true, confirmedReaders: ["claude", "grok"] });
  app["packdeck.hooks.toggle"]({ id: grokOk.id, enabled: false, harness: "grok", singleAgent: true });
  stage = "corrupt-stash";
  assert.throws(
    () => service.switchNamedHooks([guard.id, grokOk.id], true),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /config\.toml changed.*could not be put back.*disabled-hooks\.json is not valid JSON/i);
      assert.doesNotMatch(error.message, /SECRET_STA/i, "corrupt stash rollback error must not quote file text");
      return true;
    },
  );
  assert.equal(fs.readFileSync(path.join(packdeckHome, "disabled-hooks.json"), "utf8"), "[SECRET_STASH_SENTINEL]");
  assert.throws(
    () => app["packdeck.hooks.toggle"]({ id: log.id, enabled: false, harness: "grok", singleAgent: true, confirmedReaders: ["claude", "grok"] }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /disabled-hooks\.json is not valid JSON/i);
      assert.doesNotMatch(error.message, /SECRET_STA/i, "corrupt stash switch error must not quote file text");
      return true;
    },
  );
  assert.equal(fs.readFileSync(path.join(packdeckHome, "disabled-hooks.json"), "utf8"), "[SECRET_STASH_SENTINEL]");
});

test("two independent Pi bundles retain earlier observed fallbacks across retries and finish on confirm", (t) => {
  if (!canLinkFiles(t, scratchFolder(t, "packdeck-two-bundle-probe-"))) return;
  const { at, app, listHooks, seen, receiptCount } = setup(t, {
    files: {
      ".config/opencode/plugins/a.ts": "export default function a() {}\n",
      ".config/opencode/plugins/b.ts": "export default function b() {}\n",
      ".config/opencode/plugins/c.ts": "export default function c() {}\n",
      ".config/opencode/plugins/d.ts": "export default function d() {}\n",
    },
    links: {
      ".pi/agent/extensions/bundle1/index.ts": ".config/opencode/plugins/a.ts",
      ".pi/agent/extensions/bundle1/index.js": ".config/opencode/plugins/b.ts",
      ".pi/agent/extensions/bundle2/index.ts": ".config/opencode/plugins/c.ts",
      ".pi/agent/extensions/bundle2/index.js": ".config/opencode/plugins/d.ts",
    },
    readers: {},
  });
  const byName = (name: string) => listHooks().find((h) => h.sourceFile === at(`.config/opencode/plugins/${name}`))!;
  const a = byName("a.ts");
  const b = byName("b.ts");
  const c = byName("c.ts");
  const d = byName("d.ts");
  assert.ok(a && b && c && d);
  const start = seen();
  const startReceipts = receiptCount();
  const baseTargets = [a, b, c, d].map((h) => ({ id: h.id, enabled: false, harness: "opencode" as const }));
  const confirmFrom = (prompted: NonNullable<ReturnType<typeof app["packdeck.hooks.toggleMany"]>["needsConfirmation"]>) =>
    baseTargets.map((target) => {
      const matched = prompted.find((entry) => entry.id === target.id && entry.requestedHarness === target.harness);
      return matched
        ? { ...target, confirmedReaders: matched.readers, ...(matched.initialReaders ? { confirmedInitialReaders: matched.initialReaders } : {}) }
        : target;
    });

  const r1 = app["packdeck.hooks.toggleMany"]({ items: baseTargets, singleAgent: true });
  assert.equal(r1.changed, false);
  assert.deepEqual(r1.needsConfirmation?.map((entry) => entry.id), [a.id, c.id]);
  assert.deepEqual(seen(), start);

  const r2 = app["packdeck.hooks.toggleMany"]({ items: confirmFrom(r1.needsConfirmation!), singleAgent: true });
  assert.equal(r2.changed, false);
  assert.deepEqual(r2.needsConfirmation?.map((entry) => entry.id), [a.id, b.id, c.id]);
  assert.deepEqual(r2.needsConfirmation?.find((entry) => entry.id === b.id)?.initialReaders, ["opencode"]);
  assert.deepEqual(seen(), start);

  const r3 = app["packdeck.hooks.toggleMany"]({ items: confirmFrom(r2.needsConfirmation!), singleAgent: true });
  assert.equal(r3.changed, false);
  assert.deepEqual(r3.needsConfirmation?.map((entry) => entry.id), [a.id, b.id, c.id, d.id]);
  assert.deepEqual(r3.needsConfirmation?.find((entry) => entry.id === b.id)?.initialReaders, ["opencode"]);
  assert.deepEqual(r3.needsConfirmation?.find((entry) => entry.id === d.id)?.initialReaders, ["opencode"]);
  assert.deepEqual(seen(), start);
  assert.equal(receiptCount(), startReceipts);

  const r4 = app["packdeck.hooks.toggleMany"]({ items: confirmFrom(r3.needsConfirmation!), singleAgent: true });
  assert.equal(r4.changed, true);
  assert.equal(r4.needsConfirmation, undefined);
  for (const name of ["a.ts", "b.ts", "c.ts", "d.ts"]) {
    assert.equal(fs.existsSync(at(`.config/opencode/plugins/${name}`)), false, `${name} moved`);
  }
});

test("removed starting reader on a later batch item re-prompts before mutating an irreversible Grok disabled-hooks entry", (t) => {
  if (!canLinkFiles(t, scratchFolder(t, "packdeck-removed-reader-probe-"))) return;
  const { at, app, listHooks } = setup(t, {
    files: {
      ".grok/disabled-hooks": "global/lint:pre_tool_use[0].hooks[0]\n",
    },
    links: {
      ".copilot/hooks.json": ".claude/settings.json",
    },
    readers: {},
  });
  const lint = listHooks().find((h) => h.command === "echo lint")!;
  const guard = listHooks().find((h) => h.command === "echo guard")!;
  assert.ok(lint && guard);
  assert.equal(lint.states.find((s) => s.harness === "grok")?.status, "off-external");

  // Stash guard first so enabling [lint, guard] combines Grok disabled-hooks with a shared stashed hook.
  const stashed = app["packdeck.hooks.toggle"]({
    id: guard.id,
    enabled: false,
    harness: "grok",
    singleAgent: true,
    confirmedReaders: ["claude", "copilot", "grok"],
  });
  assert.equal(stashed.changed, true);
  const origDisabledHooks = fs.readFileSync(at(".grok/disabled-hooks"), "utf8");
  const stashedClaude = fs.readFileSync(at(".claude/settings.json"), "utf8");

  const first = app["packdeck.hooks.toggleMany"]({
    items: [
      { id: lint.id, enabled: true, harness: "grok" },
      { id: guard.id, enabled: true, harness: "grok" },
    ],
    singleAgent: true,
  });
  assert.equal(first.changed, false);
  assert.equal(first.needsConfirmation?.length, 1);
  assert.deepEqual(sorted(first.needsConfirmation[0]!.readers), ["claude", "copilot", "grok"]);
  assert.equal(first.needsConfirmation[0]!.initialReaders, undefined);

  // Drop Copilot before Confirm so the starting reader set is stale before the irreversible Grok entry runs.
  fs.rmSync(at(".copilot/hooks.json"), { force: true });
  const staleConfirm = app["packdeck.hooks.toggleMany"]({
    items: [
      { id: lint.id, enabled: true, harness: "grok" },
      { id: guard.id, enabled: true, harness: "grok", confirmedReaders: ["claude", "copilot", "grok"] },
    ],
    singleAgent: true,
  });
  assert.equal(staleConfirm.changed, false);
  assert.equal(staleConfirm.needsConfirmation?.length, 1);
  assert.deepEqual(sorted(staleConfirm.needsConfirmation[0]!.readers), ["claude", "grok"]);
  assert.equal(fs.readFileSync(at(".grok/disabled-hooks"), "utf8"), origDisabledHooks, "Grok disabled-hooks stayed untouched");
  assert.equal(fs.readFileSync(at(".claude/settings.json"), "utf8"), stashedClaude, "guard stayed stashed");

  const confirmed = app["packdeck.hooks.toggleMany"]({
    items: [
      { id: lint.id, enabled: true, harness: "grok" },
      { id: guard.id, enabled: true, harness: "grok", confirmedReaders: ["claude", "grok"] },
    ],
    singleAgent: true,
  });
  assert.equal(confirmed.changed, true);
  assert.equal(confirmed.needsConfirmation, undefined);
  assert.equal(fs.readFileSync(at(".claude/settings.json"), "utf8").includes("echo guard"), true);
  assert.equal(listHooks().find((h) => h.id === lint.id)?.states.find((s) => s.harness === "grok")?.status, "on");
});
