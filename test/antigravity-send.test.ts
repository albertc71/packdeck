// Intent: "use agy acp cli for packdeck now. (Unmodified)". Packdeck's Send runs the person's installed agy as
// `agy acp` with its own agent, instructions, tools, settings and sign-in, as Google's Antigravity terms of
// 1 December 2026 allow: one start and at most one prompt for each press of Send, its permission questions go to
// the person, and Packdeck never signs in for it. Antigravity takes build-skill, build-plugin, mix and
// fix-findings of a build draft only, so files from a download or a copy never reach an agent with tools.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createRunner } from "../src/ai-runner.ts";
import { findAgy } from "../src/antigravity.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { getPrompt, listPrompts } from "../src/prompts.ts";
import { StopNotConfirmed } from "../src/store.ts";
import type { PermissionAsk } from "../src/types.ts";
import { plainFolder } from "./scratch-folder.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, "fixtures");
const standIn = path.join(here, "agy-stand-in.mjs");
const REPLY = '{"selection":["S1"],"name":"Testing mix"}';
const SESSION = "6d1f6f0e-0000-4000-8000-000000000001";

interface Scenario {
  chunks?: string[];
  earlyChunks?: string[];
  askAfterFile?: string;
  finishAfterFile?: string;
  stopReason?: string;
  usage?: Record<string, number>;
  files?: Record<string, string>;
  asks?: { title?: string; kind?: string; rawInput?: unknown }[];
  narration?: string;
  readFile?: boolean;
  hang?: boolean;
  offered?: string[];
  signedInFile?: string;
  modelShape?: "grouped" | "models" | "deep";
  depth?: number;
  ignoreSwitch?: boolean;
  earlyChunk?: string;
  thought?: number;
  promptError?: number;
  openError?: number;
  openAsk?: boolean;
  switchAnswer?: "empty";
  drift?: string;
  openUpdate?: string;
  holdOutput?: number;
}

