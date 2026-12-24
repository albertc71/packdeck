// Intent: the ask that an approvals.json or disabled-hooks.json that is valid JSON of the wrong kind shows an error naming
// the file, that the rest of the window stays usable and that no change overwrites the file. VISION.md: "When a file cannot
// be read or matched to Packdeck's record, Packdeck leaves it alone and says so."
// Rule 1 (bounded check): whatever the two files hold, the window gets the rest of the library with an error naming each
//   file that is not what Packdeck saves there, and none for a file that is. A hook or tool server whose yes cannot be read
//   is said to be unread, never unapproved. Drawing it writes nothing.
// Rule 2 (bounded check): no change replaces a damaged file. Each change that needs it stops naming it with every file as
//   it was, a change that does not need it goes through, and Restore does the rest and says what it left.
// Bound: a file with every field Packdeck saves, with each value swapped for every other kind of JSON value and each field
//   left out, and texts that are no JSON. The error and one refused change are checked on every damage. A damaged file
//   reads the same whatever is wrong inside it, so every view and change is checked on each damage of the file as a whole.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { text as readAll } from "node:stream/consumers";
import test, { type TestContext } from "node:test";
import type { Approval } from "../src/approvals.ts";
import type { StashedHookEntry } from "../src/types.ts";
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
  groupIndex: 0, hookIndex: 0, removedGroup: true, removedEvent: true, removedHooksContainer: true, flatEntry: true,
  beforeFileSha256: digest, afterFileSha256: digest, beforeFileText: '{"hooks":{}}', stashedAt: "2026-08-14T09:21:07.512Z",
  hookSnapshot: { name: "npm run lint", kind: "command", command: "npm run lint", argv: ["npm", "run", "lint"], explicitArgv: true, timeout: 30, failClosed: false, env: { CI: "1" }, groupConditions: ["Write"] },
}, {
  id: "kimi:config.toml:Stop:5f0c11d2", harness: "kimi", harnesses: ["kimi"], rootId: "kimi", sourceFile: "/home/dev/.kimi/config.toml",
  format: "toml", event: "Stop", matcher: "", groupIndex: 0, hookIndex: 0, tomlBlock: '[[hooks]]\nevent = "Stop"\nurl = "https://hooks.example.com/done"\n',
  beforeFileSha256: digest, afterFileSha256: digest, beforeFileText: "", stashedAt: "2026-08-14T09:21:07.512Z",
  hookSnapshot: { name: "hooks.example.com", kind: "http", url: "https://hooks.example.com/done" },
}];

