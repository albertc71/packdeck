// Intent: the ask that an approvals.json or disabled-hooks.json that is valid JSON of the wrong kind shows an error naming
// the file, that the rest of the window stays usable and that no change overwrites the file; and the same for a
// disabled-hooks.json that is no JSON, for one hook or a list of them, also when a write of the list fails. VISION.md: "When
// a file cannot be read or matched to Packdeck's record, Packdeck leaves it alone and says so."
// Rule 1 (bounded check): whatever the two files hold, the window gets the rest of the library with an error naming each
//   file that is not what Packdeck saves there, and none for a file that is. A hook or tool server whose yes cannot be read
//   is said to be unread, never unapproved, and what the written plugins hold of it still shows as loaded. Deduplicate is
//   withheld while approvals.json, which its fix needs, is damaged. Drawing the window writes nothing.
// Rule 2 (bounded check): no change replaces a damaged file. Each change that needs it stops naming it with every file as
//   it was, a change that does not need it goes through, one that is under way when the file is damaged stops and names it,
//   and Restore does the rest, as its list said it would, and says what it left. A saved guardrail that may belong to a
//   hook the damaged file holds is not shown, run or changed as another hook's.
// Bound: a file with every field Packdeck saves, with each value swapped for every other kind of JSON value and each field
//   left out, and texts that are no JSON. The error and one refused change are checked on every damage. A damaged file
//   reads the same whatever is wrong inside it, so every view and change is checked on each damage of the file as a whole.
//   A switch under way is one hook, or two in two settings files, the file damaged before the first or the second is written.
//   Identical hooks are two, one of them off, in the settings of three agents, and the file is also damaged for every run of
//   the reads that one view or change of their saved guardrails makes of it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { text as readAll } from "node:stream/consumers";
import test, { type TestContext } from "node:test";
import { selectBatchHookTargets } from "../desktop/src/panel/hub-shared.ts";
import { resolveMcpConfigScope } from "../desktop/src/panel/mcp-guidance.ts";
import { saveApprovals, type Approval } from "../src/approvals.ts";
import { openEngine } from "../src/engine.ts";
import { formatLoadoutText } from "../src/loadout.ts";
import { claudeJsonPath } from "../src/mcp.ts";
import type { Homes } from "../src/paths.ts";
import type { HookRecord, StashedHookEntry } from "../src/types.ts";
import { closed, passesThrough } from "./agent-folders.ts";
import { readsEverything } from "./deny-read.ts";
import { ADVICE, damageCases, hookedLibrary, whole } from "./hooked-library.ts";

const digest = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
// One saved file each with every field Packdeck saves there.
const yeses: { version: number; approvals: Approval[] } = { version: 1, approvals: [{
  id: "team:.:hook:Stop:0:0", packId: "team", kind: "hook", config: "hooks/hooks.json", key: "Stop:0:0", hash: digest,
  command: "${CLAUDE_PLUGIN_ROOT}/hooks/check.sh", at: "2026-08-14T09:21:07.512Z",
}] };
const switchedOff: StashedHookEntry[] = [{
  id: "claude:settings.json:PostToolUse:b810c445", harness: "claude", harnesses: ["claude", "grok"], rootId: "claude", sourceFile: "/home/dev/.claude/settings.json",
  format: "json", event: "PostToolUse", matcher: "Write", entryJson: { type: "command", command: "npm run lint", timeout: 30 },
  groupIndex: 0, hookIndex: 0, removedGroup: true, removedEvent: true, removedHooksContainer: true, flatEntry: true, expectedOccurrenceCount: 1,
  grokHookName: "global/settings:post_tool_use[0].hooks[0]", grokDisabledLine: "global/settings:post_tool_use[0].hooks[0]", grokDisabledLines: ["global/settings:post_tool_use[0].hooks[0]"],
  beforeFileSha256: digest, afterFileSha256: digest, beforeFileText: '{"hooks":{}}', stashedAt: "2026-08-14T09:21:07.512Z",
  hookSnapshot: { name: "npm run lint", kind: "command", command: "npm run lint", argv: ["npm", "run", "lint"], explicitArgv: true, timeout: 30, failClosed: false, onFailure: "continue", async: true, asyncRewake: true, env: { CI: "1" }, groupConditions: ["Write"] },
}, {
  id: "kimi:config.toml:Stop:5f0c11d2", harness: "kimi", harnesses: ["kimi"], rootId: "kimi", sourceFile: "/home/dev/.kimi/config.toml",
  format: "toml", event: "Stop", matcher: "", groupIndex: 0, hookIndex: 0, tomlBlock: '[[hooks]]\nevent = "Stop"\nurl = "https://hooks.example.com/done"\n', tomlSplice: "block",
  beforeFileSha256: digest, afterFileSha256: digest, beforeFileText: "", stashedAt: "2026-08-14T09:21:07.512Z",
  hookSnapshot: { name: "hooks.example.com", kind: "http", url: "https://hooks.example.com/done" },
}, {
  id: "grok:config.toml:Stop:91c2e7aa", harness: "grok", harnesses: ["grok"], rootId: "grok", sourceFile: "/home/dev/.grok/config.toml",
  format: "toml", event: "Stop", matcher: "", groupIndex: 0, hookIndex: 1, tomlInlineItem: '{ type = "command", command = "npm run notify" }', tomlGroupHeader: "[[hooks.Stop]]\n", tomlItemIndex: 1,
  tomlSplice: "inline-array", beforeFileSha256: digest, afterFileSha256: digest, beforeFileText: "", stashedAt: "2026-08-14T09:21:07.512Z",
  hookSnapshot: { name: "npm run notify", kind: "command", command: "npm run notify" },
}];

type Name = "approvals.json" | "disabled-hooks.json";
const APPROVALS = "approvals.json", STASH = "disabled-hooks.json";
const never = () => false;
const optional = (...names: string[]) => (at: string[]) => names.includes(at.at(-1)!);
const both = [
  // The hash, the hook or tool server and its pack are what a yes is; the rest only describes it.
  { name: APPROVALS as Name, field: "approvalsError" as const, ...damageCases(APPROVALS, yeses, "a list of approvals", { later: optional("kind", "config", "key", "command", "at"), records: [], also: never }) },
  { name: STASH as Name, field: "stashedHooksError" as const, ...damageCases(STASH, switchedOff, "a list of switched-off hooks", {
    // Saved only for a hook that has it, as the types in src/types.ts say.
    later: optional("harnesses", "entryJson", "groupIndex", "hookIndex", "removedGroup", "removedEvent", "removedHooksContainer", "flatEntry", "grokHookName", "grokDisabledLine", "grokDisabledLines",
      "expectedOccurrenceCount", "tomlBlock", "tomlInlineItem", "tomlGroupHeader", "tomlItemIndex", "tomlSplice", "beforeFileText", "command", "argv", "explicitArgv", "url", "timeout", "failClosed", "onFailure",
      "async", "asyncRewake", "env", "groupConditions"),
    records: ["entryJson", "env"],
    // The hook as the agent's own settings held it, which Packdeck puts back as it is.
    also: (at) => at.length === 3 && at[1] === "entryJson",
  }) },
];
both[0].damaged.push(["the file is an empty object", "{}", `approvals.json is not a list of approvals; ${ADVICE}`], ["the file is the list alone", JSON.stringify(yeses.approvals), `approvals.json is not a list of approvals; ${ADVICE}`]);
both[1].damaged.push(["0.format is another word", JSON.stringify([{ ...switchedOff[0], format: "yaml" }]), `disabled-hooks.json is not a list of switched-off hooks; ${ADVICE}`], ["the file is an object holding the list", JSON.stringify({ hooks: switchedOff }), `disabled-hooks.json is not a list of switched-off hooks; ${ADVICE}`]);

