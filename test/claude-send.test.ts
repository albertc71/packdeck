// Intent: the approved plan's part 2 (Send through the installed Claude Code with tools off): Packdeck runs the
// person's claude once per Send with -p --output-format stream-json --verbose --include-partial-messages --tools "" --setting-sources "" --strict-mcp-config
// --no-session-persistence and the built-in Send prompt, the request on standard input, in an empty scratch folder,
// with auto memory off and no API key, token or cloud-provider switch; it checks the program has --tools and is
// signed in to a Claude plan, tells the person to sign in inside Claude Code when not, and Cancel ends the child.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { jobLauncher, launcherEnv, openEngine, quoteWindowsArgument } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { getPrompt } from "../src/prompts.ts";
import { CHECK_TIMEOUT_MS, installedClaude, sendWithClaude, STOP_CONFIRM_MS } from "../src/claude-code.ts";
import { standInPath } from "./agent-env.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, "fixtures");
const standIn = path.join(here, "claude-stand-in.ts");

function scratch(t: import("node:test").TestContext, mode = "signed-in", extraEnv: Record<string, string> = {}, accountsInLibrary = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-claude-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = { packdeck: path.join(root, "library"), claude: path.join(root, "claude"), codex: path.join(root, "codex"), gemini: path.join(root, "gemini"), grok: path.join(root, "grok"), skillRoots: [] };
  const record = path.join(root, "claude-run.json");
  const env = { ...process.env, CLAUDE_STAND_IN: mode, CLAUDE_STAND_IN_RECORD: record, ...extraEnv };
  const claude = { command: [process.execPath, "--experimental-strip-types", "--no-warnings", standIn], env };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome: accountsInLibrary ? path.join(homes.packdeck, "accounts") : path.join(root, "accounts"), claude });
  return { engine, record };
}

// A mix draft is the draft whose request carries a full prompt today; its codes start at S1.
function mixDraft(engine: ReturnType<typeof openEngine>) {
  const imported = engine.stageFolder(path.join(fixtures, "matt"));
  engine.validateDraft(imported.id, { selection: imported.choices.map((choice) => choice.code) });
  engine.confirmDraft(imported.id);
  engine.createProfile("Source");
  engine.addToProfile("Source", "matt");
  return engine.stageMix("Mixed", ["Source"]);
}

