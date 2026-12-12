// PACK-201 part routes-and-sources: a named code route picks an allowed backend and model by the request's purpose
// alone, the choice and exact request are bound to the plugin version before one tool-free Send, and no call or
// applied reply happens without a current approval. Codex and Claude Code are local stand-ins.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openAccounts } from "../src/accounts.ts";
import { codeViews } from "../src/code-views.ts";
import { openEngine } from "../src/engine.ts";
import { homesFromEnv } from "../src/paths.ts";
import { codePackage, guest, standInWorker } from "./code-fixtures.ts";
import { codexAccess, providerStandIn, replying, type Answer } from "./provider-stand-in.ts";

const supported = { skip: process.platform !== "linux" || process.arch !== "x64" };
const here = path.dirname(fileURLToPath(import.meta.url));
const id = "code:by-purpose";
const codex = { backend: "codex", model: "gpt-6.1-terra" };
const claude = { backend: "claude-code", model: "sonnet" };
const mixReply = (JSON.parse(fs.readFileSync(path.join(here, "fixtures", "providers", "claude-mix-reply.json"), "utf8")) as { result: string }).result;
const instruction = "Keep the skills for test-first work";

// The route answers Codex for a mix request and Claude Code for every other purpose.
const byPurpose = guest([["m", JSON.stringify(codex)], ["", JSON.stringify(claude)]]);

async function setup(t: import("node:test").TestContext, module = byPurpose) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "code-route-"));
  const home = path.join(dir, "packdeck");
  const homes = homesFromEnv({ PACKDECK_HOME: home }, dir);
  const accountsHome = path.join(dir, "accounts");
  let answer: Answer = replying(() => mixReply);
  const provider = await providerStandIn({ "POST /backend-api/codex/responses": (seen, response) => answer(seen, response) });
  t.after(async () => {
    await provider.close();
    fs.rmSync(dir, { force: true, recursive: true });
  });
  const record = path.join(dir, "claude-run.json");
  const stand = standInWorker();
  let worker = stand.invoke;
  const engine = openEngine({
    home, homes, allowRoots: [dir], registerWithCli: false, accountsHome, endpoints: provider.endpoints,
    claude: { command: [process.execPath, "--experimental-strip-types", "--no-warnings", path.join(here, "claude-stand-in.ts")], env: { ...process.env, CLAUDE_STAND_IN: "signed-in", CLAUDE_STAND_IN_RECORD: record } },
    worker: async () => worker,
  });
  openAccounts(accountsHome, home).save({ route: "codex", access: codexAccess(), refresh: "rt_codex_1", expires: Date.now() + 3_600_000, accountId: "4f0c2d1e-9a8b-4c7d-8e6f-5a4b3c2d1e0f", label: "person@example.com", connectedAt: Date.now() });
  const imported = engine.stageFolder(path.join(here, "fixtures", "matt"));
  engine.validateDraft(imported.id, { selection: imported.choices.map((choice) => choice.code) });
  engine.confirmDraft(imported.id);
  engine.createProfile("Source");
  engine.addToProfile("Source", "matt");
  const source = codePackage(dir, id, "route", [codex, claude], module);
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
    dir, home, engine, plugins, source, provider, stand, mix, applied, record,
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
  for (const answer of [
    ((_seen, response) => { response.writeHead(307, { location: `${provider.endpoints.codexResponses}/elsewhere` }); response.end(); }) as Answer,
    replying(() => "not the JSON asked for"),
    replying(() => JSON.stringify({ selection: ["S99"], name: "x" })),
  ]) {
    provider.seen.length = 0;
    const draft = mix();
    const shown = await choose(engine, draft);
    setAnswer(answer);
    await assert.rejects(send(engine, draft, shown.destination));
    assert.equal(provider.seen.length, 1);
    assert.equal(applied(draft.id), false);
  }
});

// The CLI starts the built worker, so this needs npm run build:runner in desktop first.
const built = { skip: supported.skip || (!fs.existsSync(path.join(here, "../desktop/dist-runner/client.mjs")) && "the isolated worker is not built") };

test("the CLI shows a route's choice from the real worker and sends only to that destination", built, async (t) => {
  const { dir, engine, mix, home, provider } = await setup(t);
  const draft = mix();
  const env = { HOME: dir, PACKDECK_HOME: home, PACKDECK_REGISTER_CLI: "0", PATH: "" };
  const cli = (...args: string[]) => execFileSync(process.execPath, [path.resolve(here, "../src/cli.ts"), ...args], { env, encoding: "utf8", stdio: "pipe" });
  const listed = JSON.parse(cli("plugins", "list", "--kind", "route", "--json")) as { id: string; enabled: boolean }[];
  assert.ok(listed.some((row) => row.id === id && row.enabled));
  const request = JSON.parse(cli("request", draft.id, "--route", id, "--text", instruction, "--json")) as { sha256: string; route: Awaited<ReturnType<typeof choose>> };
  assert.deepEqual(request.route, await choose(engine, draft));
  const sendArgs = ["send", draft.id, "--route", id, "--request", request.sha256, "--text", instruction];
  assert.throws(() => cli(...sendArgs), /needs --destination/);
  // Every check passes and it stops for want of a sign-in: this home has none, so nothing can be called.
  assert.throws(() => cli(...sendArgs, "--destination", request.route.destination), /no Packdeck sign-in/);
  assert.throws(() => cli("send", draft.id, "--agent", "codex", "--destination", request.route.destination, "--request", request.sha256, "--text", instruction), /goes with --route/);
  assert.equal(provider.seen.length, 0);
});

// The machine check: a call starts, and its reply is applied, only while the approval shown is still the current one
// and the backend is on. Every pair of changes, at every pair of the three moments a Send passes, on the real engine.
const changes = ["unchanged", "off", "off-on", "deny", "approve-again", "reinstall", "backend-off", "backend-off-on", "restore"] as const;
const moments = ["before Send", "as the call starts", "while the call is out"] as const;

test("every pair of changes between choice, call and reply dispatches only what is currently approved", supported, async (t) => {
  const { engine, provider, mix, applied, plugins, source, setAnswer } = await setup(t);
  for (const [early, late] of [[0, 1], [0, 2], [1, 2]]) for (const first of changes) for (const second of changes) {
    const label = `${first} ${moments[early]}, then ${second} ${moments[late]}`;
    // A fresh approval and both switches on for each case.
    if (plugins.list().length) plugins.remove(id);
    plugins.add(source);
    plugins.review(id).apply();
    engine.plugins.apply({ operations: [{ op: "switch", id: "route:codex", enabled: true }] });
    let approval: "shown" | "changed" | "off" | "gone" = "shown";
    let backend = true;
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
        case "restore": engine.restore(); approval = "gone"; break;
      }
    }
    const allowed = () => approval === "shown" && backend;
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
    const startable = allowed();
    setAnswer((seen, response) => {
      at(2);
      apply = allowed();
      return replying(() => mixReply)(seen, response);
    });
    const sending = send(engine, draft, shown.destination, {
      onStage: (stage) => {
        if (stage !== "waiting") return;
        at(1);
        dispatch = allowed();
      },
    });
    const outcome = await sending.then(() => "applied", () => "refused");
    assert.equal(provider.seen.length, dispatch ? 1 : 0, `${label}: calls`);
    assert.equal(outcome, dispatch && apply ? "applied" : "refused", `${label}: outcome`);
    assert.equal(applied(draft.id), outcome === "applied", `${label}: draft`);
    // A Send refused at its start never reaches the later moments; any other reaches the call's start.
    assert.equal(dispatch !== undefined, startable, `${label}: reached the call`);
  }
});