// The shared library with the pack's tool server approved too, a second hook of Claude Code's own that is on, its first one
// switched off, and a subagent, a command and a pack in no profile.
function library(t: TestContext) {
  const made = hookedLibrary(t);
  const { root, homes, engine, pack, claudeSettings } = made;
  const settings = JSON.parse(fs.readFileSync(claudeSettings, "utf8")) as { hooks: object };
  fs.writeFileSync(claudeSettings, JSON.stringify({ ...settings, hooks: { ...settings.hooks, UserPromptSubmit: [{ hooks: [{ type: "command", command: "npm run remind" }] }] } }));
  fs.mkdirSync(path.join(homes.claude, "agents"));
  fs.writeFileSync(path.join(homes.claude, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Reviews a change before it is merged\n---\n\nRead the whole diff first.\n");
  fs.mkdirSync(path.join(homes.claude, "commands"));
  fs.writeFileSync(path.join(homes.claude, "commands", "ship.md"), "---\ndescription: Prepares a release\n---\n\nRun the checks, then tag the release.\n");
  const extra = path.join(root, "work", "extra");
  fs.mkdirSync(path.join(extra, "skills", "changelog"), { recursive: true });
  fs.writeFileSync(path.join(extra, "skills", "changelog", "SKILL.md"), "---\nname: changelog\ndescription: Keeps the changelog\n---\n\nOne line for each change.\n");
  engine.add(extra);
  made.saveCopy("changelog", "extra");
  // A refused change of a setting puts the earlier settings back, and into a new file when there was none.
  engine.setAskPanel("dock");
  const tickets = engine.mcpServers().find((item) => item.packId === pack.id)!;
  engine.allowPart(tickets.id, tickets.approvalHash!);
  const own = (command: string) => engine.hooks().find((item) => item.sourceKind === "installed" && item.command === command)!;
  const lint = own("npm run lint").id, remind = own("npm run remind").id;
  engine.toggleHook(lint, false);
  const inSettings = (command: string) => fs.readFileSync(claudeSettings, "utf8").includes(command);
  assert.deepEqual([inSettings("npm run lint"), inSettings("npm run remind")], [false, true]);
  return { ...made, tickets: tickets.id, lint, remind, inSettings };
}

for (const { name, field, damaged, readable } of both) {
  const ledger = name === APPROVALS;

  test(`bounded check: whatever ${name} holds, the window gets the rest of the library, and a damaged one is named`, (t) => {
    const { engine, requests, pack, at, files, tickets, lint } = library(t);
    const file = at(name), other = ledger ? "stashedHooksError" : "approvalsError";
    // rest is the library itself: everything besides the two errors, what tells a yes, the hooks and the duplicate check.
    const read = () => {
      const { approvalsError, stashedHooksError, hooks, mcpServers, partSummaries, dedupe, ...rest } = requests["packdeck.snapshot"]();
      const parts = [...hooks.filter((item) => item.sourceKind === "library"), ...mcpServers.filter((item) => item.sourceKind === "library"), engine.readMcpServer(tickets).mcp];
      return {
        approvalsError, stashedHooksError, rest, hooks: hooks.map((item) => item.id).sort(), servers: mcpServers.map((item) => item.id),
        parts: partSummaries.map(({ id, kind }) => [id, kind]),
        states: [...new Set([...parts.flatMap((item) => [item.approvalStatus!, ...item.states.map((state) => state.status)]), ...partSummaries.map((item) => item.status!), ...engine.parts().flatMap((item) => "status" in item ? [item.status] : [])])].sort(),
        said: dedupe.warnings.filter((warning) => warning.path === file).map((warning) => warning.message), fixRefused: dedupe.fixRefused,
      };
    };
    // The loadout of the pack's hooks and tool servers: what became of them, how many the agents' counts say need a yes or
    // have one that was not read, and what the packdeck command prints of that.
    const gated = (report: ReturnType<typeof engine.loadout>) => {
      const entries = report.agents.flatMap((agent) => agent.entries).filter((entry) => entry.packId === pack.id && (entry.kind === "hook" || entry.kind === "mcp"));
      const count = (total: "needsApproval" | "approvalUnread") => report.agents.reduce((sum, agent) => sum + agent.totals[total], 0);
      const tags = formatLoadoutText(report).match(/\[(?:NEEDS-APPROVAL|APPROVAL-UNREAD)\]/g) ?? [];
      return { resolutions: [...new Set(entries.map((entry) => entry.resolution))].sort(), all: entries.length, needs: count("needsApproval"), unread: count("approvalUnread"), tags: [...new Set(tags)] };
    };
    const saved = read(), loads = gated(engine.loadout());
    assert.deepEqual([saved.approvalsError, saved.stashedHooksError, saved.states, saved.said, saved.fixRefused], [undefined, undefined, ["allowed", "needs-yes"], [], false]);
    assert.deepEqual([loads.resolutions, loads.needs > 0, loads.unread, loads.tags], [["active", "comparison", "needs-approval"], true, 0, ["[NEEDS-APPROVAL]"]]);
    assert.ok(saved.hooks.includes(lint) && saved.servers.includes(tickets) && saved.rest.installed.length === 2 && saved.rest.packs.length > 1);

    for (const [what, text] of readable) {
      fs.writeFileSync(file, text);
      const status = engine.status();
      assert.deepEqual([status.approvalsError, status.stashedHooksError], [undefined, undefined], what);
    }
    for (const [what, text, error] of damaged) {
      fs.writeFileSync(file, text);
      const status = engine.status();
      assert.deepEqual([status[field], status[other], status.profiles.length], [error, undefined, 2], what);
    }
    for (const [what, text, error] of damaged.filter(whole)) {
      fs.writeFileSync(file, text);
      const before = files();
      const shown = read();
      assert.deepEqual([shown[field], shown[other]], [error, undefined], what);
      assert.deepEqual(shown.rest, saved.rest, what);
      assert.deepEqual([shown.servers, shown.parts], [saved.servers, saved.parts], what);
      assert.deepEqual(shown.hooks, ledger ? saved.hooks : saved.hooks.filter((id) => id !== lint), what);
      assert.deepEqual(shown.states, ledger ? ["unread"] : saved.states, what);
      assert.deepEqual(shown.said, ledger ? [error] : [], what);
      assert.equal(shown.fixRefused, ledger, `${what}: Deduplicate is withheld while approvals.json is damaged, and not for disabled-hooks.json`);
      const loadout = engine.loadout();
      assert.deepEqual(loadout.warnings.filter((warning) => warning.path === file), [{ path: file, scope: "library", message: error }], what);
      assert.deepEqual(gated(loadout), ledger ? { resolutions: ["approval-unread"], all: loads.all, needs: 0, unread: loads.all, tags: ["[APPROVAL-UNREAD]"] } : loads, what);
      assert.deepEqual(requests["packdeck.tray.state"]().profiles.map((profile) => profile.on), [true, false], what);
      assert.ok(requests["packdeck.plugins.list"]().some((item) => item.id === "pack:team"), what);
      assert.deepEqual(files(), before, `${what}: drawing the window writes nothing`);
    }
    fs.rmSync(file);
    fs.mkdirSync(file);
    assert.match(read()[field]!, new RegExp(`^${name.replace(".", "\\.")} could not be read \\(E[A-Z]+\\); ${ADVICE}$`));
  });

  // Another program may save the file at any moment, so it is damaged after each read a drawing makes of it.
  test(`bounded check: the window still draws when ${name} is damaged between two reads of it`, (t) => {
    const { requests, at } = library(t);
    const file = at(name), saved = fs.readFileSync(file, "utf8");
    const read = fs.readFileSync;
    let reads = 0, damageAfter = Infinity;
    // What the library above holds. The hook that is switched off is left aside: only disabled-hooks.json tells of it.
    const draw = (when: string) => {
      reads = 0;
      const { packs, profiles, installed, hooks, mcpServers } = requests["packdeck.snapshot"]();
      assert.deepEqual({
        packs: packs.map((item) => item.id).sort(),
        profiles: profiles.map((item) => item.name).sort(),
        skills: installed.map((item) => item.name).sort(),
        hooks: hooks.filter((item) => item.command !== "npm run lint").map((item) => item.event).sort(),
        servers: mcpServers.map((item) => item.name).sort(),
      }, { packs: ["extra", "installed:claude", "team"], profiles: ["Daily", "Review"], skills: ["code-review", "release-notes"], hooks: ["PreToolUse", "Stop", "UserPromptSubmit"], servers: ["docs", "tickets"] }, when);
    };
    t.mock.method(fs, "readFileSync", ((...args: Parameters<typeof read>) => {
      const found = read(...args);
      if (args[0] === file && ++reads === damageAfter) fs.writeFileSync(file, "null\n");
      return found;
    }) as typeof read);
    draw("as saved");
    const all = reads;
    assert.ok(all > 0, `the window reads ${name}`);
    for (damageAfter = 1; damageAfter <= all; damageAfter += 1) {
      draw(`damaged after read ${damageAfter} of ${all}`);
      fs.writeFileSync(file, saved);
    }
  });

  test(`bounded check: no change replaces a damaged ${name}, each that needs it names it, and every other goes through`, (t) => {
    const { root, engine, requests, homes, pack, part, at, files, lint, remind, tickets, inSettings } = library(t);
    const file = at(name), saved = fs.readFileSync(file, "utf8"), allowed = part("Stop"), asked = part("PreToolUse");
    // Off is what a new library starts with, so switching them off would change nothing.
    engine.setPackageRunners(true);
    const setup = requests["packdeck.profile.export"]({});
    const waiting = engine.packReview(pack.id).parts, picked = waiting.map((item) => item.id);
    assert.deepEqual(picked, [asked.id]);
    const server = engine.mcpServers().find((item) => item.sourceKind === "installed")!, agent = engine.agents().find((item) => item.name === "reviewer")!, command = engine.commands().find((item) => item.name === "ship")!;
    // Every change that writes a plugin or an agent's settings from the yeses, or that gives, takes back or copies one.
    const needYeses: Record<string, () => unknown> = {
      "a yes for a hook": () => engine.allowPart(asked.id, asked.hash),
      "a yes taken back": () => engine.denyPart(allowed.id),
      "a pack's list waiting for a yes": () => engine.packReview(pack.id),
      "one yes for that list": () => engine.allowPack(pack.id, waiting, picked),
      "that list refused": () => engine.refusePack(pack.id, waiting, picked),
      "a hook switched on with a yes": () => engine.toggleHook(asked.id, true, undefined, asked.hash),
      "an approved hook switched off": () => engine.toggleHook(allowed.id, false),
      "a profile off": () => engine.off("Daily"),
      "a profile on": () => engine.on("Review"),
      "one profile in place of the others": () => engine.useProfile("Review", { exclusive: true }),
      "every profile off": () => engine.allProfilesOff(),
      "a profile switched by a change set": () => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: false }] }),
      "a skill added to a profile that is on": () => engine.addToProfile("Daily", "installed:claude", "code-review"),
      "a library skill off": () => engine.skillSwitch("test-first", false, pack.id),
      "a library pack off": () => engine.packSwitch(pack.id, false),
      "every pack off": () => engine.allPacksOff(),
      "an agent's skill off": () => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", enabled: false }),
      "one switch for skills with the same name": () => engine.setSingleSkillSwitch(true),
      "how Grok Build is kept from loading a skill twice": () => engine.setGrokDedupeMode("disable-compat"),
      "duplicates fixed": () => engine.dedupe({ fix: true }),
      "package runners off, which takes their yeses back": () => engine.setPackageRunners(false),
      "a pack removed": () => engine.removePack("extra"),
      "the current setup looked at for a profile": () => engine.previewCurrentStateProfile(),
      "profiles imported": () => requests["packdeck.profile.import.preview"]({ json: JSON.stringify(setup.bundle) }),
      // Its first switch needs no yes, so it would be made before the second one stops.
      "hooks by their ids, one of them the pack's": () => engine.switchNamedHooks([remind, allowed.id], false),
      "several hooks at once, one of them the pack's": () => engine.toggleHooksMany([{ id: remind, enabled: false }, { id: allowed.id, enabled: false }]),
    };
    const needStash: Record<string, () => unknown> = {
      "an agent's hook off": () => engine.toggleHook(remind, false),
      "the switched-off hook on": () => engine.toggleHook(lint, true),
      "hooks off by their ids": () => engine.switchNamedHooks([remind, allowed.id], false),
      "hooks on by their ids, one of them switched off": () => engine.switchNamedHooks([remind, lint], true),
      "the switched-off hook's page": () => engine.readHook(lint),
      "several hooks at once, one of them the agent's": () => engine.toggleHooksMany([{ id: allowed.id, enabled: false }, { id: remind, enabled: false }]),
      "several hooks at once, one of them switched off": () => engine.toggleHooksMany([{ id: allowed.id, enabled: false }, { id: lint, enabled: true }]),
      "the switched-off hook's saved guardrails": () => engine.hookGuardrails(lint),
      "the switched-off hook added to a profile": () => engine.addToProfile("Review", "installed:claude", undefined, undefined, { kind: "hook", memberId: lint }),
    };
    const working = files();
    for (const [what, text, error] of damaged) {
      fs.writeFileSync(file, text);
      assert.throws(ledger ? needYeses["a yes for a hook"] : needStash["an agent's hook off"], { message: error }, what);
      // Every change reads the yeses before it writes; the write refuses by itself too, should one ever not.
      if (ledger) assert.throws(() => saveApprovals(homes.packdeck, []), { message: error }, what);
      assert.deepEqual(files(), new Map([...working, [file, Buffer.from(text).toString("base64")]]), what);
    }
    for (const [what, text, error] of damaged.filter(whole)) {
      fs.writeFileSync(file, text);
      const before = files();
      for (const [change, run] of Object.entries(ledger ? needYeses : needStash)) {
        assert.throws(run, (thrown: Error) => thrown.message.includes(error), `${what}: ${change}`);
        assert.deepEqual(files(), before, `${what}: ${change} leaves every file as it was`);
      }
    }

    // Each does what it says while the file is damaged, which its own check reads from the disk.
    const plugin = at("generated", "marketplace", "plugins", "pd-daily");
    const holds = (event: string) => fs.readFileSync(path.join(plugin, "hooks", "hooks.json"), "utf8").includes(event);
    const profiles = () => (JSON.parse(fs.readFileSync(at("profiles.json"), "utf8")) as Array<{ name: string; on: boolean }>).map(({ name, on }) => `${name} ${on ? "on" : "off"}`);
    const needNeither: Record<string, () => void> = {
      "an agent's tool server": () => { engine.toggleMcpServer(server.id, false); assert.match(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8"), /enabled = false/); engine.toggleMcpServer(server.id, true); },
      "an agent's subagent": () => { engine.toggleAgent(agent.id, false); assert.ok(!fs.existsSync(path.join(homes.claude, "agents", "reviewer.md"))); engine.toggleAgent(agent.id, true); },
      "an agent's command": () => { engine.toggleCommand(command.id, false); assert.ok(!fs.existsSync(path.join(homes.claude, "commands", "ship.md"))); engine.toggleCommand(command.id, true); },
      "a new profile": () => { engine.createProfile("Writing"); assert.deepEqual(profiles(), ["Daily on", "Review off", "Writing off"]); },
      "a skill added to a profile that is off": () => { engine.addToProfile("Writing", pack.id, "test-first"); assert.equal(engine.status().profiles[2].members.length, 1); },
      "a profile deleted": () => { engine.deleteProfile("Writing"); assert.deepEqual(profiles(), ["Daily on", "Review off"]); },
      "a folder bound to a profile": () => { engine.bindFolder(path.join(root, "work"), "Daily"); assert.equal(engine.bindings().length, 1); },
      "a tag": () => { engine.setTags("team/test-first", ["tests"]); assert.deepEqual(engine.status().tags["team/test-first"], ["tests"]); },
      "a setting": () => { engine.setAskPanel("studio"); assert.equal(engine.status().askPanel, "studio"); },
    };
    const goes: Record<string, () => void> = ledger ? {
      ...needNeither,
      "an agent's hook off": () => { engine.toggleHook(remind, false); assert.ok(!inSettings("npm run remind")); },
      "a command that a profile holds": () => {
        engine.addToProfile("Review", "", undefined, undefined, { kind: "command", memberId: command.id });
        const { effects } = engine.toggleCommand(command.id, false);
        assert.ok(!fs.existsSync(path.join(homes.claude, "commands", "ship.md")));
        assert.ok(effects.includes(`The switch went through, but Packdeck could not write the saved profiles again: ${damaged.at(-1)![2]}`), effects.join("\n"));
        engine.toggleCommand(command.id, true);
      },
      "several of an agent's hooks at once": () => { engine.toggleHooksMany([{ id: remind, enabled: true }, { id: lint, enabled: true }]); assert.ok(inSettings("npm run remind") && inSettings("npm run lint")); },
      "an agent's hooks by their ids": () => { engine.switchNamedHooks([remind, lint], false); assert.ok(!inSettings("npm run remind") && !inSettings("npm run lint")); },
    } : {
      ...needNeither,
      "a yes for a hook": () => { engine.allowPart(asked.id, asked.hash); assert.ok(holds("PreToolUse")); },
      "a yes taken back": () => { engine.denyPart(asked.id); assert.ok(!holds("PreToolUse")); },
      "several hooks at once, both the pack's": () => { engine.toggleHooksMany([{ id: allowed.id, enabled: false }, { id: asked.id, enabled: true, approvalHash: asked.hash }]); assert.deepEqual([holds("Stop"), holds("PreToolUse")], [false, true]); },
      "a library skill off": () => { engine.skillSwitch("test-first", false, pack.id); assert.ok(engine.status().switches.some((item) => item.name === "test-first" && !item.enabled)); },
      "a profile on": () => { engine.on("Review"); assert.deepEqual(profiles(), ["Daily on", "Review on"]); },
      "every profile off": () => { engine.allProfilesOff(); assert.deepEqual(profiles(), ["Daily off", "Review off"]); },
    };
    const [what, text] = damaged.at(-1)!;
    fs.writeFileSync(file, text);
    for (const [change, run] of Object.entries(goes)) {
      run();
      assert.equal(fs.readFileSync(file, "utf8"), text, `${what}: ${change} leaves ${name} as it is`);
    }

    // The change waits only for the file.
    fs.writeFileSync(file, saved);
    if (ledger) {
      engine.denyPart(tickets);
      assert.deepEqual((JSON.parse(fs.readFileSync(file, "utf8")) as typeof yeses).approvals.map((item) => item.id), [allowed.id]);
    } else {
      engine.toggleHook(lint, true);
      assert.deepEqual([inSettings("npm run lint"), fs.readFileSync(file, "utf8").trim()], [true, "[]"]);
    }
  });

  // docs/plugin-parts.md, Restore: what cannot be put back is named and left as it is.
  test(`bounded check: Restore leaves a damaged ${name}, says what it did not undo, and undoes it once the file is back`, (t) => {
    const { engine, homes, at, files, runs, lint, inSettings } = library(t);
    const file = at(name), grok = path.join(homes.grok, "plugins", "pd-daily"), approvals = () => (JSON.parse(fs.readFileSync(at(APPROVALS), "utf8")) as typeof yeses).approvals.length;
    const about = (notices: string[]) => notices.filter((line) => line.includes(name));
    for (const [what, text, error] of damaged.filter(whole)) {
      assert.deepEqual([runs("pd-daily"), fs.existsSync(grok), inSettings("npm run lint"), approvals()], [["Stop"], true, false, 2], what);
      const saved = fs.readFileSync(file, "utf8"), given = fs.readFileSync(at(APPROVALS), "utf8");
      fs.writeFileSync(file, text);
      const before = files();
      const plan = engine.restorePlan();
      assert.deepEqual(files(), before, `${what}: the list changes nothing`);
      assert.deepEqual(plan.changes.filter((change) => change.file === file).map(({ group, reason }) => [group, reason]), [["kept", error]], what);
      // The person agreed to that list, so Restore refuses if it would do anything else.
      const notices = engine.restore(false, { expect: plan.sha256 });
      assert.equal(fs.readFileSync(file, "utf8"), text, `${what}: the file is as it was`);
      assert.deepEqual([runs("pd-daily"), fs.existsSync(grok), inSettings("npm run lint"), engine.status().profiles.filter((profile) => profile.on)], [[], false, ledger, []], what);
      assert.deepEqual(about(notices), [ledger
        ? `Packdeck took back no yes for hooks and tool servers: ${error}. Once the file reads again, a hook or tool server with a yes in it comes back with the next switch of a profile that holds it`
        : `Packdeck could not restore stashed hooks: ${error}`], what);
      assert.ok(!notices.some((line) => /every yes/.test(line)), what);

      fs.writeFileSync(file, saved);
      if (ledger) {
        engine.on("Review");
        engine.on("Daily");
        assert.deepEqual(runs("pd-daily"), ["Stop"], `${what}: what the notice says of the next switch`);
      }
      assert.deepEqual(about(engine.restore()), [], what);
      assert.deepEqual([approvals(), inSettings("npm run lint"), runs("pd-daily")], [0, true, []], what);

      fs.writeFileSync(at(APPROVALS), given);
      engine.on("Daily");
      engine.toggleHook(lint, false);
    }
  });

  // docs/plugin-parts.md, Restore: one agent, or the switched-off items, keeps every yes and every profile.
  test(`bounded check: a Restore of one agent or of the switched-off items leaves a damaged ${name} as it is and keeps every yes`, (t) => {
    const { engine, at, files, runs, lint, inSettings } = library(t);
    const file = at(name), saved = fs.readFileSync(file, "utf8"), given = fs.readFileSync(at(APPROVALS), "utf8");
    const switchedOffHooks = () => (JSON.parse(fs.readFileSync(at(STASH), "utf8")) as StashedHookEntry[]).map((item) => item.id);
    for (const scope of [{ kind: "agent", agent: "claude" }, { kind: "switched-off" }] as const) {
      for (const [what, text, error] of damaged.filter(whole)) {
        // Every case starts with the hook switched off, also after one that put it back.
        fs.writeFileSync(file, saved);
        if (inSettings("npm run lint")) engine.toggleHook(lint, false);
        assert.deepEqual([inSettings("npm run lint"), switchedOffHooks()], [false, [lint]]);
        fs.writeFileSync(file, text);
        const before = files(), plan = engine.restorePlan(scope), words = `${scope.kind}, ${what}`;
        assert.deepEqual(files(), before, `${words}: the list changes nothing`);
        assert.deepEqual(plan.changes.filter((change) => change.file === file).map(({ group, reason }) => [group, reason]), ledger ? [] : [["kept", error]], words);
        const notices = engine.restore(false, { scope, expect: plan.sha256 });
        assert.deepEqual([fs.readFileSync(file, "utf8"), ledger || fs.readFileSync(at(APPROVALS), "utf8") === given], [text, true], words);
        assert.deepEqual(notices.filter((line) => line.includes(name) || /every yes|no yes/.test(line)), ledger ? [] : [`Packdeck could not restore stashed hooks: ${error}`], words);
        assert.deepEqual([runs("pd-daily"), engine.status().profiles.filter((profile) => profile.on).length], [["Stop"], 1], words);
        // The hook needs its own record and no yes. Grok Build reads the same settings file, so a Restore of Claude Code alone leaves it.
        const back = ledger && scope.kind === "switched-off";
        assert.deepEqual([inSettings("npm run lint"), ledger ? switchedOffHooks() : []], [back, ledger && !back ? [lint] : []], words);
      }
    }
    fs.writeFileSync(file, saved);
    engine.restore(false, { scope: { kind: "switched-off" } });
    assert.deepEqual([inSettings("npm run lint"), engine.hooks().some((hook) => hook.stashed), runs("pd-daily")], [true, false, ["Stop"]], "the hook goes back once the file reads again");
  });

  // VISION.md: "Failures are named, never guessed".
  test(`the commands that print or change what needs ${name} name a damaged one on the error output`, async (t) => {
    const { engine, env, at, files, lint, remind, tickets, part } = library(t);
    const [, text, error] = damaged.at(-1)!, saved = fs.readFileSync(at(name), "utf8"), server = engine.mcpServers().find((item) => item.sourceKind === "installed")!.id;
    const run = async (...command: string[]) => {
      const child = spawn(process.execPath, [path.join(import.meta.dirname, "..", "src", "cli.ts"), ...command, "--json"], { env, stdio: ["ignore", "pipe", "pipe"] });
      const [stdout, stderr, code] = await Promise.all([readAll(child.stdout), readAll(child.stderr), new Promise((resolve) => child.on("close", resolve))]);
      return { code, json: stdout.trim() === "" ? "nothing" : typeof JSON.parse(stdout), said: stderr.split("\n").filter((line) => line.includes(name)) };
    };
    const prints = [["hooks", "list"], ["hooks", "read", remind], ...(ledger ? [["parts"], ["mcp", "list"], ["mcp", "read", tickets]] : [["hooks", "test", remind, "--list-cases"]])];
    for (const [content, said] of [[saved, []], [text, [error]]] as const) {
      fs.writeFileSync(at(name), content);
      await Promise.all(prints.map(async (command) => assert.deepEqual(await run(...command), { code: 0, json: "object", said }, `${command.join(" ")} on ${content.slice(0, 40)}`)));
    }
    const pack = part("Stop").id;
    const refused = ledger ? [["parts", "deny", tickets], ["hooks", "off", pack], ["hooks", "off", remind, pack], ["off", "Daily"]]
      : [["hooks", "off", remind], ["hooks", "on", lint], ["hooks", "off", remind, pack], ["hooks", "on", lint, remind], ["hooks", "read", lint], ["hooks", "test", lint, "--list-cases"], ["hooks", "test", remind, "--save-case", "Allow status", "--expect", "allow"]];
    // Half a file, then the wrong kind, which the switches below find still there.
    for (const [what, content, why] of [damaged.find(([, half]) => half === "{")!, damaged.at(-1)!]) {
      fs.writeFileSync(at(name), content);
      const before = files();
      for (const command of refused) {
        const { said, ...ended } = await run(...command);
        assert.deepEqual([ended, said.map((line) => line.includes(why))], [{ code: 1, json: "nothing" }, [true]], `${what}: ${command.join(" ")} says ${said.join("\n")}`);
        assert.deepEqual(files(), before, `${what}: ${command.join(" ")} leaves every file as it was`);
      }
    }
    // A switch that does not need the file is made, and still says what the lists around it lack. A profile's plugins follow
    // an agent's own hook, so that switch also says they were not written.
    const goes: [string[], string[]][] = ledger
      ? [[["hooks", "off", remind], [`The switch went through, but Packdeck could not write the saved profiles again: ${error}`, error]], [["mcp", "off", server], [error]]]
      : [[["hooks", "off", part("Stop").id], [error]]];
    for (const [command, said] of goes) assert.deepEqual(await run(...command), { code: 0, json: "object", said }, command.join(" "));
  });
}

