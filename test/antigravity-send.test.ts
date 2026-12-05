// Intent: the approved plan's part 3 (Send builds and mixes through the installed Antigravity): Packdeck runs
// the installed agy acp once per Send in a folder of its own with default customizations off, no tool servers,
// no file or terminal access and every permission refused, in an empty scratch folder; one session, one
// prompt, then the program stops. Antigravity takes build-skill, build-plugin, mix and fix-findings of a build
// draft only; security review, compatibility review and fixes of imported drafts are refused, as Infinitary
// keeps Antigravity off untrusted readers. The person's Google sign-in stays with the program.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openAccounts } from "../src/accounts.ts";
import { createRunner } from "../src/ai-runner.ts";
import { openEngine } from "../src/engine.ts";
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
}

function setUp(t: import("node:test").TestContext, scenario: Scenario = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-agy-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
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
  return { root, homes, accountsHome, engine, program, entries, reads, write, log };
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

test("an Antigravity Send runs agy acp once in Packdeck's own folder, with its tools and customizations off, and records the reply", async (t) => {
  const { accountsHome, engine, entries, reads } = setUp(t, { usage: { inputTokens: 900, outputTokens: 20, totalTokens: 920 } });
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

// Bounded check over every built-in prompt and an unknown one, against every draft kind and an unknown one:
// Antigravity takes exactly the four allowed pairs, and refuses every other before the program starts.
test("Antigravity takes only build-skill, build-plugin and fix-findings of a build draft and mix of a mix draft", async (t) => {
  const { accountsHome, homes, program, entries, write } = setUp(t);
  const runner = createRunner({ accounts: openAccounts(accountsHome, homes.packdeck), agy: () => program });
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

test("each review and a fix of an imported draft is refused before the program starts", async (t) => {
  const { accountsHome, homes, program, entries } = setUp(t);
  const runner = createRunner({ accounts: openAccounts(accountsHome, homes.packdeck), agy: () => program });
  for (const purpose of [{ prompt: "security-review", draft: "import" }, { prompt: "compatibility-review", draft: "import" }, { prompt: "fix-findings", draft: "import" }]) {
    await assert.rejects(runner.backend("antigravity").send({ system: "s", request: "Review these files", purpose }), new RegExp(`a ${purpose.prompt} request of a import draft is refused`));
  }
  assert.deepEqual(entries(), []);
  assert.equal(fs.existsSync(path.join(accountsHome, "antigravity")), false, "nothing is made for a refused Send");
});

test("a permission question is refused with the program's reject option and stops the Send with nothing applied", async (t) => {
  const { engine, entries } = setUp(t, { ask: "permission" });
  const { mix, send } = mixDraft(engine);
  await assert.rejects(send(), /Antigravity tried to use a tool; Packdeck refused it and stopped the Send/);
  assert.deepEqual(entries().find((entry) => entry.permissionAnswer)?.permissionAnswer, { outcome: { outcome: "selected", optionId: "no" } });
  assert.ok(entries().some((entry) => entry.read?.method === "session/cancel"), "the running prompt is cancelled");
  assert.ok(entries().some((entry) => entry.inputEnded), "the program is stopped");
  assert.equal((engine.inspectDraft(mix.id) as { selection: unknown }).selection, null);
});

test("a tool call or a file read the program reports stops the Send", async (t) => {
  const { engine, entries, write } = setUp(t, { ask: "tool" });
  const { mix, send } = mixDraft(engine);
  await assert.rejects(send(), /Antigravity tried to use a tool/);
  write({ ask: "read-file" });
  await assert.rejects(send(), /Antigravity tried to use a tool/);
  const answer = entries().find((entry) => entry.readAnswer)?.readAnswer;
  assert.equal(answer.code, -32601, "a file read is answered with a refusal, never the file");
  assert.equal((engine.inspectDraft(mix.id) as { selection: unknown }).selection, null);
});

test("a signed-out program, an old one and an unfinished or oversized reply are refused with plain words", async (t) => {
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

test("cancelling the draft or the time limit stops a running Antigravity Send and the program", async (t) => {
  const { engine, entries, reads } = setUp(t, { hang: true });
  const { mix, send } = mixDraft(engine);
  const running = send({ timeoutMs: 20_000 });
  while (!reads().some((message) => message.method === "session/prompt")) await new Promise((resolve) => setTimeout(resolve, 20));
  engine.cancelDraft(mix.id);
  await assert.rejects(running, /Send cancelled: the draft was cancelled/);
  assert.ok(reads().some((message) => message.method === "session/cancel"));
  assert.ok(entries().some((entry) => entry.inputEnded));

  const second = engine.stageMix("Second", ["Source"]);
  const shown = engine.draftRequest(second.id, "Only testing skills");
  await assert.rejects(engine.send(second.id, { agent: "antigravity", sha256: shown.sha256!, text: "Only testing skills", timeoutMs: 1000 }), /Send timed out after 1 second$/);
  assert.equal((engine.inspectDraft(second.id) as { selection: unknown }).selection, null);
});

test("routes show Antigravity ready when its program is installed and off when it is not", (t) => {
  const { homes, accountsHome, program } = setUp(t);
  const found = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, agy: () => program });
  const row = found.routes().find((route) => route.agent === "antigravity")!;
  assert.equal(row.state, "ready");
  assert.equal(row.route, "antigravity");
  const missing = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, agy: () => null });
  const off = missing.routes().find((route) => route.agent === "antigravity")!;
  assert.equal(off.state, "off");
  assert.match(off.note, /agy\) was not found/);
});

test("account connect antigravity uses a sign-in the program already has, and otherwise runs the program's own sign-in", async (t) => {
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