function sha(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function claudeRoute(engine: ReturnType<typeof openEngine>) {
  return (await engine.routes()).find((route) => route.agent === "claude")!;
}

// A stand-in a broken stop leaves running would hold the test run open, so it is ended once the test is over.
function endAfter(t: import("node:test").TestContext, pid: number) {
  t.after(() => {
    if (alive(pid)) process.kill(pid);
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Intent: a Send that ends before the record or a timed-out test must not keep the file polling forever.
// The stand-in publishes by rename. Check at settlement, not just at the next poll: a fast Send may have
// written its record and finished between polls, but a record published after the Send ended is too late.
async function claudeRun<T>(t: import("node:test").TestContext, record: string, operation: Promise<unknown>, name = "Send"): Promise<T> {
  let ended: string | undefined;
  const onEnd = (outcome: string) => {
    if (!fs.existsSync(record)) ended = outcome;
  };
  operation.then(() => onEnd("it finished"), (error: unknown) => onEnd(String(error)));
  for (;;) {
    if (t.signal.aborted) assert.fail("the test's time limit passed before claude started");
    if (ended !== undefined) assert.fail(`the ${name} ended before the stand-in wrote its record: ${ended}`);
    if (fs.existsSync(record)) return JSON.parse(fs.readFileSync(record, "utf8")) as T;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// Panel requests own their abort controllers, so the test's timeout must reach them through Stop.
function stopPanelOnTimeout(t: import("node:test").TestContext, requests: ReturnType<typeof createPanelRequests>) {
  t.after(async () => {
    // A previous panel can repeat its expected unconfirmed stop. A rejected hook would skip the active panel's cleanup.
    if (t.signal.aborted) await Promise.allSettled([requests["packdeck.stop-ai"]()]);
  });
}

test("a Claude Code Send runs claude once with tools, settings and tool servers off, the request on standard input, and validates and records the reply", async (t) => {
  const { engine, record } = scratch(t, "signed-in", {
    ANTHROPIC_API_KEY: "sk-ant-test-key",
    ANTHROPIC_AUTH_TOKEN: "sk-ant-test-token",
    anthropic_base_url: "http://127.0.0.1:9",
    CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-test",
    CLAUDE_CODE_USE_BEDROCK: "1",
    CLAUDE_CODE_USE_VERTEX: "1",
    CLAUDE_CODE_USE_FOUNDRY: "1",
    AWS_PROFILE: "test-profile",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0",
    CLAUDE_SECURESTORAGE_CONFIG_DIR: path.join(os.tmpdir(), "other-claude-home"),
    CLAUDE_CODE_SIMPLE: "1",
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: "16",
    CLAUDE_CONFIG_DIR: path.join(os.tmpdir(), "person-claude-home"),
  });
  const route = await claudeRoute(engine);
  assert.deepEqual([route.route, route.state, route.model, route.account], ["claude-code", "ready", "sonnet", "person@example.com"]);
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  const sent = await engine.send(mix.id, { agent: "claude", sha256: shown.sha256!, text: "Only testing skills" });

  const run = JSON.parse(fs.readFileSync(record, "utf8")) as { args: string[]; env: Record<string, string>; cwd: string; cwdEntries: string[]; stdin: string };
  assert.equal(fs.readFileSync(`${record}.launches`, "utf8").trim().split("\n").length, 1);
  assert.deepEqual(run.args, ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--tools", "", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence", "--model", "sonnet", "--system-prompt", getPrompt("send").text]);
  assert.equal(run.stdin, shown.prompt!.text);
  assert.deepEqual(run.cwdEntries, []);
  assert.equal(fs.existsSync(run.cwd), false);
  assert.equal(run.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
  assert.equal(run.env.CLAUDE_CONFIG_DIR, path.join(os.tmpdir(), "person-claude-home"));
  const names = Object.keys(run.env).map((name) => name.toUpperCase());
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "AWS_PROFILE", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "CLAUDE_CODE_SIMPLE", "CLAUDE_CODE_MAX_OUTPUT_TOKENS"]) {
    assert.equal(names.includes(name), false, `${name} reached claude`);
  }

  assert.deepEqual(sent.draft.selection, ["S1"]);
  assert.equal((sent.draft as { name?: string }).name, "Testing mix");
  assert.equal(sent.send.route, "claude-code");
  assert.equal(sent.send.model, "claude-sonnet-5-5");
  assert.deepEqual(sent.send.prompt, { id: "send", version: getPrompt("send").version, sha256: sha(getPrompt("send").text) });
  assert.equal(sent.send.request.sha256, shown.sha256);
  assert.equal(sent.send.replySha256, sha('{"selection":["S1"],"name":"Testing mix"}'));
  assert.deepEqual(sent.send.usage, { input_tokens: 1184, output_tokens: 21, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });
});

// Each case's route reads off with its note, and its Send is refused with that note before claude runs a Send.
async function assertRouteOff(t: import("node:test").TestContext, cases: Array<[string, RegExp]>) {
  for (const [mode, note] of cases) {
    const { engine, record } = scratch(t, mode);
    const route = await claudeRoute(engine);
    assert.equal(route.state, "off", mode);
    assert.match(route.note, note);
    const mix = mixDraft(engine);
    const shown = engine.draftRequest(mix.id, "Only testing skills");
    await assert.rejects(engine.send(mix.id, { agent: "claude", sha256: shown.sha256!, text: "Only testing skills" }), new RegExp(`the Claude Code route is off: ${note.source}`));
    assert.equal(fs.existsSync(record), false, mode);
  }
}

test("the Claude Code route is off, with the fix named, when claude is missing, has no --tools, is signed out, is signed in with an API key or does not confirm a Claude plan sign-in, and Send refuses before running it", async (t) => {
  const cases: Array<[string, RegExp]> = [
    ["no-tools-flag", /this Claude Code has no --tools, which a Send with tools off needs; update Claude Code/],
    ["no-partial-flag", /this Claude Code has no --include-partial-messages, which a Send with tools off needs; update Claude Code/],
    ["signed-out", /Claude Code is not signed in; open Claude Code and sign in there with your Claude account \(\/login\)/],
    ["api-key", /Claude Code is signed in with api_key rather than a Claude plan; Send uses only a Claude plan sign-in/],
  ];
  await assertRouteOff(t, cases);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-claude-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = { packdeck: path.join(root, "library"), claude: path.join(root, "claude"), codex: path.join(root, "codex"), gemini: path.join(root, "gemini"), grok: path.join(root, "grok"), skillRoots: [] };
  const missing = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, claude: { command: [path.join(root, "no-such-claude")], env: process.env } });
  const missingRoute = await claudeRoute(missing);
  assert.deepEqual([missingRoute.state, missingRoute.note], ["off", "Claude Code was not found on this computer; install it, or copy the request instead"]);
});

// Intent: Send uses only the person's Claude plan sign-in. A signed-in status from a sign-in check that failed,
// and one that names no provider, confirm nothing, so the route stays off.
test("the Claude Code route is off when the sign-in check fails or names no provider, even if it says signed in", async (t) => {
  await assertRouteOff(t, [
    ["status-failed", /Claude Code did not say whether it is signed in \(exit code 1\)/],
    ["no-provider", /Claude Code did not name Anthropic as its provider \(none named\); Send uses only a Claude plan sign-in/],
  ]);
});

test("a Claude Code Send that claude answers as not signed in tells the person to sign in inside Claude Code and applies nothing", async (t) => {
  const { engine } = scratch(t, "no-credential");
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  await assert.rejects(engine.send(mix.id, { agent: "claude", sha256: shown.sha256!, text: "Only testing skills" }), /Claude Code is not signed in; open Claude Code and sign in there/);
  assert.equal((engine.inspectDraft(mix.id) as { selection: unknown }).selection, null);
});

test("cancelling a Claude Code Send, by its signal or by cancelling the draft, ends the claude program and applies nothing", { timeout: 60_000 }, async (t) => {
  for (const how of ["signal", "cancel draft"]) {
    const { engine, record } = scratch(t, "hang");
    const mix = mixDraft(engine);
    const shown = engine.draftRequest(mix.id, "Only testing skills");
    const controller = new AbortController();
    const sending = engine.send(mix.id, { agent: "claude", sha256: shown.sha256!, text: "Only testing skills", signal: AbortSignal.any([t.signal, controller.signal]) });
    const run = await claudeRun<{ pid: number; descendant: number; cwd: string }>(t, record, sending);
    endAfter(t, run.pid);
    endAfter(t, run.descendant);
    assert.equal(alive(run.pid), true, how);
    assert.equal(alive(run.descendant), true, how);
    if (how === "signal") controller.abort();
    else engine.cancelDraft(mix.id);
    await assert.rejects(sending, how === "signal" ? /Send cancelled$/ : /Send cancelled: the draft was cancelled$/);
    assert.equal(alive(run.pid), false, how);
    assert.equal(alive(run.descendant), false, how);
    assert.equal(fs.existsSync(run.cwd), false, how);
    if (how === "signal") assert.equal((engine.inspectDraft(mix.id) as { selection: unknown }).selection, null);
  }
});

// Intent: the AI Studio plan's "Sending shows route, model, elapsed time, stages and Cancel": the engine reports
// checking the route and sign-in, then waiting once claude has the request, then checking the reply, in that order,
// and a cancelled Send never reaches checking.
test("a Claude Code Send reports starting, waiting and checking in order, and a cancelled Send stops before checking", { timeout: 60_000 }, async (t) => {
  const { engine } = scratch(t);
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  const stages: string[] = [];
  await engine.send(mix.id, { agent: "claude", sha256: shown.sha256!, text: "Only testing skills", signal: t.signal, onStage: (stage) => stages.push(stage) });
  assert.deepEqual(stages, ["starting", "waiting", "checking"]);

  const hung = scratch(t, "hang");
  const other = mixDraft(hung.engine);
  const request = hung.engine.draftRequest(other.id, "Only testing skills");
  const controller = new AbortController();
  const cancelled: string[] = [];
  const sending = hung.engine.send(other.id, { agent: "claude", sha256: request.sha256!, text: "Only testing skills", signal: AbortSignal.any([t.signal, controller.signal]), onStage: (stage) => cancelled.push(stage) });
  const run = await claudeRun<{ pid: number; descendant: number }>(t, hung.record, sending);
  endAfter(t, run.pid);
  endAfter(t, run.descendant);
  controller.abort();
  await assert.rejects(sending, /Send cancelled$/);
  assert.deepEqual(cancelled, ["starting", "waiting"]);
});

// Intent: Cancel ends the child, and a cancelled Send never applies a reply, even one claude wrote in full.
test("cancelling a Claude Code Send after claude wrote its whole reply ends the program and applies nothing", { timeout: 60_000 }, async (t) => {
  const { engine, record } = scratch(t, "reply-then-hang");
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  const controller = new AbortController();
  const sending = engine.send(mix.id, { agent: "claude", sha256: shown.sha256!, text: "Only testing skills", signal: AbortSignal.any([t.signal, controller.signal]) });
  const run = await claudeRun<{ pid: number; descendant: number }>(t, record, sending);
  endAfter(t, run.pid);
  endAfter(t, run.descendant);
  controller.abort();
  await assert.rejects(sending, /Send cancelled$/);
  assert.equal(alive(run.pid), false);
  assert.equal(alive(run.descendant), false);
  assert.equal((engine.inspectDraft(mix.id) as { selection: unknown }).selection, null);
});

// Intent: a cancelled Send never applies a reply, even a complete, successful one claude already finished with,
// while Packdeck is still ending the programs it left. Only macOS and Linux leave that time: a Windows job ends at once.
test("cancelling a Claude Code Send after claude answered in full and exited, while its group is still ending, applies nothing", { skip: process.platform === "win32", timeout: 60_000 }, async (t) => {
  const { engine, record } = scratch(t, "reply-then-slow-group");
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  const controller = new AbortController();
  const sending = engine.send(mix.id, { agent: "claude", sha256: shown.sha256!, text: "Only testing skills", signal: AbortSignal.any([t.signal, controller.signal]) });
  const run = await claudeRun<{ pid: number; descendant: number }>(t, record, sending);
  endAfter(t, run.descendant);
  while (alive(run.pid)) {
    t.signal.throwIfAborted();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(alive(run.descendant), true, "the group is still ending when the cancel comes");
  controller.abort();
  const outcome = await sending.then(() => "the Send finished", (error: unknown) => String(error));
  assert.equal((engine.inspectDraft(mix.id) as { selection: unknown }).selection, null, "the reply is not applied");
  assert.match(outcome, /Send cancelled$/);
  assert.equal(alive(run.descendant), false);
});

// Intent: Cancel ends the child; when Packdeck cannot confirm it did, it says so and still exits, rather than hanging
// the terminal.
test("packdeck send exits with the unconfirmed-stop error when claude's process group cannot be ended", { skip: process.platform === "win32" && "needs macOS or Linux", timeout: 90_000 }, async (t) => {
  // A python3 shim may itself need a shell or other tools absent from the restricted PATH.
  const python = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" });
  if (python.status !== 0) return t.skip("needs python3");
  const interpreter = python.stdout.trimEnd();
  assert.ok(path.isAbsolute(interpreter));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-claude-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" --experimental-strip-types --no-warnings "${standIn}" "$@"\n`, { mode: 0o755 });
  fs.accessSync(path.join(bin, "claude"), fs.constants.X_OK);
  fs.symlinkSync(interpreter, path.join(bin, "python3"));
  const record = path.join(root, "claude-run.json");
  const env = {
    ...process.env, HOME: path.join(root, "home"), PATH: standInPath(bin), CLAUDE_STAND_IN: "group-cannot-stop", CLAUDE_STAND_IN_RECORD: record,
    PACKDECK_HOME: path.join(root, "library"), PACKDECK_CLAUDE_HOME: path.join(root, "claude"), PACKDECK_CODEX_HOME: path.join(root, "codex"),
    PACKDECK_GEMINI_HOME: path.join(root, "gemini"), PACKDECK_GROK_HOME: path.join(root, "grok"), PACKDECK_AGENTS_SKILLS: path.join(root, "agents"),
    PACKDECK_ACCOUNTS_HOME: path.join(root, "accounts"), PACKDECK_REGISTER_CLI: "0",
  };
  const library = openEngine({ home: env.PACKDECK_HOME, homes: { packdeck: env.PACKDECK_HOME, claude: env.PACKDECK_CLAUDE_HOME, codex: env.PACKDECK_CODEX_HOME, gemini: env.PACKDECK_GEMINI_HOME, grok: env.PACKDECK_GROK_HOME, skillRoots: [] }, allowRoots: [], registerWithCli: false });
  const mix = mixDraft(library);
  const shown = library.draftRequest(mix.id, "x");
  const cli = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", path.join(here, "..", "src", "cli.ts"), "send", mix.id, "--agent", "claude", "--request", shown.sha256!, "--text", "x"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  cli.stderr.on("data", (chunk) => { stderr += chunk; });
  // close, not exit: only then has all of its error output been read.
  const exited = new Promise<number | null>((resolve) => cli.on("close", resolve));
  t.after(() => {
    // Let the CLI stop its detached group even when the test timed out before learning the stand-in's PID.
    if (cli.kill("SIGINT")) setTimeout(() => cli.kill("SIGKILL"), 2 * STOP_CONFIRM_MS).unref();
  });
  const run = await claudeRun<{ pid: number; descendant: number }>(t, record, exited, "CLI Send");
  endAfter(t, run.pid);
  endAfter(t, run.descendant);
  cli.kill("SIGINT");
  let deadline: NodeJS.Timeout | undefined;
  const code = await Promise.race([exited, new Promise((resolve) => { deadline = setTimeout(() => resolve("still running"), 60_000); })]);
  clearTimeout(deadline);
  assert.equal(code, 1, stderr);
  assert.match(stderr, /Packdeck could not confirm that Claude Code and the programs it started have stopped/);
});

// Intent: Cancel ends the child. On Windows a Send's program starts only after PowerShell has started and built
// its job, a second or more after the Send began; a cancel in that time must mean the program never runs. The
// launcher reports that as not-started, and a program it let run and then ended as stopped.
test("the Windows job launcher never runs a command whose cancel came before it started, and runs it without one", { skip: process.platform !== "win32", timeout: 60_000 }, (t) => {
  // A folder name with a space, as a Windows user name can have.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck claude test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const started = path.join(root, "started");
  const shell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const launch = (cancelFirst: boolean) => {
    const record = fs.mkdtempSync(path.join(root, "job-"));
    const cancel = path.join(record, "cancel");
    if (cancelFirst) fs.writeFileSync(cancel, "");
    // The launcher exits 1 for a command it did not run, so its result file, not its exit code, is read.
    spawnSync(shell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(jobLauncher, "utf16le").toString("base64")], {
      env: {
        ...launcherEnv(process.env),
        PACKDECK_JOB_LINE: [process.execPath, "-e", "require('node:fs').appendFileSync(process.argv[1], 'started')", started].map(quoteWindowsArgument).join(" "),
        PACKDECK_JOB_LIMIT: "60000",
        PACKDECK_JOB_NAME: `Local\\packdeck-claude-test-${process.pid}-${cancelFirst}`,
        PACKDECK_JOB_RESULT: path.join(record, "result"),
        PACKDECK_JOB_CANCEL: cancel,
        PACKDECK_JOB_END_WITH_COMMAND: "1",
      },
      stdio: "ignore",
    });
    return fs.readFileSync(path.join(record, "result"), "utf8");
  };
  assert.equal(launch(false), "exited");
  assert.equal(fs.existsSync(started), true, "without a cancel the command runs and leaves its mark");
  fs.rmSync(started);
  assert.equal(launch(true), "not-started");
  assert.equal(fs.existsSync(started), false);
});

// Intent: Cancel ends the child, and when Packdeck cannot tell that it did, the person hears that rather than that
// the Send was cancelled. Ending the launcher that holds claude's job from outside leaves no confirmation.
test("when Packdeck cannot confirm claude stopped, a cancelled Send, a cancelled draft, a cancelled check and the quit's stop say so and apply nothing", { skip: process.platform !== "win32", timeout: 120_000 }, async (t) => {
  const unconfirmed = /^PackdeckError: Packdeck could not confirm that Claude Code and the programs it started have stopped$/;
  const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
  for (const how of ["signal", "cancel draft", "check", "stop-ai", "stop-ai after the Send settled"]) {
    const { engine, record } = scratch(t, how === "check" ? "hang-help" : "hang");
    const reports: boolean[] = [];
    const requests = createPanelRequests(engine, { programs: (running) => reports.push(running) });
    const mix = mixDraft(engine);
    const shown = engine.draftRequest(mix.id, "Only testing skills");
    const controller = new AbortController();
    if (how.startsWith("stop-ai")) stopPanelOnTimeout(t, requests);
    const sending = how.startsWith("stop-ai")
      ? requests["packdeck.send"]({ id: mix.id, agent: "claude", request: shown.sha256!, text: "Only testing skills" })
      : engine.send(mix.id, { agent: "claude", sha256: shown.sha256!, text: "Only testing skills", signal: AbortSignal.any([t.signal, controller.signal]) });
    const run = await claudeRun<{ pid: number; parent: number; descendant?: number }>(t, record, sending);
    endAfter(t, run.pid);
    if (run.descendant) endAfter(t, run.descendant);
    execFileSync(taskkill, ["/F", "/PID", String(run.parent)], { stdio: "ignore" });
    if (how === "cancel draft") engine.cancelDraft(mix.id);
    else if (how === "stop-ai") await assert.rejects(requests["packdeck.stop-ai"](), unconfirmed, how);
    else if (how === "signal" || how === "check") controller.abort();
    await assert.rejects(sending, unconfirmed, how);
    // A quit can begin while a Send is ending; its stop still names a program that may still run.
    if (how === "stop-ai after the Send settled") await assert.rejects(requests["packdeck.stop-ai"](), unconfirmed, how);
    if (how !== "cancel draft") assert.equal((engine.inspectDraft(mix.id) as { selection: unknown }).selection, null, how);
    // A Send through the panel whose stop could not be confirmed stays reported as running, so a quit after the engine
    // process stopped still says so.
    assert.deepEqual(reports, how.startsWith("stop-ai") ? [true] : [], how);
  }
});

// The route check and Windows job launches can outlast either timer on a busy PC. The test's own
// deadline still cancels the Send if the stand-in never starts or the Send fails to end it.
test("a Claude Code Send that claude does not answer in time ends the program and reports the time limit", { timeout: 180_000 }, async (t) => {
  const { engine, record } = scratch(t, "hang");
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  let limit: { timer: NodeJS.Timeout; fire: () => void } | undefined;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const setTimer = t.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms !== 8000 && ms !== CHECK_TIMEOUT_MS) return realSetTimeout(callback, ms, ...args);
    const timer = realSetTimeout(() => {}, ms).unref();
    if (ms === 8000) limit = { timer, fire: () => callback(...args) };
    return timer;
  }) as typeof setTimeout);
  const clearTimer = t.mock.method(globalThis, "clearTimeout", (timer: Parameters<typeof clearTimeout>[0]) => {
    if (timer === limit?.timer) limit = undefined;
    realClearTimeout(timer);
  });
  const sending = engine.send(mix.id, { agent: "claude", sha256: shown.sha256!, text: "Only testing skills", timeoutMs: 8000, signal: t.signal });
  const run = await claudeRun<{ pid: number; descendant: number }>(t, record, sending);
  setTimer.mock.restore();
  clearTimer.mock.restore();
  endAfter(t, run.pid);
  endAfter(t, run.descendant);
  assert.ok(limit, "the Send's timer for its 8-second limit was still set when claude started");
  limit.fire();
  await assert.rejects(sending, /Send timed out after 8 seconds$/);
  assert.equal(alive(run.pid), false);
  assert.equal(alive(run.descendant), false);
});