// The ask, for a switch that is under way when the file is damaged, as an editor or a sync can do. What is left of the switch
// stops there: a hook whose settings are not written yet stays as it was there, and no undo writes the file.
test("bounded check: a hook switch that finds disabled-hooks.json damaged on its way names it, leaves it as it is and switches no further hook", (t) => {
  const { root, homes, at, claudeSettings } = hookedLibrary(t);
  const notify = path.join(homes.codex, "hooks.json"), stash = at(STASH);
  fs.writeFileSync(notify, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "npm run notify" }] }] } }));
  // Claude Code's settings hold the hook that is switched and one that never is.
  const lint = { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "npm run lint" }] }] };
  const remind = { UserPromptSubmit: [{ hooks: [{ type: "command", command: "npm run remind" }] }] };
  const settings = { ...JSON.parse(fs.readFileSync(claudeSettings, "utf8")) as object, hooks: { ...lint, ...remind } };
  fs.writeFileSync(claudeSettings, JSON.stringify(settings));
  let damage: string | undefined, damageAt: number | string = 1, writes: string[] = [];
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false, beforeWrite: (file) => {
    if ([writes.push(file), file].includes(damageAt) && damage !== undefined) fs.writeFileSync(stash, damage);
  } });
  const ids = ["npm run lint", "npm run notify"].map((command) => engine.hooks().find((item) => item.command === command)!.id);
  const bytes = () => [claudeSettings, notify].map((file) => fs.readFileSync(file, "utf8"));
  for (const enabled of [false, true]) {
    damage = undefined;
    if (enabled) engine.switchNamedHooks(ids, false);
    writes = [];
    const before = [claudeSettings, notify, stash].map((file) => [file, fs.existsSync(file) ? fs.readFileSync(file) : undefined] as const);
    const reset = () => {
      damage = undefined;
      writes = [];
      for (const [file, content] of before) content ? fs.writeFileSync(file, content) : fs.rmSync(file, { force: true });
    };
    const asked = bytes();
    const switches: Record<string, () => unknown> = {
      "one hook": () => engine.toggleHook(ids[1], enabled),
      "a list of hooks": () => engine.switchNamedHooks(ids, enabled),
      "the window's selection": () => engine.toggleHooksMany(ids.map((id) => ({ id, enabled }))),
    };
    for (const [what, text, error] of both[1].damaged.filter(whole)) {
      for (const [change, run] of Object.entries(switches)) {
        const label = `${change} ${enabled ? "on" : "off"}, ${what}`;
        [damage, damageAt] = [text, 1];
        assert.throws(run, (thrown: Error) => thrown.message.includes(error), label);
        assert.deepEqual([writes.length, bytes(), fs.readFileSync(stash, "utf8")], [1, asked, text], label);
        reset();
      }
      const label = `hooks ${enabled ? "on" : "off"}, the second one under way, ${what}`;
      if (enabled) {
        // Damaged from the start, the file is named once however many hooks wait for it.
        fs.writeFileSync(stash, text);
        assert.throws(() => engine.switchNamedHooks(ids, true), { message: `${error}; nothing was switched` }, label);
        reset();
      }
      [damage, damageAt] = [text, 2];
      assert.throws(() => engine.switchNamedHooks(ids, enabled), (thrown: Error) => thrown.message.startsWith(`${ids[1]} cannot be switched: ${error}`) && thrown.message.endsWith(`; ${ids[0]} could not be put back: ${error}`), label);
      const [first, second] = bytes();
      assert.deepEqual([writes, JSON.parse(first), second, fs.readFileSync(stash, "utf8")], [[claudeSettings, notify], { ...settings, hooks: enabled ? { ...lint, ...remind } : remind }, asked[1], text], label);
      reset();
    }
  }
  // Restore takes its own entries out of Claude Code's settings first, then puts the hooks back, starting with this one.
  const [, text, error] = both[1].damaged.at(-1)!, off = bytes();
  [damage, damageAt] = [text, notify];
  const notices = engine.restore().filter((line) => line.includes(error)), [claude, codex] = bytes();
  assert.deepEqual([notices.length, JSON.parse(claude), codex, fs.readFileSync(stash, "utf8")], [2, { hooks: remind }, off[1], text], notices.join("\n"));
});

