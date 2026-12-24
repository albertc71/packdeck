// PACK-201 part routes-and-sources: a named code route picks an allowed backend and model by the request's purpose
// alone, the choice and exact request are bound to the plugin version before one tool-free Send, and no call or
// applied reply happens without a current approval. Codex and Claude Code are local stand-ins.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { openAccounts } from "../src/accounts.ts";
import { claudeState } from "../src/claude-code.ts";
import { codeViews } from "../src/code-views.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { homesFromEnv } from "../src/paths.ts";
import { getPrompt } from "../src/prompts.ts";
import { codePackage, guest, standInWorker } from "./code-fixtures.ts";
import { codexAccess, codexEvents, providerStandIn, replying, type Answer } from "./provider-stand-in.ts";
import { plainFolder } from "./scratch-folder.ts";

const supported = { skip: process.platform !== "linux" || process.arch !== "x64" };
const here = path.dirname(fileURLToPath(import.meta.url));
const id = "code:by-purpose";
const codex = { backend: "codex", model: "gpt-6.1-terra" };
const claude = { backend: "claude-code", model: "sonnet" };
const mixReply = (JSON.parse(fs.readFileSync(path.join(here, "fixtures", "providers", "claude-mix-reply.json"), "utf8")) as { result: string }).result;
const instruction = "Keep the skills for test-first work";

// The route answers Codex for a mix request and Claude Code for every other purpose.
const byPurpose = guest([["m", JSON.stringify(codex)], ["", JSON.stringify(claude)]]);

async function setup(t: import("node:test").TestContext, module = byPurpose, { choices = [codex, claude], claudeMode = "signed-in" } = {}) {
  const dir = plainFolder("code-route-");
  const home = path.join(dir, "packdeck");
  const homes = homesFromEnv({ PACKDECK_HOME: home }, dir);
  const accountsHome = path.join(dir, "accounts");
  let answer: Answer = replying(() => mixReply);
  let refreshes = 0;
  const provider = await providerStandIn({
    "POST /backend-api/codex/responses": (seen, response) => answer(seen, response),
    "POST /oauth/token": (_seen, response) => { refreshes++; response.writeHead(400).end("{}"); },
  });
  t.after(async () => {
    await provider.close();
    fs.rmSync(dir, { force: true, recursive: true });
  });
  const record = path.join(dir, "claude-run.json");
  const stand = standInWorker();
  let worker = stand.invoke;
  const engine = openEngine({
    home, homes, allowRoots: [dir], registerWithCli: false, accountsHome, endpoints: provider.endpoints,
    claude: { command: [process.execPath, "--experimental-strip-types", "--no-warnings", path.join(here, "claude-stand-in.ts")], env: { ...process.env, CLAUDE_STAND_IN: claudeMode, CLAUDE_STAND_IN_RECORD: record } },
    worker: async () => worker,
  });
  const signIn = (expires: number) => openAccounts(accountsHome, home).save({ route: "codex", access: codexAccess(), refresh: "rt_codex_1", expires, accountId: "4f0c2d1e-9a8b-4c7d-8e6f-5a4b3c2d1e0f", label: "person@example.com", connectedAt: Date.now() });
  signIn(Date.now() + 3_600_000);
  const imported = engine.stageFolder(path.join(here, "fixtures", "matt"));
  engine.validateDraft(imported.id, { selection: imported.choices.map((choice) => choice.code) });
  engine.confirmDraft(imported.id);
  engine.createProfile("Source");
  engine.addToProfile("Source", "matt");
  const source = codePackage(dir, id, "route", choices, module);
  const plugins = codeViews(home);
  plugins.add(source);
  plugins.review(id).apply();
  let drafts = 0;
  const mix = () => {
    const draft = engine.stageMix(`Mixed ${++drafts}`, ["Source"]);
    return { id: draft.id, sha256: (engine.draftRequest(draft.id, instruction) as { sha256: string }).sha256 };
  };
  const applied = (draft: string) => (engine.inspectDraft(draft) as { selection: string[] | null }).selection !== null;
  return {
    dir, home, engine, plugins, source, provider, stand, mix, applied, record, signIn,
    refreshes: () => refreshes,
    launches: () => fs.existsSync(`${record}.launches`) ? fs.readFileSync(`${record}.launches`, "utf8").trim().split("\n").length : 0,
    setAnswer: (next: Answer) => { answer = next; },
    setWorker: (next: typeof worker) => { worker = next; },
  };
}