// Intent: Cancel ends the child, the check's program included, and claude reads nothing beside it.
test("cancelling a Claude Code Send while claude is being checked ends the check's program, and the check runs in an empty folder", { timeout: 60_000 }, async (t) => {
  const { engine, record } = scratch(t, "hang-help");
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  const controller = new AbortController();
  const sending = engine.send(mix.id, { agent: "claude", sha256: shown.sha256!, text: "Only testing skills", signal: AbortSignal.any([t.signal, controller.signal]) });
  const run = await claudeRun<{ args: string[]; pid: number; cwd: string; cwdEntries: string[] }>(t, record, sending);
  endAfter(t, run.pid);
  assert.deepEqual(run.args, ["--help"]);
  assert.deepEqual(run.cwdEntries, []);
  assert.notEqual(path.resolve(run.cwd), path.resolve(os.tmpdir()));
  const cancelled = Date.now();
  controller.abort();
  await assert.rejects(sending, /Send cancelled$/);
  // The check gives up by itself after 30 seconds; a cancel that reached it ends it well before then.
  assert.ok(Date.now() - cancelled < 15_000, `the cancel took ${Date.now() - cancelled} ms`);
  assert.equal(alive(run.pid), false);
  assert.equal(fs.existsSync(run.cwd), false);
  assert.equal((engine.inspectDraft(mix.id) as { selection: unknown }).selection, null);
});