// docs/library.md: whose a saved guardrail of a hook is stays unknown while disabled-hooks.json, where the hook goes when it is
// off, is damaged, as it may belong to an identical hook that is off. Only those are kept back, in every view and every change.
const before = (command: string, matcher = "Bash") => ({ matcher, hooks: [{ type: "command", command }] });
const namedGroup = (command: string) => JSON.stringify({ guard: { enabled: true, PreToolUse: [before(command, "run_command")] } });
const tomlHook = (command: string) => `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(command)}\n`;
// Where hooks are that Packdeck moves to disabled-hooks.json, with a file there that runs these commands before a tool.
const MOVED: Record<string, (homes: Homes, commands: string[]) => [file: string, text: string]> = {
  "Claude Code's settings": (homes, commands) => {
    const file = path.join(homes.claude, "settings.json"), settings = JSON.parse(fs.readFileSync(file, "utf8")) as { hooks: object };
    return [file, JSON.stringify({ ...settings, hooks: { ...settings.hooks, PreToolUse: commands.map((command) => before(command)) } })];
  },
  "Grok Build's settings": (homes, commands) => [path.join(homes.grok, "config.toml"), commands.map(tomlHook).join("\n")],
  "Antigravity's file without named groups": (homes, commands) => [path.join(homes.gemini, "hooks.json"), JSON.stringify({ hooks: { PreToolUse: commands.map((command) => before(command, "run_command")) } })],
};
// Two identical hooks on one event, then two others, and hooks on that event that never go to the record: in Codex's
// config.toml, and in one of Antigravity's named groups when its file holds those.
function identicalHooks(t: TestContext, where: string) {
  const found = library(t);
  const { root, engine, homes, at } = found;
  const stash = at(STASH), flag = path.join(root, "damage"), ran = path.join(root, "ran"), [, text] = both[1].damaged.at(-1)!;
  // Each runs a copy of one script, which damages the record once asked to, with its bytes, and so each hook's ID, as they were.
  const script = `import fs from "node:fs";\nif (fs.existsSync(${JSON.stringify(flag)})) {\n  fs.writeFileSync(${JSON.stringify(stash)}, ${JSON.stringify(text)});\n  fs.appendFileSync(${JSON.stringify(ran)}, "ran ");\n}\n`;
  const [alike, other, bare, antigravity, codex] = ["guard.mjs", "format.mjs", "audit.mjs", "antigravity.mjs", "codex.mjs"].map((name) => {
    const file = path.join(root, "work", name);
    fs.writeFileSync(file, script);
    return `${JSON.stringify(process.execPath)} ${JSON.stringify(file)}`;
  });
  fs.mkdirSync(homes.gemini, { recursive: true });
  fs.writeFileSync(path.join(homes.gemini, "hooks.json"), namedGroup(antigravity));
  fs.appendFileSync(path.join(homes.codex, "config.toml"), `\n${tomlHook(codex)}`);
  const [file, settings] = MOVED[where](homes, [alike, alike, other, bare]);
  fs.writeFileSync(file, settings);
  const on = (command: string) => engine.hooks().filter((item) => item.command === command && !item.stashed).map((item) => item.id);
  const save = (id: string, name: string) => engine.saveHookGuardrail(id, { name, expect: "allow" });
  const names = (id: string) => engine.hookGuardrails(id).map((item) => item.name);
  const [first, second] = on(alike), [third] = on(other);
  const apart = [found.part("Stop").id, ...on(codex), ...on(antigravity)];
  const saved = [[first, "first"], [second, "second"], [third, "third"], ...apart.map((id) => [id, "apart"])].map(([id, name]) => save(id, name));
  engine.toggleHook(first, false);
  const own = () => [first, second, third].map(names);
  assert.deepEqual([on(alike), own()], [[second], [["first"], ["second"], ["third"]]]);
  return { ...found, alike, other, bare, on, save, names, own, first, second, third, apart, saved, stash, record: fs.readFileSync(stash, "utf8"), flag, ran, text, guardrails: at("hook-guardrails.json") };
}
// Older versions of Packdeck kept a case by its hook's place among the event's hooks.
const olderKey = ({ rootId, sourceFile, event, matcher, kind, command, argv }: HookRecord, place: number) =>
  createHash("sha256").update(JSON.stringify([rootId, sourceFile, null, null, event, matcher, place, 0, rootId === "grok" ? `config.toml:${event}[${place}].hooks[0]` : null, kind, command, argv])).digest("hex");