function setUp(t: import("node:test").TestContext, scenario: Scenario = {}) {
  const root = plainFolder("packdeck-agy-test-");
  // Helpers the stand-in started are stopped while its log still names them, before the folder goes. The folder goes
  // even when the log cannot be read: a line cut short, or setup that failed before its reader below was made.
  t.after(() => {
    try {
      for (const entry of entries()) if (entry.helper) try { process.kill(entry.helper); } catch { /* already gone */ }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  const homes = { packdeck: path.join(root, "library"), claude: path.join(root, "claude"), codex: path.join(root, "codex"), gemini: path.join(root, "gemini"), grok: path.join(root, "grok"), skillRoots: [] };
  const log = path.join(root, "agy.log");
  const scenarioFile = path.join(root, "scenario.json");
  const write = (next: Scenario) => fs.writeFileSync(scenarioFile, JSON.stringify({ chunks: [REPLY.slice(0, 20), REPLY.slice(20)], ...next, log }));
  write(scenario);
  const program = { command: process.execPath, args: [standIn, scenarioFile] };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome: path.join(root, "accounts"), agy: () => program });
  const entries = (): Record<string, any>[] => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
  const reads = () => entries().filter((entry) => entry.read).map((entry) => entry.read);
  const starts = () => entries().filter((entry) => entry.started);
  const prompts = () => reads().filter((message) => message.method === "session/prompt");
  // Every program the test started has exited, not only been told to: a process id that no longer answers.
  const exited = () => starts().every((entry) => {
    try {
      process.kill(entry.pid, 0);
      return false;
    } catch {
      return true;
    }
  });
  const runner = () => createRunner({ accounts: () => null, agy: () => program });
  return { root, homes, engine, program, entries, reads, starts, prompts, write, exited, runner };
}

function mixDraft(engine: ReturnType<typeof openEngine>) {
  const imported = engine.stageFolder(path.join(fixtures, "matt"));
  engine.validateDraft(imported.id, { selection: imported.choices.map((choice) => choice.code) });
  engine.confirmDraft(imported.id);
  engine.createProfile("Source");
  engine.addToProfile("Source", "matt");
  const mix = engine.stageMix("Mixed", ["Source"]);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  return { mix, shown, send: (extra: Partial<Parameters<typeof engine.send>[1]> = {}) => engine.send(mix.id, { agent: "antigravity", sha256: shown.sha256!, text: "Only testing skills", ...extra }) };
}

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const skill = (body: string) => `---\nname: release-notes\ndescription: Writes release notes from the git log.\n---\n\n# release-notes\n\n${body}`;
const saved = (engine: ReturnType<typeof openEngine>, id: string) => engine.inspectDraft(id) as unknown as { rounds: number; selection: unknown; sends?: Record<string, any>[]; preview: { checks: { blocked: boolean } } };
const until = async (what: () => boolean) => { while (!what()) await new Promise((resolve) => setTimeout(resolve, 20)); };

test("a Send runs the installed agy acp once, unchanged, in an empty scratch folder and records the reply", async (t) => {
  const { engine, entries, reads, starts, exited } = setUp(t, { usage: { inputTokens: 900, outputTokens: 20, totalTokens: 920 } });
  const previous = { GEMINI_API_KEY: process.env.GEMINI_API_KEY, GOOGLE_API_KEY: process.env.GOOGLE_API_KEY };
  process.env.GEMINI_API_KEY = "paid-key-1";
  process.env.GOOGLE_API_KEY = "paid-key-2";
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  const { mix, shown, send } = mixDraft(engine);
  const sent = await send();

  assert.equal(starts().length, 1);
  const [started] = starts();
  assert.deepEqual(started.started, ["acp"], "no flag replaces the agent, its tools or its settings");
  assert.deepEqual(started.cwdEntries, [], "the program starts in an empty folder");
  assert.ok(!fs.existsSync(started.cwd), "the scratch folder is gone afterwards");
  assert.deepEqual(started.env, { GEMINI_API_KEY: null, GOOGLE_API_KEY: null, HOME: process.env.HOME ?? null }, "keys that bill an API are not passed on; agy keeps the person's own home");

  const messages = reads();
  assert.deepEqual(messages.map((message) => message.method), ["initialize", "session/new", "session/prompt"]);
  assert.deepEqual(messages[0].params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  // The two can spell one folder differently: macOS and Linux report a program's folder by its real path, Windows as it
  // was given, short alias included. The folder is gone by now, so only its parent can still be resolved.
  const real = (folder: string) => path.join(fs.realpathSync.native(path.dirname(folder)), path.basename(folder));
  const { cwd, ...options } = messages[1].params;
  assert.equal(real(cwd), real(started.cwd));
  assert.deepEqual(options, { mcpServers: [] }, "no system prompt or option changes the agent");
  assert.deepEqual(messages[2].params, { sessionId: SESSION, prompt: [{ type: "text", text: shown.prompt!.text }, { type: "text", text: getPrompt("send-agent").text }] });
  assert.ok(entries().some((entry) => entry.inputEnded), "Packdeck ends the program's input once the reply is in");
  assert.ok(exited(), "the program has exited before the Send returns");

  assert.deepEqual(sent.draft.selection, ["S1"]);
  const [record] = saved(engine, mix.id).sends!;
  assert.deepEqual(record, {
    route: "antigravity",
    model: "gemini-4-hydrogen",
    prompt: { id: "send-agent", version: getPrompt("send-agent").version, sha256: sha(getPrompt("send-agent").text) },
    request: { prompt: { id: "mix", version: getPrompt("mix").version }, sha256: sha(shown.prompt!.text) },
    replySha256: sha(REPLY),
    usage: { input_tokens: 900, output_tokens: 20, total_tokens: 920 },
    sentAt: record.sentAt,
  });
});

test("a build and its fix are read from the files the agent writes, and a review is refused before it starts", async (t) => {
  const { engine, starts, prompts, write } = setUp(t);
  const build = engine.stageBuild("A skill that writes release notes from the git log", ["claude"], "skill");
  const shown = engine.draftRequest(build.id) as { prompt: { text: string }; sha256: string };
  write({ chunks: ["I wrote the skill."], files: { "release-notes/SKILL.md": skill(`Read the log${String.fromCodePoint(0x200b)} and write notes.\n`) } });
  await engine.send(build.id, { agent: "antigravity", sha256: shown.sha256 });
  const fix = engine.draftRequest(build.id, undefined, { fix: true }) as { prompt: { text: string }; sha256: string };
  write({ chunks: ["Fixed."], files: { "release-notes/SKILL.md": skill("Read the log and write notes.\n") } });
  await engine.send(build.id, { agent: "antigravity", sha256: fix.sha256, fix: true });
  assert.deepEqual(prompts().map((message) => message.params.prompt[0].text), [shown.prompt.text, fix.prompt.text]);
  const draft = saved(engine, build.id);
  assert.equal(draft.rounds, 2);
  assert.equal(draft.preview.checks.blocked, false);
  assert.deepEqual(draft.sends!.map((send) => [send.route, send.request.prompt.id]), [["antigravity", "build-skill"], ["antigravity", "fix-findings"]]);

  const started = starts().length;
  const security = engine.draftRequest(build.id, undefined, { review: "security" }) as { sha256: string };
  await assert.rejects(engine.send(build.id, { agent: "antigravity", sha256: security.sha256, review: "security" }), /a security-review request of a build draft is refused/);
  const imported = engine.stageFolder(path.join(fixtures, "matt"));
  const compatibility = engine.draftRequest(imported.id, undefined, { review: "compatibility" }) as { sha256: string };
  await assert.rejects(engine.send(imported.id, { agent: "antigravity", sha256: compatibility.sha256, review: "compatibility" }), /a compatibility-review request of an import draft is refused\. Send it through Codex, Grok Build or Claude Code/);
  assert.equal(starts().length, started);
});

// Intent: a person reads what a Send sends before they press it, their own copy of the added text included.
test("an edited send-agent text is shown with a build, fix or mix request and bound by its sha256", async (t) => {
  const { engine, prompts, starts, write } = setUp(t);
  const { send } = mixDraft(engine);
  const edit = (line: string) => engine.plugins.apply({ operations: [{ op: "set", id: "prompt:send-agent", key: "text", value: `${getPrompt("send-agent").text}\n${line}\n` }] });
  edit("Keep the reply short.");
  const mix = engine.stageMix("Second", ["Source"]);
  const shown = engine.draftRequest(mix.id, "Only testing skills") as { prompt: { text: string }; sha256: string; sendAgent?: { text: string } };
  assert.match(shown.sendAgent!.text, /Keep the reply short/);
  assert.equal(shown.sha256, sha(JSON.stringify([null, shown.prompt.text, shown.sendAgent!.text])));
  await assert.rejects(send(), /differs from the one shown/, "a request read before the edit is not sent");
  assert.equal(starts().length, 0);
  await engine.send(mix.id, { agent: "antigravity", sha256: shown.sha256, text: "Only testing skills" });
  assert.equal(prompts().at(-1)!.params.prompt[1].text, shown.sendAgent!.text);
  edit("Answer in English.");
  await assert.rejects(engine.send(mix.id, { agent: "antigravity", sha256: shown.sha256, text: "Only testing skills" }), /differs from the one shown/);
  assert.equal(starts().length, 1);

  const build = engine.stageBuild("A skill that writes release notes from the git log", ["claude"], "skill");
  assert.ok("sendAgent" in (engine.draftRequest(build.id) as object));
  write({ files: { "release-notes/SKILL.md": skill("Read the log and write notes.\n") } });
  await engine.send(build.id, { agent: "antigravity", sha256: (engine.draftRequest(build.id) as { sha256: string }).sha256 });
  assert.ok(!("sendAgent" in (engine.draftRequest(build.id, undefined, { review: "security" }) as object)), "a review never goes to Antigravity");
});

// Intent: PACK-163, the reply and the AI's thinking show while the program writes them; only the reply is checked.
test("message and thought chunks are passed on as they arrive, and narration before a tool call is not part of the reply", async (t) => {
  const { engine } = setUp(t, { thought: 5, narration: "I will look around first. " });
  const { mix, shown } = mixDraft(engine);
  const seen: Array<[string, string]> = [];
  const sent = await engine.send(mix.id, { agent: "antigravity", sha256: shown.sha256!, text: "Only testing skills", onText: (text, kind) => seen.push([kind, text]) });
  assert.deepEqual(seen.filter(([kind]) => kind === "thinking"), [["thinking", "ttttt"]]);
  assert.equal(seen.filter(([kind]) => kind === "reply").map(([, text]) => text).join(""), `I will look around first. ${REPLY}`);
  assert.deepEqual(sent.draft.selection, ["S1"]);
});

// Bounded check over every built-in prompt and an unknown one, against every draft kind and an unknown one:
// Antigravity takes exactly the four allowed pairs, none of a copied draft, and refuses every other before the
// program starts.
test("Antigravity takes only build-skill, build-plugin and fix-findings of a build draft and mix of a mix draft", async (t) => {
  const { runner, starts, write } = setUp(t);
  const allowed = new Set(["build-skill/build", "build-plugin/build", "fix-findings/build", "mix/mix"]);
  write({ chunks: ['{"ok":true}'] });
  let launched = 0;
  for (const prompt of [...listPrompts().map((prompt) => prompt.id), "unknown"]) {
    for (const draft of ["build", "mix", "import", "unknown"]) {
      for (const copied of [false, true]) {
        const what = `${prompt} of a ${copied ? "copied " : ""}${draft} draft`;
        const before = starts().length;
        const sending = runner().backend("antigravity").send({ system: "s", request: "Make a skill", purpose: { prompt, draft, copied } });
        if (allowed.has(`${prompt}/${draft}`) && !copied) {
          assert.equal((await sending).text, '{"ok":true}', what);
          launched++;
        } else {
          await assert.rejects(sending, /^PackdeckError: Antigravity takes only build, fix and mix requests of AI-built drafts, never reviews or imported or copied files/, what);
          assert.equal(starts().length, before, `${what} never starts the program`);
        }
      }
    }
  }
  assert.equal(launched, 4);
  await assert.rejects(runner().backend("antigravity").send({ system: "s", request: "r" }), /a request without a named prompt is refused/);
});

test("each permission question goes to the person, one at a time, and the program receives the option they chose", async (t) => {
  const { engine, entries, write, exited } = setUp(t);
  const build = engine.stageBuild("A skill that writes release notes from the git log", ["claude"], "skill");
  const shown = engine.draftRequest(build.id) as { sha256: string };
  const files = { "release-notes/SKILL.md": skill("Read the log and write notes.\n") };
  write({ chunks: ["Done."], files, asks: [{ title: `Write ${String.fromCodePoint(0x202e)}file`, kind: "edit", rawInput: { path: "release-notes/SKILL.md", text: "x".repeat(30_000) } }, { title: "Run a command", kind: "execute", rawInput: { command: "git log" } }] });
  const asked: PermissionAsk[] = [];
  let open = 0;
  await engine.send(build.id, {
    agent: "antigravity",
    sha256: shown.sha256,
    onPermission: async (ask) => {
      assert.equal(++open, 1, "one question is in front of the person at a time");
      asked.push(ask);
      await new Promise((resolve) => setImmediate(resolve));
      open--;
      return "yes";
    },
  });
  assert.equal(asked.length, 2);
  assert.equal(asked[0].title, "Write \\u202efile", "a hidden character is spelled out");
  assert.equal(asked[0].kind, "edit");
  assert.match(asked[0].detail, /^path: release-notes\/SKILL\.md\ntext: x+\n\[\d+ more characters are not shown; reject this if you cannot judge it\]$/);
  assert.equal(asked[1].detail, "command: git log");
  assert.deepEqual(asked[0].options, [{ id: "yes", name: "Allow", kind: "allow_once" }, { id: "no", name: "Reject", kind: "reject_once" }]);
  const answers = () => entries().filter((entry) => entry.permissionAnswer).map((entry) => entry.permissionAnswer);
  assert.deepEqual(answers(), [{ outcome: { outcome: "selected", optionId: "yes" } }, { outcome: { outcome: "selected", optionId: "yes" } }]);
  assert.equal(saved(engine, build.id).rounds, 1);
  assert.ok(exited());

  write({ chunks: ["Not done."], files, asks: [{ title: "Write file" }] });
  const mix = mixDraft(engine);
  await assert.rejects(mix.send({ onPermission: async () => "no" }));
  assert.deepEqual(answers().at(-1), { outcome: { outcome: "selected", optionId: "no" } });
  for (const [what, onPermission] of [
    ["an answer the program did not offer", async () => "something else"],
    ["no answer", async () => null],
    ["a question that fails", async () => { throw new Error("the window closed"); }],
    ["a question that throws at once", (): Promise<string | null> => { throw new Error("the window closed"); }],
  ] as const) {
    const before = answers().length;
    await assert.rejects(mix.send({ onPermission }));
    assert.deepEqual(answers().slice(before), [{ outcome: { outcome: "cancelled" } }], `${what} selects nothing`);
  }
});

test("with nobody to ask, the first permission question stops the Send with nothing applied", async (t) => {
  const { engine, entries, exited } = setUp(t, { asks: [{ title: "Write file" }] });
  const { mix, send } = mixDraft(engine);
  await assert.rejects(send(), /^PackdeckError: Antigravity asked for a permission and nothing here can show it to you; nothing was applied$/);
  assert.ok(!entries().some((entry) => entry.permissionAnswer?.outcome.outcome === "selected"), "Packdeck allows nothing on its own");
  assert.equal(saved(engine, mix.id).selection, null);
  assert.ok(exited());
});

test("a permission question while the session opens is answered as cancelled without asking, and a file read is refused", async (t) => {
  const { engine, entries, write } = setUp(t, { openAsk: true });
  const { send } = mixDraft(engine);
  let questions = 0;
  const onPermission = async () => { questions++; return "yes"; };
  await send({ onPermission });
  assert.deepEqual(entries().find((entry) => entry.openAnswer)?.openAnswer, { outcome: { outcome: "cancelled" } });
  assert.equal(questions, 0);

  write({ readFile: true });
  await send({ onPermission });
  assert.equal(entries().find((entry) => entry.readAnswer)?.readAnswer.code, -32601, "Packdeck offers no file access of its own");
});

// The panel holds the question until the person presses one of the program's choices.
test("the panel shows a Send's permission question and passes on the press that answers it", async (t) => {
  const { engine, entries } = setUp(t, { asks: [{ title: "Write file", kind: "edit", rawInput: { path: "a" } }] });
  const { mix, shown } = mixDraft(engine);
  const requests = createPanelRequests(engine);
  const sending = requests["packdeck.send"]({ id: mix.id, agent: "antigravity", request: shown.sha256!, text: "Only testing skills", send: "s1" });
  const status = () => requests["packdeck.send.status"]({ send: "s1" });
  await until(() => status().permission !== null);
  const question = status().permission!;
  assert.equal(question.title, "Write file");
  assert.equal(question.detail, "path: a");
  assert.deepEqual(requests["packdeck.send.permission"]({ send: "s1", number: question.number + 1, option: "yes" }), { answered: false }, "a press on a replaced question answers nothing");
  assert.ok(!entries().some((entry) => entry.permissionAnswer));
  assert.deepEqual(requests["packdeck.send.permission"]({ send: "s1", number: question.number, option: "yes" }), { answered: true });
  await sending;
  assert.deepEqual(entries().find((entry) => entry.permissionAnswer)?.permissionAnswer, { outcome: { outcome: "selected", optionId: "yes" } });
  assert.ok(engine.threads.get(mix.id)!.messages.some((message) => message.role === "event" && message.text === "You chose “Allow” when Antigravity asked: Write file"));
});

// Intent: createPanelRequests pushes active Send and waiting permission transitions for the tray, lists
// running Sends with accumulated live text and permission questions for a reopened window, and reports completion or
// cancellation outcomes through packdeck.send.status.
test("panel requests push active Send and permission transitions, list running Sends for reopen, and report outcomes on status", async (t) => {
  const { engine, entries, write } = setUp(t, {
    earlyChunks: ['{"selection":["S1"],'],
    asks: [{ title: "Write file", kind: "edit", rawInput: { path: "a" } }],
    chunks: ['"name":"Testing mix"}'],
  });
  const { mix, shown } = mixDraft(engine);
  const snapshots: Array<Array<{ send: string; permission: { number: number; title: string } | null; cancelling: boolean }>> = [];
  const requests = createPanelRequests(engine, {
    sends: (active) => snapshots.push(active.map((item) => ({ send: item.send, permission: item.permission, cancelling: item.cancelling }))),
  });
  const sending = requests["packdeck.send"]({ id: mix.id, agent: "antigravity", request: shown.sha256!, text: "Only testing skills", send: "s-live" });
  t.after(async () => {
    requests["packdeck.send.cancel"]({ send: "s-live" });
    await sending.catch(() => undefined);
  });
  await until(() => requests["packdeck.send.list"]()[0]?.permission !== null);

  const listed = requests["packdeck.send.list"]();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].send, "s-live");
  assert.equal(listed[0].target, mix.id);
  assert.equal(listed[0].scope, "draft");
  assert.equal(listed[0].label, "Antigravity");
  assert.equal(listed[0].request, shown.sha256);
  assert.equal(listed[0].reply, '{"selection":["S1"],');
  assert.equal(listed[0].permission?.title, "Write file");
  assert.equal(listed[0].permission?.detail, "path: a");

  const statusWhileRunning = requests["packdeck.send.status"]({ send: "s-live", since: listed[0].end });
  assert.equal(statusWhileRunning.running, true);
  assert.equal(statusWhileRunning.cancelling, false);
  assert.equal(statusWhileRunning.permission?.title, "Write file");

  assert.deepEqual(requests["packdeck.send.permission"]({ send: "s-live", number: listed[0].permission!.number, option: "yes" }), { answered: true });
  await sending;

  assert.deepEqual(requests["packdeck.send.list"](), []);
  const statusAfter = requests["packdeck.send.status"]({ send: "s-live", since: listed[0].end });
  assert.equal(statusAfter.running, false);
  assert.deepEqual(statusAfter.outcome, { status: "checked", label: "Antigravity" });
  assert.deepEqual(snapshots, [
    [{ send: "s-live", permission: null, cancelling: false }],
    [{ send: "s-live", permission: { number: 1, title: "Write file" }, cancelling: false }],
    [{ send: "s-live", permission: null, cancelling: false }],
    [],
  ]);
  assert.deepEqual(entries().find((entry) => entry.permissionAnswer)?.permissionAnswer, { outcome: { outcome: "selected", optionId: "yes" } });

  write({ asks: [{ title: "Run tool", kind: "execute", rawInput: { command: "pwd" } }] });
  const mix2 = engine.stageMix("Testing mix 2", ["Source"]);
  const shown2 = engine.draftRequest(mix2.id, "Only testing skills") as { sha256: string };
  const cancelledSend = requests["packdeck.send"]({ id: mix2.id, agent: "antigravity", request: shown2.sha256, text: "Only testing skills", send: "s-cancel" });
  t.after(async () => {
    requests["packdeck.send.cancel"]({ send: "s-cancel" });
    await cancelledSend.catch(() => undefined);
  });
  const settled = assert.rejects(cancelledSend, /Send cancelled/);
  await until(() => requests["packdeck.send.list"]()[0]?.permission !== null);
  assert.deepEqual(requests["packdeck.send.cancel"]({ send: "s-cancel" }), { cancelled: true });
  await settled;
  assert.deepEqual(requests["packdeck.send.list"](), []);
  assert.deepEqual(requests["packdeck.send.status"]({ send: "s-cancel" }).outcome, { status: "cancelled" });
});

