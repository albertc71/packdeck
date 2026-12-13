// Intent: the approved plan's part 3 (Send builds and mixes through the installed Antigravity): Packdeck runs
// the installed agy acp once per Send in a folder of its own with default customizations off, no tool servers,
// no file or terminal access and every permission refused, in an empty scratch folder; one session, one
// prompt, then the program stops. Antigravity takes build-skill, build-plugin, mix and fix-findings of a build
// draft only; security review, compatibility review and fixes of imported drafts are refused, as Infinitary
// keeps Antigravity off untrusted readers. The person's Google sign-in stays with the program.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openAccounts } from "../src/accounts.ts";
import { createRunner } from "../src/ai-runner.ts";
import { findAgy } from "../src/antigravity.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { getPrompt, listPrompts } from "../src/prompts.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, "fixtures");
const standIn = path.join(here, "agy-stand-in.mjs");
const REPLY = '{"selection":["S1"],"name":"Testing mix"}';

interface Scenario {
  version?: string;
  chunks?: string[];
  stopReason?: string;
  usage?: Record<string, number>;
  ask?: "permission" | "tool" | "read-file";
  hang?: boolean;
  offered?: string[];
  signedInFile?: string;
  loginExit?: number;
  loginSays?: string;
  modelShape?: "grouped" | "models" | "deep";
  depth?: number;
  ignoreSwitch?: boolean;
  earlyChunk?: string;
  thought?: number;
  promptError?: number;
  openError?: number;
  hangOpen?: boolean;
  openAsk?: "tool" | "permission";
  switchAnswer?: "empty";
  drift?: string;
  lateTool?: boolean;
  hangClose?: boolean;
  openUpdate?: string;
  holdOutput?: number;
}

function setUp(t: import("node:test").TestContext, scenario: Scenario = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-agy-test-"));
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
  const accountsHome = path.join(root, "accounts");
  const log = path.join(root, "agy.log");
  const scenarioFile = path.join(root, "scenario.json");
  const write = (next: Scenario) => fs.writeFileSync(scenarioFile, JSON.stringify({ chunks: [REPLY.slice(0, 20), REPLY.slice(20)], ...next, log }));
  write(scenario);
  const program = { command: process.execPath, args: [standIn, scenarioFile] };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, agy: () => program });
  const entries = (): Record<string, any>[] => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
  const reads = () => entries().filter((entry) => entry.read).map((entry) => entry.read);
  // Every program the test started has exited, not only been told to: a process id that no longer answers.
  const exited = () => entries().filter((entry) => entry.started).every((entry) => {
    try {
      process.kill(entry.pid, 0);
      return false;
    } catch {
      return true;
    }
  });
  return { root, homes, accountsHome, engine, program, entries, reads, write, log, exited };
}

function mixDraft(engine: ReturnType<typeof openEngine>) {
  const imported = engine.stageFolder(path.join(fixtures, "matt"));
  engine.validateDraft(imported.id, { selection: imported.choices.map((choice) => choice.code) });
  engine.confirmDraft(imported.id);
  engine.createProfile("Source");
  engine.addToProfile("Source", "matt");
  const mix = engine.stageMix("Mixed", ["Source"]);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  return { mix, shown, send: (extra: { timeoutMs?: number; model?: string } = {}) => engine.send(mix.id, { agent: "antigravity", sha256: shown.sha256!, text: "Only testing skills", ...extra }) };
}