for (const where of Object.keys(MOVED)) {
  test(`bounded check: beside a damaged disabled-hooks.json no hook in ${where} shows, runs or changes a saved guardrail that may be an identical hook's, and every other hook's works`, async (t) => {
    const { engine, files, remind, alike, other, bare, on, save, names, own, first, second, third, apart, saved, stash, record, guardrails } = identicalHooks(t, where);
    assert.equal(apart.length, where.startsWith("Antigravity") ? 2 : 3);
    // second's place was 1 and is now 0. The ID beside it is from before the script was last edited.
    const older = { ...saved[1], hookId: second.replace(/:[0-9a-f]{8}:/, ":5f0c11d2:"), hookKey: olderKey(engine.hooks().find((item) => item.id === second)!, 1) };
    for (const [which, left] of [["of both", saved], ["of the one that is off", saved.filter((item) => item !== saved[1])], ["of the one still on", saved.slice(1)], ["of the one still on, as older versions saved it", [older, ...saved.slice(2)]]] as const) {
      fs.writeFileSync(guardrails, JSON.stringify({ version: 1, cases: left }));
      const theirs = ["first", "second", "third"].map((name) => left.filter((item) => item.name === name).map(() => name));
      assert.deepEqual(own(), theirs, `cases ${which}, as the file was`);
      const reviewed = new Map([second, third].filter((id) => names(id).length).map((id) => [id, engine.previewHookGuardrails(id).previewHash]));
      // Neither whose cases are saved nor where the hooks are changes how the record reads, so every damage is checked once.
      const damaged = both[1].damaged.filter(whole);
      for (const [what, text, error] of left === saved && where.startsWith("Claude") ? damaged : [damaged.find(([, half]) => half === "{")!, damaged.at(-1)!]) {
        fs.writeFileSync(stash, text);
        const label = `cases ${which}, ${what}`, all = files();
        // The scripts are the same, so with the record gone each ID after the first names the next hook, and third's the fourth.
        const [[survivor], [moved], [none]] = [alike, other, bare].map(on);
        assert.deepEqual([survivor, none], [first, third], label);
        const refused = (run: () => unknown, change: string) => assert.throws(run, (thrown: Error) => thrown.message.includes(error), `${label}: ${change}`);
        for (const id of [survivor, moved]) refused(() => engine.hookGuardrails(id), "list");
        for (const id of [survivor, moved, none]) {
          refused(() => engine.previewHookGuardrails(id), "preview");
          for (const item of left) refused(() => engine.removeHookGuardrail(id, item.id), "remove");
          await assert.rejects(engine.verifyHookGuardrails(id, reviewed.get(id) ?? digest), (thrown: Error) => thrown.message.includes(error), `${label}: verify`);
        }
        for (const id of [survivor, moved, none, remind]) refused(() => save(id, "new"), "save");
        // No case can be theirs, whatever the record held.
        assert.deepEqual([none, remind].map(names), [[], []], label);
        assert.deepEqual(files(), all, label);
        for (const id of apart) {
          const { id: added } = save(id, "new"), { cases, previewHash } = engine.previewHookGuardrails(id);
          assert.deepEqual([names(id), cases.map(({ fixture }) => fixture.name)], [["apart", "new"], ["apart", "new"]], label);
          // What a case runs does not change with the damage, so one run of each hook's shows that none is stopped.
          if (left === saved && text === damaged.at(-1)![1]) assert.deepEqual((await engine.verifyHookGuardrails(id, previewHash)).map((item) => [item.name, item.passed]), [["apart", true], ["new", true]], label);
          engine.removeHookGuardrail(id, added);
          assert.deepEqual(names(id), ["apart"], label);
        }
        assert.equal(fs.readFileSync(stash, "utf8"), text, label);
      }
      fs.writeFileSync(stash, record);
      assert.deepEqual(own(), theirs, `cases ${which}, once the file reads again`);
    }
  });
}