test("a signed-out program and an unfinished or oversized reply are refused after one start and at most one prompt", async (t) => {
  const { engine, starts, prompts, write } = setUp(t);
  const { mix, send } = mixDraft(engine);
  const refused = async (scenario: Scenario, expected: RegExp, sent: number, extra: { model?: string } = {}) => {
    write(scenario);
    const before = { starts: starts().length, prompts: prompts().length };
    await assert.rejects(send(extra), expected);
    assert.deepEqual({ starts: starts().length - before.starts, prompts: prompts().length - before.prompts }, { starts: 1, prompts: sent }, String(expected));
  };
  await refused({ signedInFile: path.join(os.tmpdir(), `packdeck-never-signed-in-${process.pid}`) }, /^PackdeckError: Antigravity is not signed in; run agy in a terminal, sign in there, then Send again$/, 0);
  await refused({ openError: -32603 }, /refused to start the Send/, 0);
  await refused({ promptError: -32603 }, /stopped the Send with error -32603/, 1);
  await refused({ promptError: -32000 }, /Antigravity is not signed in/, 1);
  await refused({ stopReason: "max_tokens" }, /the reply was cut off/, 1);
  await refused({ stopReason: "refusal" }, /Antigravity refused the request/, 1);
  await refused({ chunks: ["x".repeat(70 * 1024)] }, /the reply is over 65536 bytes/, 1);
  await refused({ chunks: [] }, /the reply was empty/, 1);
  await refused({ chunks: ["not the object"] }, /invalid reply|JSON/, 1);
  await refused({ offered: ["gemini-4-hydrogen"] }, /Antigravity does not offer the model claude-6-sonnet on this sign-in; it offers gemini-4-hydrogen/, 0, { model: "claude-6-sonnet" });
  assert.equal(saved(engine, mix.id).selection, null);
});

