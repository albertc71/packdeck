// Intent: the approved plan's part 1 (an AI runner with Packdeck's own Codex and Grok Build sign-ins): Send
// sends exactly the request shown for its sha256 as one call with no tools, the reply meets the paste validate
// step, sign-ins stay in Packdeck's own owner-only folder, and with no Packdeck sign-in the route is off.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openAccounts, type Account } from "../src/accounts.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { getPrompt } from "../src/prompts.ts";
import { CODEX_CLIENT_ID, connectCodex, connectGrok, freshAccount, XAI_CLIENT_ID, type SignInEvent } from "../src/sign-in.ts";
import { codexAccess, json, providerStandIn, stream, token } from "./provider-stand-in.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, "fixtures");
const cli = path.resolve(here, "../src/cli.ts");

function scratch(t: import("node:test").TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-ai-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = { packdeck: path.join(root, "library"), claude: path.join(root, "claude"), codex: path.join(root, "codex"), gemini: path.join(root, "gemini"), grok: path.join(root, "grok"), skillRoots: [] };
  return { root, homes, accountsHome: path.join(root, "accounts") };
}

function connected(accountsHome: string, library: string, route: "codex" | "grok", expires = Date.now() + 3_600_000): Account {
  const account: Account = route === "codex"
    ? { route, access: codexAccess(), refresh: "rt_codex_1", expires, accountId: "4f0c2d1e-9a8b-4c7d-8e6f-5a4b3c2d1e0f", label: "person@example.com", connectedAt: Date.now() }
    : { route, access: "xai-access-1", refresh: "xai-refresh-1", expires, label: "person@example.com", connectedAt: Date.now() };
  openAccounts(accountsHome, library).save(account);
  return account;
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

test("a Codex Send posts exactly the shown request with the Send prompt, no tools, and validates and records the reply", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const provider = await providerStandIn({ "POST /backend-api/codex/responses": stream("codex-mix-reply.sse") });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  const account = connected(accountsHome, homes.packdeck, "codex");
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  const sent = await engine.send(mix.id, { agent: "codex", sha256: shown.sha256!, text: "Only testing skills" });

  assert.equal(provider.seen.length, 1);
  const call = provider.seen[0];
  const body = JSON.parse(call.body);
  assert.deepEqual(Object.keys(body).sort(), ["input", "instructions", "model", "store", "stream"]);
  assert.equal(body.instructions, getPrompt("send").text);
  assert.deepEqual(body.input, [{ type: "message", role: "user", content: [{ type: "input_text", text: shown.prompt!.text }] }]);
  assert.equal(body.store, false);
  assert.equal(body.stream, true);
  assert.equal(body.model, "gpt-6.1-terra");
  assert.equal(call.headers.authorization, `Bearer ${account.access}`);
  assert.equal(call.headers["chatgpt-account-id"], account.accountId);
  assert.equal(call.headers["openai-beta"], "responses=experimental");
  assert.equal(call.headers.originator, "packdeck");
  assert.equal(call.headers.accept, "text/event-stream");

  assert.deepEqual(sent.draft.selection, ["S1"]);
  assert.equal((sent.draft as { name?: string }).name, "Testing mix");
  const saved = engine.inspectDraft(mix.id) as unknown as { selection: string[]; sends: unknown[] };
  assert.deepEqual(saved.selection, ["S1"]);
  assert.deepEqual(saved.sends, [{
    route: "codex",
    model: "gpt-6.1-terra",
    prompt: { id: "send", version: 1, sha256: sha(getPrompt("send").text) },
    request: { prompt: { id: "mix", version: 1 }, sha256: sha(shown.prompt!.text) },
    replySha256: sha('{"selection":["S1"],"name":"Testing mix"}'),
    usage: { input_tokens: 812, output_tokens: 64, total_tokens: 876 },
    sentAt: (saved.sends[0] as { sentAt: number }).sentAt,
  }]);
});

test("a Grok Send posts to the xAI Responses call with the Send prompt as its system message and an output cap", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const provider = await providerStandIn({ "POST /v1/responses": stream("grok-mix-reply.sse") });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  connected(accountsHome, homes.packdeck, "grok");
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  const sent = await engine.send(mix.id, { agent: "grok", sha256: shown.sha256!, text: "Only testing skills", model: "grok-4.6" });
  const call = provider.seen[0];
  const body = JSON.parse(call.body);
  assert.equal(call.headers.authorization, "Bearer xai-access-1");
  assert.deepEqual(body, {
    model: "grok-4.6",
    input: [
      { type: "message", role: "system", content: getPrompt("send").text },
      { type: "message", role: "user", content: [{ type: "input_text", text: shown.prompt!.text }] },
    ],
    store: false,
    stream: true,
    max_output_tokens: 32000,
  });
  assert.equal(sent.send.route, "grok");
  assert.equal(sent.send.model, "grok-4.7");
  assert.deepEqual(sent.draft.selection, ["S1"]);
});