// Another program may damage the file and put it back at any moment, so each run of the reads a view or change makes of it
// finds it damaged. What is then shown or changed is as with the file whole, or nothing and the file named.
function damagedBetweenReads(t: TestContext, { stash, text }: { stash: string; text: string }) {
  const read = fs.readFileSync;
  let reads = 0, from = Infinity, until = Infinity;
  t.mock.method(fs, "readFileSync", ((...args: Parameters<typeof read>) => {
    if (args[0] !== stash) return read(...args);
    reads += 1;
    return reads >= from && reads <= until ? text : read(...args);
  }) as typeof read);
  // The answer with the file damaged from read start to read end, and how many reads were made.
  return async <T>(run: () => T, start = Infinity, end = Infinity): Promise<[Awaited<T>, number]> => {
    [reads, from, until] = [0, start, end];
    try { return [await run(), reads]; } finally { from = Infinity; }
  };
}

test("bounded check: a saved guardrail is never taken for an identical hook's when disabled-hooks.json is damaged and put back between two reads of it", async (t) => {
  const library = identicalHooks(t, "Claude Code's settings");
  const { engine, save, own, first, second, saved, guardrails } = library;
  const error = both[1].damaged.at(-1)![2], cases = fs.readFileSync(guardrails, "utf8"), during = damagedBetweenReads(t, library);
  const all = [["first"], ["second"], ["third"]];
  for (const [place, id] of [first, second].entries()) {
    const { id: caseId, name } = saved[place], { previewHash } = engine.previewHookGuardrails(id);
    const withOwn = (names: string[]) => all.with(place, names);
    // What each answers with the file whole, and the cases of the three hooks after it.
    const uses: Record<string, [run: () => unknown, answer: unknown, after: string[][]]> = {
      list: [() => engine.hookGuardrails(id).map((item) => item.name), [name], all],
      save: [() => save(id, "new").name, "new", withOwn([name, "new"])],
      remove: [() => engine.removeHookGuardrail(id, caseId), { removed: true }, withOwn([])],
      preview: [() => engine.previewHookGuardrails(id).cases.map(({ fixture }) => fixture.name), [name], all],
      verify: [async () => (await engine.verifyHookGuardrails(id, previewHash)).map((item) => [item.name, item.passed]), [[name, true]], all],
    };
    for (const [use, [run, answer, after]] of Object.entries(uses)) {
      const attempt = async (start?: number, end?: number) => {
        const [found, made] = await during(async () => {
          try { return await run(); } catch (thrown) { return (thrown as Error).message.includes(error) ? "named" : thrown; }
        }, start, end);
        const left = own();
        fs.writeFileSync(guardrails, cases);
        return { made, told: [found, left] };
      };
      const { made, told } = await attempt();
      assert.deepEqual(told, [answer, after], `${use} for ${name}`);
      assert.ok(made > 0, `${use} reads the file`);
      for (let start = 1; start <= made; start += 1) {
        for (let end = start; end <= made; end += 1) {
          const { told: found } = await attempt(start, end);
          assert.deepEqual(found, found[0] === "named" ? ["named", all] : [answer, after], `${use} for ${name}, damaged from read ${start} to ${end} of ${made}`);
        }
      }
    }
  }
});

// The window ties an open panel to a hook by its ID, and keeps or withholds what it shows there by the notice.
test("bounded check: the window and its Who has what name a damaged disabled-hooks.json exactly when their hooks are those found without it, whenever it is damaged and put back", async (t) => {
  const library = identicalHooks(t, "Claude Code's settings");
  const { requests, alike, first, second } = library, error = both[1].damaged.at(-1)![2], during = damagedBetweenReads(t, library);
  // What each view has of the hooks, with the file whole and damaged: the two identical ones, and how many share their scripts'
  // text, the one that is off among them.
  const views: Record<string, [read: () => { named: boolean; hooks: unknown }, whole: unknown, damaged: unknown]> = {
    "the window": [() => {
      const { hooks, stashedHooksError } = requests["packdeck.snapshot"]();
      return { named: stashedHooksError === error, hooks: hooks.filter((item) => item.command === alike).map((item) => [item.id, Boolean(item.stashed)]).sort() };
    }, [[first, true], [second, false]], [[first, false]]],
    "Who has what": [() => {
      const { agents, warnings } = requests["packdeck.loadout"]();
      const { entries } = agents.find((item) => item.harness === "claude")!;
      return { named: warnings.some((warning) => warning.message === error), hooks: entries.filter((item) => item.id.startsWith(`hook:claude:${first}`)).length };
    }, 4, 3],
  };
  for (const [view, [read, whole, damaged]] of Object.entries(views)) {
    const [found, made] = await during(read);
    assert.deepEqual(found, { named: false, hooks: whole }, view);
    let named = 0;
    for (let start = 1; start <= made; start += 1) {
      for (let end = start; end <= made; end += 1) {
        const [answer] = await during(read, start, end);
        assert.deepEqual(answer, { named: answer.named, hooks: answer.named ? damaged : whole }, `${view}, damaged from read ${start} to ${end} of ${made}`);
        named += Number(answer.named);
      }
    }
    assert.ok(named > 0, `${view} names it in some of the runs`);
  }
});