test("the program's own words are never shown: only which step refused, with which error", async (t) => {
  const { engine, write } = setUp(t);
  const { send } = mixDraft(engine);
  write({ openError: -32603 });
  await assert.rejects(send(), /^PackdeckError: Antigravity refused to start the Send \(error -32603\); check that agy runs in a terminal$/);
  write({ promptError: -32603 });
  await assert.rejects(send(), /^PackdeckError: Antigravity stopped the Send with error -32603$/);
});

test("Packdeck starts no sign-in for Antigravity", (t) => {
  const { engine, starts } = setUp(t);
  assert.throws(() => engine.connect("antigravity", {} as never), /^PackdeckError: Packdeck does not sign in to Antigravity; run agy in a terminal and sign in there$/);
  assert.deepEqual(starts(), []);
});

test("a cancel before the prompt sends none, and output held open after the program stops is refused", async (t) => {
  const { engine, runner, starts, prompts, write, exited } = setUp(t);
  const cancelled = new AbortController();
  cancelled.abort();
  const mixRequest = { system: "s", request: "r", purpose: { prompt: "mix", draft: "mix" } };
  await assert.rejects(runner().backend("antigravity").send({ ...mixRequest, signal: cancelled.signal }), /^PackdeckError: Send cancelled$/);
  assert.deepEqual(starts(), [], "no program started");
  const cancelling = new AbortController();
  await assert.rejects(runner().backend("antigravity").send({ ...mixRequest, signal: cancelling.signal, beforeCall: () => cancelling.abort() }), /^PackdeckError: Send cancelled$/);
  assert.deepEqual(prompts(), [], "no prompt is written");
  assert.ok(exited());

  // Output a helper keeps open past the wait may hold more of the answer, so none of it is used. On Windows the
  // output ends when the program exits, whoever else holds it, so only macOS and Linux can show this.
  if (process.platform !== "win32") {
    const { mix, send } = mixDraft(engine);
    write({ holdOutput: 15_000 });
    const unread = /^PackdeckError: Antigravity kept its output open after it stopped; Packdeck stopped reading it and used nothing$/;
    await assert.rejects(send(), (error) => error instanceof StopNotConfirmed && unread.test(String(error)));
    assert.equal(saved(engine, mix.id).selection, null);

    // A Send cancelled while the output stays open reports that the stop is unconfirmed, not only the cancel, so
    // the app can say so before it closes.
    write({ holdOutput: 15_000, hang: true });
    const stopping = new AbortController();
    const before = prompts().length;
    const running = send({ signal: stopping.signal });
    await until(() => prompts().length > before);
    stopping.abort();
    await assert.rejects(running, (error) => error instanceof StopNotConfirmed && unread.test(String(error)));
  }
});