const send = (engine: ReturnType<typeof openEngine>, draft: { id: string; sha256: string }, destination: string, more: Partial<Parameters<ReturnType<typeof openEngine>["send"]>[1]> = {}) =>
  engine.send(draft.id, { route: id, destination, sha256: draft.sha256, text: instruction, ...more });
const choose = (engine: ReturnType<typeof openEngine>, draft: { id: string }) => engine.routeChoice(draft.id, { route: id, text: instruction });

test("the route is given only the purpose and its choices, and Send makes the one call it showed", supported, async (t) => {
  const { engine, provider, stand, mix, applied, launches, plugins } = await setup(t);
  const draft = mix();
  const shown = await choose(engine, draft);
  assert.deepEqual([shown.plugin.id, shown.plugin.version, shown.agent, shown.backend, shown.model, shown.request], [id, "1.0.0", "codex", "codex", "gpt-6.1-terra", draft.sha256]);
  assert.match(shown.plugin.sha256, /^[0-9a-f]{64}$/);
  assert.equal(shown.plugin.sha256, plugins.inspect(id).digest);
  assert.equal(provider.seen.length, 0, "choosing calls no provider");
  const stages: string[] = [];
  const result = await send(engine, draft, shown.destination, { onStage: (stage) => stages.push(stage) });
  assert.ok(stages.includes("waiting"));
  assert.equal(provider.seen.length, 1);
  const call = JSON.parse(provider.seen[0].body) as { model: string; tools?: unknown[] };
  assert.equal(call.model, "gpt-6.1-terra");
  assert.deepEqual(call.tools ?? [], []);
  assert.equal(launches(), 0);
  assert.ok(applied(draft.id));
  assert.ok(result);
  // Neither the instruction, the prompt, the reply nor any account detail reaches the guest.
  for (const input of stand.inputs) assert.equal(input, JSON.stringify({ purpose: "mix", choices: [codex, claude] }));
  assert.equal(stand.inputs.length, 2);
});

test("a route that chooses Claude Code starts claude once with that model", supported, async (t) => {
  const { engine, provider, mix, applied, launches, record, plugins } = await setup(t, guest(JSON.stringify(claude)));
  const draft = mix();
  const shown = await choose(engine, draft);
  assert.deepEqual([shown.agent, shown.model], ["claude", "sonnet"]);
  await send(engine, draft, shown.destination);
  assert.equal(launches(), 1);
  const { args } = JSON.parse(fs.readFileSync(record, "utf8")) as { args: string[] };
  assert.equal(args[args.indexOf("--model") + 1], "sonnet");
  assert.equal(args[args.indexOf("--tools") + 1], "");
  assert.equal(provider.seen.length, 0);
  assert.ok(applied(draft.id));
  // Withdrawn after the Send's last wait, the start itself refuses; a claude already started would instead be
  // stopped by the watch, with its own message.
  const next = mix();
  const again = await choose(engine, next);
  await assert.rejects(send(engine, next, again.destination, { onStage: (stage) => { if (stage === "waiting") plugins.deny(id); } }), /Review this installation/);
  assert.equal(launches(), 1);
  assert.equal(applied(next.id), false);
});

test("a Send with another destination, request, agent or model calls no provider", supported, async (t) => {
  const { engine, provider, mix, launches } = await setup(t);
  const draft = mix();
  const shown = await choose(engine, draft);
  const other = mix();
  const elsewhere = await choose(engine, other);
  await assert.rejects(send(engine, draft, elsewhere.destination), /differs from the one shown/);
  await assert.rejects(send(engine, draft, "0".repeat(64)), /differs from the one shown/);
  await assert.rejects(send(engine, draft, shown.destination, { text: `${instruction}!` }), /differs from the one shown/);
  await assert.rejects(send(engine, draft, shown.destination, { agent: "codex" }), /leave out --agent and --model/);
  await assert.rejects(send(engine, draft, shown.destination, { model: "gpt-6.1-terra" }), /leave out --agent and --model/);
  await assert.rejects(engine.send(draft.id, { agent: "codex", destination: shown.destination, sha256: draft.sha256, text: instruction }), /goes with --route/);
  assert.equal(provider.seen.length, 0);
  assert.equal(launches(), 0);
});