// Intent: a quit after the engine process stopped says Packdeck could not confirm its AI work stopped only when a
// program the engine started may still run. The engine says a program may run before the routes check can start
// claude, and says none may only once the quit's stop has ended it, so the main process never hears none while claude
// runs.
test("the panel says a program may run while a routes check's claude may run, and says none may only once the quit's stop has ended it", { timeout: 60_000 }, async (t) => {
  const { engine, record } = scratch(t, "hang-help");
  const claudeRuns = () => fs.existsSync(record) && alive((JSON.parse(fs.readFileSync(record, "utf8")) as { pid: number }).pid);
  const reports: { running: boolean; claudeRuns: boolean }[] = [];
  const requests = createPanelRequests(engine, { programs: (running) => reports.push({ running, claudeRuns: claudeRuns() }) });
  stopPanelOnTimeout(t, requests);
  const checking = requests["packdeck.routes"]();
  const run = await claudeRun<{ pid: number }>(t, record, checking, "routes check");
  endAfter(t, run.pid);
  assert.equal(claudeRuns(), true);
  assert.deepEqual(reports, [{ running: true, claudeRuns: false }]);
  assert.deepEqual(await requests["packdeck.stop-ai"](), { stopped: true });
  await assert.rejects(checking);
  assert.deepEqual(reports, [{ running: true, claudeRuns: false }, { running: false, claudeRuns: false }]);
});