test("cancelling the draft or the time limit stops a running Antigravity Send, its open question and the program", async (t) => {
  const { engine, entries, reads, starts, prompts, write, exited } = setUp(t, { asks: [{ title: "Write file" }] });
  const { mix, send } = mixDraft(engine);
  let closed = false;
  const running = send({ timeoutMs: 20_000, onPermission: (_ask, over) => new Promise((resolve) => over.addEventListener("abort", () => { closed = true; resolve("yes"); })) });
  await until(() => prompts().length > 0);
  engine.cancelDraft(mix.id);
  await assert.rejects(running, /Send cancelled: the draft was cancelled/);
  assert.ok(closed, "the question closes");
  assert.ok(!entries().some((entry) => entry.permissionAnswer?.outcome.outcome === "selected"), "a choice made as the Send stops is not passed on");
  assert.ok(reads().some((message) => message.method === "session/cancel"));
  assert.ok(entries().some((entry) => entry.inputEnded));

  write({ hang: true });
  const second = engine.stageMix("Second", ["Source"]);
  const shown = engine.draftRequest(second.id, "Only testing skills");
  const before = { starts: starts().length, reads: reads().length };
  await assert.rejects(engine.send(second.id, { agent: "antigravity", sha256: shown.sha256!, text: "Only testing skills", timeoutMs: 8000 }), /Send timed out after 8 seconds$/);
  assert.equal(starts().length, before.starts + 1, "the program started");
  assert.deepEqual(reads().slice(before.reads).map((message) => message.method), ["initialize", "session/new", "session/prompt", "session/cancel"]);
  assert.ok(exited(), "each program has exited");
  assert.equal(saved(engine, second.id).selection, null);
});