test("a disabled backend, a revoked plugin, an undeclared choice and a cancelled Send call nothing", supported, async (t) => {
  const { engine, provider, mix, plugins, stand, setWorker, launches } = await setup(t);
  const draft = mix();
  const shown = await choose(engine, draft);
  engine.plugins.apply({ operations: [{ op: "switch", id: "route:codex", enabled: false }] });
  await assert.rejects(choose(engine, draft), /off/i);
  await assert.rejects(send(engine, draft, shown.destination), /off/i);
  engine.plugins.undo();
  // Off and on again is a new approval: the choice shown before it no longer sends.
  plugins.switch(id, false);
  await assert.rejects(send(engine, draft, shown.destination), /Review this installation/);
  plugins.switch(id, true);
  await assert.rejects(send(engine, draft, shown.destination), /differs from the one shown/);
  for (const answer of [{ backend: "codex", model: "gpt-6.1-sol" }, { ...codex, url: "https://example.com" }, { backend: "grok", model: "grok-5" }, {}]) {
    setWorker(async () => answer);
    await assert.rejects(choose(engine, draft), /does not declare/);
    await assert.rejects(send(engine, draft, shown.destination), /does not declare/);
  }
  const controller = new AbortController();
  setWorker(async (module, point, generation, input, cancel, dispatch) => {
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    return stand.invoke(module, point, generation, input, cancel, dispatch);
  });
  await assert.rejects(send(engine, draft, shown.destination, { signal: controller.signal }), /Send cancelled/);
  assert.equal(provider.seen.length, 0);
  assert.equal(launches(), 0);
});

test("a redirect or an unusable reply ends the Send after its one call and applies nothing", supported, async (t) => {
  const { engine, provider, mix, applied, setAnswer } = await setup(t);
  for (const [answer, kept] of [
    [((_seen, response) => { response.writeHead(307, { location: `${provider.endpoints.codexResponses}/elsewhere` }); response.end(); }) as Answer, []],
    [replying(() => "not the JSON asked for"), ["not the JSON asked for"]],
    [replying(() => JSON.stringify({ selection: ["S99"], name: "x" })), [JSON.stringify({ selection: ["S99"], name: "x" })]],
  ] as const) {
    provider.seen.length = 0;
    const draft = mix();
    const shown = await choose(engine, draft);
    setAnswer(answer);
    const replies: string[] = [];
    await assert.rejects(send(engine, draft, shown.destination, { onReply: (reply) => replies.push(reply) }));
    // A reply the checks refuse is kept beside the refusal, as a pasted one is; a redirect brought none.
    assert.deepEqual(replies, kept);
    assert.equal(provider.seen.length, 1);
    assert.equal(applied(draft.id), false);
  }
});

// PACK-201: one named route picks by purpose, and what a person was shown is what goes out.
const chosenModels = {
  build: { backend: "codex", model: "gpt-6.1-sol" },
  fix: { backend: "codex", model: "gpt-6.1-luna" },
  review: { backend: "codex", model: "gpt-5.5" },
  mix: { backend: "claude-code", model: "opus" },
};
const everyPurpose = guest([["b", JSON.stringify(chosenModels.build)], ["f", JSON.stringify(chosenModels.fix)], ["r", JSON.stringify(chosenModels.review)], ["", JSON.stringify(chosenModels.mix)]]);
const skill = (body: string) => ({ path: "release-notes/SKILL.md", text: `---\nname: release-notes\ndescription: Writes release notes from the git log. Use when preparing a release.\n---\n\n# release-notes\n\n${body}` });
const notes = (body: string) => JSON.stringify({ name: "release-notes", description: "Writes release notes from the git log.", files: [skill(body)] });