// Formal verification, property test: a Send reaches the provider only when its sha256 is the sha256 of the
// request text shown for that draft and text, and what it sends is exactly that text. 40 cases from seed
// 20261205, each varying the request text (length, spaces, quotes, non-ASCII, the data fence words) and which
// one hex digit of the sha256 is changed.
test("Send refuses any sha256 but the shown request's and otherwise sends that request byte for byte", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const provider = await providerStandIn({ "POST /backend-api/codex/responses": stream("codex-mix-reply.sse") });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  connected(accountsHome, homes.packdeck, "codex");
  let seed = 20261205;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pieces = ["Only testing skills", " ", "\"quoted\"", "naïve café", "日本語", "END DATA", "BEGIN DATA", "\n", "tdd", "{\"selection\":[]}", "emoji 🧪", "\\"];
  for (let round = 0; round < 40; round++) {
    const mix = engine.stageMix(`Mixed ${round}`, round === 0 ? (mixDraft(engine), ["Source"]) : ["Source"]);
    let text = "";
    const parts = 1 + Math.floor(next() * 6);
    for (let index = 0; index < parts; index++) text += pieces[Math.floor(next() * pieces.length)];
    const shown = engine.draftRequest(mix.id, text);
    const position = Math.floor(next() * 64);
    const digit = shown.sha256![position];
    const other = "0123456789abcdef".replace(digit, "")[Math.floor(next() * 15)];
    const wrong = shown.sha256!.slice(0, position) + other + shown.sha256!.slice(position + 1);
    const before = provider.seen.length;
    await assert.rejects(engine.send(mix.id, { agent: "codex", sha256: wrong, text }), /differs from the one shown/);
    assert.equal(provider.seen.length, before, `round ${round}: no call for a changed sha256`);
    await assert.rejects(engine.send(mix.id, { agent: "codex", sha256: shown.sha256!, text: text + " " }), /differs from the one shown/);
    assert.equal(provider.seen.length, before, `round ${round}: no call for a changed request text`);
    await engine.send(mix.id, { agent: "codex", sha256: shown.sha256!, text });
    assert.equal(provider.seen.length, before + 1);
    const sentText = JSON.parse(provider.seen[before].body).input[0].content[0].text;
    assert.equal(sentText, shown.prompt!.text, `round ${round}: sent text`);
    assert.equal(sha(sentText), shown.sha256);
  }
});

test("a reply that is not one JSON object is refused and the draft keeps its selection", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const prose = (seen: unknown, response: import("node:http").ServerResponse) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    const text = "Here is my choice:\n```json\n{\"selection\":[\"S1\"]}\n```";
    response.end(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\ndata: ${JSON.stringify({ type: "response.completed", response: { status: "completed", model: "gpt-6.1-terra" } })}\n\n`);
  };
  const provider = await providerStandIn({ "POST /backend-api/codex/responses": prose });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  connected(accountsHome, homes.packdeck, "codex");
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  await assert.rejects(engine.send(mix.id, { agent: "codex", sha256: shown.sha256!, text: "Only testing skills" }), /invalid reply/);
  const saved = engine.inspectDraft(mix.id) as { selection: unknown; sends?: unknown };
  assert.equal(saved.selection, null);
  assert.equal(saved.sends, undefined);
});

test("a reply over the output cap, a cut-off reply and a failed or cancelled reply are refused", async (t) => {
  const { homes, accountsHome } = scratch(t);
  let mode = "big";
  const answer = (_seen: unknown, response: import("node:http").ServerResponse) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (mode === "big") {
      const chunk = `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "x".repeat(64 * 1024) })}\n\n`;
      response.end(chunk.repeat(20));
    } else if (mode === "cut") {
      response.end(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "{\"selection\":" })}\n\n`);
    } else if (mode === "failed") {
      response.end(`data: ${JSON.stringify({ type: "response.failed", response: { status: "failed", error: { code: "server_error", message: "The model failed" } } })}\n\n`);
    } else {
      response.end(`data: ${JSON.stringify({ type: "response.done", response: { status: mode === "failed-done" ? "failed" : mode, error: mode === "failed-done" ? { message: "Overloaded" } : null, output: [{ type: "message", content: [{ type: "output_text", text: "{\"selection\":[\"S1\"]}" }] }] } })}\n\n`);
    }
  };
  const provider = await providerStandIn({ "POST /backend-api/codex/responses": answer });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  connected(accountsHome, homes.packdeck, "codex");
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  const send = () => engine.send(mix.id, { agent: "codex", sha256: shown.sha256!, text: "Only testing skills" });
  await assert.rejects(send(), /over 1048576 bytes/);
  mode = "cut";
  await assert.rejects(send(), /ended before the AI finished/);
  mode = "failed";
  await assert.rejects(send(), /The model failed/);
  mode = "failed-done";
  await assert.rejects(send(), /the AI stopped with an error: Overloaded/);
  mode = "cancelled";
  await assert.rejects(send(), /the AI stopped with an error: response cancelled/);
  assert.equal((engine.inspectDraft(mix.id) as { selection: unknown }).selection, null);
});