// Intent: a reply is applied only when claude answered in full, and an error names its cause.
test("a Claude Code error result names its cause rather than success, and a reply cut off at the output limit is refused", async (t) => {
  for (const [mode, message] of [["server-error", /Claude Code stopped with an error: api_error$/], ["cut-off", /the reply was cut off at Claude's output limit$/]] as const) {
    const { engine } = scratch(t, mode);
    const mix = mixDraft(engine);
    const shown = engine.draftRequest(mix.id, "Only testing skills");
    await assert.rejects(engine.send(mix.id, { agent: "claude", sha256: shown.sha256!, text: "Only testing skills" }), message, mode);
    assert.equal((engine.inspectDraft(mix.id) as { selection: unknown }).selection, null, mode);
  }
});

// Intent: Send uses the person's own Claude Code home, or the one Packdeck's claude plugin commands use; Windows
// keeps only one of two variables whose names differ only in case.
test("a Claude home Packdeck sets replaces CLAUDE_CONFIG_DIR in any spelling", () => {
  const program = installedClaude({ PATH: "bin", claude_config_dir: "person-home" }, "packdeck-home");
  assert.deepEqual(program, { command: ["claude"], env: { PATH: "bin", CLAUDE_CONFIG_DIR: "packdeck-home" } });
  assert.deepEqual(installedClaude({ PATH: "bin", CLAUDE_CONFIG_DIR: "person-home" }), { command: ["claude"], env: { PATH: "bin", CLAUDE_CONFIG_DIR: "person-home" } });
});

// Intent: Cancel ends the child; nothing claude started outlives its Send, even after claude itself has answered.
test("a Claude Code Send ends what claude left running when it exited, even a program holding its output, and applies the reply", { timeout: 60_000 }, async (t) => {
  for (const mode of ["leaves-descendant", "descendant-holds-output"]) {
    const { engine, record } = scratch(t, mode);
    const mix = mixDraft(engine);
    const shown = engine.draftRequest(mix.id, "Only testing skills");
    const sending = engine.send(mix.id, { agent: "claude", sha256: shown.sha256!, text: "Only testing skills", timeoutMs: 40_000, signal: t.signal });
    const run = await claudeRun<{ descendant: number }>(t, record, sending);
    endAfter(t, run.descendant);
    const sent = await sending;
    assert.equal(alive(run.descendant), false, mode);
    assert.deepEqual(sent.draft.selection, ["S1"], mode);
  }
});

// Intent: Cancel ends the child, and when Packdeck cannot tell that it did, the person hears that. On macOS and
// Linux a program that left claude's process group is beyond Packdeck's reach; one holding the output open fails
// the Send after a bounded wait instead of holding it forever.
test("a Claude Code Send whose output a program outside claude's process group holds open fails as an unconfirmed stop and applies nothing", { skip: process.platform === "win32", timeout: 60_000 }, async (t) => {
  const { engine, record } = scratch(t, "outside-group-holds-output");
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  // Help and auth also arm a confirmation timer on exit. Only the Send has published its record.
  const realSetTimeout = globalThis.setTimeout;
  let confirmed = false;
  t.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms !== STOP_CONFIRM_MS || !fs.existsSync(record)) return realSetTimeout(callback, ms, ...args);
    return realSetTimeout(() => {
      confirmed = true;
      callback(...args);
    }, 0);
  }) as typeof setTimeout);
  const sending = engine.send(mix.id, { agent: "claude", sha256: shown.sha256!, text: "Only testing skills", timeoutMs: 40_000, signal: t.signal });
  const run = await claudeRun<{ descendant: number }>(t, record, sending);
  endAfter(t, run.descendant);
  await assert.rejects(sending, /^PackdeckError: Packdeck could not confirm that Claude Code and the programs it started have stopped$/);
  assert.ok(confirmed, "the wait for the open output reached its deadline");
  assert.ok(alive(run.descendant), "the program outside the group still holds the output open");
  assert.equal((engine.inspectDraft(mix.id) as { selection: unknown }).selection, null);
});