test("one route chooses by purpose for build, fix, review and mix, and each Send makes the call it showed", supported, async (t) => {
  const { engine, provider, mix, record, setAnswer } = await setup(t, everyPurpose, { choices: Object.values(chosenModels), claudeMode: "requested-model" });
  let reply = "";
  // The provider names a dated release of the model asked for, as a real one may.
  setAnswer((seen, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(codexEvents(reply, `${(JSON.parse(seen.body) as { model: string }).model}-2026-11-01`));
  });
  async function sendShown(purpose: keyof typeof chosenModels, draft: string, ask: { fix?: boolean; review?: "security" } = {}, text?: string) {
    const preview = engine.draftRequest(draft, text, ask) as { sha256: string; prompt: { text: string } };
    const shown = await engine.routeChoice(draft, { route: id, text, ...ask });
    assert.deepEqual([shown.backend, shown.model, shown.request], [chosenModels[purpose].backend, chosenModels[purpose].model, preview.sha256], purpose);
    const calls = provider.seen.length;
    await engine.send(draft, { route: id, destination: shown.destination, sha256: preview.sha256, text, ...ask });
    if (shown.backend === "codex") {
      assert.equal(provider.seen.length, calls + 1, purpose);
      const body = JSON.parse(provider.seen[calls].body) as { model: string; input: { content: { text: string }[] }[] };
      assert.deepEqual([body.model, body.input[0].content[0].text], [shown.model, preview.prompt.text], purpose);
    } else {
      assert.equal(provider.seen.length, calls, purpose);
      const { args, stdin } = JSON.parse(fs.readFileSync(record, "utf8")) as { args: string[]; stdin: string };
      assert.deepEqual([args[args.indexOf("--model") + 1], stdin], [shown.model, preview.prompt.text], purpose);
    }
  }
  const build = engine.stageBuild("A skill that writes release notes from the git log", ["codex"], "skill");
  reply = notes("Read the git log since the last tag and group changes by type.\n");
  await sendShown("build", build.id);
  // An invisible character is something the checks block on, so there is something to fix.
  engine.validateDraft(build.id, notes(`Read the log${String.fromCodePoint(0x200b)} and write notes.\n`));
  reply = JSON.stringify({ fix: true, name: "release-notes", description: "Writes release notes from the git log.", files: [skill("Read the log and write notes.\n")] });
  await sendShown("fix", build.id, { fix: true });
  reply = JSON.stringify({ findings: [] });
  await sendShown("review", build.id, { review: "security" });
  await sendShown("mix", mix().id, {}, instruction);
});

test("an answering model other than the chosen one applies nothing and reaches no history", supported, async (t) => {
  // The stand-ins answer as gpt-6.1-terra and claude-sonnet-5-5 whatever was asked. The last stream names another
  // model only as it opens and none when it finishes.
  const opensAsAnother: Answer = (_seen, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(codexEvents(mixReply).replace(/("status":"completed"),"model":"gpt-6.1-terra"/, "$1"));
  };
  for (const [chosen, answer] of [[chosenModels.build], [chosenModels.mix], [chosenModels.build, opensAsAnother]] as const) {
    const { engine, mix, applied, setAnswer } = await setup(t, guest(JSON.stringify(chosen)), { choices: [chosen] });
    if (answer) setAnswer(answer);
    const draft = mix();
    const shown = await choose(engine, draft);
    const replies: string[] = [];
    await assert.rejects(send(engine, draft, shown.destination, { onReply: (text) => replies.push(text) }), new RegExp(`answered, not the ${chosen.model} the route chose`));
    assert.deepEqual([replies, applied(draft.id)], [[], false]);
  }
});