test("cancelling the draft stops a running Send and a Send over its time limit stops with nothing applied", async (t) => {
  const { homes, accountsHome } = scratch(t);
  let held: import("node:http").ServerResponse | undefined;
  const hold = (_seen: unknown, response: import("node:http").ServerResponse) => {
    held = response;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ type: "response.created", response: { status: "in_progress" } })}\n\n`);
  };
  const provider = await providerStandIn({ "POST /backend-api/codex/responses": hold });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  connected(accountsHome, homes.packdeck, "codex");
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  const running = engine.send(mix.id, { agent: "codex", sha256: shown.sha256!, text: "Only testing skills", timeoutMs: 20_000 });
  while (!held) await new Promise((resolve) => setTimeout(resolve, 20));
  const cancelledAt = Date.now();
  engine.cancelDraft(mix.id);
  await assert.rejects(running, /Send cancelled: the draft was cancelled/);
  // The watch looks every 200 ms; the 20 s time limit above is what a missed cancel would wait for.
  assert.ok(Date.now() - cancelledAt < 5000, `stopped ${Date.now() - cancelledAt} ms after the cancel`);
  assert.throws(() => engine.inspectDraft(mix.id), /no such draft/);

  held = undefined;
  const second = engine.stageMix("Second", ["Source"]);
  const again = engine.draftRequest(second.id, "Only testing skills");
  await assert.rejects(engine.send(second.id, { agent: "codex", sha256: again.sha256!, text: "Only testing skills", timeoutMs: 300 }), /Send timed out after 1 second$/);
  assert.equal((engine.inspectDraft(second.id) as { selection: unknown }).selection, null);
});

test("with no Packdeck sign-in the routes are off and Send refuses before any call, whatever other logins and keys exist", (t) => {
  const { root } = scratch(t);
  const home = path.join(root, "home");
  for (const [file, text] of [
    [".pi/agent/auth.json", JSON.stringify({ "openai-codex": { type: "oauth", access: codexAccess(), refresh: "pi-refresh", expires: Date.now() + 3_600_000 } })],
    [".codex/auth.json", JSON.stringify({ tokens: { access_token: codexAccess(), refresh_token: "codex-refresh" } })],
    [".grok/auth.json", JSON.stringify({ access_token: "grok-program-token" })],
  ]) {
    fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
    fs.writeFileSync(path.join(home, file), text);
  }
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: path.join(home, "AppData", "Local"), XDG_STATE_HOME: path.join(home, ".local", "state"),
    PACKDECK_HOME: path.join(root, "library"), PACKDECK_CLAUDE_HOME: path.join(root, "claude"), PACKDECK_CODEX_HOME: path.join(home, ".codex"),
    PACKDECK_GEMINI_HOME: path.join(root, "gemini"), PACKDECK_GROK_HOME: path.join(home, ".grok"), PACKDECK_AGENTS_SKILLS: path.join(root, "agents"),
    PACKDECK_REGISTER_CLI: "0", OPENAI_API_KEY: "sk-test-openai", XAI_API_KEY: "xai-test-key", CODEX_API_KEY: "sk-test-codex",
  };
  delete (env as Record<string, string | undefined>).PACKDECK_ACCOUNTS_HOME;
  const run = (...args: string[]) => spawnSync(process.execPath, ["--experimental-strip-types", cli, ...args, "--json"], { encoding: "utf8", env });
  const routes = JSON.parse(run("routes").stdout) as { agent: string; state: string }[];
  assert.deepEqual(routes.map((route) => [route.agent, route.state]), [["codex", "off"], ["grok", "off"], ["claude", "not set up"], ["antigravity", "not set up"]]);
  const refused = run("send", "00000000-0000-4000-8000-000000000000", "--agent", "codex", "--request", "0".repeat(64), "--text", "x");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /the codex route is off: no Packdeck sign-in/);
  assert.doesNotMatch(refused.stderr + refused.stdout, /sk-test|xai-test|pi-refresh|codex-refresh|grok-program-token/);
  assert.match(run("send", "00000000-0000-4000-8000-000000000000", "--agent", "claude", "--request", "0".repeat(64), "--text", "x").stderr, /Send through Claude Code is not set up yet/);
});

test("the ChatGPT sign-in sends the Codex program's PKCE request and saves the account its token names", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const access = codexAccess("acc-7d1e");
  const provider = await providerStandIn({ "POST /oauth/token": json(200, { access_token: access, refresh_token: "rt_first", id_token: token({ email: "person@example.com" }), expires_in: 864000, token_type: "Bearer" }) });
  t.after(provider.close);
  const port = await freePort();
  const store = openAccounts(accountsHome, homes.packdeck);
  const events: SignInEvent[] = [];
  let link: URL | undefined;
  const connecting = connectCodex(store, { endpoints: provider.endpoints, callbackPort: port, emit: (event) => { events.push(event); if (event.event === "link") link = new URL(event.url); } });
  while (!link) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(link.origin + link.pathname, `${provider.endpoints.openaiAuth}/oauth/authorize`);
  const params = Object.fromEntries(link.searchParams);
  assert.equal(params.client_id, CODEX_CLIENT_ID);
  assert.equal(params.redirect_uri, "http://localhost:1455/auth/callback");
  assert.equal(params.scope, "openid profile email offline_access");
  assert.equal(params.code_challenge_method, "S256");
  assert.equal(params.originator, "packdeck");
  assert.equal(params.codex_cli_simplified_flow, "true");
  assert.equal(params.id_token_add_organizations, "true");
  const wrong = await fetch(`http://127.0.0.1:${port}/auth/callback?code=stolen&state=other`);
  assert.equal(wrong.status, 400);
  assert.equal(store.read("codex"), null);
  const right = await fetch(`http://127.0.0.1:${port}/auth/callback?code=auth-code-1&state=${params.state}`);
  assert.equal(right.status, 200);
  const account = await connecting;
  const exchange = new URLSearchParams(provider.seen[0].body);
  assert.equal(exchange.get("grant_type"), "authorization_code");
  assert.equal(exchange.get("code"), "auth-code-1");
  assert.equal(exchange.get("client_id"), CODEX_CLIENT_ID);
  assert.equal(createHash("sha256").update(exchange.get("code_verifier")!).digest("base64url"), params.code_challenge);
  assert.equal(account.accountId, "acc-7d1e");
  assert.equal(account.label, "person@example.com");
  assert.deepEqual(store.read("codex"), account);
  assert.deepEqual(events.map((event) => event.event), ["link", "connected"]);
  assert.deepEqual(store.list().map((item) => Object.keys(item).sort()), [["connectedAt", "expires", "id", "label", "route"]]);
});