function sha(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

test.skip("an Antigravity Send runs agy acp once in Packdeck's own folder, with its tools and customizations off, and records the reply", async (t) => {
  const { accountsHome, engine, entries, reads, exited } = setUp(t, { usage: { inputTokens: 900, outputTokens: 20, totalTokens: 920 } });
  const previous = { GEMINI_API_KEY: process.env.GEMINI_API_KEY, GOOGLE_API_KEY: process.env.GOOGLE_API_KEY };
  process.env.GEMINI_API_KEY = "paid-key-1";
  process.env.GOOGLE_API_KEY = "paid-key-2";
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  const { mix, shown, send } = mixDraft(engine);
  const sent = await send();

  const folder = path.join(accountsHome, "antigravity");
  const [started] = entries();
  assert.deepEqual(started.started, ["acp", "--gemini-dir", folder, "--agent", "packdeck-send", "--include-default-customizations=false", "--disable-telemetry"]);
  assert.deepEqual(started.cwdEntries, [], "the program starts in an empty folder");
  assert.ok(!started.cwd.startsWith(accountsHome) && !fs.existsSync(started.cwd), "the scratch folder is outside Packdeck's folders and gone afterwards");
  assert.equal(started.agent, `---\nname: packdeck-send\ndescription: Answers one Packdeck request with one JSON object.\nexcludeDefaultComponents: true\ninheritCustomizations: false\ninheritMcp: false\n---\n${getPrompt("send").text}\n`);
  assert.deepEqual(started.env, { GEMINI_API_KEY: null, GOOGLE_API_KEY: null, AGY_CLI_DISABLE_AUTO_UPDATE: "1", AGY_CLI_HIDE_ACCOUNT_INFO: "1" });

  const messages = reads();
  assert.deepEqual(messages.map((message) => message.method), ["initialize", "session/new", "session/prompt"]);
  assert.deepEqual(messages[0].params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  assert.deepEqual(messages[1].params, { cwd: started.cwd, mcpServers: [] });
  assert.deepEqual(messages[2].params.prompt, [{ type: "text", text: shown.prompt!.text }]);
  assert.ok(entries().some((entry) => entry.inputEnded), "Packdeck ends the program's input once the reply is in");
  assert.ok(exited(), "the program has exited before the Send returns");

  assert.deepEqual(sent.draft.selection, ["S1"]);
  const saved = engine.inspectDraft(mix.id) as unknown as { sends: Record<string, unknown>[] };
  assert.deepEqual(saved.sends, [{
    route: "antigravity",
    model: "gemini-4-hydrogen",
    prompt: { id: "send", version: getPrompt("send").version, sha256: sha(getPrompt("send").text) },
    request: { prompt: { id: "mix", version: getPrompt("mix").version }, sha256: sha(shown.prompt!.text) },
    replySha256: sha(REPLY),
    usage: { input_tokens: 900, output_tokens: 20, total_tokens: 920 },
    sentAt: saved.sends[0].sentAt,
  }]);
});

// Intent: PACK-163, the reply and the AI's thinking show while the program writes them; only the reply is checked.
test.skip("an Antigravity Send passes its message and thought chunks on as they arrive and checks only the message", async (t) => {
  const { engine } = setUp(t, { thought: 5 });
  const { mix, shown } = mixDraft(engine);
  const seen: Array<[string, string]> = [];
  const sent = await engine.send(mix.id, { agent: "antigravity", sha256: shown.sha256!, text: "Only testing skills", onText: (text, kind) => seen.push([kind, text]) });
  assert.deepEqual(seen.filter(([kind]) => kind === "thinking"), [["thinking", "ttttt"]]);
  assert.equal(seen.filter(([kind]) => kind === "reply").map(([, text]) => text).join(""), REPLY);
  assert.deepEqual(sent.draft.selection, ["S1"]);
});

// Bounded check over every built-in prompt and an unknown one, against every draft kind and an unknown one:
// Antigravity takes exactly the four allowed pairs, and refuses every other before the program starts.
test.skip("Antigravity takes only build-skill, build-plugin and fix-findings of a build draft and mix of a mix draft", async (t) => {
  const { accountsHome, homes, program, entries, write } = setUp(t);
  const runner = createRunner({ accounts: () => openAccounts(accountsHome, homes.packdeck), agy: () => program });
  const allowed = new Set(["build-skill/build", "build-plugin/build", "fix-findings/build", "mix/mix"]);
  const prompts = [...listPrompts().map((prompt) => prompt.id), "unknown"];
  const drafts = ["build", "mix", "import", "unknown"];
  let launched = 0;
  for (const prompt of prompts) {
    for (const draft of drafts) {
      write({ chunks: ['{"ok":true}'] });
      const before = entries().length;
      const sending = runner.backend("antigravity").send({ system: getPrompt("send").text, request: "Make a skill", purpose: { prompt, draft } });
      if (allowed.has(`${prompt}/${draft}`)) {
        assert.equal((await sending).text, '{"ok":true}', `${prompt} of a ${draft} draft`);
        launched++;
      } else {
        await assert.rejects(sending, /^PackdeckError: Antigravity takes only build, fix and mix requests of AI-built drafts, never reviews or imported files/, `${prompt} of a ${draft} draft`);
        assert.equal(entries().length, before, `${prompt} of a ${draft} draft never starts the program`);
      }
    }
  }
  assert.equal(launched, 4);
  await assert.rejects(runner.backend("antigravity").send({ system: "s", request: "r" }), /a request without a named prompt is refused/);
});

// The engine names each request's prompt and draft kind to the route: a build draft's build and fix requests reach
// Antigravity and are recorded, and a review of a build or an import is refused before the program starts.
test.skip("an Antigravity Send takes a build draft's build and fix requests and refuses a review before the program starts", async (t) => {
  const { engine, entries, reads, write } = setUp(t);
  const skill = (body: string) => `---\nname: release-notes\ndescription: Writes release notes from the git log.\n---\n\n# release-notes\n\n${body}`;
  const hidden = JSON.stringify({ name: "release-notes", description: "Writes release notes.", files: [{ path: "release-notes/SKILL.md", text: skill(`Read the log${String.fromCodePoint(0x200b)} and write notes.\n`) }] });
  const fixed = JSON.stringify({ fix: true, name: "release-notes", description: "Writes release notes.", files: [{ path: "release-notes/SKILL.md", text: skill("Read the log and write notes.\n") }] });
  const build = engine.stageBuild("A skill that writes release notes from the git log", ["claude"], "skill");
  const shown = engine.draftRequest(build.id) as { prompt: { text: string }; sha256: string };
  write({ chunks: [hidden.slice(0, 40), hidden.slice(40)] });
  await engine.send(build.id, { agent: "antigravity", sha256: shown.sha256 });
  const fix = engine.draftRequest(build.id, undefined, { fix: true }) as { prompt: { text: string }; sha256: string };
  write({ chunks: [fixed] });
  await engine.send(build.id, { agent: "antigravity", sha256: fix.sha256, fix: true });
  assert.deepEqual(reads().filter((message) => message.method === "session/prompt").map((message) => message.params.prompt[0].text), [shown.prompt.text, fix.prompt.text]);
  const saved = engine.inspectDraft(build.id) as unknown as { rounds: number; preview: { checks: { blocked: boolean } }; sends: { route: string; request: { prompt: { id: string }; sha256: string }; replySha256: string }[] };
  assert.equal(saved.rounds, 2);
  assert.equal(saved.preview.checks.blocked, false);
  assert.deepEqual(saved.sends.map((send) => [send.route, send.request.prompt.id, send.request.sha256, send.replySha256]), [
    ["antigravity", "build-skill", sha(shown.prompt.text), sha(hidden)],
    ["antigravity", "fix-findings", sha(fix.prompt.text), sha(fixed)],
  ]);

  const started = entries().filter((entry) => entry.started).length;
  const security = engine.draftRequest(build.id, undefined, { review: "security" }) as { sha256: string };
  await assert.rejects(engine.send(build.id, { agent: "antigravity", sha256: security.sha256, review: "security" }), /a security-review request of a build draft is refused/);
  const imported = engine.stageFolder(path.join(fixtures, "matt"));
  const compatibility = engine.draftRequest(imported.id, undefined, { review: "compatibility" }) as { sha256: string };
  await assert.rejects(engine.send(imported.id, { agent: "antigravity", sha256: compatibility.sha256, review: "compatibility" }), /a compatibility-review request of an import draft is refused\. Send it through Codex, Grok Build or Claude Code/);
  assert.equal(entries().filter((entry) => entry.started).length, started);
  assert.equal((engine.inspectDraft(build.id) as unknown as { sends: unknown[] }).sends.length, 2);
});

test.skip("each review and a fix of an imported draft is refused before the program starts", async (t) => {
  const { accountsHome, homes, program, entries } = setUp(t);
  const runner = createRunner({ accounts: () => openAccounts(accountsHome, homes.packdeck), agy: () => program });
  for (const purpose of [{ prompt: "security-review", draft: "import" }, { prompt: "compatibility-review", draft: "import" }, { prompt: "fix-findings", draft: "import" }]) {
    await assert.rejects(runner.backend("antigravity").send({ system: "s", request: "Review these files", purpose }), new RegExp(`a ${purpose.prompt} request of an import draft is refused`));
  }
  assert.deepEqual(entries(), []);
  assert.equal(fs.existsSync(path.join(accountsHome, "antigravity")), false, "nothing is made for a refused Send");
});

test.skip("a permission question is refused with the program's reject option and stops the Send with nothing applied", async (t) => {
  const { engine, entries, exited } = setUp(t, { ask: "permission" });
  const { mix, send } = mixDraft(engine);
  await assert.rejects(send({ timeoutMs: 8000 }), /Antigravity tried to use a tool; Packdeck refused it and stopped the Send/);
  assert.deepEqual(entries().find((entry) => entry.permissionAnswer)?.permissionAnswer, { outcome: { outcome: "selected", optionId: "no" } });
  assert.ok(entries().some((entry) => entry.read?.method === "session/cancel"), "the running prompt is cancelled");
  assert.ok(exited(), "the program has exited");
  assert.equal((engine.inspectDraft(mix.id) as { selection: unknown }).selection, null);
});

test.skip("a tool call or a file read the program reports stops the Send", async (t) => {
  const { engine, entries, write, exited } = setUp(t, { ask: "tool" });
  const { mix, send } = mixDraft(engine);
  await assert.rejects(send({ timeoutMs: 8000 }), /Antigravity tried to use a tool/);
  write({ ask: "read-file" });
  await assert.rejects(send({ timeoutMs: 8000 }), /Antigravity tried to use a tool/);
  const answer = entries().find((entry) => entry.readAnswer)?.readAnswer;
  assert.equal(answer.code, -32601, "a file read is answered with a refusal, never the file");
  assert.ok(exited(), "each program has exited");
  assert.equal((engine.inspectDraft(mix.id) as { selection: unknown }).selection, null);
});

// Intent: the approved stop rules: a tool report or a permission question stops the Send before the prompt
// is written, even one sent while the session opens, and one sent while the program stops undoes the reply.
test.skip("a tool report or a permission question while the session opens sends no prompt, nor does a cancel just before it, and one while the program stops saves no reply", async (t) => {
  const { accountsHome, homes, program, engine, entries, reads, write, exited } = setUp(t, { openAsk: "tool" });
  const { mix, send } = mixDraft(engine);
  // These Sends take the default time limit, since the limit is not what this test checks: on Windows each Send's
  // folder checks start PowerShell twice before the program starts, which on a loaded machine can outlast a short
  // limit. A Send that goes on past a tool report still fails here at once, as the stand-in answers every step.
  await assert.rejects(send(), /^PackdeckError: Antigravity tried to use a tool/);
  write({ openAsk: "permission" });
  await assert.rejects(send(), /^PackdeckError: Antigravity tried to use a tool/);
  write({});
  const runner = createRunner({ accounts: () => openAccounts(accountsHome, homes.packdeck), agy: () => program });
  const cancelling = new AbortController();
  await assert.rejects(runner.backend("antigravity").send({ system: "s", request: "r", purpose: { prompt: "mix", draft: "mix" }, signal: cancelling.signal, beforeCall: () => cancelling.abort() }), /^PackdeckError: Send cancelled$/);
  assert.ok(!reads().some((message) => message.method === "session/prompt"), "no prompt is written");
  write({ lateTool: true });
  await assert.rejects(send(), /^PackdeckError: Antigravity tried to use a tool/);

  // Output a helper keeps open past the wait may still hold a tool report, so neither a Send nor a sign-in
  // check takes its answer. On Windows the output ends when the program exits, whoever else holds it, so
  // only macOS and Linux can show this.
  if (process.platform !== "win32") {
    write({ holdOutput: 15_000 });
    await assert.rejects(send(), /^PackdeckError: Antigravity kept its output open after it stopped; Packdeck stopped reading it and used nothing$/);
    await assert.rejects(engine.connectAntigravity(new AbortController().signal), /^PackdeckError: Antigravity kept its output open after it stopped/);
  }
  assert.ok(exited(), "each program has exited");
  assert.equal((engine.inspectDraft(mix.id) as { selection: unknown }).selection, null);
});

test.skip("a signed-out program, an old one and an unfinished or oversized reply are refused with plain words", async (t) => {
  const { engine, reads, write } = setUp(t, { signedInFile: path.join(os.tmpdir(), `packdeck-never-signed-in-${process.pid}`) });
  const { mix, send } = mixDraft(engine);
  const signedOut = await send().then(() => null, (error: Error) => error.message);
  assert.equal(signedOut, "Antigravity is not signed in; run packdeck account connect antigravity", "the program's own words are never shown");

  write({ version: "1.5.6" });
  const before = reads().length;
  await assert.rejects(send(), /^PackdeckError: Antigravity 1\.5\.6 is too old for Send; update agy to 1\.5\.20 or later$/);
  assert.deepEqual(reads().slice(before).map((message) => message.method), ["initialize"]);

  write({ stopReason: "max_tokens" });
  await assert.rejects(send(), /the reply was cut off/);
  write({ stopReason: "refusal" });
  await assert.rejects(send(), /Antigravity refused the request/);
  write({ chunks: ["x".repeat(70 * 1024)] });
  await assert.rejects(send(), /the reply is over 65536 bytes/);
  write({ offered: ["gemini-4-hydrogen"] });
  await assert.rejects(send({ model: "claude-6-sonnet" }), /Antigravity does not offer the model claude-6-sonnet on this sign-in; it offers gemini-4-hydrogen/);
  assert.equal((engine.inspectDraft(mix.id) as { selection: unknown }).selection, null);
});

test.skip("cancelling the draft or the time limit stops a running Antigravity Send and the program", async (t) => {
  const { engine, entries, reads, exited } = setUp(t, { hang: true });
  const { mix, send } = mixDraft(engine);
  const running = send({ timeoutMs: 20_000 });
  while (!reads().some((message) => message.method === "session/prompt")) await new Promise((resolve) => setTimeout(resolve, 20));
  engine.cancelDraft(mix.id);
  await assert.rejects(running, /Send cancelled: the draft was cancelled/);
  assert.ok(reads().some((message) => message.method === "session/cancel"));
  assert.ok(entries().some((entry) => entry.inputEnded));

  // The limit is long enough for the folder checks before the program starts, so the time runs out while the
  // program is answering, and it is stopped there.
  const second = engine.stageMix("Second", ["Source"]);
  const shown = engine.draftRequest(second.id, "Only testing skills");
  const startedBefore = entries().filter((entry) => entry.started).length;
  const readsBefore = reads().length;
  await assert.rejects(engine.send(second.id, { agent: "antigravity", sha256: shown.sha256!, text: "Only testing skills", timeoutMs: 8000 }), /Send timed out after 8 seconds$/);
  assert.equal(entries().filter((entry) => entry.started).length, startedBefore + 1, "the program started");
  assert.deepEqual(reads().slice(readsBefore).map((message) => message.method), ["initialize", "session/new", "session/prompt", "session/cancel"]);
  assert.equal(entries().filter((entry) => entry.inputEnded).length, 2, "the program is stopped");
  assert.ok(exited(), "each program has exited");
  assert.equal((engine.inspectDraft(second.id) as { selection: unknown }).selection, null);
});

test.skip("routes show Antigravity ready when its program is installed and off when it is not", async (t) => {
  const { homes, accountsHome, program } = setUp(t);
  const found = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, agy: () => program });
  const row = (await found.routes()).find((route) => route.agent === "antigravity")!;
  assert.equal(row.state, "ready");
  assert.equal(row.route, "antigravity");
  const missing = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, agy: () => null });
  const off = (await missing.routes()).find((route) => route.agent === "antigravity")!;
  assert.equal(off.state, "off");
  assert.match(off.note, /agy\) was not found/);
});