// PACK-201 and docs/ai-routes.md: a provider's failure is told by its code alone, and its words reach no history.
test("a failed or differently named reply puts no provider text in the error or the thread", supported, async (t) => {
  const marker = "stand-in-marker";
  const events = (type: string, response: object) => ((_seen, out) => {
    out.writeHead(200, { "content-type": "text/event-stream" });
    out.end(`data: ${JSON.stringify({ type, response })}\n\n`);
  }) satisfies Answer;
  // The last stream names another model only beside its text, and none when it finishes.
  const beside: Answer = (_seen, out) => {
    out.writeHead(200, { "content-type": "text/event-stream" });
    out.end(codexEvents(mixReply).replaceAll(`,"model":"gpt-6.1-terra"`, "").replace(`"delta":`, `"response":{"model":"${marker}"},"delta":`));
  };
  // A stream that delivers text deltas first and only names another model on completion: packdeck.send must not leak
  // the streamed partial text into thread history when the code route withholds onReply.
  const lateWrongModel: Answer = (_seen, out) => {
    out.writeHead(200, { "content-type": "text/event-stream" });
    const stream = codexEvents(mixReply);
    const needle = `"model":"gpt-6.1-terra"`;
    const last = stream.lastIndexOf(needle);
    out.end(stream.slice(0, last) + `"model":"${marker}"` + stream.slice(last + needle.length));
  };
  const failed = { model: marker, status: "failed", error: { code: "server_error" } };
  for (const [answer, told] of [
    [events("response.failed", failed), /error: server_error/],
    [events("response.completed", failed), /error: server_error/],
    [events("response.done", failed), /error: server_error/],
    [events("response.created", { model: marker }), /another model answered/],
    [beside, /another model answered/],
    [lateWrongModel, /another model answered/],
  ] as const) {
    const { engine, mix, setAnswer } = await setup(t);
    setAnswer(answer);
    const draft = mix();
    const shown = await choose(engine, draft);
    const panel = createPanelRequests(engine);
    await assert.rejects(panel["packdeck.send"]({ id: draft.id, route: id, destination: shown.destination, request: draft.sha256, text: instruction }), (error: Error) => told.test(error.message) && !error.message.includes(marker));
    const messages = panel["packdeck.thread.get"]({ id: draft.id }).messages;
    assert.equal(messages.filter((m) => m.role === "reply").length, 0, "a refused code-route Send keeps no partial reply in thread history");
    const thread = JSON.stringify(messages);
    assert.match(thread, told);
    assert.doesNotMatch(thread, new RegExp(marker));
  }
});

test("a prompt edited while the route chooses sends neither the old nor the new request", supported, async (t) => {
  const { engine, provider, mix, stand, setWorker, launches } = await setup(t);
  const draft = mix();
  const edit = () => engine.plugins.apply({ operations: [{ op: "set", id: "prompt:mix", key: "text", value: `${getPrompt("mix").text}\nAnswer briefly.` }] });
  edit();
  const edited = (engine.draftRequest(draft.id, instruction) as { sha256: string }).sha256;
  engine.plugins.undo();
  const shown = await choose(engine, draft);
  setWorker(async (...args) => {
    const reply = await stand.invoke(...args);
    edit();
    return reply;
  });
  // The destination shown for the old request beside the sha256 of the new one.
  await assert.rejects(send(engine, draft, shown.destination, { sha256: edited }), /differs from the one shown/);
  assert.equal(provider.seen.length, 0);
  assert.equal(launches(), 0);
});

test("another process's withdrawal stops a Send in flight, and its reply is never taken", supported, async (t) => {
  const { dir, home, engine, mix, applied, setAnswer } = await setup(t);
  const draft = mix();
  const shown = await choose(engine, draft);
  const env = { HOME: dir, PACKDECK_HOME: home, PACKDECK_REGISTER_CLI: "0", PATH: "" };
  let denied: Promise<unknown> | undefined;
  // The provider holds its answer: only the other process's Deny can end this Send.
  setAnswer(() => { denied = promisify(execFile)(process.execPath, [path.resolve(here, "../src/cli.ts"), "plugins", "deny", id], { env }); });
  const replies: string[] = [];
  await assert.rejects(send(engine, draft, shown.destination, { timeoutMs: 60_000, onReply: (text) => replies.push(text) }), /approval changed/);
  await denied;
  assert.deepEqual([replies, applied(draft.id)], [[], false]);
});

test("a reply that arrives as approval is withdrawn reaches no history", supported, async (t) => {
  const { engine, mix, applied, plugins } = await setup(t);
  const draft = mix();
  const shown = await choose(engine, draft);
  const replies: string[] = [];
  await assert.rejects(send(engine, draft, shown.destination, { onReply: (text) => replies.push(text), onStage: (stage) => { if (stage === "checking") plugins.deny(id); } }), /Review this installation/);
  assert.deepEqual([replies, applied(draft.id)], [[], false]);
});