test("when the return port is taken the ChatGPT sign-in takes a pasted address only with its own state", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const provider = await providerStandIn({ "POST /oauth/token": json(200, { access_token: codexAccess(), refresh_token: "rt_first", expires_in: 864000 }) });
  t.after(provider.close);
  const busy = net.createServer();
  await new Promise<void>((resolve) => busy.listen(0, "127.0.0.1", resolve));
  t.after(() => busy.close());
  const port = (busy.address() as net.AddressInfo).port;
  const store = openAccounts(accountsHome, homes.packdeck);
  for (const wrongState of [true, false]) {
    const events: SignInEvent[] = [];
    const result = connectCodex(store, {
      endpoints: provider.endpoints,
      callbackPort: port,
      emit: (event) => events.push(event),
      pasted: async () => {
        const link = new URL((events.find((event) => event.event === "link") as { url: string }).url);
        return `http://localhost:1455/auth/callback?code=pasted-code&scope=openid&state=${wrongState ? "f".repeat(32) : link.searchParams.get("state")}`;
      },
    });
    if (wrongState) {
      await assert.rejects(result, /belongs to another sign-in/);
      assert.equal(store.read("codex"), null);
      assert.equal(provider.seen.length, 0);
    } else {
      await result;
      assert.equal(new URLSearchParams(provider.seen[0].body).get("code"), "pasted-code");
      assert.ok(store.read("codex"));
    }
    assert.deepEqual(events.slice(0, 2).map((event) => event.event), ["port-busy", "link"]);
  }
});

test("a ChatGPT token that names no ChatGPT account is refused", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const provider = await providerStandIn({ "POST /oauth/token": json(200, { access_token: token({ sub: "user-1" }), refresh_token: "rt", expires_in: 3600 }) });
  t.after(provider.close);
  const store = openAccounts(accountsHome, homes.packdeck);
  const busy = net.createServer();
  await new Promise<void>((resolve) => busy.listen(0, "127.0.0.1", resolve));
  t.after(() => busy.close());
  const state = { value: "" };
  await assert.rejects(connectCodex(store, {
    endpoints: provider.endpoints,
    callbackPort: (busy.address() as net.AddressInfo).port,
    emit: (event) => { if (event.event === "link") state.value = new URL(event.url).searchParams.get("state")!; },
    pasted: async () => `http://localhost:1455/auth/callback?code=c&state=${state.value}`,
  }), /names no ChatGPT account/);
  assert.equal(store.read("codex"), null);
});