type Name = "approvals.json" | "disabled-hooks.json";
const APPROVALS = "approvals.json", STASH = "disabled-hooks.json";
const never = () => false;
const both = [
  // The hash, the hook or tool server and its pack are what a yes is; the rest only describes it.
  { name: APPROVALS as Name, field: "approvalsError" as const, ...damageCases(APPROVALS, yeses, "a list of approvals", { later: ["kind", "config", "key", "command", "at"], records: [], also: never }) },
  { name: STASH as Name, field: "stashedHooksError" as const, ...damageCases(STASH, switchedOff, "a list of switched-off hooks", {
    // Saved only for a hook that has it, as the types in src/types.ts say.
    later: ["harnesses", "entryJson", "groupIndex", "hookIndex", "removedGroup", "removedEvent", "removedHooksContainer", "flatEntry", "tomlBlock", "beforeFileText", "command", "argv", "explicitArgv", "url", "timeout", "failClosed", "env", "groupConditions"],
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
    const { engine, requests, at, files, tickets, lint } = library(t);
    const file = at(name), other = ledger ? "stashedHooksError" : "approvalsError";
    // rest is the library itself: everything besides the two errors, what tells a yes, the hooks and the duplicate check.
    const read = () => {
      const { approvalsError, stashedHooksError, hooks, mcpServers, partSummaries, dedupe, ...rest } = requests["packdeck.snapshot"]();
      const parts = [...hooks.filter((item) => item.sourceKind === "library"), ...mcpServers.filter((item) => item.sourceKind === "library"), engine.readMcpServer(tickets).mcp];
      return {
        approvalsError, stashedHooksError, rest, hooks: hooks.map((item) => item.id).sort(), servers: mcpServers.map((item) => item.id),
        parts: partSummaries.map(({ id, kind }) => [id, kind]),
        states: [...new Set([...parts.flatMap((item) => [item.approvalStatus!, ...item.states.map((state) => state.status)]), ...partSummaries.map((item) => item.status!), ...engine.parts().flatMap((item) => "status" in item ? [item.status] : [])])].sort(),
        said: dedupe.warnings.filter((warning) => warning.path === file).map((warning) => warning.message),
      };
    };
    const saved = read();
    assert.deepEqual([saved.approvalsError, saved.stashedHooksError, saved.states, saved.said], [undefined, undefined, ["allowed", "needs-yes"], []]);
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
      assert.deepEqual(engine.loadout().warnings.filter((warning) => warning.path === file), [{ path: file, scope: "library", message: error }], what);
      assert.deepEqual(requests["packdeck.tray.state"]().profiles.map((profile) => profile.on), [true, false], what);
      assert.ok(requests["packdeck.plugins.list"]().some((item) => item.id === "pack:team"), what);
      assert.deepEqual(files(), before, `${what}: drawing the window writes nothing`);
    }
    fs.rmSync(file);
    fs.mkdirSync(file);
    assert.match(read()[field]!, new RegExp(`^${name.replace(".", "\\.")} could not be read \\(E[A-Z]+\\); ${ADVICE}$`));
  });

  test(`bounded check: no change replaces a damaged ${name}, each that needs it names it, and every other goes through`, (t) => {
    const { root, engine, requests, homes, pack, part, at, files, lint, remind, tickets, inSettings } = library(t);
    const file = at(name), saved = fs.readFileSync(file, "utf8"), allowed = part("Stop"), asked = part("PreToolUse");
    const setup = requests["packdeck.profile.export"]({});
    const server = engine.mcpServers().find((item) => item.sourceKind === "installed")!, agent = engine.agents().find((item) => item.name === "reviewer")!, command = engine.commands().find((item) => item.name === "ship")!;
    // Every change that writes a plugin or an agent's settings from the yeses, or that gives, takes back or copies one.
    const needYeses: Record<string, () => unknown> = {
      "a yes for a hook": () => engine.allowPart(asked.id, asked.hash),
      "a yes taken back": () => engine.denyPart(allowed.id),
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
      "several hooks at once, one of them the pack's": () => engine.toggleHooksMany([{ id: remind, enabled: false }, { id: allowed.id, enabled: false }]),
    };
    const needStash: Record<string, () => unknown> = {
      "an agent's hook off": () => engine.toggleHook(remind, false),
      "the switched-off hook on": () => engine.toggleHook(lint, true),
      "the switched-off hook's page": () => engine.readHook(lint),
      "several hooks at once, one of them the agent's": () => engine.toggleHooksMany([{ id: allowed.id, enabled: false }, { id: remind, enabled: false }]),
      "several hooks at once, one of them switched off": () => engine.toggleHooksMany([{ id: allowed.id, enabled: false }, { id: lint, enabled: true }]),
    };
    const working = files();
    for (const [what, text, error] of damaged) {
      fs.writeFileSync(file, text);
      assert.throws(ledger ? needYeses["a yes for a hook"] : needStash["an agent's hook off"], { message: error }, what);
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
      "several of an agent's hooks at once": () => { engine.toggleHooksMany([{ id: remind, enabled: true }, { id: lint, enabled: true }]); assert.ok(inSettings("npm run remind") && inSettings("npm run lint")); },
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
    const { engine, homes, at, runs, lint, inSettings } = library(t);
    const file = at(name), grok = path.join(homes.grok, "plugins", "pd-daily"), approvals = () => (JSON.parse(fs.readFileSync(at(APPROVALS), "utf8")) as typeof yeses).approvals.length;
    const about = (notices: string[]) => notices.filter((line) => line.includes(name));
    for (const [what, text, error] of damaged.filter(whole)) {
      assert.deepEqual([runs("pd-daily"), fs.existsSync(grok), inSettings("npm run lint"), approvals()], [["Stop"], true, false, 2], what);
      const saved = fs.readFileSync(file, "utf8"), given = fs.readFileSync(at(APPROVALS), "utf8");
      fs.writeFileSync(file, text);
      const notices = engine.restore();
      assert.equal(fs.readFileSync(file, "utf8"), text, `${what}: the file is as it was`);
      assert.deepEqual([runs("pd-daily"), fs.existsSync(grok), inSettings("npm run lint"), engine.status().profiles.filter((profile) => profile.on)], [[], false, ledger, []], what);
      assert.deepEqual(about(notices), [ledger
        ? `Packdeck took back no yes for hooks and tool servers: ${error}. Once the file reads again, a hook or tool server with a yes in it comes back with the next switch of a profile that holds it`
        : `Packdeck did not put back the hooks it switched off: ${error}`], what);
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

  // VISION.md: "Failures are named, never guessed".
  test(`the commands that print or change what needs ${name} name a damaged one on the error output`, async (t) => {
    const { engine, env, at, files, lint, remind, tickets, part } = library(t);
    const [, text, error] = damaged.at(-1)!, saved = fs.readFileSync(at(name), "utf8"), server = engine.mcpServers().find((item) => item.sourceKind === "installed")!.id;
    const run = async (...command: string[]) => {
      const child = spawn(process.execPath, [path.join(import.meta.dirname, "..", "src", "cli.ts"), ...command, "--json"], { env, stdio: ["ignore", "pipe", "pipe"] });
      const [stdout, stderr, code] = await Promise.all([readAll(child.stdout), readAll(child.stderr), new Promise((resolve) => child.on("close", resolve))]);
      return { code, json: stdout.trim() === "" ? "nothing" : typeof JSON.parse(stdout), said: stderr.split("\n").filter((line) => line.startsWith(name)) };
    };
    const prints = [["hooks", "list"], ["hooks", "read", remind], ...(ledger ? [["parts"], ["mcp", "list"], ["mcp", "read", tickets]] : [])];
    for (const [content, said] of [[saved, []], [text, [error]]] as const) {
      fs.writeFileSync(at(name), content);
      await Promise.all(prints.map(async (command) => assert.deepEqual(await run(...command), { code: 0, json: "object", said }, `${command.join(" ")} on ${content.slice(0, 40)}`)));
    }
    const before = files();
    const refused = ledger ? [["parts", "deny", tickets], ["hooks", "off", part("Stop").id], ["off", "Daily"]] : [["hooks", "off", remind], ["hooks", "on", lint], ["hooks", "read", lint]];
    for (const command of refused) {
      assert.deepEqual(await run(...command), { code: 1, json: "nothing", said: [error] }, command.join(" "));
      assert.deepEqual(files(), before, `${command.join(" ")} leaves every file as it was`);
    }
    // A switch that does not need the file is made, and still says what the lists around it lack.
    const goes = ledger ? [["hooks", "off", remind], ["mcp", "off", server]] : [["hooks", "off", part("Stop").id]];
    for (const command of goes) assert.deepEqual(await run(...command), { code: 0, json: "object", said: [error] }, command.join(" "));
  });
}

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

// README.md: after a switch of a hook, "Packdeck says that it could not write your profiles again". With no profile saved
// there is nothing to write, so a line about them would be untrue.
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