test("a withdrawal before a sign-in refresh or a claude check starts neither", supported, async (t) => {
  const { engine, mix, plugins, signIn, refreshes, provider } = await setup(t);
  const draft = mix();
  const shown = await choose(engine, draft);
  signIn(Date.now());
  // The second "starting" comes after the route chose, as the Send goes to the backend.
  let starts = 0;
  await assert.rejects(send(engine, draft, shown.destination, { onStage: (stage) => { if (stage === "starting" && ++starts === 2) plugins.deny(id); } }), /Review this installation/);
  assert.deepEqual([refreshes(), provider.seen.length], [0, 0]);
  // claude is asked for its help and then its sign-in; each start is the caller's to refuse.
  let dispatched = 0;
  const program = { command: [process.execPath, "--experimental-strip-types", "--no-warnings", path.join(here, "claude-stand-in.ts")], env: { ...process.env, CLAUDE_STAND_IN: "signed-in" } };
  await assert.rejects(claudeState(program, undefined, (start) => {
    if (++dispatched === 2) throw new Error("withdrawn after the help");
    return start();
  }), /withdrawn after the help/);
  assert.equal(dispatched, 2);
});

// The CLI starts the built worker, so this needs npm run build:runner in desktop first.
const built = { skip: supported.skip || (!fs.existsSync(path.join(here, "../desktop/dist-runner/client.mjs")) && "the isolated worker is not built") };