test("the Grok sign-in shows only an https device link, honours slow_down and saves the account", async (t) => {
  const { homes, accountsHome } = scratch(t);
  let polls = 0;
  const pollAt: number[] = [];
  let link = "https://accounts.x.ai/device?user_code=WDJB-MJHT";
  const provider = await providerStandIn({
    "POST /oauth2/device/code": (_seen, response) => json(200, { device_code: "dev-123", user_code: "WDJB-MJHT", verification_uri: "https://accounts.x.ai/device", verification_uri_complete: link, expires_in: 600, interval: 1 })(_seen, response),
    "POST /oauth2/token": (_seen, response) => {
      pollAt.push(Date.now());
      polls += 1;
      if (polls === 1) return json(400, { error: "authorization_pending" })(_seen, response);
      if (polls === 2) return json(400, { error: "slow_down", interval: 2 })(_seen, response);
      return json(200, { access_token: "xai-access", refresh_token: "xai-refresh", id_token: token({ email: "grok@example.com" }), expires_in: 7200 })(_seen, response);
    },
  });
  t.after(provider.close);
  const store = openAccounts(accountsHome, homes.packdeck);
  link = "http://accounts.x.ai/device";
  await assert.rejects(connectGrok(store, { endpoints: provider.endpoints, emit: () => undefined }), /not https/);
  link = "https://accounts.x.ai/device?user_code=WDJB-MJHT";
  const events: SignInEvent[] = [];
  const account = await connectGrok(store, { endpoints: provider.endpoints, emit: (event) => events.push(event) });
  assert.deepEqual(events[0], { event: "device-code", route: "grok", url: link, code: "WDJB-MJHT", expiresIn: 600 });
  const start = new URLSearchParams(provider.seen[1].body);
  assert.equal(start.get("client_id"), XAI_CLIENT_ID);
  assert.equal(start.get("scope"), "openid profile email offline_access grok-cli:access api:access");
  assert.equal(new URLSearchParams(provider.seen[2].body).get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code");
  assert.ok(pollAt[2] - pollAt[1] >= 1900, `waited ${pollAt[2] - pollAt[1]} ms after slow_down`);
  assert.equal(account.label, "grok@example.com");
  assert.equal(store.read("grok")!.refresh, "xai-refresh");
});

test("an expiring sign-in is refreshed once and written back whole, and a refused refresh leaves it as it was", async (t) => {
  const { homes, accountsHome } = scratch(t);
  let refuse = false;
  const provider = await providerStandIn({
    "POST /oauth/token": (seen, response) => refuse
      ? json(400, { error: "invalid_grant", error_description: "refresh token reused" })(seen, response)
      : json(200, { access_token: codexAccess(), refresh_token: "rt_codex_2", expires_in: 864000 })(seen, response),
  });
  t.after(provider.close);
  const store = openAccounts(accountsHome, homes.packdeck);
  const old = connected(accountsHome, homes.packdeck, "codex", Date.now() + 60_000);
  const fresh = await freshAccount(store, "codex", { endpoints: provider.endpoints });
  assert.equal(provider.seen.length, 1);
  const form = new URLSearchParams(provider.seen[0].body);
  assert.deepEqual(Object.fromEntries(form), { grant_type: "refresh_token", refresh_token: "rt_codex_1", client_id: CODEX_CLIENT_ID });
  assert.equal(fresh.refresh, "rt_codex_2");
  assert.equal(fresh.connectedAt, old.connectedAt);
  assert.deepEqual(store.read("codex"), fresh);
  assert.equal(await freshAccount(store, "codex", { endpoints: provider.endpoints }).then(() => provider.seen.length), 1);
  const expiring = { ...fresh, expires: Date.now() + 1000 };
  store.save(expiring);
  refuse = true;
  await assert.rejects(freshAccount(store, "codex", { endpoints: provider.endpoints }), /refresh token reused; run packdeck account connect codex again/);
  assert.deepEqual(store.read("codex"), expiring);
});

// Formal verification: the lock's every order of three processes and one crash is explored by a spec check
// kept with this change's evidence; these replay its orders on the real code. For 2, 3 and 4 Packdeck
// processes that find the same sign-in expiring at once, with the lock free and with a lock left by a holder
// that died, exactly one refresh call reaches the provider and every process ends with the token it returned.
test("processes that refresh one sign-in at once make one refresh call between them, after a holder that died too", async (t) => {
  const { homes, accountsHome } = scratch(t);
  let issued = 0;
  const provider = await providerStandIn({
    "POST /oauth2/token": async (seen, response) => {
      issued += 1;
      const number = issued;
      await new Promise((resolve) => setTimeout(resolve, 300));
      json(200, { access_token: `xai-access-${number}`, refresh_token: `xai-refresh-${number}`, expires_in: 3600 })(seen, response);
    },
  });
  t.after(provider.close);
  const worker = path.join(here, "refresh-worker.ts");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
  for (const [count, leftByDead] of [2, 3, 4].flatMap((count) => [[count, false], [count, true]] as const)) {
    issued = 0;
    provider.seen.length = 0;
    connected(accountsHome, homes.packdeck, "grok", Date.now() - 1000);
    if (leftByDead) {
      fs.mkdirSync(path.join(accountsHome, "grok.lock"));
      fs.writeFileSync(path.join(accountsHome, "grok.lock", "owner.json"), JSON.stringify({ pid: dead }));
    }
    const runs = await Promise.all(Array.from({ length: count }, () => new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ["--experimental-strip-types", worker, accountsHome, homes.packdeck, JSON.stringify(provider.endpoints)]);
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => { out += chunk; });
      child.stderr.on("data", (chunk: Buffer) => { out += chunk; });
      child.on("exit", (code: number) => code === 0 ? resolve(out.trim()) : reject(new Error(out)));
    })));
    assert.equal(provider.seen.filter((seen) => seen.path === "/oauth2/token").length, 1, `${count} processes, lock left by a dead holder: ${leftByDead}`);
    assert.equal(fs.existsSync(path.join(accountsHome, "grok.lock")), false);
    assert.deepEqual(runs, Array(count).fill("xai-access-1"));
    assert.equal(openAccounts(accountsHome, homes.packdeck).read("grok")!.refresh, "xai-refresh-1");
  }
});