// Intent: Claude Code answers on its own sign-in, so Packdeck's accounts folder, which only the Codex and Grok Build
// routes use, does not stop it.
test("a Claude Code Send works when Packdeck's accounts folder cannot be used, while the Codex and Grok Build routes are off", async (t) => {
  const { engine } = scratch(t, "signed-in", {}, true);
  const routes = await engine.routes();
  assert.equal(routes.find((route) => route.agent === "claude")!.state, "ready");
  for (const agent of ["codex", "grok"]) {
    const route = routes.find((item) => item.agent === agent)!;
    assert.deepEqual([route.state, route.note], ["off", "the Packdeck accounts folder must be outside the Packdeck library; set PACKDECK_ACCOUNTS_HOME elsewhere"], agent);
  }
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  const sent = await engine.send(mix.id, { agent: "claude", sha256: shown.sha256!, text: "Only testing skills" });
  assert.deepEqual(sent.draft.selection, ["S1"]);
});

// Intent: PACK-163, show the AI's reply while a Send runs. The Claude Code route reads stream-json, passes each text
// delta on as it arrives, and still checks only the result line.
function streamed(t: import("node:test").TestContext, mode: string, maxOutputBytes: number) {
  const { record } = scratch(t, mode);
  const claude = { command: [process.execPath, "--experimental-strip-types", "--no-warnings", standIn], env: { ...process.env, CLAUDE_STAND_IN: mode, CLAUDE_STAND_IN_RECORD: record } };
  const seen: Array<[string, string]> = [];
  let settled = false;
  const sending = sendWithClaude(claude, { system: "s", request: "r", model: "sonnet", maxOutputBytes, signal: new AbortController().signal, onText: (text, kind) => { assert.equal(settled, false, "text after the Send ended"); seen.push([kind, text]); } });
  void sending.then(() => { settled = true; }, () => { settled = true; });
  return { seen, sending };
}