test("routes show Antigravity ready when its program is installed and off when it is not, and start nothing", async (t) => {
  const { homes, engine, starts } = setUp(t);
  const row = (await engine.routes()).find((route) => route.agent === "antigravity")!;
  assert.equal(row.state, "ready");
  assert.equal(row.route, "antigravity");
  const missing = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, agy: () => null });
  const off = (await missing.routes()).find((route) => route.agent === "antigravity")!;
  assert.equal(off.state, "off");
  assert.match(off.note, /agy\) was not found/);
  assert.deepEqual(starts(), []);
});

test("--model switches the session's model through its model option or the older model choice, and a program that does not switch is refused", async (t) => {
  const { engine, reads, write } = setUp(t);
  const { mix, send } = mixDraft(engine);
  const recorded = () => saved(engine, mix.id).sends!.at(-1)!.model;
  const switches = () => reads().filter((message) => message.method === "session/set_config_option" || message.method === "session/set_model");

  write({ offered: ["gemini-4-hydrogen", "gemini-4-neon"] });
  await send({ model: "gemini-4-neon" });
  assert.deepEqual(switches().at(-1), { jsonrpc: "2.0", id: switches().at(-1).id, method: "session/set_config_option", params: { sessionId: SESSION, configId: "model", value: "gemini-4-neon" } });
  assert.equal(recorded(), "gemini-4-neon");

  write({ offered: ["gemini-4-hydrogen", "gemini-4-neon"], modelShape: "grouped" });
  await send({ model: "gemini-4-neon" });
  assert.deepEqual(switches().at(-1).params, { sessionId: SESSION, configId: "llm", value: "gemini-4-neon" });
  assert.equal(recorded(), "gemini-4-neon");
  write({ offered: ["gemini-4-hydrogen", "gemini-4-neon"], modelShape: "grouped" });
  await send();
  assert.equal(recorded(), "gemini-4-hydrogen", "with no --model the program's own choice is recorded");

  write({ offered: ["gemini-4-hydrogen", "gemini-4-neon"], modelShape: "models" });
  await send({ model: "gemini-4-neon" });
  assert.deepEqual(switches().at(-1).params, { sessionId: SESSION, modelId: "gemini-4-neon" });
  assert.equal(recorded(), "gemini-4-neon");

  const sends = saved(engine, mix.id).sends!.length;
  for (const modelShape of [undefined, "models"] as const) {
    write({ offered: ["gemini-4-hydrogen", "gemini-4-neon"], modelShape, ignoreSwitch: true });
    await assert.rejects(send({ model: "gemini-4-neon" }), /^PackdeckError: Antigravity did not switch to the model gemini-4-neon$/, modelShape ?? "option");
  }
  write({ offered: ["gemini-4-hydrogen", "gemini-4-neon"], switchAnswer: "empty" });
  await assert.rejects(send({ model: "gemini-4-neon" }), /^PackdeckError: Antigravity did not confirm the model gemini-4-neon$/, "a model option answer that names no model");
  write({ offered: ["gemini-4-hydrogen", "gemini-4-neon"], openUpdate: "gemini-4-neon" });
  await assert.rejects(send({ model: "gemini-4-hydrogen" }), /^PackdeckError: Antigravity did not switch to the model gemini-4-hydrogen$/, "a model report right behind the session's answer");
  write({ offered: ["gemini-4-hydrogen", "gemini-4-neon"], drift: "gemini-4-neon" });
  await assert.rejects(send({ model: "gemini-4-hydrogen" }), /^PackdeckError: Antigravity did not switch to the model gemini-4-hydrogen$/, "a model asked for that the session already ran, then left");
  assert.equal(saved(engine, mix.id).sends!.length, sends, "a Send on the wrong model is not recorded");
  write({ offered: ["gemini-4-hydrogen", "gemini-4-neon"], openUpdate: "gemini-4-neon" });
  await send();
  assert.equal(recorded(), "gemini-4-neon", "the model reported right behind the session's answer is the one recorded");

  // A program's own model option nested far deeper than its groups: its values are not read, and the Send,
  // its stop and its clean-up go on as usual instead of failing outside them.
  write({ offered: ["gemini-4-hydrogen"], modelShape: "deep", depth: 20_000 });
  // A refused Send leaves no wait of its own behind, which would hold the command open for minutes.
  const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length;
  const waitsBefore = timers();
  await assert.rejects(send({ model: "gemini-4-neon" }), /^PackdeckError: Antigravity does not offer the model gemini-4-neon on this sign-in$/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(timers(), waitsBefore, "the refused Send left a timer running");
  await send();
  assert.equal(recorded(), "gemini-4-hydrogen");
});

test("a reply chunk the program sends before the prompt is not part of the reply", async (t) => {
  const { engine } = setUp(t, { earlyChunk: "Welcome back. ", offered: ["gemini-4-hydrogen", "gemini-4-neon"] });
  const { send } = mixDraft(engine);
  const sent = await send({ model: "gemini-4-neon" });
  assert.deepEqual(sent.draft.selection, ["S1"]);
});

test("a message too long for the reply limit stops the program", async (t) => {
  const { engine, starts } = setUp(t, { thought: 9 * 1024 * 1024 });
  const { mix, send } = mixDraft(engine);
  await assert.rejects(send(), /^PackdeckError: Antigravity sent a message over 8388608 characters, or over 134217728 in all; Packdeck stopped it$/);
  assert.equal(starts().length, 1);
  assert.equal(saved(engine, mix.id).selection, null);
});

test("findAgy reads Windows variables without regard to case and takes a quoted search path entry", (t) => {
  const root = plainFolder("packdeck-find-agy-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installed = path.join(root, "Local", "agy", "bin");
  const listed = path.join(root, "Program Files", "agy");
  for (const dir of [installed, listed]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "agy.exe"), "");
  }
  const home = path.join(root, "home");
  assert.equal(findAgy({ USERPROFILE: home, LocalAppData: path.join(root, "Local") }, "win32")?.command, path.join(installed, "agy.exe"));
  assert.equal(findAgy({ USERPROFILE: home, Path: `${path.join(root, "none")};"${listed}"` }, "win32")?.command, path.join(listed, "agy.exe"));
  assert.equal(findAgy({ USERPROFILE: home, Path: path.join(root, "none") }, "win32"), null);
});