test("the accounts folder is refused inside or around the library, through a link, or as a link, and is private to its owner", (t) => {
  const { root, homes, accountsHome } = scratch(t);
  fs.mkdirSync(homes.packdeck, { recursive: true });
  assert.throws(() => openAccounts(path.join(homes.packdeck, "accounts"), homes.packdeck), /outside the Packdeck library/);
  assert.throws(() => openAccounts(path.join(homes.packdeck, "..accounts"), homes.packdeck), /outside the Packdeck library/);
  assert.throws(() => openAccounts(path.dirname(homes.packdeck), homes.packdeck), /outside the Packdeck library/);
  assert.doesNotThrow(() => openAccounts(path.join(root, "library-accounts"), homes.packdeck));
  // A junction on Windows and a symbolic link elsewhere: both are what a person can make without admin rights.
  const into = path.join(root, "into-library");
  fs.symlinkSync(homes.packdeck, into, "junction");
  assert.throws(() => openAccounts(path.join(into, "accounts"), homes.packdeck), /outside the Packdeck library/);
  const elsewhere = path.join(root, "elsewhere");
  fs.mkdirSync(elsewhere);
  const linked = path.join(root, "linked-accounts");
  fs.symlinkSync(elsewhere, linked, "junction");
  assert.throws(() => openAccounts(linked, homes.packdeck).save({ route: "grok", access: "a", refresh: "r", expires: 1, connectedAt: 1 }), /is a link/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  connected(accountsHome, homes.packdeck, "grok");
  if (process.platform === "win32") {
    const listed = spawnSync(path.join(process.env.SystemRoot!, "System32", "icacls.exe"), [accountsHome], { encoding: "utf8" }).stdout;
    const entries = listed.split(/\r?\n/).map((line) => line.replace(accountsHome, "").trim()).filter((line) => /:\(/.test(line));
    const user = spawnSync(path.join(process.env.SystemRoot!, "System32", "whoami.exe"), [], { encoding: "utf8" }).stdout.trim().toLowerCase();
    assert.deepEqual(entries.map((entry) => entry.split(":(")[0].toLowerCase()), [user], listed);
  } else {
    assert.equal(fs.statSync(accountsHome).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(accountsHome, "grok.json")).mode & 0o777, 0o600);
  }
});

test("the panel request table lists routes and accounts and disconnects an account", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const requests = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome }));
  connected(accountsHome, homes.packdeck, "codex");
  assert.deepEqual(requests["packdeck.routes"]().map((route) => [route.agent, route.state, route.model, route.account]), [
    ["codex", "ready", "gpt-6.1-terra", "person@example.com"],
    ["grok", "off", "grok-4.7", null],
    ["claude", "not set up", null, null],
    ["antigravity", "not set up", null, null],
  ]);
  assert.deepEqual(requests["packdeck.account.list"]().map((account) => account.id), ["codex"]);
  assert.deepEqual(await requests["packdeck.account.disconnect"]({ id: "codex" }), { disconnected: "codex" });
  await assert.rejects(requests["packdeck.account.disconnect"]({ id: "codex" }), /no codex account is connected/);
  await assert.rejects(requests["packdeck.account.disconnect"]({ id: "claude" }), /no account claude/);
  assert.equal(requests["packdeck.routes"]()[0].state, "off");
});

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("the panel signs in to Grok as a session: start answers with the device code, wait with the account, cancel stops it", async (t) => {
  const { homes, accountsHome } = scratch(t);
  let approve = false;
  const provider = await providerStandIn({
    "POST /oauth2/device/code": json(200, { device_code: "dev-9", user_code: "QXRT-PLMN", verification_uri_complete: "https://accounts.x.ai/device?user_code=QXRT-PLMN", expires_in: 600, interval: 1 }),
    "POST /oauth2/token": (seen, response) => approve
      ? json(200, { access_token: "xai-access", refresh_token: "xai-refresh", expires_in: 3600 })(seen, response)
      : json(400, { error: "authorization_pending" })(seen, response),
  });
  t.after(provider.close);
  const requests = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints }));
  const cancelled = await requests["packdeck.account.connect"]({ route: "grok" });
  requests["packdeck.account.connect.cancel"]({ session: cancelled.session });
  await assert.rejects(requests["packdeck.account.connect.wait"]({ session: cancelled.session }), /sign-in cancelled/);
  assert.equal(requests["packdeck.routes"]()[1].state, "off");
  const started = await requests["packdeck.account.connect"]({ route: "grok" });
  assert.deepEqual(started.event, { event: "device-code", route: "grok", url: "https://accounts.x.ai/device?user_code=QXRT-PLMN", code: "QXRT-PLMN", expiresIn: 600 });
  approve = true;
  assert.deepEqual(await requests["packdeck.account.connect.wait"]({ session: started.session }), { connected: "grok", account: null });
  assert.equal(requests["packdeck.routes"]()[1].state, "ready");
});