test("the CLI shows a route's choice from the real worker and sends only to that destination", built, async (t) => {
  const { dir, engine, mix, home, record, launches, applied } = await setup(t, guest(JSON.stringify(claude)));
  const draft = mix();
  // The only claude on the child's PATH is the stand-in.
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nCLAUDE_STAND_IN_RECORD='${record}' exec '${process.execPath}' --experimental-strip-types --no-warnings '${path.join(here, "claude-stand-in.ts")}' "$@"\n`, { mode: 0o755 });
  const env = { HOME: dir, PACKDECK_HOME: home, PACKDECK_REGISTER_CLI: "0", PATH: bin };
  const cli = (...args: string[]) => execFileSync(process.execPath, [path.resolve(here, "../src/cli.ts"), ...args], { env, encoding: "utf8", stdio: "pipe" });
  const listed = JSON.parse(cli("plugins", "list", "--kind", "route", "--json")) as { id: string; enabled: boolean }[];
  assert.ok(listed.some((row) => row.id === id && row.enabled));
  const request = JSON.parse(cli("request", draft.id, "--route", id, "--text", instruction, "--json")) as { sha256: string; route: Awaited<ReturnType<typeof choose>> };
  assert.deepEqual(request.route, await choose(engine, draft));
  const sendArgs = ["send", draft.id, "--route", id, "--request", request.sha256, "--text", instruction];
  assert.throws(() => cli("request", draft.id, `--route=${id}`, "--text", instruction), /--route takes its value as the next argument/);
  assert.throws(() => cli("send", draft.id, `--route=${id}`, "--agent", "claude", "--request", request.sha256, "--text", instruction), /--route takes its value as the next argument/);
  // PACK-201 keeps the built-ins: a --text that only looks like an option stays the text.
  for (const text of ["--route", "--destination"]) {
    const plain = JSON.parse(cli("request", draft.id, "--text", text, "--json")) as { sha256: string; route?: unknown };
    assert.equal(plain.route, undefined);
    assert.throws(() => cli("send", draft.id, "--text", text, "--agent", "codex", "--request", plain.sha256), /no Packdeck sign-in/);
  }
  // A --text value is passed over before --route is read, and a --route never stands in for another option's value.
  const literal = ["--text", "--agent", "--route", id];
  const previewed = JSON.parse(cli("request", draft.id, ...literal, "--json")) as { sha256: string; route: { destination: string } };
  assert.throws(() => cli("send", draft.id, ...literal, "--request", previewed.sha256, "--destination", "0".repeat(64)), /differs from the one shown/);
  const standIns: Array<[string[], RegExp]> = [[["--route", id], /--model needs a value/], [[`--route=${id}`], /--route takes its value as the next argument/]];
  for (const [route, message] of standIns) {
    assert.throws(() => cli("send", draft.id, "--model", ...route, "--agent", "claude", "--request", request.sha256, "--text", instruction), message);
  }
  assert.throws(() => cli(...sendArgs), /needs --destination/);
  assert.throws(() => cli(...sendArgs, "--destination", "0".repeat(64)), /differs from the one shown/);
  assert.throws(() => cli("send", draft.id, "--agent", "codex", "--destination", request.route.destination, "--request", request.sha256, "--text", instruction), /goes with --route/);
  assert.equal(launches(), 0);
  cli(...sendArgs, "--destination", request.route.destination);
  assert.equal(launches(), 1);
  assert.ok(applied(draft.id));
});

// The machine check: a call starts, and its reply is applied, only while the approval shown is still the current one,
// the backend is on and the request is the one shown. Every pair of changes, at every pair of the four moments a Send
// passes, on the real engine.
const changes = ["unchanged", "off", "off-on", "deny", "approve-again", "reinstall", "backend-off", "backend-off-on", "restore", "edit-request"] as const;
const moments = ["before Send", "while the route chooses", "as the call starts", "while the call is out"] as const;

test("every pair of changes between choice, call and reply dispatches only what is currently approved", supported, async (t) => {
  const { engine, provider, mix, applied, plugins, source, setAnswer, setWorker, stand } = await setup(t);
  const pairs = moments.flatMap((_, early) => moments.map((__, late) => [early, late])).filter(([early, late]) => early < late);
  for (const [early, late] of pairs) for (const first of changes) for (const second of changes) {
    const label = `${first} ${moments[early]}, then ${second} ${moments[late]}`;
    // A fresh approval and both switches on for each case.
    if (plugins.list().length) plugins.remove(id);
    plugins.add(source);
    plugins.review(id).apply();
    engine.plugins.apply({ operations: [{ op: "switch", id: "route:codex", enabled: true }, { op: "set", id: "prompt:mix", key: "text", value: null }] });
    let approval: "shown" | "changed" | "off" | "gone" = "shown";
    let backend = true;
    let request = true;
    function change(action: typeof changes[number]) {
      switch (action) {
        case "unchanged": break;
        case "off": if (approval === "shown" || approval === "changed") { plugins.switch(id, false); approval = "off"; } break;
        case "off-on": if (approval !== "gone") { plugins.switch(id, false); plugins.switch(id, true); approval = "changed"; } break;
        case "deny": plugins.deny(id); approval = "gone"; break;
        case "approve-again": plugins.deny(id); plugins.review(id).apply(); approval = "changed"; break;
        case "reinstall": plugins.remove(id); plugins.add(source); plugins.review(id).apply(); approval = "changed"; break;
        case "backend-off": case "backend-off-on":
          engine.plugins.apply({ operations: [{ op: "switch", id: "route:codex", enabled: false }] });
          if (action === "backend-off-on") engine.plugins.apply({ operations: [{ op: "switch", id: "route:codex", enabled: true }] });
          backend = action === "backend-off-on";
          break;
        case "restore": engine.restore(); approval = "gone"; request = true; break;
        case "edit-request": engine.plugins.apply({ operations: [{ op: "set", id: "prompt:mix", key: "text", value: `${getPrompt("mix").text}\nAnswer briefly.` }] }); request = false; break;
      }
    }
    const allowed = () => approval === "shown" && backend && request;
    const draft = mix();
    const shown = await choose(engine, draft);
    provider.seen.length = 0;
    let dispatch: boolean | undefined;
    let apply: boolean | undefined;
    const at = (moment: number) => {
      if (moment === early) change(first);
      if (moment === late) change(second);
    };
    at(0);
    // Refused before the call's start unless everything still stands once the route has chosen.
    let startable = false;
    setWorker(async (...args) => {
      const reply = await stand.invoke(...args);
      at(1);
      startable = allowed();
      return reply;
    });
    setAnswer((seen, response) => {
      at(3);
      apply = allowed();
      return replying(() => mixReply)(seen, response);
    });
    const replies: string[] = [];
    const sending = send(engine, draft, shown.destination, {
      onReply: (text) => replies.push(text),
      onStage: (stage) => {
        if (stage !== "waiting") return;
        at(2);
        dispatch = allowed();
      },
    });
    const outcome = await sending.then(() => "applied", () => "refused");
    assert.equal(provider.seen.length, dispatch ? 1 : 0, `${label}: calls`);
    assert.equal(outcome, dispatch && apply ? "applied" : "refused", `${label}: outcome`);
    assert.equal(applied(draft.id), outcome === "applied", `${label}: draft`);
    assert.equal(replies.length, outcome === "applied" ? 1 : 0, `${label}: replies handed on`);
    setWorker(stand.invoke);
    // A Send refused at its start never reaches the later moments; any other reaches the call's start.
    assert.equal(dispatch !== undefined, startable, `${label}: reached the call`);
  }
});