// The record is damaged by the first of two cases that run, so the second is not run for a hook it may not belong to.
for (const where of Object.keys(MOVED)) {
  test(`a verification for a hook in ${where} stops and names disabled-hooks.json when it is damaged under way, also when the hook's ID moves with it`, async (t) => {
    const { engine, alike, on, save, second, stash, flag, ran, text } = identicalHooks(t, where);
    save(second, "again");
    const { previewHash, cases } = engine.previewHookGuardrails(second);
    fs.writeFileSync(flag, "");
    await assert.rejects(engine.verifyHookGuardrails(second, previewHash), { message: both[1].damaged.at(-1)![2] });
    assert.deepEqual([cases.length, fs.readFileSync(ran, "utf8"), fs.readFileSync(stash, "utf8"), on(alike).includes(second)], [2, "ran ", text, false]);
  });
}

// An older case is looked for up to a limit, which says nothing about a hook further down its event.
test("beside a damaged disabled-hooks.json a case an older version saved for the 66th hook of an event is not called missing", (t) => {
  const { engine, homes, at, remind } = library(t);
  const [file, settings] = MOVED["Claude Code's settings"](homes, [...Array.from({ length: 65 }, (_, place) => `npm run check-${place}`), "npm run guard"]);
  fs.writeFileSync(file, settings);
  const find = (command: string) => engine.hooks().find((item) => item.command === command)!;
  const hook = find("npm run guard"), stash = at(STASH), [, text, error] = both[1].damaged.at(-1)!;
  fs.writeFileSync(at("hook-guardrails.json"), JSON.stringify({ version: 1, cases: [{ id: "0b7e5c52-6a53-4c0e-9f0e-5a8f1f1c2d3e", hookId: hook.id.replace(/:[0-9a-f]{8}$/, ":5f0c11d2"), hookKey: olderKey(hook, 65), name: "older", expect: "deny", dialect: "claude", event: "PreToolUse", stdinJson: "{}" }] }));
  engine.toggleHook(find("npm run check-0").id, false);
  const names = (id: string) => engine.hookGuardrails(id).map((item) => item.name);
  assert.deepEqual(names(hook.id), ["older"]);
  const record = fs.readFileSync(stash, "utf8");
  fs.writeFileSync(stash, text);
  assert.throws(() => names(find("npm run guard").id), { message: error });
  assert.deepEqual(names(remind), [], "no case was saved on this hook's event");
  fs.writeFileSync(stash, record);
  assert.deepEqual(names(hook.id), ["older"]);
});

test("beside a damaged disabled-hooks.json neither of two identical hooks still listed is said to have no saved guardrail", (t) => {
  const { engine, homes, root, at } = library(t);
  const script = path.join(root, "work", "guard.mjs"), stash = at(STASH), [, text, error] = both[1].damaged.at(-1)!;
  fs.writeFileSync(script, "process.exit(0);\n");
  const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
  const [file, settings] = MOVED["Claude Code's settings"](homes, [command, command, command]);
  fs.writeFileSync(file, settings);
  const ids = () => engine.hooks().filter((item) => item.command === command && !item.stashed).map((item) => item.id);
  const names = (id: string) => engine.hookGuardrails(id).map((item) => item.name);
  const [first, second, third] = ids();
  engine.saveHookGuardrail(second, { name: "second", expect: "allow" });
  engine.toggleHook(first, false);
  assert.deepEqual([second, third].map(names), [["second"], []]);
  fs.writeFileSync(stash, text);
  // The second hook now has the first's ID, and the third has the second's, under which the case was saved.
  assert.deepEqual(ids(), [first, second]);
  for (const id of ids()) assert.throws(() => names(id), { message: error });
});

// The window's Enable takes every hook ticked, those already on too, which a switch of each alone passes over.
test("a selection in the window goes through beside a damaged disabled-hooks.json when no hook in it needs the file", (t) => {
  const { engine, requests, homes, at, remind, inSettings } = library(t);
  const own = path.join(homes.gemini, "hooks.json"), on = () => (JSON.parse(fs.readFileSync(own, "utf8")) as { guard: { enabled: boolean } }).guard.enabled;
  fs.mkdirSync(homes.gemini, { recursive: true });
  fs.writeFileSync(own, JSON.stringify({ guard: { enabled: false, PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "npm run guard" }] }] } }));
  const select = (enabled: boolean) => selectBatchHookTargets(engine.hooks().filter((hook) => hook.id === remind || hook.command === "npm run guard"), enabled).targets;
  const [, text, error] = both[1].damaged.at(-1)!;
  fs.writeFileSync(at(STASH), text);
  assert.equal(select(true).length, 2);
  requests["packdeck.hooks.toggleMany"]({ items: select(true) });
  assert.deepEqual([on(), inSettings("npm run remind"), fs.readFileSync(at(STASH), "utf8")], [true, true, text]);
  // The hook that does not need the file comes first, so only a check of the whole selection stops it from being switched.
  const off = select(false).reverse();
  assert.deepEqual([off.length, off[1].id], [2, remind]);
  assert.throws(() => requests["packdeck.hooks.toggleMany"]({ items: off }), { message: error });
  assert.deepEqual([on(), inSettings("npm run remind"), fs.readFileSync(at(STASH), "utf8")], [true, true, text], "one hook that needs the file stops the selection before its first switch");
});

// A closed folder's hooks are in no list, so only the others are checked against the damaged file.
test("beside a closed agent folder a selection still switches the other hooks while a file that none of them needs is damaged", { skip: readsEverything || passesThrough }, (t) => {
  const { engine, requests, homes, at, remind } = library(t);
  const own = path.join(homes.gemini, "hooks.json"), on = () => (JSON.parse(fs.readFileSync(own, "utf8")) as { guard: { enabled: boolean } }).guard.enabled;
  fs.mkdirSync(homes.gemini, { recursive: true });
  fs.writeFileSync(own, JSON.stringify({ guard: { enabled: true, PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "npm run guard" }] }] } }));
  fs.writeFileSync(path.join(homes.codex, "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "npm run audit" }] }] } }));
  const [guard, audit] = ["npm run guard", "npm run audit"].map((command) => engine.hooks().find((hook) => hook.command === command)!.id);
  const shut = `Packdeck could not open ${homes.claude} (EACCES)`;
  // Looking through every hook stops at this one, which has nothing to do with the hook asked for.
  const manifest = at("generated", "marketplace", "plugins", "pd-daily", ".claude-plugin");
  for (const { name, damaged } of both) {
    const file = at(name), saved = fs.readFileSync(file, "utf8");
    for (const [what, text] of damaged.filter(whole)) {
      fs.writeFileSync(file, text);
      closed([homes.claude], () => {
        for (const enabled of [false, true]) {
          const { effects } = requests["packdeck.hooks.toggleMany"]({ items: [remind, guard].map((id) => ({ id, enabled })) });
          assert.deepEqual([on(), effects.filter((line) => line.startsWith(shut)).length], [enabled, 1], `${name}, ${what}: ${effects.join("\n")}`);
        }
        assert.throws(() => requests["packdeck.hooks.toggleMany"]({ items: [{ id: remind, enabled: false }] }), { message: `${shut}, so it cannot switch the hooks in it` }, `${name}, ${what}`);
      });
      closed([homes.codex, manifest], () => {
        for (const item of [{}, { harness: "codex" as const }]) {
          assert.throws(() => requests["packdeck.hooks.toggleMany"]({ items: [{ id: audit, enabled: false, ...item }] }), { message: `Packdeck could not open ${homes.codex} (EACCES), so it cannot switch the hooks in it` }, `${name}, ${what}`);
        }
      });
      assert.equal(fs.readFileSync(file, "utf8"), text, `${name}, ${what}`);
    }
    fs.writeFileSync(file, saved);
  }
});