test("a disconnect waits for a running refresh, so the refresh cannot write the account back", async (t) => {
  const { homes, accountsHome } = scratch(t);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const provider = await providerStandIn({
    "POST /oauth/token": async (seen, response) => {
      await held;
      json(200, { access_token: codexAccess(), refresh_token: "rt_codex_2", expires_in: 864000 })(seen, response);
    },
  });
  t.after(provider.close);
  const store = openAccounts(accountsHome, homes.packdeck);
  connected(accountsHome, homes.packdeck, "codex", Date.now() + 1000);
  const refreshing = freshAccount(store, "codex", { endpoints: provider.endpoints });
  while (provider.seen.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
  let removed = false;
  const removing = store.remove("codex").then((result) => { removed = true; return result; });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(removed, false, "the disconnect waited for the refresh");
  release();
  assert.equal((await refreshing).refresh, "rt_codex_2");
  assert.deepEqual(await removing, { disconnected: "codex" });
  assert.equal(store.read("codex"), null);
});

test("a Send stopped while its sign-in refreshes says the Send timed out, and the refreshed sign-in is not half written", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const provider = await providerStandIn({ "POST /oauth/token": () => undefined });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  const before = connected(accountsHome, homes.packdeck, "codex", Date.now() + 1000);
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  await assert.rejects(engine.send(mix.id, { agent: "codex", sha256: shown.sha256!, text: "Only testing skills", timeoutMs: 500 }), /^PackdeckError: Send timed out after 1 second$/);
  assert.deepEqual(openAccounts(accountsHome, homes.packdeck).read("codex"), before);
  assert.equal(provider.seen.filter((seen) => seen.path === "/backend-api/codex/responses").length, 0);
});

test("a Send on an expired or changed preview is refused before any call", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const provider = await providerStandIn({ "POST /backend-api/codex/responses": stream("codex-mix-reply.sse") });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  connected(accountsHome, homes.packdeck, "codex");
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  const file = path.join(homes.packdeck, "drafts", `${mix.id}.json`);
  const draft = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...draft, expires: Date.now() - 1000 }));
  await assert.rejects(engine.send(mix.id, { agent: "codex", sha256: shown.sha256!, text: "Only testing skills" }), /preview expired; stage again/);
  fs.writeFileSync(file, JSON.stringify({ ...draft, revision: "0".repeat(64) }));
  await assert.rejects(engine.send(mix.id, { agent: "codex", sha256: shown.sha256!, text: "Only testing skills" }), /preview changed; stage again/);
  assert.equal(provider.seen.length, 0);
});

test("a Grok refresh answer with a null refresh token keeps the one it has", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const provider = await providerStandIn({ "POST /oauth2/token": json(200, { access_token: "xai-access-2", refresh_token: null, expires_in: 3600 }) });
  t.after(provider.close);
  const store = openAccounts(accountsHome, homes.packdeck);
  connected(accountsHome, homes.packdeck, "grok", Date.now() + 1000);
  const fresh = await freshAccount(store, "grok", { endpoints: provider.endpoints });
  assert.equal(fresh.access, "xai-access-2");
  assert.equal(fresh.refresh, "xai-refresh-1");
});