// Intent: part 1's rule that an accounts folder another account may open is refused, which the Antigravity
// folder inside it keeps: the route says so instead of reading ready, and nothing is changed.
test.skip("routes show Antigravity off when the accounts folder or its Antigravity folder may be opened by other accounts", async (t) => {
  const { homes, accountsHome, program } = setUp(t);
  const icacls = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
  const open = (target: string) => {
    if (process.platform === "win32") assert.equal(spawnSync(icacls, [target, "/grant", "*S-1-1-0:(R)"]).status, 0);
    else fs.chmodSync(target, 0o755);
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, agy: () => program });
  const row = async () => (await engine.routes()).find((route) => route.agent === "antigravity")!;
  const folder = openAccounts(accountsHome, homes.packdeck).antigravityFolder();
  assert.equal((await row()).state, "ready");
  for (const target of [folder, accountsHome]) {
    open(target);
    assert.equal((await row()).state, "off", target);
    assert.match((await row()).note, /can be opened by other/, target);
  }
});

// Intent: part 1's rule that an accounts folder another account may open is refused: a Send or a connect
// refuses it before making anything inside it.
test.skip("a Send or a connect refuses an accounts folder other accounts may open before making the Antigravity folder", async (t) => {
  const { accountsHome, engine, entries } = setUp(t);
  const { send } = mixDraft(engine);
  fs.mkdirSync(accountsHome);
  if (process.platform === "win32") assert.equal(spawnSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"), [accountsHome, "/grant", "*S-1-1-0:(R)"]).status, 0);
  else fs.chmodSync(accountsHome, 0o755);
  await assert.rejects(send(), /can be opened by other/);
  await assert.rejects(engine.connectAntigravity(new AbortController().signal), /can be opened by other/);
  assert.equal(fs.existsSync(path.join(accountsHome, "antigravity")), false, "nothing is made inside the refused folder");
  assert.deepEqual(entries(), [], "no program started");
});

test.skip("--model switches the session's model through its model option or the older model choice, and a program that does not switch is refused", async (t) => {
  const { engine, reads, write } = setUp(t);
  const { mix, send } = mixDraft(engine);
  const recorded = () => (engine.inspectDraft(mix.id) as unknown as { sends: { model: string }[] }).sends.at(-1)!.model;
  const switches = () => reads().filter((message) => message.method === "session/set_config_option" || message.method === "session/set_model");

  write({ offered: ["gemini-4-hydrogen", "gemini-4-neon"] });
  await send({ model: "gemini-4-neon" });
  assert.deepEqual(switches().at(-1), { jsonrpc: "2.0", id: switches().at(-1).id, method: "session/set_config_option", params: { sessionId: "6d1f6f0e-0000-4000-8000-000000000001", configId: "model", value: "gemini-4-neon" } });
  assert.equal(recorded(), "gemini-4-neon");

  write({ offered: ["gemini-4-hydrogen", "gemini-4-neon"], modelShape: "grouped" });
  await send({ model: "gemini-4-neon" });
  assert.deepEqual(switches().at(-1).params, { sessionId: "6d1f6f0e-0000-4000-8000-000000000001", configId: "llm", value: "gemini-4-neon" });
  assert.equal(recorded(), "gemini-4-neon");
  write({ offered: ["gemini-4-hydrogen", "gemini-4-neon"], modelShape: "grouped" });
  await send();
  assert.equal(recorded(), "gemini-4-hydrogen", "with no --model the program's own choice is recorded");

  write({ offered: ["gemini-4-hydrogen", "gemini-4-neon"], modelShape: "models" });
  await send({ model: "gemini-4-neon" });
  assert.deepEqual(switches().at(-1).params, { sessionId: "6d1f6f0e-0000-4000-8000-000000000001", modelId: "gemini-4-neon" });
  assert.equal(recorded(), "gemini-4-neon");

  const sends = (engine.inspectDraft(mix.id) as unknown as { sends: unknown[] }).sends.length;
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
  assert.equal((engine.inspectDraft(mix.id) as unknown as { sends: unknown[] }).sends.length, sends, "a Send on the wrong model is not recorded");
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

test.skip("a reply chunk the program sends before the prompt is not part of the reply", async (t) => {
  const { engine } = setUp(t, { earlyChunk: "Welcome back. ", offered: ["gemini-4-hydrogen", "gemini-4-neon"] });
  const { send } = mixDraft(engine);
  const sent = await send({ model: "gemini-4-neon" });
  assert.deepEqual(sent.draft.selection, ["S1"]);
});

test.skip("a message too long for the reply limit stops the program, even one that is not part of the reply", async (t) => {
  const { engine, entries } = setUp(t, { thought: 500 * 1024 });
  const { mix, send } = mixDraft(engine);
  await assert.rejects(send(), /^PackdeckError: Antigravity sent a message over 458752 characters, or over 7340032 in all; Packdeck stopped it$/);
  assert.ok(entries().some((entry) => entry.started));
  assert.equal((engine.inspectDraft(mix.id) as { selection: unknown }).selection, null);
});

test.skip("the program's own words are never shown: only its version's numbers, and which step refused with which error", async (t) => {
  const { engine, write } = setUp(t);
  const { send } = mixDraft(engine);
  write({ version: "1.5.6+build.7" });
  await assert.rejects(send(), /^PackdeckError: Antigravity 1\.5\.6 is too old for Send; update agy to 1\.5\.20 or later$/);
  write({ version: "1.5.6 token ya29.secret-words" });
  await assert.rejects(send(), /^PackdeckError: Antigravity did not name its version; Send needs agy 1\.5\.20 or later$/);
  write({ openError: -32603 });
  await assert.rejects(send(), /^PackdeckError: Antigravity refused to start the Send \(error -32603\)$/);
  write({ promptError: -32603 });
  await assert.rejects(send(), /^PackdeckError: Antigravity stopped the Send with error -32603$/);
  write({ openError: -32603 });
  await assert.rejects(engine.connectAntigravity(new AbortController().signal), /^PackdeckError: Antigravity refused the sign-in check \(error -32603\)$/);
});

test.skip("a Send or a sign-in cancelled before or while it checks starts no program or Google sign-in", async (t) => {
  const { accountsHome, homes, program, engine, entries, write } = setUp(t);
  const runner = createRunner({ accounts: () => openAccounts(accountsHome, homes.packdeck), agy: () => program });
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(runner.backend("antigravity").send({ system: "s", request: "r", purpose: { prompt: "mix", draft: "mix" }, signal: cancelled.signal }), /^PackdeckError: Send cancelled$/);
  await assert.rejects(engine.connectAntigravity(cancelled.signal), /^PackdeckError: sign-in cancelled$/);
  assert.deepEqual(entries(), [], "no program started");
  assert.equal(fs.existsSync(path.join(accountsHome, "antigravity")), false, "nothing is made for a cancelled Send");

  write({ hangOpen: true });
  const stopping = new AbortController();
  const connecting = engine.connectAntigravity(stopping.signal);
  while (!entries().some((entry) => entry.read?.method === "session/new")) await new Promise((resolve) => setTimeout(resolve, 20));
  stopping.abort();
  await assert.rejects(connecting, /^PackdeckError: sign-in cancelled$/);
  assert.ok(entries().some((entry) => entry.inputEnded), "the sign-in check is stopped");
  assert.ok(!entries().some((entry) => entry.started?.includes("--login")), "no Google sign-in starts");

  write({ hangClose: true });
  const closing = new AbortController();
  const checking = engine.connectAntigravity(closing.signal);
  while (!entries().some((entry) => entry.read?.method === "session/close")) await new Promise((resolve) => setTimeout(resolve, 20));
  closing.abort();
  await assert.rejects(checking, /^PackdeckError: sign-in cancelled$/, "a cancel while the session closes is not read as signed in");
});

// Intent: a quit after the engine process stopped says Packdeck could not confirm its AI work stopped only when a
// program the engine started may still run. The Antigravity sign-in check in Settings starts agy, so the engine says a
// program may run before agy can start, and says none may only once the quit's stop has ended it.
test.skip("the panel says a program may run while the Antigravity sign-in check's agy may run, and says none may only once the quit's stop has ended it", async (t) => {
  const { engine, entries, exited } = setUp(t, { hangOpen: true });
  const agyRuns = () => entries().some((entry) => entry.started) && !exited();
  const reports: { running: boolean; agyRuns: boolean }[] = [];
  const requests = createPanelRequests(engine, { programs: (running) => reports.push({ running, agyRuns: agyRuns() }) });
  const checking = requests["packdeck.account.antigravity"]();
  while (!entries().some((entry) => entry.read?.method === "session/new")) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(agyRuns(), true);
  assert.deepEqual(reports, [{ running: true, agyRuns: false }]);
  assert.deepEqual(await requests["packdeck.stop-ai"](), { stopped: true });
  await assert.rejects(checking, /^PackdeckError: sign-in cancelled$/);
  assert.deepEqual(reports, [{ running: true, agyRuns: false }, { running: false, agyRuns: false }]);
});

test.skip("the agent file is left alone when it already says the same, replaced whole when it does not, and refused behind a link", async (t) => {
  const { root, accountsHome, engine, entries } = setUp(t);
  const { send } = mixDraft(engine);
  await send();
  const dir = path.join(accountsHome, "antigravity", "config", "agents", "packdeck-send");
  const file = path.join(dir, "agent.md");
  const written = fs.readFileSync(file, "utf8");
  // A whole second, which every file system keeps exactly.
  const old = new Date(Math.floor(Date.now() / 1000) * 1000 - 3_600_000);
  fs.utimesSync(file, old, old);
  await send();
  assert.equal(fs.statSync(file).mtimeMs, old.getTime(), "an unchanged file is not written again");

  fs.writeFileSync(file, "---\nname: packdeck-send\n---\nan older prompt\n");
  await send();
  assert.equal(fs.readFileSync(file, "utf8"), written);
  assert.deepEqual(fs.readdirSync(dir), ["agent.md"], "no temporary file is left");

  const config = path.join(accountsHome, "antigravity", "config");
  const elsewhere = path.join(root, "elsewhere");
  fs.renameSync(config, elsewhere);
  fs.symlinkSync(elsewhere, config, "junction");
  const before = entries().length;
  await assert.rejects(send(), /config is not a plain folder; remove it$/);
  assert.equal(entries().length, before, "the program does not start");
});

test.skip("findAgy reads Windows variables without regard to case and takes a quoted search path entry", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-find-agy-"));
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

test.skip("account connect antigravity keeps the program's sign-in words off the JSON output, and an unknown account is named", (t) => {
  const { root, accountsHome, program, write } = setUp(t);
  const signedIn = path.join(root, "signed-in");
  write({ signedInFile: signedIn, loginSays: "Open https://accounts.google.com/o/oauth2/auth to sign in" });
  const script = path.join(root, "connect.ts");
  fs.writeFileSync(script, [
    `import { openEngine } from ${JSON.stringify(pathToFileURL(path.resolve(here, "../src/engine.ts")).href)};`,
    `const homes = ${JSON.stringify({ packdeck: path.join(root, "library"), claude: path.join(root, "claude"), codex: path.join(root, "codex"), gemini: path.join(root, "gemini"), grok: path.join(root, "grok"), skillRoots: [] })};`,
    `const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome: ${JSON.stringify(accountsHome)}, agy: () => (${JSON.stringify(program)}) });`,
    "process.stdout.write(JSON.stringify(await engine.connectAntigravity(new AbortController().signal)));",
  ].join("\n"));
  const run = spawnSync(process.execPath, ["--experimental-strip-types", script], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { connected: "antigravity", alreadySignedIn: false });
  assert.match(run.stderr, /accounts\.google\.com/);

  const env = { ...process.env, PACKDECK_HOME: path.join(root, "library"), PACKDECK_CLAUDE_HOME: path.join(root, "claude"), PACKDECK_CODEX_HOME: path.join(root, "codex"), PACKDECK_GEMINI_HOME: path.join(root, "gemini"), PACKDECK_GROK_HOME: path.join(root, "grok"), PACKDECK_AGENTS_SKILLS: path.join(root, "agents"), PACKDECK_ACCOUNTS_HOME: accountsHome, PACKDECK_REGISTER_CLI: "0" };
  const unknown = spawnSync(process.execPath, ["--experimental-strip-types", path.resolve(here, "../src/cli.ts"), "account", "connect", "gemini", "--json"], { encoding: "utf8", env });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /account connect needs codex, grok or antigravity/);
});

test.skip("account connect antigravity uses a sign-in the program already has, and otherwise runs the program's own sign-in", async (t) => {
  const { root, engine, entries, write } = setUp(t);
  const already = await engine.connectAntigravity(new AbortController().signal);
  assert.deepEqual(already, { connected: "antigravity", alreadySignedIn: true });
  assert.ok(!entries().some((entry) => entry.started?.includes("--login")), "no Google sign-in runs when one holds");

  const signedIn = path.join(root, "signed-in");
  write({ signedInFile: signedIn });
  const fresh = await engine.connectAntigravity(new AbortController().signal);
  assert.deepEqual(fresh, { connected: "antigravity", alreadySignedIn: false });
  const logins = entries().filter((entry) => entry.started?.includes("--login"));
  assert.equal(logins.length, 1);
  assert.deepEqual(logins[0].started, ["acp", "--gemini-dir", path.join(root, "accounts", "antigravity"), "--login"]);
  assert.deepEqual(fs.readdirSync(path.join(root, "accounts")), ["antigravity"], "Packdeck writes no credential of its own");
});