// VISION.md: "Failures are named, never guessed". What the agents load is told by the plugins Packdeck wrote, which hold no
// hook or tool server without a yes.
test("bounded check: what the agents load from a pack, and load twice, shows as it is while approvals.json is damaged", (t) => {
  const { engine, homes, at, tickets, settingsRunStop } = library(t);
  settingsRunStop();
  fs.writeFileSync(claudeJsonPath(homes), JSON.stringify({ mcpServers: { tickets: { command: "tickets" } } }));
  const file = at(APPROVALS), agents = ["claude", "grok"];
  const hooks = () => engine.hooks().filter((hook) => hook.event === "Stop").map(({ sourceKind, duplicateStatus: { status, harnesses } }) => [sourceKind, status, harnesses]);
  const pair = (own: string, pack: string) => [["installed", own], ["library", pack]].map(([from, status]) => [from, status, status === "unique" ? undefined : agents]);
  const server = () => {
    const { activeInProfiles, profilesUnread, duplicateStatus } = engine.mcpServers().find((item) => item.id === tickets)!;
    return { activeInProfiles, profilesUnread, twice: duplicateStatus.status === "active-duplicate", scope: resolveMcpConfigScope(engine.readMcpServer(tickets).mcp).detail };
  };
  const loaded = server();
  assert.deepEqual([loaded.activeInProfiles, loaded.profilesUnread, loaded.twice, loaded.scope.includes("plugin output for: Daily")], [["Daily"], undefined, true, true]);
  assert.deepEqual(hooks(), pair("active-duplicate", "active-duplicate"));
  const whileDamaged = (check: (what: string) => void) => {
    const saved = fs.readFileSync(file, "utf8");
    for (const [what, text] of both[0].damaged.filter(whole)) {
      fs.writeFileSync(file, text);
      check(what);
    }
    fs.writeFileSync(file, saved);
  };
  whileDamaged((what) => {
    assert.deepEqual(hooks(), pair("active-duplicate", "active-duplicate"), what);
    assert.deepEqual(server(), loaded, what);
  });

  const profiles = fs.readFileSync(at("profiles.json"), "utf8");
  fs.writeFileSync(at("profiles.json"), "{}\n");
  whileDamaged((what) => {
    assert.deepEqual(hooks(), pair("possible-duplicate", "possible-duplicate"), `${what}, profiles.json too`);
    const { activeInProfiles, profilesUnread, twice, scope } = server();
    assert.deepEqual([activeInProfiles, profilesUnread, twice, /Your profiles could not be read/.test(scope)], [undefined, true, false, true], `${what}, profiles.json too`);
  });
  fs.writeFileSync(at("profiles.json"), profiles);

  // A hook the plugin lacks may have no yes, so while that cannot be read none is called left out as a duplicate.
  engine.dedupe({ fix: true });
  assert.deepEqual(hooks(), pair("unique", "inactive-duplicate"));
  whileDamaged((what) => assert.deepEqual(hooks(), pair("unique", "unique"), `${what}, the plugin without the hook`));
});

// The agents' folders would move first, and only then the library's half needs the yeses.
test("bounded check: a switch of an agent's own skills and the library's together moves no folder while approvals.json is damaged", (t) => {
  const { engine, pack, at, files, onlyCursorSkills } = library(t);
  const there = onlyCursorSkills(), file = at(APPROVALS), saved = fs.readFileSync(file, "utf8");
  const changes: Record<string, () => unknown> = {
    "every pack off": () => engine.allPacksOff(),
    "a skill off by its name": () => engine.skillSwitch("test-first", false),
    "several skills off at once": () => engine.skillSwitchMany([
      { packId: "installed:cursor", name: "incident-report", harness: "cursor", enabled: false },
      { packId: pack.id, name: "test-first", harness: "claude", enabled: false },
    ]),
  };
  for (const [what, text, error] of both[0].damaged.filter(whole)) {
    fs.writeFileSync(file, text);
    const before = files();
    for (const [change, run] of Object.entries(changes)) {
      assert.throws(run, (thrown: Error) => thrown.message.includes(error), `${what}: ${change}`);
      assert.deepEqual(files(), before, `${what}: ${change} leaves every file as it was`);
    }
  }
  engine.skillSwitch("incident-report", false);
  assert.deepEqual(there(), ["test-first"], "a skill that needs only its folder moved still switches");
  fs.writeFileSync(file, saved);
  engine.allPacksOff();
  assert.deepEqual(there(), []);
});

// The window's list of skills takes the write lock, and with it the next try of an interrupted write, which needs the yeses.
test("bounded check: an interrupted write whose yes was taken back waits while approvals.json is damaged, and the window still draws", (t) => {
  const { engine, requests, at, runs, interruptWithdrawal } = hookedLibrary(t);
  const { pending } = interruptWithdrawal(), file = at(APPROVALS), saved = fs.readFileSync(file, "utf8");
  // One yes without its pack is still a list of yeses to a looser reader, which would write it back changed.
  for (const [what, text, error] of both[0].damaged.filter((damage) => whole(damage) || damage[0] === "no approvals.0.packId")) {
    fs.writeFileSync(file, text);
    const shown = requests["packdeck.snapshot"]();
    assert.deepEqual([shown.approvalsError, shown.installed.length, shown.profiles.length], [error, 2, 2], what);
    assert.throws(() => engine.on("Review"), /approvals\.json/, what);
    assert.deepEqual([fs.readFileSync(file, "utf8"), fs.existsSync(pending)], [text, true], `${what}: the file is as it was and the write still waits`);
  }
  fs.writeFileSync(file, saved);
  assert.equal(requests["packdeck.snapshot"]().approvalsError, undefined);
  assert.deepEqual([fs.existsSync(pending), runs("pd-daily"), (JSON.parse(fs.readFileSync(file, "utf8")) as typeof yeses).approvals], [false, [], []]);
});

// docs/plugin-parts.md, Yes records: denying a yes while approvals.json is damaged leaves the file alone, names it, and still
// records the withdrawal against an interrupted plugin write that holds a recovery copy with that yes.
for (const [stop, halfway] of [["halfway", true], ["with only its cleanup left", false]] as const) {
  test(`denying a yes while approvals.json is damaged still records the withdrawal when a write stopped ${stop}`, (t) => {
    const { engine, at, part, runs, interruptWithdrawal } = hookedLibrary(t);
    const { pending, unblock } = interruptWithdrawal(false, halfway), file = at(APPROVALS), saved = fs.readFileSync(file, "utf8"), id = part("Stop").id;
    const damaged = '{"version":1,"approvals":[{"id":7}]}\n';
    fs.writeFileSync(file, damaged);
    assert.throws(() => engine.denyPart("team:.:hook:Missing:0:0"), { message: `approvals.json is not a list of approvals; ${ADVICE}` });
    assert.throws(
      () => engine.denyPart(id),
      (thrown: Error) => thrown.message.includes(`approvals.json is not a list of approvals; ${ADVICE}`) && thrown.message.includes(`recorded the withdrawal against an interrupted write and will take ${id} out once the file reads again`),
    );
    unblock();
    assert.deepEqual([fs.readFileSync(file, "utf8"), fs.existsSync(pending)], [damaged, true]);
    assert.throws(() => engine.createProfile("Other"), /cannot be read as a list of yeses/);
    assert.equal(fs.readFileSync(file, "utf8"), damaged);
    fs.writeFileSync(file, saved);
    engine.createProfile("Other");
    const left = (JSON.parse(fs.readFileSync(file, "utf8")) as typeof yeses).approvals.map((item) => item.id);
    assert.deepEqual([fs.existsSync(pending), runs("pd-daily"), left], halfway ? [false, [], []] : [false, ["PreToolUse"], [part("PreToolUse").id]]);
  });
}

// VISION.md: "Failures are named, never guessed". Restore says of the yeses only what it did, also when it stops.
test("Restore that a second damaged file stops says that no yes was taken back while approvals.json is damaged", (t) => {
  const { engine, at, files } = library(t);
  const [, text, error] = both[0].damaged.at(-1)!;
  fs.writeFileSync(at(APPROVALS), text);
  fs.writeFileSync(at("state.json"), "[]\n");
  const before = files();
  assert.throws(() => engine.restore(), (thrown: Error) => thrown.message.startsWith(`no yes for hooks and tool servers was taken back (${error}), and Packdeck could not read its `) && thrown.message.includes("state.json is not a record of changed agent settings"));
  assert.deepEqual(files(), before);
});

// docs/library.md, Batch switching: after a switch of a hook, "Packdeck says that it could not write your profiles again".
// With no profile saved there is nothing to write, so a line about them would be untrue.
test("a switch of an agent's own hook while approvals.json is damaged says the saved profiles were not written again", (t) => {
  const { engine, at, remind, inSettings } = library(t);
  const [, text, error] = both[0].damaged.at(-1)!;
  fs.writeFileSync(at(APPROVALS), text);
  const off = engine.toggleHook(remind, false);
  assert.ok(off.effects.includes(`The switch went through, but Packdeck could not write the saved profiles again: ${error}`), JSON.stringify(off.effects));
  assert.ok(!inSettings("npm run remind"));

  fs.writeFileSync(at("profiles.json"), "[]\n");
  const on = engine.toggleHook(remind, true);
  assert.deepEqual([on.effects.filter((line) => line.includes("profiles")), inSettings("npm run remind")], [[], true]);
});