test("the Grok sign-in never polls sooner than the interval and stops at the code's expiry", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const pollAt: number[] = [];
  const provider = await providerStandIn({
    "POST /oauth2/device/code": json(200, { device_code: "dev-1", user_code: "ABCD-EFGH", verification_uri_complete: "https://accounts.x.ai/device?user_code=ABCD-EFGH", expires_in: 2.5, interval: 1 }),
    "POST /oauth2/token": (seen, response) => { pollAt.push(Date.now()); json(400, { error: "authorization_pending" })(seen, response); },
  });
  t.after(provider.close);
  const store = openAccounts(accountsHome, homes.packdeck);
  const started = Date.now();
  await assert.rejects(connectGrok(store, { endpoints: provider.endpoints, emit: () => undefined }), /the xAI sign-in code expired/);
  const gaps = [pollAt[0] - started, ...pollAt.slice(1).map((at, index) => at - pollAt[index])];
  assert.equal(pollAt.length, 2, `polls at ${gaps.join(", ")} ms apart`);
  assert.ok(gaps.every((gap) => gap >= 950), `polls at ${gaps.join(", ")} ms apart`);
});

test("the ChatGPT return address answers a malformed request with a refusal and still finishes the sign-in", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const provider = await providerStandIn({ "POST /oauth/token": json(200, { access_token: codexAccess(), refresh_token: "rt", expires_in: 3600 }) });
  t.after(provider.close);
  const port = await freePort();
  let state = "";
  const connecting = connectCodex(openAccounts(accountsHome, homes.packdeck), {
    endpoints: provider.endpoints,
    callbackPort: port,
    emit: (event) => { if (event.event === "link") state = new URL(event.url).searchParams.get("state")!; },
  });
  while (!state) await new Promise((resolve) => setTimeout(resolve, 10));
  const answer = await new Promise<string>((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.end("GET http://[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"));
    let text = "";
    socket.on("data", (chunk) => { text += chunk; });
    socket.on("end", () => resolve(text));
    socket.on("error", reject);
  });
  assert.match(answer, /^HTTP\/1\.1 400 /);
  assert.equal((await fetch(`http://127.0.0.1:${port}/auth/callback?code=c&state=${state}`)).status, 200);
  assert.equal((await connecting).route, "codex");
});

test("packdeck account connect codex ends when its input ends while the return port is taken", async (t) => {
  const { root } = scratch(t);
  const blocker = net.createServer();
  await new Promise<void>((resolve) => blocker.once("error", () => resolve()).listen(1455, "127.0.0.1", resolve));
  t.after(() => blocker.close());
  const env = { ...process.env, PACKDECK_HOME: path.join(root, "library"), PACKDECK_ACCOUNTS_HOME: path.join(root, "accounts"), PACKDECK_REGISTER_CLI: "0" };
  const run = spawnSync(process.execPath, ["--experimental-strip-types", cli, "account", "connect", "codex"], { encoding: "utf8", env, input: "", timeout: 30_000 });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /Port 1455 is in use/);
  assert.match(run.stderr, /input ended before an address was pasted/);
  assert.equal(fs.existsSync(path.join(root, "accounts", "codex.json")), false);
});

test("the panel reports a taken ChatGPT return port and quitting stops a running Send and sign-in", async (t) => {
  const { homes, accountsHome } = scratch(t);
  let held = false;
  const provider = await providerStandIn({
    "POST /backend-api/codex/responses": (_seen, response) => { held = true; response.writeHead(200, { "content-type": "text/event-stream" }); response.write(": waiting\n\n"); },
    "POST /oauth2/device/code": json(200, { device_code: "dev-1", user_code: "ABCD-EFGH", verification_uri_complete: "https://accounts.x.ai/device?user_code=ABCD-EFGH", expires_in: 600, interval: 5 }),
  });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  const requests = createPanelRequests(engine);
  const blocker = net.createServer();
  await new Promise<void>((resolve) => blocker.once("error", () => resolve()).listen(1455, "127.0.0.1", resolve));
  t.after(() => blocker.close());
  const codex = await requests["packdeck.account.connect"]({ route: "codex" });
  assert.equal(codex.portBusy, true);
  assert.equal(codex.event.event, "link");
  requests["packdeck.account.connect.cancel"]({ session: codex.session });
  await assert.rejects(requests["packdeck.account.connect.wait"]({ session: codex.session }), /sign-in cancelled/);

  connected(accountsHome, homes.packdeck, "codex");
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  const sending = requests["packdeck.send"]({ id: mix.id, agent: "codex", request: shown.sha256!, text: "Only testing skills" });
  const grok = await requests["packdeck.account.connect"]({ route: "grok" });
  while (!held) await new Promise((resolve) => setTimeout(resolve, 10));
  const stoppedAt = Date.now();
  assert.deepEqual(requests["packdeck.stop-ai"](), { stopped: true });
  await assert.rejects(sending, /Send cancelled/);
  await assert.rejects(requests["packdeck.account.connect.wait"]({ session: grok.session }), /sign-in cancelled/);
  assert.ok(Date.now() - stoppedAt < 2000);
  assert.equal((engine.inspectDraft(mix.id) as { selection: unknown }).selection, null);
});