test("a Claude Code Send passes each piece of its reply on while it streams, whole across characters the stream cuts in two, and returns the result line as the reply", async (t) => {
  const { seen, sending } = streamed(t, "streams-multibyte", 4096);
  const reply = await sending;
  assert.deepEqual(seen, [["reply", "héllo "], ["reply", "日本語 "], ["reply", "🙂"]]);
  assert.equal(reply.text, "héllo 日本語 🙂");
});

test("a Claude Code Send shows the pieces it streamed but returns the result line, which is not always their text", async (t) => {
  const { seen, sending } = streamed(t, "streams-differs", 4096);
  const reply = await sending;
  assert.deepEqual(seen, [["reply", "draft "], ["reply", "text"]]);
  assert.equal(reply.text, "final text");
});

test("a Claude Code stream that ends cleanly without a result line is refused, whatever text it showed", async (t) => {
  const { seen, sending } = streamed(t, "streams-no-result", 4096);
  await assert.rejects(sending, /Claude Code/);
  assert.equal(seen.length, 2);
});

// The reply is 21 bytes in 3 pieces; the stream around it is many times that, which the cap must not count.
test("the reply cap counts the reply's bytes as they arrive, not the bytes of the stream around them", async (t) => {
  assert.equal((await streamed(t, "streams-multibyte", 21).sending).text, "héllo 日本語 🙂");
  const over = streamed(t, "streams-multibyte", 20);
  await assert.rejects(over.sending, /20 bytes/);
});

// 800 thinking events of 2,000 bytes are over 1.6 MB of stream, past the megabyte a whole stream was once limited to.
test("a reply within its cap is accepted however much thinking surrounds it, and oversized text deltas are refused even when the final result is short", async (t) => {
  const flood = streamed(t, "streams-thinking-flood", 64);
  assert.equal((await flood.sending).text, "ok");
  assert.equal(flood.seen.filter(([kind]) => kind === "thinking").length, 800);
  const oversized = streamed(t, "streams-oversized", 64);
  await assert.rejects(oversized.sending, /64 bytes/);
  assert.deepEqual(oversized.seen, [["reply", "x".repeat(40)]]);
  // The over-cap delta follows the result and has no line break after it.
  await assert.rejects(streamed(t, "streams-oversized-last", 64).sending, /64 bytes/);
});

// Intent: PACK-163, packdeck.send.status gives the reply and thinking by offset, with their sizes; a stopped Send's
// text and thinking are kept as a reply never checked.
test("packdeck.send.status gives reply and thinking by offset across polls, and a cancelled Send keeps both as a reply never checked", { timeout: 150_000 }, async (t) => {
  const { engine, record } = scratch(t, "streams-thinking-hang");
  const requests = createPanelRequests(engine);
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  const sending = requests["packdeck.send"]({ id: mix.id, agent: "claude", request: shown.sha256!, text: "Only testing skills", send: "send-1" });
  const settled = assert.rejects(sending, /Send cancelled/);
  let end = { reply: 0, thinking: 0 };
  const got = { reply: "", thinking: "" };
  let last = { replyBytes: 0, thinkingBytes: 0 };
  const deadline = Date.now() + 100_000;
  while (got.reply !== '{"selection":["S1"],') {
    assert.ok(Date.now() < deadline, `no live text, got ${JSON.stringify(got)}`);
    const read = requests["packdeck.send.status"]({ send: "send-1", since: end });
    got.reply += read.reply;
    got.thinking += read.thinking;
    end = read.end;
    last = read;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(got.thinking, "hmm 🤔 ");
  assert.deepEqual(end, { reply: got.reply.length, thinking: got.thinking.length });
  assert.deepEqual([last.replyBytes, last.thinkingBytes], [Buffer.byteLength(got.reply), Buffer.byteLength(got.thinking)]);
  const again = requests["packdeck.send.status"]({ send: "send-1", since: end });
  assert.deepEqual([again.reply, again.thinking], ["", ""]);
  const run = JSON.parse(fs.readFileSync(record, "utf8")) as { pid: number };
  endAfter(t, run.pid);
  requests["packdeck.send.cancel"]({ send: "send-1" });
  await settled;
  const replies = engine.threads.get(mix.id)!.messages.filter((m) => m.role === "reply");
  assert.deepEqual(replies.map((m) => m.role === "reply" ? [m.text, m.thinking, m.accepted, m.partial] : null), [['{"selection":["S1"],', "hmm 🤔 ", false, true]]);
  assert.equal((engine.inspectDraft(mix.id) as { selection: unknown }).selection, null);
});

// A wait that ends with the Send or the test, so a Send that never shows what is waited for fails the test instead of
// leaving timers running.
async function waitFor(t: import("node:test").TestContext, sending: Promise<unknown>, done: () => boolean) {
  let ended = false;
  void sending.then(() => { ended = true; }, () => { ended = true; });
  while (!done()) {
    assert.ok(!ended && !t.signal.aborted, "the Send ended, or the test was stopped, before what was waited for");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// Intent: PACK-163, each status read gives only what came after the offsets passed, in whole characters, up to the
// byte caps: the reply's is the Send's own, thinking's is 256 KiB, and a field that is full takes nothing more.
// A mix draft's reply is capped at 64 KiB.
const MIX_REPLY_BYTES = 64 * 1024;
test("packdeck.send.status gives each new piece once, in whole characters, up to the reply and thinking byte caps", { timeout: 150_000 }, async (t) => {
  const { engine, record } = scratch(t, "streams-gated");
  const requests = createPanelRequests(engine);
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  const sending = requests["packdeck.send"]({ id: mix.id, agent: "claude", request: shown.sha256!, text: "Only testing skills", send: "send-1" });
  const settled = assert.rejects(sending, new RegExp(`over ${MIX_REPLY_BYTES} bytes`));
  t.after(() => { requests["packdeck.send.cancel"]({ send: "send-1" }); });
  let steps = 0;
  const write = (kind: "reply" | "thinking", text: string) => {
    fs.writeFileSync(`${record}.tmp`, JSON.stringify({ delta: [kind, text] }));
    fs.renameSync(`${record}.tmp`, `${record}.step-${steps++}`);
  };
  let end = { reply: 0, thinking: 0 };
  const next = async () => {
    let read = requests["packdeck.send.status"]({ send: "send-1", since: end });
    await waitFor(t, sending, () => {
      read = requests["packdeck.send.status"]({ send: "send-1", since: end });
      return Boolean(read.reply || read.thinking);
    });
    end = read.end;
    return read;
  };
  const filler = "t".repeat(256 * 1024 - 4);
  write("thinking", filler);
  assert.equal((await next()).thinking, filler);
  // é takes two of the four bytes left, so 🙂 does not fit and the x after it is not let in either.
  write("thinking", "é🙂");
  const atCap = await next();
  assert.deepEqual([atCap.thinking, atCap.thinkingBytes], ["é", 256 * 1024 - 2]);
  write("thinking", "x");
  write("reply", "héllo ");
  const first = await next();
  assert.deepEqual([first.reply, first.thinking, first.replyBytes], ["héllo ", "", 7]);
  // The second line is cut inside its first multi-byte character, and the rest follows only after a read.
  fs.writeFileSync(`${record}.tmp`, JSON.stringify({ delta: ["reply", "日"], cut: ["reply", "本語 🙂"] }));
  fs.renameSync(`${record}.tmp`, `${record}.step-${steps++}`);
  const head = await next();
  assert.deepEqual([head.reply, head.replyBytes], ["日", 10]);
  fs.writeFileSync(`${record}.tmp`, JSON.stringify({ rest: true }));
  fs.renameSync(`${record}.tmp`, `${record}.step-${steps++}`);
  const second = await next();
  assert.deepEqual([second.reply, second.thinking, second.replyBytes], ["本語 🙂", "", 21]);
  const past = requests["packdeck.send.status"]({ send: "send-1", since: { reply: end.reply + 100, thinking: end.thinking + 100 } });
  assert.deepEqual([past.reply, past.thinking], ["", ""]);
  const rest = "a".repeat(MIX_REPLY_BYTES - 21 - 4) + "🙂";
  write("reply", rest);
  const full = await next();
  assert.deepEqual([full.reply === rest, full.replyBytes], [true, MIX_REPLY_BYTES]);
  assert.deepEqual(full.end, { reply: "héllo 日本語 🙂".length + rest.length, thinking: filler.length + 1 });
  write("reply", "!");
  await settled;
});

test("a Send cancelled after only thinking keeps that thinking as a reply never checked, and one cancelled before any text keeps nothing", { timeout: 150_000 }, async (t) => {
  for (const [mode, kept] of [["streams-thinking-only-hang", [["", "hmm 🤔 ", false, true]]], ["hang", []]] as const) {
    const { engine, record } = scratch(t, mode);
    const requests = createPanelRequests(engine);
    const mix = mixDraft(engine);
    const shown = engine.draftRequest(mix.id, "Only testing skills");
    const sending = requests["packdeck.send"]({ id: mix.id, agent: "claude", request: shown.sha256!, text: "Only testing skills", send: "send-1" });
    const settled = assert.rejects(sending, /Send cancelled/);
    t.after(() => { requests["packdeck.send.cancel"]({ send: "send-1" }); });
    await waitFor(t, sending, () => fs.existsSync(record) && fs.readFileSync(record, "utf8") !== "");
    if (mode !== "hang") await waitFor(t, sending, () => Boolean(requests["packdeck.send.status"]({ send: "send-1" }).thinking));
    endAfter(t, (JSON.parse(fs.readFileSync(record, "utf8")) as { pid: number }).pid);
    requests["packdeck.send.cancel"]({ send: "send-1" });
    await settled;
    const replies = engine.threads.get(mix.id)!.messages.filter((m) => m.role === "reply");
    assert.deepEqual(replies.map((m) => m.role === "reply" ? [m.text, m.thinking, m.accepted, m.partial] : null), kept, mode);
  }
});
