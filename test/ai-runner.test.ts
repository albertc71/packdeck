// Intent: the approved plan's part 1 (an AI runner with Packdeck's own Codex and Grok Build sign-ins): Send
// sends exactly the request shown for its sha256 as one call with no tools, the reply meets the paste validate
// step, sign-ins stay in Packdeck's own owner-only folder, and with no Packdeck sign-in the route is off. Once
// build and review drafts reached main, the task to wire them asked that packdeck send accepts their shown requests,
// validates their replies through the same paste step, and records the Send on the draft.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import childProcess, { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { HOME_PRIVACY_RETRIES, macAclAllows, openAccounts, type Account } from "../src/accounts.ts";
import { createRunner } from "../src/ai-runner.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { getPrompt } from "../src/prompts.ts";
import type { DraftRequest } from "../src/draft-requests.ts";
import { FILES_REPLY_LIMITS, PASTED_DRAFT_BYTES, REVIEW_REPLY_LIMITS } from "../src/replies.ts";
import { CODEX_CLIENT_ID, connectCodex, connectGrok, freshAccount, XAI_CLIENT_ID, type SignInEvent } from "../src/sign-in.ts";
import { deadHolder } from "./dead-holder.ts";
import { codexAccess, codexEvents, grokPollClock, json, providerStandIn, replying, stream, token, type Answer } from "./provider-stand-in.ts";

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

function skillText(name: string, description: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${body}`;
}

const RELEASE_NOTES = {
  name: "release-notes",
  description: "Writes release notes from the git log.",
  files: [
    { path: "release-notes/SKILL.md", text: skillText("release-notes", "Writes release notes from the git log. Use when preparing a release.", "Read the git log since the last tag and group changes by type.\n") },
    { path: "release-notes/reference/format.md", text: "# Format\n\nOne heading per change type.\n" },
  ],
};

// A skill reply whose file holds an invisible character, which the checks block on, so the draft has something to fix.
const HIDDEN = JSON.stringify({ name: "release-notes", description: "Writes release notes.", files: [
  { path: "release-notes/SKILL.md", text: skillText("release-notes", "Writes release notes.", `Read the log${String.fromCodePoint(0x200b)} and write notes.\n`) },
] });

type SendView = { route: string; model: string; prompt: { id: string; version: number; sha256: string }; request: { prompt: { id: string; version: number }; sha256: string }; replySha256: string; usage: unknown; sentAt: number };
type BuildView = { id: string; rounds: number; preview: { filesFolder: string; checks: { blocked: boolean; aiFindings: unknown[]; aiCompatibility: unknown[] } } | null; sends?: SendView[] };

// What a draft holds once a reply is applied, apart from what differs between two drafts given the same replies:
// its id, expiry, the name of its revision folder and its Sends. The preview's files are read by their contents.
function draftState(home: string, id: string) {
  const file = [path.join(home, "drafts", `${id}.json`), path.join(home, "drafts", id, "draft.json")].find((candidate) => fs.existsSync(candidate))!;
  const record = JSON.parse(fs.readFileSync(file, "utf8"));
  const strip = (value: unknown): unknown => Array.isArray(value) ? value.map(strip)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([key]) => !["id", "expires", "filesFolder", "sends"].includes(key)).map(([key, item]) => [key, strip(item)]))
    : value;
  const folder = record.preview ? path.join(home, "drafts", id, record.preview.filesFolder) : null;
  const files = folder ? Object.fromEntries(fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => {
    const full = path.join(entry.parentPath, entry.name);
    return [path.relative(folder, full).replaceAll("\\", "/"), fs.readFileSync(full, "utf8")];
  }).sort(([a], [b]) => (a < b ? -1 : 1))) : null;
  return { record: strip(record), files };
}

// Every byte under a draft's own file or folder, so a refused reply is seen to leave it exactly as it was.
function draftBytes(home: string, id: string): Record<string, string> {
  const single = path.join(home, "drafts", `${id}.json`);
  if (fs.existsSync(single)) return { [`${id}.json`]: fs.readFileSync(single).toString("base64") };
  const folder = path.join(home, "drafts", id);
  return Object.fromEntries(fs.readdirSync(folder, { recursive: true, withFileTypes: true }).map((entry) => {
    const full = path.join(entry.parentPath, entry.name);
    return [path.relative(folder, full).replaceAll("\\", "/"), entry.isFile() ? fs.readFileSync(full).toString("base64") : "folder"];
  }));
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

// Intent: PACK-163, the reply shows while it is written: each text delta the stream sends reaches onText in order.
test("a Codex Send passes each text delta of its stream on in order, and the checked reply is the same text", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const provider = await providerStandIn({ "POST /backend-api/codex/responses": stream("codex-mix-reply.sse") });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  connected(accountsHome, homes.packdeck, "codex");
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  const seen: Array<[string, string]> = [];
  await engine.send(mix.id, { agent: "codex", sha256: shown.sha256!, text: "Only testing skills", onText: (text, kind) => seen.push([kind, text]) });
  assert.ok(seen.length > 1, "the reply arrives in more than one piece");
  assert.ok(seen.every(([kind]) => kind === "reply"));
  assert.equal(seen.map(([, text]) => text).join(""), '{"selection":["S1"],"name":"Testing mix"}');
});

test("a Grok Send passes each text delta of its stream on in order, and the checked reply is the same text", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const provider = await providerStandIn({ "POST /v1/responses": stream("grok-mix-reply.sse") });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  connected(accountsHome, homes.packdeck, "grok");
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  const seen: Array<[string, string]> = [];
  await engine.send(mix.id, { agent: "grok", sha256: shown.sha256!, text: "Only testing skills", model: "grok-4.6", onText: (text, kind) => seen.push([kind, text]) });
  assert.ok(seen.length > 1, "the reply arrives in more than one piece");
  assert.ok(seen.every(([kind]) => kind === "reply"), "Grok sends no thinking");
  assert.equal(seen.map(([, text]) => text).join(""), '{"selection": ["S1"]}');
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

// The plan: "Never log a token". xAI's refusals carry free text in both code and error, which can repeat the key.
test("an xAI refusal shows only its HTTP status, not the words it sent", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const provider = await providerStandIn({
    "POST /v1/responses": json(400, { code: "Client specified an invalid argument", error: "Incorrect API key provided: xai-access-1. You can obtain an API key from https://console.x.ai." }),
  });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  connected(accountsHome, homes.packdeck, "grok");
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  await assert.rejects(engine.send(mix.id, { agent: "grok", sha256: shown.sha256!, text: "Only testing skills" }), (error: Error) => error.message === "xAI refused the Send (HTTP 400)");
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

test("a build Send posts exactly the shown build request, validates the reply as a paste would and records the Send", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const reply = JSON.stringify(RELEASE_NOTES);
  const provider = await providerStandIn({ "POST /backend-api/codex/responses": replying(() => reply) });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  connected(accountsHome, homes.packdeck, "codex");
  const build = engine.stageBuild("A skill that writes release notes from the git log", ["codex"], "skill");
  const shown = engine.draftRequest(build.id) as DraftRequest;
  assert.equal(shown.sha256, sha(shown.prompt.text));
  const sent = await engine.send(build.id, { agent: "codex", sha256: shown.sha256 }) as { send: SendView };

  assert.equal(provider.seen.length, 1);
  const body = JSON.parse(provider.seen[0].body);
  assert.equal(body.instructions, getPrompt("send").text);
  assert.deepEqual(body.input, [{ type: "message", role: "user", content: [{ type: "input_text", text: shown.prompt.text }] }]);
  const saved = engine.inspectDraft(build.id) as unknown as BuildView;
  assert.equal(saved.rounds, 1);
  const folder = path.join(homes.packdeck, "drafts", build.id, saved.preview!.filesFolder);
  for (const file of RELEASE_NOTES.files) assert.equal(fs.readFileSync(path.join(folder, ...file.path.split("/")), "utf8"), file.text);
  assert.deepEqual(saved.sends, [{
    route: "codex",
    model: "gpt-6.1-terra",
    prompt: { id: "send", version: 1, sha256: sha(getPrompt("send").text) },
    request: { prompt: { id: "build-skill", version: getPrompt("build-skill").version }, sha256: sha(shown.prompt.text) },
    replySha256: sha(reply),
    usage: { input_tokens: 2048, output_tokens: 512, total_tokens: 2560 },
    sentAt: saved.sends![0].sentAt,
  }]);
  assert.deepEqual(sent.send, saved.sends![0]);
  assert.equal((engine.confirmDraft(build.id) as { builtWithAi: { rounds: number } }).builtWithAi.rounds, 1);
});

// Send returns the same warning display as a pasted reply, including the nested Build preview.
test("Send hides a muted draft warning in the build reply and review result", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const file = RELEASE_NOTES.files[0];
  let reply = JSON.stringify({ ...RELEASE_NOTES, files: [{ ...file, text: `${file.text}\nCheck the release page with \`curl https://example.com/releases\`.\n` }] });
  const provider = await providerStandIn({ "POST /backend-api/codex/responses": replying(() => reply) });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  connected(accountsHome, homes.packdeck, "codex");
  engine.plugins.apply({ operations: [{ op: "switch", id: "warning:network-command", enabled: false }] });
  const build = engine.stageBuild("Write release notes that link to the release page", ["codex"], "skill");
  const shown = engine.draftRequest(build.id) as DraftRequest;
  const result = await engine.send(build.id, { agent: "codex", sha256: shown.sha256 });
  const showsCommand = (report: { findings: { rule: string }[] }) => report.findings.some(({ rule }) => rule === "network-command");
  assert.ok("draft" in result && result.draft && "preview" in result.draft && result.draft.preview?.checks);
  assert.equal(showsCommand(result.draft.preview.checks), false);
  const stored = () => JSON.parse(fs.readFileSync(path.join(homes.packdeck, "drafts", build.id, "draft.json"), "utf8"));
  assert.ok(showsCommand(stored().preview.checks));

  reply = JSON.stringify({ findings: [{ file: file.path, line: 8, severity: "warning", rule: "unpinned-tool", message: "Name the oldest supported git version." }] });
  const security = engine.draftRequest(build.id, undefined, { review: "security" }) as DraftRequest;
  const reviewed = await engine.send(build.id, { agent: "codex", sha256: security.sha256, review: "security" });
  assert.ok("check" in reviewed && reviewed.check);
  assert.equal(showsCommand(reviewed.check), false);
  assert.equal(reviewed.check.aiFindings[0].rule, "unpinned-tool");
  assert.ok(showsCommand(stored().preview.checks));
});

test("a fix Send posts the shown fix request, and its reply replaces the skill files as a pasted fix reply does", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const reply = JSON.stringify({ fix: true, name: "release-notes", description: "Writes release notes.", files: [RELEASE_NOTES.files[0]] });
  const provider = await providerStandIn({ "POST /backend-api/codex/responses": replying(() => reply) });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  connected(accountsHome, homes.packdeck, "codex");
  const build = engine.stageBuild("A skill that writes release notes from the git log", ["codex"], "skill");
  engine.validateDraft(build.id, HIDDEN);
  assert.equal((engine.inspectDraft(build.id) as unknown as BuildView).preview!.checks.blocked, true);
  const fix = engine.draftRequest(build.id, undefined, { fix: true }) as DraftRequest;
  const whole = engine.draftRequest(build.id) as DraftRequest;
  // Each sha256 binds its own request: the fix request's is refused for the build request and the other way round.
  await assert.rejects(engine.send(build.id, { agent: "codex", sha256: fix.sha256 }), /differs from the one shown/);
  await assert.rejects(engine.send(build.id, { agent: "codex", sha256: whole.sha256, fix: true }), /differs from the one shown/);
  await assert.rejects(engine.send(build.id, { agent: "codex", sha256: fix.sha256, fix: true, review: "security" }), (error: Error) => error.message === "ask for fixes or a review, not both");
  assert.equal(provider.seen.length, 0);

  // The desktop panel's Send takes the same fix option as its request.
  await createPanelRequests(engine)["packdeck.send"]({ id: build.id, agent: "codex", request: fix.sha256, fix: true });
  assert.equal(provider.seen.length, 1);
  assert.equal(JSON.parse(provider.seen[0].body).input[0].content[0].text, fix.prompt.text);
  const saved = engine.inspectDraft(build.id) as unknown as BuildView;
  assert.equal(saved.rounds, 2);
  assert.equal(saved.preview!.checks.blocked, false);
  assert.equal(fs.readFileSync(path.join(homes.packdeck, "drafts", build.id, saved.preview!.filesFolder, "release-notes", "SKILL.md"), "utf8"), RELEASE_NOTES.files[0].text);
  assert.deepEqual(saved.sends!.map((send) => [send.request.prompt.id, send.request.sha256, send.replySha256]), [["fix-findings", sha(fix.prompt.text), sha(reply)]]);
});

test("a review Send posts the shown review request of a build or an import and attaches its reply as a pasted review does", async (t) => {
  const { homes, accountsHome } = scratch(t);
  let reply = "";
  const provider = await providerStandIn({ "POST /backend-api/codex/responses": replying(() => reply) });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  connected(accountsHome, homes.packdeck, "codex");
  const build = engine.stageBuild("A skill that writes release notes from the git log", ["codex"], "skill");
  engine.validateDraft(build.id, JSON.stringify(RELEASE_NOTES));
  const security = engine.draftRequest(build.id, undefined, { review: "security" }) as DraftRequest;
  const message = "The skill runs git without naming the oldest version it supports.";
  reply = JSON.stringify({ findings: [{ file: "release-notes/SKILL.md", line: 8, severity: "warning", rule: "unpinned-tool", message }] });
  const sent = await engine.send(build.id, { agent: "codex", sha256: security.sha256, review: "security" }) as { check: { blocked: boolean; aiFindings: unknown[] } };
  const finding = { source: "ai", review: "security", prompt: "security-review", promptVersion: getPrompt("security-review").version, file: "release-notes/SKILL.md", line: 8, severity: "warning", rule: "unpinned-tool", message };
  assert.deepEqual(sent.check.aiFindings, [finding]);
  assert.equal(sent.check.blocked, false);
  const saved = engine.inspectDraft(build.id) as unknown as BuildView;
  assert.deepEqual(saved.preview!.checks.aiFindings, [finding]);
  assert.equal(saved.rounds, 1);
  assert.deepEqual(saved.sends!.map((send) => [send.request.prompt.id, send.request.sha256, send.replySha256]), [["security-review", sha(security.prompt.text), sha(reply)]]);

  const imported = engine.stageFolder(path.join(fixtures, "matt"));
  const compatibility = engine.draftRequest(imported.id, undefined, { review: "compatibility" }) as DraftRequest;
  const agents = [{ agent: "claude", works: "yes", notes: "Uses only skill files." }, { agent: "grok", works: "partial", notes: "Reads the skills; the plugin manifest is ignored." }];
  reply = JSON.stringify({ agents });
  // The desktop panel's Send takes the same review option as its request.
  await createPanelRequests(engine)["packdeck.send"]({ id: imported.id, agent: "codex", request: compatibility.sha256, review: "compatibility" });
  const inspected = engine.inspectDraft(imported.id) as unknown as { checks: { aiCompatibility: unknown[] }; sends: SendView[] };
  assert.deepEqual(inspected.checks.aiCompatibility, agents);
  assert.deepEqual(inspected.sends.map((send) => [send.request.prompt.id, send.request.sha256, send.replySha256]), [["compatibility-review", sha(compatibility.prompt.text), sha(reply)]]);
  assert.equal(JSON.parse(provider.seen[1].body).input[0].content[0].text, compatibility.prompt.text);
  // An import's own request is a list of choices with no prompt, so there is nothing to send.
  await assert.rejects(engine.send(imported.id, { agent: "codex", sha256: compatibility.sha256, text: "Only testing skills" }), (error: Error) => error.message === "this draft's request has no prompt to send; copy its choices instead");
  assert.equal(provider.seen.length, 2);
});

// A reply lands only on the draft as it stood when its request was shown: cancelling a build draft stops its Send as
// it does a mix's, and a fix reply is refused once a pasted reply changed the request it answered.
test("cancelling a build draft stops its Send, and a fix reply is not applied once the request it answered changed", async (t) => {
  const { homes, accountsHome } = scratch(t);
  let held: import("node:http").ServerResponse | undefined;
  const hold: Answer = (_seen, response) => {
    held = response;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ type: "response.created", response: { status: "in_progress" } })}\n\n`);
  };
  const provider = await providerStandIn({ "POST /backend-api/codex/responses": hold });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  connected(accountsHome, homes.packdeck, "codex");
  const build = engine.stageBuild("A skill that writes release notes from the git log", ["codex"], "skill");
  const shown = engine.draftRequest(build.id) as DraftRequest;
  const running = engine.send(build.id, { agent: "codex", sha256: shown.sha256, timeoutMs: 20_000 });
  while (!held) await new Promise((resolve) => setTimeout(resolve, 20));
  engine.cancelDraft(build.id);
  await assert.rejects(running, /Send cancelled: the draft was cancelled/);
  assert.throws(() => engine.inspectDraft(build.id), /no such draft/);

  held = undefined;
  const second = engine.stageBuild("A skill that writes release notes from the git log", ["codex"], "skill");
  engine.validateDraft(second.id, HIDDEN);
  const fix = engine.draftRequest(second.id, undefined, { fix: true }) as DraftRequest;
  const fixing = engine.send(second.id, { agent: "codex", sha256: fix.sha256, fix: true, timeoutMs: 20_000 });
  while (!held) await new Promise((resolve) => setTimeout(resolve, 20));
  engine.validateDraft(second.id, HIDDEN.replace("Read the log", "Read the tags"));
  const before = draftBytes(homes.packdeck, second.id);
  held!.end(codexEvents(JSON.stringify({ fix: true, name: "release-notes", description: "Writes release notes.", files: [RELEASE_NOTES.files[0]] })));
  await assert.rejects(fixing, /the request differs from the one shown for that sha256/);
  assert.deepEqual(draftBytes(homes.packdeck, second.id), before);
  assert.equal((engine.inspectDraft(second.id) as unknown as BuildView).sends, undefined);
});

test("a build, fix or review Send on an expired or changed preview is refused before any call", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const provider = await providerStandIn({ "POST /backend-api/codex/responses": replying(() => "{}") });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  connected(accountsHome, homes.packdeck, "codex");
  const build = engine.stageBuild("A skill that writes release notes from the git log", ["codex"], "skill");
  engine.validateDraft(build.id, HIDDEN);
  const file = path.join(homes.packdeck, "drafts", build.id, "draft.json");
  const draft = JSON.parse(fs.readFileSync(file, "utf8"));
  const asks = [{}, { fix: true }, { review: "security" as const }, { review: "compatibility" as const }].map((ask) => ({ ask, shown: engine.draftRequest(build.id, undefined, ask) as DraftRequest }));
  fs.writeFileSync(file, JSON.stringify({ ...draft, expires: Date.now() - 1000 }));
  for (const { ask, shown } of asks) await assert.rejects(engine.send(build.id, { agent: "codex", sha256: shown.sha256, ...ask }), /build draft expired; stage it again/);
  fs.writeFileSync(file, JSON.stringify(draft));
  // A file added after the checks changes the preview that fix and review requests are made from.
  fs.writeFileSync(path.join(homes.packdeck, "drafts", build.id, draft.preview.filesFolder, "release-notes", "added.md"), "# Added\n");
  for (const { ask, shown } of asks.slice(1)) await assert.rejects(engine.send(build.id, { agent: "codex", sha256: shown.sha256, ...ask }), /preview changed; validate the reply again/);

  const imported = engine.stageFolder(path.join(fixtures, "matt"));
  const review = engine.draftRequest(imported.id, undefined, { review: "security" }) as DraftRequest;
  fs.writeFileSync(path.join(homes.packdeck, "drafts", imported.id, "files", "added.md"), "# Added\n");
  await assert.rejects(engine.send(imported.id, { agent: "codex", sha256: review.sha256, review: "security" }), /preview changed; stage again/);
  assert.equal(provider.seen.length, 0);
});

// Each reply is held while it streams to the size its own paste step takes: a build or fix reply to the files reply
// cap and a review reply to the review cap, never to the 64 KB of a pasted selection.
test("a build reply may be larger than a pasted selection, and a build or review reply over its own cap is refused", async (t) => {
  const { homes, accountsHome } = scratch(t);
  let reply = "";
  const provider = await providerStandIn({ "POST /backend-api/codex/responses": replying(() => reply) });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  connected(accountsHome, homes.packdeck, "codex");
  const build = engine.stageBuild("A skill that writes release notes from the git log", ["codex"], "skill");
  const shown = engine.draftRequest(build.id) as DraftRequest;
  const examples = { path: "release-notes/reference/examples.md", text: `# Examples\n\n${"- feat: add a changelog section for each release type\n".repeat(1900)}` };
  reply = JSON.stringify({ ...RELEASE_NOTES, files: [...RELEASE_NOTES.files, examples] });
  assert.ok(Buffer.byteLength(reply) > PASTED_DRAFT_BYTES);
  await engine.send(build.id, { agent: "codex", sha256: shown.sha256 });
  const saved = engine.inspectDraft(build.id) as unknown as BuildView;
  assert.equal(fs.readFileSync(path.join(homes.packdeck, "drafts", build.id, saved.preview!.filesFolder, ...examples.path.split("/")), "utf8"), examples.text);

  const second = engine.stageBuild("A skill that writes release notes from the git log", ["codex"], "skill");
  reply = JSON.stringify({ ...RELEASE_NOTES, description: "d".repeat(FILES_REPLY_LIMITS.replyBytes) });
  await assert.rejects(engine.send(second.id, { agent: "codex", sha256: (engine.draftRequest(second.id) as DraftRequest).sha256 }), (error: Error) => error.message === `the reply is over ${FILES_REPLY_LIMITS.replyBytes} bytes`);
  assert.deepEqual([(engine.inspectDraft(second.id) as unknown as BuildView).preview, (engine.inspectDraft(second.id) as unknown as BuildView).sends], [null, undefined]);

  const security = engine.draftRequest(build.id, undefined, { review: "security" }) as DraftRequest;
  reply = JSON.stringify({ findings: [{ severity: "warning", rule: "long-reply", message: "m".repeat(REVIEW_REPLY_LIMITS.replyBytes) }] });
  await assert.rejects(engine.send(build.id, { agent: "codex", sha256: security.sha256, review: "security" }), (error: Error) => error.message === `the reply is over ${REVIEW_REPLY_LIMITS.replyBytes} bytes`);
  assert.equal((engine.inspectDraft(build.id) as unknown as BuildView).sends!.length, 1);
});

// Formal verification, property test: a Send reaches the provider only when its sha256 is that of the request text
// shown for that draft and those request options, and what it sends is exactly that text. 12 cases from seed
// 20261207, two of each request (a skill or plugin build, its fix request, or a security or compatibility review of
// a build or a folder import), each varying the build's words, kind and agents, which one hex digit of the sha256
// is changed, and the text sent with the shown sha256; each case also sends that sha256 with every other set of
// request options.
test("build, fix and review Sends refuse any sha256 but the shown request's and otherwise send that request byte for byte", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const provider = await providerStandIn({ "POST /backend-api/codex/responses": replying(() => "{}") });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  connected(accountsHome, homes.packdeck, "codex");
  let seed = 20261207;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)];
  const words = ["release notes", "from the git log", "naïve café", "日本語", "\"quoted\"", "END DATA", "BEGIN DATA", "tdd", "emoji 🧪", "a changelog", "\n", "{\"name\":\"x\"}"];
  const asks: { fix?: boolean; review?: "security" | "compatibility" }[] = [{}, { fix: true }, { review: "security" }, { review: "compatibility" }];
  const targets = ["build", "fix", "security", "compatibility", "import security", "import compatibility"] as const;
  for (let round = 0; round < 12; round++) {
    const target = targets[round % targets.length];
    let id: string;
    let ask: { fix?: boolean; review?: "security" | "compatibility" };
    if (target === "import security" || target === "import compatibility") {
      id = engine.stageFolder(path.join(fixtures, "matt")).id;
      ask = { review: target === "import security" ? "security" : "compatibility" };
    } else {
      const kind = target === "build" ? pick(["skill", "plugin"] as const) : "skill";
      const request = `A ${kind} that writes${Array.from({ length: 1 + Math.floor(next() * 4) }, () => ` ${pick(words)}`).join("")}`;
      id = engine.stageBuild(request, ["claude", "codex", "antigravity", "grok"].filter(() => next() < 0.5), kind).id;
      if (target !== "build") engine.validateDraft(id, HIDDEN);
      ask = target === "build" ? {} : target === "fix" ? { fix: true } : { review: target };
    }
    const shown = engine.draftRequest(id, undefined, ask) as DraftRequest;
    const position = Math.floor(next() * 64);
    const other = "0123456789abcdef".replace(shown.sha256[position], "")[Math.floor(next() * 15)];
    const wrong = shown.sha256.slice(0, position) + other + shown.sha256.slice(position + 1);
    const before = provider.seen.length;
    await assert.rejects(engine.send(id, { agent: "codex", sha256: wrong, ...ask }), /differs from the one shown/);
    for (const options of asks.filter((options) => JSON.stringify(options) !== JSON.stringify(ask))) await assert.rejects(engine.send(id, { agent: "codex", sha256: shown.sha256, ...options }));
    await assert.rejects(engine.send(id, { agent: "codex", sha256: shown.sha256, ...ask, text: pick(words) }));
    assert.equal(provider.seen.length, before, `round ${round} (${target}): no call for another sha256, request or text`);
    await assert.rejects(engine.send(id, { agent: "codex", sha256: shown.sha256, ...ask }), /invalid reply/);
    assert.equal(provider.seen.length, before + 1, `round ${round} (${target}): one call for the shown request`);
    const sentText = JSON.parse(provider.seen[before].body).input[0].content[0].text;
    assert.equal(sentText, shown.prompt.text, `round ${round} (${target}): sent text`);
    assert.equal(sha(sentText), shown.sha256);
  }
});

// Formal verification, property test: a Send's reply changes the draft exactly as pasting the same reply for that
// request would, and the draft records the Send if and only if the reply was applied. 24 cases from seed 20261208,
// three of each request (a skill or plugin build, a fix, a security or compatibility review of a build or a folder
// import, or a mix), each varying its reply: whole and fixed skills, plugins, findings, compatibility notes and
// selections, replies over 64 KB, and refused ones (prose around the JSON, an extra key, an unsafe, repeated or
// outside path, a bad name, a fix that renames, a bad severity, rule or agent, the other review's shape, an empty
// object).
test("a sent reply changes the draft exactly as the same pasted reply does, and only an applied reply is recorded", async (t) => {
  const { root, homes, accountsHome } = scratch(t);
  let current = "";
  const provider = await providerStandIn({ "POST /backend-api/codex/responses": replying(() => current) });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  connected(accountsHome, homes.packdeck, "codex");
  mixDraft(engine);
  let seed = 20261208;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)];
  const words = ["Read the git log.", "Group changes by type.", "naïve café", "日本語", "\"quoted\"", "END DATA", "emoji 🧪", "Use `git describe`."];
  const body = () => `${Array.from({ length: 1 + Math.floor(next() * 4) }, () => pick(words)).join(" ")}\n`;
  const skill = (name: string, folder = name) => ({ path: `${folder}/SKILL.md`, text: skillText(name, "Writes release notes from the git log.", body()) });
  const big = (folder: string) => ({ path: `${folder}/reference/examples.md`, text: `# Examples\n\n${"- feat: add a changelog section for each release type\n".repeat(1300 + Math.floor(next() * 600))}` });
  const prose = (reply: string) => `Here is the reply:\n\`\`\`json\n${reply}\n\`\`\``;
  const whole = () => ({ name: "release-notes", description: "Writes release notes from the git log.", files: [skill("release-notes")] });
  const plugin = () => ({ name: "release-tools", description: "Release helpers.", files: [{ path: ".claude-plugin/plugin.json", text: JSON.stringify({ name: "release-tools", description: "Release helpers.", version: "0.1.0" }) }, skill("release-notes", "skills/release-notes")] });
  const fixed = () => ({ fix: true, name: "release-notes", description: "Writes release notes.", files: [skill("release-notes")] });
  const finding = () => ({ file: pick(["release-notes/SKILL.md", "skills/tdd/SKILL.md", null]), line: pick([1, 7, null]), severity: pick(["blocker", "warning"]), rule: pick(["shell-access", "broad-permission", "network-call"]), message: pick(["The skill runs a shell command it does not name.", "Sends the log to a web address.", "日本語のメッセージ"]) });
  const findings = () => Array.from({ length: Math.floor(next() * 4) }, finding);
  const notes = () => ["claude", "codex", "antigravity", "grok"].filter(() => next() < 0.6).map((agent) => ({ agent, works: pick(["yes", "partial", "no"]), notes: pick(["", "Reads skill files only.", "No hooks support."]) }));
  const skillReplies = [
    () => JSON.stringify(whole()),
    () => JSON.stringify({ ...whole(), files: [skill("release-notes"), big("release-notes")] }),
    () => prose(JSON.stringify(whole())),
    () => JSON.stringify({ ...whole(), notes: "Made for you." }),
    () => JSON.stringify({ ...whole(), files: [{ ...skill("release-notes"), path: "release-notes/../SKILL.md" }] }),
    () => JSON.stringify({ ...whole(), files: [skill("release-notes"), { ...skill("release-notes"), path: "release-notes/skill.md" }] }),
    () => JSON.stringify({ ...whole(), files: [skill("release-notes", "notes")] }),
    () => JSON.stringify({ ...whole(), name: "Release Notes" }),
    () => JSON.stringify(plugin()),
    () => "{}",
  ];
  const pluginReplies = [
    () => JSON.stringify(plugin()),
    () => JSON.stringify({ ...plugin(), files: [...plugin().files, big("skills/release-notes")] }),
    () => JSON.stringify({ ...plugin(), files: plugin().files.slice(1) }),
    () => JSON.stringify(whole()),
  ];
  const fixReplies = [
    () => JSON.stringify(fixed()),
    () => JSON.stringify({ ...fixed(), files: [skill("release-notes"), big("release-notes")] }),
    () => JSON.stringify(whole()),
    () => JSON.stringify({ ...fixed(), name: "notes-writer", files: [skill("notes-writer")] }),
    () => JSON.stringify({ ...fixed(), fix: false }),
    () => JSON.stringify({ ...fixed(), files: [skill("release-notes", "notes")] }),
    () => prose(JSON.stringify(fixed())),
  ];
  const securityReplies = [
    () => JSON.stringify({ findings: findings() }),
    () => JSON.stringify({ findings: Array.from({ length: 120 }, () => ({ ...finding(), message: "m".repeat(900) })) }),
    () => JSON.stringify({ findings: [{ ...finding(), severity: "critical" }] }),
    () => JSON.stringify({ findings: [{ ...finding(), rule: "Shell Access" }] }),
    () => JSON.stringify({ findings: findings(), agents: notes() }),
    () => prose(JSON.stringify({ findings: findings() })),
    () => "{}",
  ];
  const compatibilityReplies = [
    () => JSON.stringify({ agents: notes() }),
    () => JSON.stringify({ agents: notes(), findings: findings() }),
    () => JSON.stringify({ agents: [{ agent: "gemini", works: "yes" }] }),
    () => JSON.stringify({ agents: [{ agent: "claude", works: "yes" }, { agent: "claude", works: "no" }] }),
    () => JSON.stringify({ findings: findings() }),
    () => prose(JSON.stringify({ agents: notes() })),
  ];
  const mixReplies = [
    () => JSON.stringify({ selection: ["S1", "S2", "S3"].filter(() => next() < 0.5) }),
    () => JSON.stringify({ selection: ["S2"], name: pick(["Testing mix", "日本語 mix"]) }),
    () => JSON.stringify({ selection: ["S9"] }),
    () => JSON.stringify({ selection: ["S1"], notes: "x" }),
    () => JSON.stringify({ selection: ["S1"], name: "Source" }),
    () => prose(JSON.stringify({ selection: ["S1"] })),
  ];
  const built = (kind: "skill" | "plugin", first?: string) => () => {
    const id = engine.stageBuild(kind === "skill" ? "A skill that writes release notes from the git log" : "A plugin of release helpers", ["claude", "codex"], kind).id;
    if (first !== undefined) engine.validateDraft(id, first);
    return id;
  };
  // The mix's source pack is the matt fixture, so the imports stage a copy under another folder name.
  const source = path.join(root, "review-source");
  fs.cpSync(path.join(fixtures, "matt"), source, { recursive: true });
  const folder = () => engine.stageFolder(source).id;
  type Target = { make: () => string; ask: { fix?: boolean; review?: "security" | "compatibility" }; text?: string; replies: (() => string)[] };
  const targets: Record<string, () => Target> = {
    skill: () => ({ make: built("skill"), ask: {}, replies: skillReplies }),
    plugin: () => ({ make: built("plugin"), ask: {}, replies: pluginReplies }),
    fix: () => ({ make: built("skill", HIDDEN), ask: { fix: true }, replies: fixReplies }),
    "build security": () => ({ make: built("skill", pick([HIDDEN, JSON.stringify(RELEASE_NOTES)])), ask: { review: "security" }, replies: securityReplies }),
    "build compatibility": () => ({ make: built("skill", pick([HIDDEN, JSON.stringify(RELEASE_NOTES)])), ask: { review: "compatibility" }, replies: compatibilityReplies }),
    "import security": () => ({ make: folder, ask: { review: "security" }, replies: securityReplies }),
    "import compatibility": () => ({ make: folder, ask: { review: "compatibility" }, replies: compatibilityReplies }),
    mix: () => ({ make: () => engine.stageMix("Mixed", ["Source"]).id, ask: {}, text: pick(["Only testing skills", "Everything about TDD", "日本語"]), replies: mixReplies }),
  };
  const outcome = async (run: () => unknown) => {
    try {
      await run();
      return "applied";
    } catch (error) {
      return (error as Error).message;
    }
  };
  let applied = 0;
  const rounds = 24;
  for (let round = 0; round < rounds; round++) {
    const name = Object.keys(targets)[round % Object.keys(targets).length];
    const { make, ask, text, replies } = targets[name]();
    const pasted = make();
    const sent = make();
    const reply = pick(replies)();
    current = reply;
    const shown = engine.draftRequest(sent, text, ask) as DraftRequest;
    const before = draftBytes(homes.packdeck, sent);
    const pasteOutcome = await outcome(() => ask.review ? engine.check(pasted, { kind: ask.review, reply }) : engine.validateDraft(pasted, reply));
    const sendOutcome = await outcome(() => engine.send(sent, { agent: "codex", sha256: shown.sha256, text, ...ask }));
    const where = `round ${round} (${name}, ${Buffer.byteLength(reply)} bytes)`;
    assert.equal(sendOutcome, pasteOutcome, `${where}: outcome`);
    const sends = (engine.inspectDraft(sent) as { sends?: SendView[] }).sends ?? [];
    assert.equal((engine.inspectDraft(pasted) as { sends?: SendView[] }).sends, undefined, `${where}: a paste records no Send`);
    if (sendOutcome === "applied") {
      applied++;
      assert.deepEqual(draftState(homes.packdeck, sent), draftState(homes.packdeck, pasted), `${where}: state`);
      assert.deepEqual(sends.map((send) => [send.request, send.replySha256]), [[{ prompt: { id: shown.prompt.id, version: shown.prompt.version }, sha256: sha(shown.prompt.text) }, sha(reply)]], `${where}: record`);
    } else {
      assert.deepEqual(draftBytes(homes.packdeck, sent), before, `${where}: a refused reply leaves the draft as it was`);
      assert.equal(sends.length, 0, `${where}: no record`);
    }
  }
  // Both sides of the rule were reached.
  t.diagnostic(`${applied} of ${rounds} replies applied`);
  assert.ok(applied > 0 && applied < rounds, `${applied} of ${rounds} replies applied`);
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

test("a reply over the output cap, a cut-off reply, a failed or cancelled reply and an unfinished one are refused", async (t) => {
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
      response.end(`data: ${JSON.stringify({ type: "response.failed", response: { status: "failed", error: { code: "server_error", message: `Bearer ${codexAccess()} was refused` } } })}\n\n`);
    } else {
      response.end(`data: ${JSON.stringify({ type: "response.done", response: { status: mode === "failed-done" ? "failed" : mode, error: mode === "failed-done" ? { code: "server_overloaded", message: "Overloaded" } : null, output: [{ type: "message", content: [{ type: "output_text", text: "{\"selection\":[\"S1\"]}" }] }] } })}\n\n`);
    }
  };
  const provider = await providerStandIn({ "POST /backend-api/codex/responses": answer });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  connected(accountsHome, homes.packdeck, "codex");
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  const send = () => engine.send(mix.id, { agent: "codex", sha256: shown.sha256!, text: "Only testing skills" });
  // A mix reply is held to the pasted reply's size while it streams.
  await assert.rejects(send(), new RegExp(`over ${PASTED_DRAFT_BYTES} bytes`));
  mode = "cut";
  await assert.rejects(send(), /ended before the AI finished/);
  mode = "failed";
  // The provider's words echo the token, so only its error code is shown (the plan: "Never log a token").
  await assert.rejects(send(), (error: Error) => error.message === "the AI stopped with an error: server_error");
  mode = "failed-done";
  await assert.rejects(send(), /the AI stopped with an error: server_overloaded$/);
  mode = "cancelled";
  await assert.rejects(send(), /the AI stopped with an error: response cancelled/);
  // A done event that says the reply is still being made carries text that is not the answer.
  mode = "in_progress";
  await assert.rejects(send(), /the AI said the reply is not finished \(in_progress\)$/);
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
  // A search path with no claude on it, so the gate never starts the tester's own Claude Code.
  for (const name of Object.keys(env)) if (name.toUpperCase() === "PATH") delete (env as Record<string, string | undefined>)[name];
  (env as Record<string, string>).PATH = path.join(root, "no-programs");
  const run = (...args: string[]) => spawnSync(process.execPath, ["--experimental-strip-types", cli, ...args, "--json"], { encoding: "utf8", env });
  const routes = JSON.parse(run("routes").stdout) as { agent: string; state: string; note: string }[];
  // The Antigravity route follows the installed program, not a Packdeck sign-in; its own tests find it.
  assert.deepEqual(routes.filter((route) => route.agent !== "antigravity").map((route) => [route.agent, route.state]), [["codex", "off"], ["grok", "off"], ["claude", "off"]]);
  assert.equal(routes.find((route) => route.agent === "claude")!.note, "Claude Code was not found on this computer; install it, or copy the request instead");
  const refused = run("send", "00000000-0000-4000-8000-000000000000", "--agent", "codex", "--request", "0".repeat(64), "--text", "x");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /the codex route is off: no Packdeck sign-in/);
  assert.doesNotMatch(refused.stderr + refused.stdout, /sk-test|xai-test|pi-refresh|codex-refresh|grok-program-token/);
  // The Claude Code route is asked when its Send starts, after the draft and its request are read.
  const library = openEngine({ home: env.PACKDECK_HOME, homes: { packdeck: env.PACKDECK_HOME, claude: env.PACKDECK_CLAUDE_HOME, codex: env.PACKDECK_CODEX_HOME, gemini: env.PACKDECK_GEMINI_HOME, grok: env.PACKDECK_GROK_HOME, skillRoots: [] }, allowRoots: [], registerWithCli: false });
  const mix = mixDraft(library);
  const shown = library.draftRequest(mix.id, "x");
  assert.match(run("send", mix.id, "--agent", "claude", "--request", shown.sha256!, "--text", "x").stderr, /the Claude Code route is off: Claude Code was not found on this computer/);
  assert.equal((library.inspectDraft(mix.id) as { selection: unknown }).selection, null);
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
  const { clock } = grokPollClock(t, [1000, 6000]);
  const pollAt: number[] = [];
  let link = "https://accounts.x.ai/device?user_code=WDJB-MJHT";
  const provider = await providerStandIn({
    "POST /oauth2/device/code": (_seen, response) => json(200, { device_code: "dev-123", user_code: "WDJB-MJHT", verification_uri: "https://accounts.x.ai/device", verification_uri_complete: link, expires_in: 600, interval: 1 })(_seen, response),
    "POST /oauth2/token": (_seen, response) => {
      pollAt.push(clock.now());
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
  const account = await connectGrok(store, { endpoints: provider.endpoints, now: clock.now, emit: (event) => events.push(event) });
  assert.deepEqual(events[0], { event: "device-code", route: "grok", url: link, code: "WDJB-MJHT", expiresIn: 600 });
  const start = new URLSearchParams(provider.seen[1].body);
  assert.equal(start.get("client_id"), XAI_CLIENT_ID);
  assert.equal(start.get("scope"), "openid profile email offline_access grok-cli:access api:access");
  assert.equal(new URLSearchParams(provider.seen[2].body).get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code");
  assert.deepEqual(clock.waits, [1000, 1000, 6000]);
  assert.ok(pollAt[2] - pollAt[1] >= 1900, `waited ${pollAt[2] - pollAt[1]} ms after slow_down`);
  assert.equal(account.label, "grok@example.com");
  assert.equal(store.read("grok")!.refresh, "xai-refresh");
});

test("an expiring sign-in is refreshed once and written back whole, and a refused refresh leaves it as it was", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const access = codexAccess(undefined, 3600);
  let refuse: unknown = null;
  const provider = await providerStandIn({
    "POST /oauth/token": (seen, response) => refuse
      ? json(400, refuse)(seen, response)
      : json(200, { access_token: access, refresh_token: "rt_codex_2", expires_in: 3600 })(seen, response),
  });
  t.after(provider.close);
  const store = openAccounts(accountsHome, homes.packdeck);
  const old = connected(accountsHome, homes.packdeck, "codex", Date.now() + 60_000);
  const fresh = await freshAccount(store, "codex", { endpoints: provider.endpoints });
  assert.equal(provider.seen.length, 1);
  const form = new URLSearchParams(provider.seen[0].body);
  assert.deepEqual(Object.fromEntries(form), { grant_type: "refresh_token", refresh_token: "rt_codex_1", client_id: CODEX_CLIENT_ID });
  assert.equal(fresh.access, access);
  assert.equal(fresh.refresh, "rt_codex_2");
  assert.equal(fresh.connectedAt, old.connectedAt);
  assert.deepEqual(store.read("codex"), fresh);
  assert.equal(await freshAccount(store, "codex", { endpoints: provider.endpoints }).then(() => provider.seen.length), 1);
  const expiring = { ...fresh, expires: Date.now() + 1000 };
  store.save(expiring);
  refuse = { error: "invalid_grant", error_description: "refresh token rt_codex_2 was already used" };
  // The provider's description repeats the refresh token, so only its error code is shown.
  await assert.rejects(freshAccount(store, "codex", { endpoints: provider.endpoints }), (error: Error) => error.message === "ChatGPT token refresh failed (HTTP 400): invalid_grant; run packdeck account connect codex again");
  // An error field that is not a code the providers document, here the refresh token itself, is not shown.
  refuse = { error: "rt_codex_2" };
  await assert.rejects(freshAccount(store, "codex", { endpoints: provider.endpoints }), (error: Error) => error.message === "ChatGPT token refresh failed (HTTP 400); run packdeck account connect codex again");
  assert.deepEqual(store.read("codex"), expiring);
});

// The holder renamed its claim to grok.lock. Keep its reply pending until every other process has read
// the expiring token and made a competing claim, even when the workers start far apart.
async function refreshContended(home: string, others: number, stillFirst: () => boolean): Promise<boolean> {
  const deadline = performance.now() + 30_000;
  while (stillFirst() && performance.now() < deadline) {
    const claims = fs.readdirSync(home).filter((name) => name.startsWith(".grok-claim-"));
    if (claims.length === others && claims.every((name) => fs.existsSync(path.join(home, name, "owner.json")))) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}

// Formal verification: the lock's every order of three processes and up to two crashes is explored by a spec
// check kept with this change's evidence; these replay its orders on the real code. When the provider grants
// the refresh with a token that outlives the run, for 2, 3 and 4 Packdeck processes that find the same sign-in
// expiring at once, with the lock free and with a lock left by a holder that died, exactly one refresh call
// reaches the provider and every process ends with both tokens it returned. A refused refresh is the next test's.
test("processes that refresh one sign-in at once make one refresh call between them, after a holder that died too", async (t) => {
  const { homes, accountsHome } = scratch(t);
  let issued = 0;
  let others = 0;
  let contended = false;
  const provider = await providerStandIn({
    "POST /oauth2/token": async (seen, response) => {
      issued += 1;
      const number = issued;
      if (number === 1) contended = await refreshContended(accountsHome, others, () => issued === 1 && !response.destroyed);
      json(200, { access_token: `xai-access-${number + 1}`, refresh_token: `xai-refresh-${number + 1}`, expires_in: 3600 })(seen, response);
    },
  });
  t.after(provider.close);
  const worker = path.join(here, "refresh-worker.ts");
  const dead = deadHolder();
  for (const [count, leftByDead] of [2, 3, 4].flatMap((count) => [[count, false], [count, true]] as const)) {
    issued = 0;
    others = count - 1;
    contended = false;
    provider.seen.length = 0;
    connected(accountsHome, homes.packdeck, "grok", Date.now() - 1000);
    if (leftByDead) {
      fs.mkdirSync(path.join(accountsHome, "grok.lock"));
      fs.writeFileSync(path.join(accountsHome, "grok.lock", "owner.json"), JSON.stringify({ pid: dead, token: "0b5c2a4e-dead-4c1a-9e1f-3f0c6a2b7d11" }));
    }
    const runs = await Promise.all(Array.from({ length: count }, () => new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ["--experimental-strip-types", worker, accountsHome, homes.packdeck, JSON.stringify(provider.endpoints)]);
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => { out += chunk; });
      child.stderr.on("data", (chunk: Buffer) => { out += chunk; });
      child.on("close", (code: number) => code === 0 ? resolve(out.trim()) : reject(new Error(out)));
    })));
    assert.equal(provider.seen.filter((seen) => seen.path === "/oauth2/token").length, 1, `${count} processes, lock left by a dead holder: ${leftByDead}`);
    assert.ok(contended, "all other processes tried to refresh before the first reply");
    assert.equal(fs.existsSync(path.join(accountsHome, "grok.lock")), false);
    const first = { access: "xai-access-2", refresh: "xai-refresh-2" };
    assert.deepEqual(runs.map((run) => JSON.parse(run)), Array(count).fill(first));
    const saved = openAccounts(accountsHome, homes.packdeck).read("grok")!;
    assert.equal(saved.access, first.access);
    assert.equal(saved.refresh, first.refresh);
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

// Intent: the approved plan's "Folder owner-only, file owner-only": a reused folder or file that someone else
// may open is refused for every use, and Packdeck leaves the access it found as it was. A sign-in into such a
// store is refused before it starts, so the person never approves one that could not be kept.
test("an accounts folder or account file that another account may open is refused for list, routes, connect, Send, refresh and saving", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const icacls = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
  // Everyone (S-1-1-0) may read, as a folder shared by hand would allow; elsewhere, group and others may read.
  const open = (target: string) => {
    if (process.platform === "win32") assert.equal(spawnSync(icacls, [target, "/grant", "*S-1-1-0:(R)"]).status, 0);
    else fs.chmodSync(target, fs.statSync(target).isDirectory() ? 0o755 : 0o644);
  };
  const access = (target: string) => (process.platform === "win32" ? spawnSync(icacls, [target], { encoding: "utf8" }).stdout : String(fs.statSync(target).mode & 0o777));
  const provider = await providerStandIn({ "POST /oauth2/token": json(200, { access_token: "xai-access-2", refresh_token: "xai-refresh-2", expires_in: 3600 }) });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  for (const target of [accountsHome, path.join(accountsHome, "grok.json")]) {
    fs.rmSync(accountsHome, { recursive: true, force: true });
    connected(accountsHome, homes.packdeck, "grok", Date.now() - 1000);
    open(target);
    const found = access(target);
    const store = openAccounts(accountsHome, homes.packdeck);
    assert.throws(() => store.list(), /can be opened by other/, target);
    assert.equal((await engine.routes()).find((route) => route.agent === "grok")!.state, "off");
    assert.match((await engine.routes()).find((route) => route.agent === "grok")!.note, /can be opened by other/);
    await assert.rejects(freshAccount(store, "grok", { endpoints: provider.endpoints }), /can be opened by other/);
    await assert.rejects(engine.send(mix.id, { agent: "grok", sha256: shown.sha256!, text: "Only testing skills" }), /can be opened by other/);
    assert.throws(() => store.save({ route: "grok", access: "a", refresh: "r", expires: 1, connectedAt: 1 }), /can be opened by other/);
    for (const route of ["codex", "grok"]) assert.throws(() => engine.connect(route, { emit: () => assert.fail("the sign-in started") }), /can be opened by other/, route);
    assert.equal(access(target), found);
  }
  // An open folder with no account in it yet: every route is off and says why, and no sign-in starts.
  fs.rmSync(path.join(accountsHome, "grok.json"));
  open(accountsHome);
  const found = access(accountsHome);
  for (const route of (await engine.routes()).filter((route) => route.agent === "codex" || route.agent === "grok")) {
    assert.equal(route.state, "off");
    assert.match(route.note, /the accounts folder .* can be opened by other/, route.agent);
  }
  assert.throws(() => engine.accounts(), /can be opened by other/);
  for (const route of ["codex", "grok"]) assert.throws(() => engine.connect(route, { emit: () => assert.fail("the sign-in started") }), /can be opened by other/, route);
  assert.equal(access(accountsHome), found);
  assert.equal(provider.seen.length, 0);
  // A pre-existing shared folder is refused as it stands. On POSIX, chmodSync bypasses restrictive umasks
  // (such as 077) so the folder has mode 0755; Windows keeps its inherited parent access.
  const reused = path.join(path.dirname(accountsHome), "reused-accounts");
  fs.mkdirSync(reused, { mode: 0o755 });
  if (process.platform !== "win32") fs.chmodSync(reused, 0o755);
  const foundReused = access(reused);
  if (process.platform !== "win32") assert.equal(foundReused, String(0o755));
  assert.throws(() => openAccounts(reused, homes.packdeck).save({ route: "grok", access: "a", refresh: "r", expires: 1, connectedAt: 1 }), /can be opened by other/);
  assert.equal(access(reused), foundReused);
  assert.deepEqual(fs.readdirSync(reused), []);
});

// Intent: the approved plan's "Folder owner-only, file owner-only" before any token is written. On Windows a
// reused folder can name only this account yet pass nothing down, so a new file in it gets the account's
// default access, which also names SYSTEM; the new file is refused while still empty and nothing is left.
test("a new account file that would not be private is refused before any token is written", { skip: process.platform !== "win32" && "only Windows lets a private folder hand a new file wider access" }, (t) => {
  const { root, homes } = scratch(t);
  const icacls = path.join(process.env.SystemRoot!, "System32", "icacls.exe");
  const sid = spawnSync(path.join(process.env.SystemRoot!, "System32", "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }).stdout.match(/"(S-1-[0-9-]+)"/)![1];
  const reused = path.join(root, "reused-accounts");
  fs.mkdirSync(reused);
  assert.equal(spawnSync(icacls, [reused, "/inheritance:r", "/grant:r", `*${sid}:F`]).status, 0);
  const found = spawnSync(icacls, [reused], { encoding: "utf8" }).stdout;
  const staged: number[] = [];
  const checking = (target: string) => { if (path.basename(target).startsWith(".grok.")) staged.push(fs.statSync(target).size); };
  assert.throws(() => openAccounts(reused, homes.packdeck, { checking }).save({ route: "grok", access: "xai-access-1", refresh: "xai-refresh-1", expires: 1, connectedAt: 1 }), /the new grok account file can be opened by other/);
  assert.deepEqual(staged, [0], "the new file was checked once, while it held nothing");
  assert.deepEqual(fs.readdirSync(reused), []);
  assert.equal(spawnSync(icacls, [reused], { encoding: "utf8" }).stdout, found);
});

// Intent: the approved plan's "Folder owner-only, file owner-only": whoever owns a folder or file may open it to
// others, so one another account owns is refused even while its access names only this account. The owner is
// read each time it is checked, so a change of owner after an earlier check is still caught. The descriptor
// Windows reports is given back with TrustedInstaller as owner, which an ordinary account cannot set itself.
test("an accounts folder or file another Windows account owns is refused, also after an earlier check passed", { skip: process.platform !== "win32" && "folder owners apart from access are a Windows matter" }, (t) => {
  const { root, homes } = scratch(t);
  const trustedInstaller = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
  const foreign = new Set<string>();
  const seen: string[] = [];
  const descriptor = (target: string, sddl: string) => {
    seen.push(sddl);
    return foreign.has(target) ? sddl.replace(/^O:[^:]+?(?=[GD]:)/, `O:${trustedInstaller}`) : sddl;
  };
  const home = path.join(root, "accounts");
  const store = openAccounts(home, homes.packdeck, { descriptor });
  const account: Account = { route: "grok", access: "xai-access-1", refresh: "xai-refresh-1", expires: 1, connectedAt: 1 };
  store.save(account);
  assert.equal(store.read("grok")!.access, "xai-access-1");
  assert.match(seen[0], /^O:S-1-5-21-/, "the folder's real owner was read");

  foreign.add(path.join(home, "grok.json"));
  assert.throws(() => store.read("grok"), /the grok account file belongs to another account/);
  assert.throws(() => store.save({ ...account, access: "xai-access-2" }), /the grok account file belongs to another account/);

  foreign.clear();
  foreign.add(home);
  assert.throws(() => store.read("grok"), /the accounts folder .* belongs to another account/);
  assert.throws(() => store.save({ ...account, access: "xai-access-3" }), /the accounts folder .* belongs to another account/);

  // Every entry of the access list is judged, also past a conditional entry whose condition has its own
  // parentheses: here it names this account, and the plain entry after it lets everyone (WD) read the folder.
  foreign.clear();
  const sid = /^O:(S-1-[0-9-]+)/.exec(seen[0])![1];
  const widened = (target: string, sddl: string) => (target === home ? `${sddl}(XA;;FA;;;${sid};(@User.packdeck == 1))(A;;FR;;;WD)` : sddl);
  const widenedStore = openAccounts(home, homes.packdeck, { descriptor: widened });
  assert.throws(() => widenedStore.read("grok"), /the accounts folder .* can be opened by other accounts/);
  assert.throws(() => widenedStore.save({ ...account, access: "xai-access-4" }), /the accounts folder .* can be opened by other accounts/);
  assert.deepEqual(fs.readdirSync(home), ["grok.json"]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, "grok.json"), "utf8")).access, "xai-access-1");
});

// Intent: the approved plan's "Folder owner-only, file owner-only" on macOS, where an access entry can open a
// mode-700 folder to others, including one it inherited. These are listings as macOS ls -lde prints them.
test("a macOS access entry that allows anyone anything counts as open, and a deny entry does not", () => {
  assert.equal(macAclAllows("drwx------  2 person  staff  64 Dec  5 10:00 accounts\n"), false);
  assert.equal(macAclAllows("drwx------+ 2 person  staff  64 Dec  5 10:00 accounts\n 0: group:everyone deny delete\n"), false);
  assert.equal(macAclAllows("drwx------+ 2 person  staff  64 Dec  5 10:00 accounts\n 0: group:everyone deny delete\n 1: user:visitor allow list,search,readattr\n"), true);
  assert.equal(macAclAllows("-rw-------+ 1 person  staff  412 Dec  5 10:00 grok.json\n 0: group:staff allow read\n"), true);
  assert.equal(macAclAllows("drwx------+ 2 person  staff  64 Dec  5 10:00 accounts\n 0: group:everyone inherited allow list,search,file_inherit,directory_inherit\n"), true);
  assert.equal(macAclAllows("drwx------+ 2 person  staff  64 Dec  5 10:00 accounts\n 0: group:everyone inherited deny delete\n"), false);
  assert.equal(macAclAllows("drwx------+ 2 person  staff  64 Dec  5 10:00 accounts\n"), true, "an access list whose entries are not shown counts as open");
  assert.equal(macAclAllows("drwx------+ 2 person  staff  64 Dec  5 10:00 accounts\n 0: group:everyone permit read\n"), true, "an entry this cannot read counts as open");
});

// Intent: the approved plan's "Folder owner-only, file owner-only" on a real macOS folder: an access entry the
// accounts folder inherits from the folder above it opens it to everyone, so the store refuses it and writes nothing.
test("on macOS an accounts folder that inherits an allow entry is refused", { skip: process.platform !== "darwin" && "macOS access entries" }, (t) => {
  const { root, homes } = scratch(t);
  const parent = path.join(root, "shared");
  fs.mkdirSync(parent, { mode: 0o700 });
  assert.equal(spawnSync("/bin/chmod", ["+a", "everyone allow list,search,file_inherit,directory_inherit", parent]).status, 0);
  const home = path.join(parent, "accounts");
  assert.throws(() => openAccounts(home, homes.packdeck).save({ route: "grok", access: "xai-access-1", refresh: "xai-refresh-1", expires: 1, connectedAt: 1 }), /through an access entry/);
  assert.deepEqual(fs.readdirSync(home), []);
});

// Intent: the approved plan keeps sign-ins outside the library. A store opened earlier, as the desktop engine
// keeps one, must not follow a folder above the accounts folder that was later replaced by a link into it.
test("a store opened earlier refuses to read once a folder above it is replaced by a link into the library", (t) => {
  const { root, homes } = scratch(t);
  fs.mkdirSync(homes.packdeck, { recursive: true });
  const outer = path.join(root, "outer");
  const accountsHome = path.join(outer, "packdeck", "accounts");
  const store = openAccounts(accountsHome, homes.packdeck);
  connected(accountsHome, homes.packdeck, "grok");
  assert.equal(store.read("grok")!.refresh, "xai-refresh-1");
  fs.renameSync(outer, path.join(root, "outer-moved"));
  fs.symlinkSync(homes.packdeck, outer, "junction");
  assert.throws(() => store.read("grok"), /outside the Packdeck library/);
  assert.throws(() => store.list(), /outside the Packdeck library/);
  assert.throws(() => store.save({ route: "grok", access: "a", refresh: "r", expires: 1, connectedAt: 1 }), /outside the Packdeck library/);
  assert.deepEqual(fs.readdirSync(homes.packdeck), [], "nothing was made in the library");
});

// Intent: the approved plan's "one refresh per account at a time" and its recorded Send: when removing a lock's
// leftovers fails after the holder finished, the call still reports what it did, or the error it ended with,
// and the lock is already released, so the next holder is not kept waiting.
test("cleanup preserves unrelated files in a retired account lock directory", async (t) => {
  const { homes, accountsHome } = scratch(t);
  connected(accountsHome, homes.packdeck, "grok");
  let unrelated = "";
  const store = openAccounts(accountsHome, homes.packdeck, { cleanup: (target) => {
    if (!path.basename(target).startsWith(".retired-")) return;
    unrelated = path.join(target, "recovery-note.txt");
    fs.writeFileSync(unrelated, "Keep for manual inspection.");
  } });
  assert.equal(await store.withLock("grok", undefined, async () => "saved"), "saved");
  assert.ok(unrelated);
  assert.equal(fs.readFileSync(unrelated, "utf8"), "Keep for manual inspection.");
  assert.equal(fs.existsSync(path.join(accountsHome, "grok.lock")), false);
});

test("Ask can read a private transcript while earlier holders clean up their lock markers", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const markers: string[] = [];
  let inspectTranscript = false;
  let removed = 0;
  const files = openAccounts(accountsHome, homes.packdeck, {
    cleanup: (target) => {
      if (!inspectTranscript && path.basename(target).startsWith(".conversations-recovery-")) {
        markers.push(target);
        throw new Error("marker cleanup deferred to the next read");
      }
    },
    checking: (target) => {
      if (!inspectTranscript || path.basename(target) !== "release-checklist.json") return;
      const marker = markers.shift();
      if (marker) { fs.unlinkSync(marker); removed++; }
    },
  }).privateFiles("conversations");
  const transcript = { name: "release-checklist.json", text: '{"question":"Where is the release checklist?","answer":"Open the Skills view."}' };
  await files.locked(undefined, () => files.write(transcript.name, transcript.text));
  // A previous holder can finish and release its lock while its marker removal still races a privacy read.
  for (let i = 0; i < 2; i++) await files.locked(undefined, () => files.read([transcript.name]));
  assert.equal(markers.length, 3);
  inspectTranscript = true;
  assert.deepEqual(await files.locked(undefined, () => files.read([transcript.name])), [transcript]);
  assert.ok(removed > 0, "a previous holder really removed its marker during the transcript inspection");
});

test("Ask can open the same private store during another Windows first-use setup", { skip: process.platform !== "win32" }, async (t) => {
  const { root, homes, accountsHome } = scratch(t);
  const transcript = { name: "release-checklist.json", text: '{"question":"Where is the release checklist?","answer":"Open the Skills view."}' };
  const second = openAccounts(accountsHome, homes.packdeck).privateFiles("conversations");
  await second.write(transcript.name, transcript.text);
  const waiting = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const first = openAccounts(accountsHome, homes.packdeck, { preparingPrivateLock: () => {
    waiting.resolve();
    return resume.promise;
  } }).privateFiles("conversations");
  const opening = first.locked(undefined, () => first.read([transcript.name]));
  try {
    await Promise.race([waiting.promise, opening.then(() => assert.fail("the first opener did not pause in setup"))]);
    assert.deepEqual(await second.locked(undefined, () => second.read([transcript.name])), [transcript]);
  } finally {
    resume.resolve();
    await opening;
  }
  assert.deepEqual(await opening, [transcript]);
  assert.deepEqual(fs.readdirSync(accountsHome).filter((file) => file.includes("private-locks")), ["private-locks"]);

  // Opening a store whose accounts folder this process is still making private waits for it, then reads it. The
  // checks above leave PowerShell running, so a check answers in milliseconds, well inside the icacls run that makes a
  // new folder private.
  for (const round of [1, 2, 3]) {
    const fresh = path.join(root, `accounts-${round}`);
    const writer = openAccounts(fresh, homes.packdeck).privateFiles("conversations");
    const reader = openAccounts(fresh, homes.packdeck).privateFiles("conversations");
    const writing = writer.locked(undefined, () => writer.write(transcript.name, transcript.text));
    assert.ok(fs.existsSync(fresh), "the writer made the accounts folder before its first wait");
    const [, read] = await Promise.all([writing, reader.locked(undefined, () => reader.read())]);
    assert.deepEqual(read, read.length === 0 ? [] : [transcript], `round ${round} read the store as it was before or after the write`);
  }

  // Here icacls holds a new accounts folder's setup. A check waiting on it stops at once when cancelled, while setup
  // and another waiting check go on. The second time, the folder is left open to everyone as icacls ends: the waiting
  // check reads it afresh and refuses it before making anything in it, as does the opening that made it.
  const exec = childProcess.execFile;
  const icacls = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
  type Done = (error: Error | null, stdout: string) => void;
  for (const widen of [false, true]) {
    const fresh = path.join(root, widen ? "accounts-widened" : "accounts-held");
    const holding = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const hold = t.mock.method(childProcess, "execFile", (file: string, args: string[], options: object, done: Done) => {
      if (args[0] !== fresh || !args.includes("/inheritance:r")) return Reflect.apply(exec, childProcess, [file, args, options, done]);
      holding.resolve();
      void release.promise.then(() => Reflect.apply(exec, childProcess, [file, args, options, (error: Error | null, stdout: string) => {
        if (widen && !error) assert.equal(spawnSync(icacls, [fresh, "/grant", "*S-1-1-0:(OI)(CI)R", "/q"]).status, 0);
        done(error, stdout);
      }]));
    });
    syncBuiltinESMExports();
    let timer: NodeJS.Timeout | undefined;
    try {
      const writer = openAccounts(fresh, homes.packdeck).privateFiles("conversations");
      const writing = writer.locked(undefined, () => writer.write(transcript.name, transcript.text));
      await holding.promise;
      const cancel = new AbortController();
      const leaving = openAccounts(fresh, homes.packdeck).privateFiles("conversations");
      const cancelled = leaving.locked(cancel.signal, () => leaving.read());
      let wentOn = false;
      const staying = openAccounts(fresh, homes.packdeck, { preparingPrivateLock: () => { wentOn = true; } }).privateFiles("conversations");
      const waiting = staying.locked(undefined, () => staying.read());
      cancel.abort();
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("the cancelled check waited for setup to end")), 30_000); });
      await assert.rejects(Promise.race([cancelled, late]), /Send cancelled/);
      release.resolve();
      if (widen) {
        await Promise.all([writing, waiting].map((opening) => assert.rejects(opening, /can be opened by other accounts/)));
        assert.equal(wentOn, false, "the waiting check refused the folder at its own read, not a later one");
      } else {
        const [, read] = await Promise.all([writing, waiting]);
        assert.deepEqual(read, read.length === 0 ? [] : [transcript], "the waiting check read the store once setup ended");
      }
    } finally {
      clearTimeout(timer);
      release.resolve();
      hold.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

test("Ask history and capacity scans survive Windows first-use candidate cleanup", { skip: process.platform !== "win32" }, async (t) => {
  const orders = ["capacity", "history"].flatMap((scan) => ["open", "entry"].map((boundary) => ({ scan, boundary })));
  for (const { scan, boundary } of orders) await t.test(`${scan}: cleanup during ${boundary}`, async (order) => {
    const { homes, accountsHome } = scratch(order);
    const folder = path.join(accountsHome, "conversations");
    const name = "release-checklist.json";
    const text = '{"question":"Where is the release checklist?","answer":"Open the Skills view."}';
    const files = openAccounts(accountsHome, homes.packdeck).privateFiles("conversations");
    await files.write(name, text);
    const waiting = Promise.withResolvers<string>();
    const resume = Promise.withResolvers<void>();
    const removed = Promise.withResolvers<void>();
    const behind = openAccounts(accountsHome, homes.packdeck, { preparingPrivateLock: (candidate) => {
      waiting.resolve(candidate);
      return resume.promise;
    } }).privateFiles("conversations");
    const losing = behind.locked(undefined, () => behind.read([name]));
    let overlapped = false;
    try {
      const candidate = await Promise.race([waiting.promise, losing.then(() => assert.fail("the losing opener did not pause"))]);
      const remove = fs.rmdirSync;
      order.mock.method(fs, "rmdirSync", (...args: Parameters<typeof remove>) => {
        remove(...args);
        if (args[0] === candidate) removed.resolve();
      });
      const opendir = fs.promises.opendir;
      const releaseDuringScan = async () => {
        if (overlapped) return;
        const before = fs.statSync(accountsHome, { bigint: true });
        resume.resolve();
        await Promise.race([removed.promise, once(AbortSignal.timeout(15_000), "abort").then(() => assert.fail("the first-use candidate remained"))]);
        const after = fs.statSync(accountsHome, { bigint: true });
        assert.notEqual(after.mtimeNs, before.mtimeNs);
        overlapped = true;
      };
      order.mock.method(fs.promises, "opendir", async (...args: Parameters<typeof opendir>) => {
        const opened = await opendir(...args);
        if (args[0] === folder) {
          // Hold the scan at each await through which another caller's cleanup can interleave.
          if (boundary === "open") await releaseDuringScan();
          else {
            const read = opened.read.bind(opened);
            order.mock.method(opened, "read", async () => {
              const entry = await read();
              await releaseDuringScan();
              return entry;
            });
          }
        }
        return opened;
      });
      const matches = (file: string) => file === name;
      if (scan === "capacity") assert.equal(await files.locked(undefined, () => files.count(matches, 100)), 1);
      else assert.deepEqual(await files.locked(undefined, () => files.readPrefixes(matches, 100, 256)), [text]);
      assert.equal(overlapped, true);
    } finally {
      resume.resolve();
      await losing;
    }
    assert.deepEqual(await losing, [{ name, text }]);
  });
});

test("Ask refuses a Windows history scan if the accounts folder stops being private", { skip: process.platform !== "win32" }, async (t) => {
  const { homes, accountsHome } = scratch(t);
  const files = openAccounts(accountsHome, homes.packdeck).privateFiles("conversations");
  const name = "release-checklist.json";
  const text = '{"question":"Where is the release checklist?","answer":"Open the Skills view."}';
  await files.locked(undefined, () => files.write(name, text));
  const readHistory = () => files.readPrefixes((file) => file === name, 100, 256);
  const icacls = path.join(process.env.SystemRoot!, "System32", "icacls.exe");
  const opendir = fs.promises.opendir;
  let widen = true;
  let changedAccess = false;
  let readsWhileShared = 0;
  let privateReads = 0;
  t.mock.method(fs.promises, "opendir", async (...args: Parameters<typeof opendir>) => {
    const opened = await opendir(...args);
    if (args[0] === path.join(accountsHome, "conversations")) {
      const read = opened.read.bind(opened);
      t.mock.method(opened, "read", () => {
        // Record a premature read without letting the test enumerate while access is widened.
        if (widen && changedAccess) {
          readsWhileShared++;
          return Promise.resolve(null);
        }
        privateReads++;
        return read();
      });
      if (widen) {
        // Change the real descriptor of the disposable accounts folder after the first privacy check.
        assert.equal(spawnSync(icacls, [accountsHome, "/grant", "*S-1-1-0:(R)"], { windowsHide: true }).status, 0);
        changedAccess = true;
      }
    }
    return opened;
  });
  await files.locked(undefined, async () => {
    try {
      await assert.rejects(readHistory(), /the accounts folder .* can be opened by other accounts/);
      assert.equal(changedAccess, true);
      assert.equal(readsWhileShared, 0, "Ask attempted to enumerate history while the accounts folder was shared");
    } finally {
      // Lock retirement itself requires the accounts folder to be private.
      widen = false;
      if (changedAccess) assert.equal(spawnSync(icacls, [accountsHome, "/remove:g", "*S-1-1-0"], { windowsHide: true }).status, 0);
    }
  });
  assert.deepEqual(await files.locked(undefined, readHistory), [text]);
  assert.ok(privateReads > 0, "with the private descriptor restored the same scan can read its entries");
});

test("Ask refuses a replacement Windows private lock parent during first-use setup", { skip: process.platform !== "win32" }, async (t) => {
  const { root, homes, accountsHome } = scratch(t);
  const outside = path.join(root, "notes");
  const published = path.join(accountsHome, "private-locks");
  fs.mkdirSync(outside);
  const checklist = path.join(outside, "checklist.md");
  fs.writeFileSync(checklist, "Review the release notes.\n");
  const replacement = openAccounts(accountsHome, homes.packdeck, { preparingPrivateLock: () => {
    fs.symlinkSync(outside, published, "junction");
  } }).privateFiles("conversations");
  await assert.rejects(replacement.locked(undefined, async () => assert.fail("an unverified parent let Ask enter")), /private locks folder .* changed after it was checked/);
  assert.equal(fs.lstatSync(published).isSymbolicLink(), true);
  assert.deepEqual(fs.readdirSync(outside), ["checklist.md"]);
  assert.equal(fs.readFileSync(checklist, "utf8"), "Review the release notes.\n");
  assert.deepEqual(fs.readdirSync(accountsHome), ["private-locks"]);
});

test("a refused private operation leaves a replacement lock and its owner untouched", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const files = openAccounts(accountsHome, homes.packdeck).privateFiles("conversations");
  const active = path.join(accountsHome, "private-locks", "conversations.lock");
  const original = path.join(accountsHome, "held-for-inspection");
  const notice = JSON.stringify({ pid: process.pid, token: "replacement" });
  await assert.rejects(files.locked(undefined, async () => {
    fs.renameSync(active, original);
    fs.mkdirSync(active, { mode: 0o700 });
    fs.writeFileSync(path.join(active, "owner.json"), notice, { mode: 0o600 });
    throw new Error("the private operation was refused");
  }), /^Error: the private operation was refused$/);
  assert.equal(fs.readFileSync(path.join(active, "owner.json"), "utf8"), notice);
  assert.notEqual(fs.readFileSync(path.join(original, "owner.json"), "utf8"), notice);
});

test("a failure removing a lock's leftovers neither changes the call's outcome nor keeps the lock", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const failing = openAccounts(accountsHome, homes.packdeck, { cleanup: () => { throw new Error("EBUSY: resource busy or locked"); } });
  assert.equal(await failing.withLock("grok", undefined, async () => "done"), "done");
  await assert.rejects(failing.withLock("grok", undefined, async () => { throw new Error("the provider refused"); }), /the provider refused/);
  assert.equal(fs.existsSync(path.join(accountsHome, "grok.lock")), false);
  assert.equal(await openAccounts(accountsHome, homes.packdeck).withLock("grok", undefined, async () => "next"), "next");
});

// Intent: the approved plan's "one refresh per account at a time" holds when the provider refuses: of two
// Packdeck processes that find the sign-in expiring, the second waits for the first's refused call to end
// before it makes its own.
test("when a refresh is refused, the next process's refresh call starts only after it ended", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const calls: { start: number; end?: number }[] = [];
  let contended = false;
  const provider = await providerStandIn({
    "POST /oauth2/token": async (seen, response) => {
      const call: { start: number; end?: number } = { start: Date.now() };
      calls.push(call);
      if (calls.length === 1) contended = await refreshContended(accountsHome, 1, () => calls.length === 1 && !response.destroyed);
      call.end = Date.now();
      json(400, { error: "invalid_grant" })(seen, response);
    },
  });
  t.after(provider.close);
  connected(accountsHome, homes.packdeck, "grok", Date.now() - 1000);
  const worker = path.join(here, "refresh-worker.ts");
  const runs = await Promise.all([0, 1].map(() => new Promise<{ code: number; out: string }>((resolve) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", worker, accountsHome, homes.packdeck, JSON.stringify(provider.endpoints)]);
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk; });
    child.stderr.on("data", (chunk: Buffer) => { out += chunk; });
    child.on("close", (code: number) => resolve({ code, out }));
  })));
  for (const run of runs) {
    assert.notEqual(run.code, 0, run.out);
    assert.match(run.out, /xAI token refresh failed \(HTTP 400\)/);
  }
  assert.equal(calls.length, 2);
  const [first, second] = [...calls].sort((a, b) => a.start - b.start);
  assert.ok(second.start >= first.end!, `the calls overlapped: ${JSON.stringify(calls)}`);
  assert.ok(contended, "the second process tried to refresh before the first refusal");
  assert.equal(openAccounts(accountsHome, homes.packdeck).read("grok")!.refresh, "xai-refresh-1");
});

// Intent: the approved plan's "one refresh per account at a time": these are the orders the written check of
// the lock found unsafe in weaker designs, replayed step by step on the real lock in one process.
test("recovering a dead holder's lock never retires a lock a live holder claimed meanwhile, and a recoverer that died does not stick it", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const dead = deadHolder();
  const lock = path.join(accountsHome, "grok.lock");
  const leaveDead = (extra: Record<string, string> = {}) => {
    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify({ pid: dead, token: "dead-holder" }));
    for (const [name, text] of Object.entries(extra)) fs.writeFileSync(path.join(lock, name), text);
  };
  let inside = 0;
  let most = 0;
  const hold = async (ms: number) => {
    inside += 1;
    most = Math.max(most, inside);
    await new Promise((resolve) => setTimeout(resolve, ms));
    inside -= 1;
  };
  const token = () => JSON.parse(fs.readFileSync(path.join(lock, "owner.json"), "utf8")).token as string;
  openAccounts(accountsHome, homes.packdeck).save({ route: "grok", access: "a", refresh: "r", expires: 1, connectedAt: 1 });

  // 1. A judges the holder dead; before A claims, B recovers that lock and claims a new one. A must not retire B's.
  leaveDead();
  let release!: () => void;
  const bInside = new Promise<void>((resolve) => { release = resolve; });
  let aJudged = false;
  const a = openAccounts(accountsHome, homes.packdeck, {
    recovery: async (step) => {
      if (step !== "judged" || aJudged) return;
      aJudged = true;
      const b = openAccounts(accountsHome, homes.packdeck);
      void b.withLock("grok", undefined, async () => {
        const held = token();
        release();
        await hold(400);
        assert.equal(token(), held, "B's lock is still B's");
      });
      await bInside;
    },
  });
  await a.withLock("grok", undefined, () => hold(50));
  assert.equal(most, 1, "order 1: one holder at a time");

  // 2. A claims recovery of the dead holder's lock and stops there; B, arriving then, must wait for A.
  leaveDead();
  most = 0;
  let bDone: Promise<void> | undefined;
  const a2 = openAccounts(accountsHome, homes.packdeck, {
    recovery: async (step) => {
      if (step !== "claimed" || bDone) return;
      bDone = openAccounts(accountsHome, homes.packdeck).withLock("grok", undefined, () => hold(50));
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(token(), "dead-holder", "B did not take the lock A is recovering");
    },
  });
  await a2.withLock("grok", undefined, () => hold(50));
  await bDone;
  assert.equal(most, 1, "order 2: one holder at a time");

  // 3. A recoverer died after claiming: its claim is passed over and the lock is recovered.
  leaveDead({ "recovery-dead-holder-0": JSON.stringify({ pid: dead }) });
  await openAccounts(accountsHome, homes.packdeck).withLock("grok", undefined, () => hold(10));
  assert.equal(fs.existsSync(lock), false);

  // 4. A judges the holder dead; meanwhile the lock is recovered and claimed by B, who dies too. A's claim then
  // lands in B's folder and A backs off; though A lives, its claim is for another holder and must not stop A
  // recovering B's lock on its next look.
  leaveDead();
  let replaced = false;
  const a4 = openAccounts(accountsHome, homes.packdeck, {
    recovery: (step) => {
      if (step !== "judged" || replaced) return;
      replaced = true;
      fs.rmSync(lock, { recursive: true });
      fs.mkdirSync(lock);
      fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify({ pid: dead, token: "later-holder" }));
    },
  });
  await a4.withLock("grok", undefined, () => hold(10));
  assert.equal(replaced, true);
  assert.equal(fs.existsSync(lock), false);
});

test("the panel request table lists routes and accounts and disconnects an account", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const requests = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome }));
  connected(accountsHome, homes.packdeck, "codex");
  assert.deepEqual((await requests["packdeck.routes"]()).map((route) => [route.agent, route.state, route.model, route.account]), [
    ["codex", "ready", "gpt-6.1-terra", "person@example.com"],
    ["grok", "off", "grok-4.7", null],
    ["claude", "off", "sonnet", null],
    ["antigravity", "off", null, null],
  ]);
  assert.deepEqual(requests["packdeck.account.list"]().map((account) => account.id), ["codex"]);
  assert.deepEqual(await requests["packdeck.account.disconnect"]({ id: "codex" }), { disconnected: "codex" });
  await assert.rejects(requests["packdeck.account.disconnect"]({ id: "codex" }), /no codex account is connected/);
  await assert.rejects(requests["packdeck.account.disconnect"]({ id: "claude" }), /no account claude/);
  assert.equal((await requests["packdeck.routes"]())[0].state, "off");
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
  let polls = 0;
  const provider = await providerStandIn({
    "POST /oauth2/device/code": json(200, { device_code: "dev-9", user_code: "QXRT-PLMN", verification_uri_complete: "https://accounts.x.ai/device?user_code=QXRT-PLMN", expires_in: 600, interval: 1 }),
    "POST /oauth2/token": (seen, response) => ++polls && approve
      ? json(200, { access_token: "xai-access", refresh_token: "xai-refresh", expires_in: 3600 })(seen, response)
      : json(400, { error: "authorization_pending" })(seen, response),
  });
  t.after(provider.close);
  const requests = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints }));
  const { clock, restore } = grokPollClock(t);
  const before = clock.now();
  const cancelled = await requests["packdeck.account.connect"]({ route: "grok" });
  requests["packdeck.account.connect.cancel"]({ session: cancelled.session });
  await assert.rejects(requests["packdeck.account.connect.wait"]({ session: cancelled.session }), /sign-in cancelled/);
  // A zero-delay poll would have fired before this turn if cancellation had left it armed.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(clock.waits, [1000]);
  assert.equal(clock.now(), before);
  assert.equal(polls, 0);
  restore();
  assert.equal((await requests["packdeck.routes"]())[1].state, "off");
  const approved = grokPollClock(t);
  const started = await requests["packdeck.account.connect"]({ route: "grok" });
  assert.deepEqual(started.event, { event: "device-code", route: "grok", url: "https://accounts.x.ai/device?user_code=QXRT-PLMN", code: "QXRT-PLMN", expiresIn: 600 });
  approve = true;
  assert.deepEqual(await requests["packdeck.account.connect.wait"]({ session: started.session }), { connected: "grok", account: null });
  approved.restore();
  assert.deepEqual(approved.clock.waits, [1000]);
  assert.equal(polls, 1);
  assert.equal((await requests["packdeck.routes"]())[1].state, "ready");
});

test("a disconnect waits for a running refresh, so the refresh cannot write the account back", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const access = codexAccess(undefined, 3600);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const provider = await providerStandIn({
    "POST /oauth/token": async (seen, response) => {
      await held;
      json(200, { access_token: access, refresh_token: "rt_codex_2", expires_in: 3600 })(seen, response);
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
  const fresh = await refreshing;
  assert.equal(fresh.access, access);
  assert.equal(fresh.refresh, "rt_codex_2");
  assert.deepEqual(await removing, { disconnected: "codex" });
  assert.equal(store.read("codex"), null);
});

test("Cancel during account privacy checks prevents Codex and Grok Send before dispatch", { skip: process.platform !== "win32" && process.platform !== "darwin" && "privacy checks run a subprocess on Windows and macOS" }, async (t) => {
  const { homes, accountsHome } = scratch(t);
  const provider = await providerStandIn({});
  t.after(provider.close);
  for (const route of ["codex", "grok"] as const) {
    connected(accountsHome, homes.packdeck, route);
    const controller = new AbortController();
    const store = openAccounts(accountsHome, homes.packdeck, { checking: (target) => {
      if (target === path.join(accountsHome, `${route}.json`)) setImmediate(() => controller.abort());
    } });
    let reachedDispatch = false;
    const backend = createRunner({ accounts: () => store, endpoints: provider.endpoints }).backend(route);
    await assert.rejects(backend.send({
      system: "Reply with a skill plan.", request: "Draft a skill for preparing release notes.", signal: controller.signal,
      beforeCall: () => { reachedDispatch = true; },
    }), /Send cancelled/);
    assert.equal(reachedDispatch, false, `${route} reached dispatch before Cancel`);
  }
  assert.deepEqual(provider.seen, []);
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

// Intent: the same refusal holds when the preview expires, changes or is cancelled while the Send waits for its
// sign-in to refresh: the request is not sent and no allowance is spent.
test("a preview that expires or is cancelled while the sign-in refreshes is not sent", async (t) => {
  const { homes, accountsHome } = scratch(t);
  let release!: () => void;
  let held = new Promise<void>((resolve) => { release = resolve; });
  const provider = await providerStandIn({
    "POST /oauth/token": async (seen, response) => {
      await held;
      json(200, { access_token: codexAccess(undefined, 60), refresh_token: "rt_codex_2", expires_in: 60 })(seen, response);
    },
    "POST /backend-api/codex/responses": stream("codex-mix-reply.sse"),
  });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  const file = path.join(homes.packdeck, "drafts", `${mix.id}.json`);
  const draft = JSON.parse(fs.readFileSync(file, "utf8"));
  const whileRefreshing = async (change: () => void, refused: RegExp) => {
    fs.writeFileSync(file, JSON.stringify(draft));
    connected(accountsHome, homes.packdeck, "codex", Date.now() + 1000);
    held = new Promise<void>((resolve) => { release = resolve; });
    provider.seen.length = 0;
    const sending = engine.send(mix.id, { agent: "codex", sha256: shown.sha256!, text: "Only testing skills" });
    while (provider.seen.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    change();
    release();
    await assert.rejects(sending, refused);
    assert.deepEqual(provider.seen.map((seen) => seen.path), ["/oauth/token"]);
  };
  await whileRefreshing(() => fs.writeFileSync(file, JSON.stringify({ ...draft, expires: Date.now() - 1000 })), /preview expired; stage again/);
  await whileRefreshing(() => engine.cancelDraft(mix.id), /Send cancelled: the draft was cancelled/);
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
  const { clock } = grokPollClock(t);
  const pollAt: number[] = [];
  const provider = await providerStandIn({
    "POST /oauth2/device/code": json(200, { device_code: "dev-1", user_code: "ABCD-EFGH", verification_uri_complete: "https://accounts.x.ai/device?user_code=ABCD-EFGH", expires_in: 2.5, interval: 1 }),
    "POST /oauth2/token": (seen, response) => { pollAt.push(clock.now()); json(400, { error: "authorization_pending" })(seen, response); },
  });
  t.after(provider.close);
  const store = openAccounts(accountsHome, homes.packdeck);
  const started = clock.now();
  await assert.rejects(connectGrok(store, { endpoints: provider.endpoints, emit: () => undefined, now: clock.now }), /the xAI sign-in code expired/);
  assert.deepEqual(clock.waits, [1000, 1000]);
  const gaps = [pollAt[0] - started, ...pollAt.slice(1).map((at, index) => at - pollAt[index])];
  assert.equal(pollAt.length, 2, `polls at ${gaps.join(", ")} ms apart`);
  assert.ok(gaps.every((gap) => gap >= 950), `polls at ${gaps.join(", ")} ms apart`);
});

// Intent: RFC 8628 as the approved plan cites it: slow_down adds five seconds to the wait, even when its answer
// names a shorter interval, and no poll is made once the code has expired, even when a timer fires late.
test("the Grok sign-in slows down by five seconds after slow_down and makes no poll after a late timer passes the expiry", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const { clock } = grokPollClock(t, [1000, 6000]);
  const pollAt: number[] = [];
  const provider = await providerStandIn({
    "POST /oauth2/device/code": json(200, { device_code: "dev-1", user_code: "ABCD-EFGH", verification_uri_complete: "https://accounts.x.ai/device?user_code=ABCD-EFGH", expires_in: 600, interval: 1 }),
    "POST /oauth2/token": (seen, response) => {
      pollAt.push(clock.now());
      if (pollAt.length === 1) json(400, { error: "slow_down", interval: 1 })(seen, response);
      else json(200, { access_token: "xai-access-1", refresh_token: "xai-refresh-1", expires_in: 3600 })(seen, response);
    },
  });
  t.after(provider.close);
  const store = openAccounts(accountsHome, homes.packdeck);
  await connectGrok(store, { endpoints: provider.endpoints, emit: () => undefined, now: clock.now });
  assert.deepEqual(clock.waits, [1000, 6000]);
  assert.equal(pollAt.length, 2);
  assert.ok(pollAt[1] - pollAt[0] >= 5950, `second poll ${pollAt[1] - pollAt[0]} ms after the first`);

  // The computer sleeps through expiry after the first timer is armed but before its callback runs.
  pollAt.length = 0;
  clock.waits.length = 0;
  clock.lateBy = 10 * 60 * 1000;
  await assert.rejects(connectGrok(store, { endpoints: provider.endpoints, emit: () => undefined, now: clock.now }), /the xAI sign-in code expired/);
  assert.deepEqual(clock.waits, [1000]);
  assert.equal(pollAt.length, 0);
});

// Only the injected steps should move this wall clock relative to the steady clock.
const steadyWall = () => performance.timeOrigin + performance.now();

// Intent: RFC 8628 as the approved plan cites it (never poll sooner than the interval, and make no poll once the code
// has expired), held whatever the computer's wall clock does: a wall clock stepped back 1.1 s, as seen under WSL, must
// not let it poll after the code expires.
// Bounded check: every wall-clock step from -2.75 s to +2.75 s in half-second steps, at each of three moments.
test("the Grok sign-in never polls sooner than the interval or after the code expires, whichever way the wall clock steps", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const store = openAccounts(accountsHome, homes.packdeck);
  const lifeMs = 2500;
  const intervalMs = 1000;
  // Each poll is judged by the sign-in's last wall-clock reading before the poll arrives, the reading it decided on,
  // with the steady clock read beside it, counted from its first reading after the device code. When the request
  // arrives is not used, because a busy computer can delay it by any amount. The 5 ms slack covers timers counting
  // whole milliseconds, the rounding below, and the instant between this steady reading and the sign-in's own.
  const slackMs = 5;
  const offsets = Array.from({ length: 12 }, (_, index) => (index - 6) * 500 + 250);
  const moments = ["during the first wait", "at the first poll", "at the second poll"] as const;
  const cases = moments.flatMap((moment) => offsets.map((offsetMs) => ({ moment, offsetMs })));
  const timers: NodeJS.Timeout[] = [];
  t.after(() => timers.forEach(clearTimeout));
  const outcomes = await Promise.all(cases.map(async ({ moment, offsetMs }) => {
    let stepped = 0;
    let reads: { steady: number; wall: number }[] = [];
    const wall = () => {
      const read = { steady: performance.now(), wall: steadyWall() + stepped };
      reads.push(read);
      return read.wall;
    };
    let answered = 0;
    // waited: from the previous answer leaving the stand-in to the reading the poll was decided on.
    const polls: { waited: number; steady: number; wall: number }[] = [];
    const provider = await providerStandIn({
      "POST /oauth2/device/code": (seen, response) => {
        reads = [];
        answered = performance.now();
        json(200, { device_code: "dev-1", user_code: "ABCD-EFGH", verification_uri_complete: "https://accounts.x.ai/device?user_code=ABCD-EFGH", expires_in: lifeMs / 1000, interval: intervalMs / 1000 })(seen, response);
      },
      "POST /oauth2/token": (seen, response) => {
        const start = reads[0];
        const decided = reads[reads.length - 1];
        polls.push({ waited: Math.round(decided.steady - answered), steady: Math.round(decided.steady - start.steady), wall: Math.round(decided.wall - start.wall) });
        answered = performance.now();
        if ((moment === "at the first poll" && polls.length === 1) || (moment === "at the second poll" && polls.length === 2)) stepped = offsetMs;
        json(400, { error: "authorization_pending" })(seen, response);
      },
    });
    t.after(provider.close);
    const shown = (event: SignInEvent) => { if (event.event === "device-code" && moment === "during the first wait") timers.push(setTimeout(() => { stepped = offsetMs; }, 500)); };
    const ended = await connectGrok(store, { endpoints: provider.endpoints, emit: shown, now: wall }).then(() => "connected", (error: Error) => error.message);
    return { moment, offsetMs, polls, ended };
  }));
  const broken = outcomes.filter(({ polls, ended }) => !/the xAI sign-in code expired/.test(ended)
    || polls.some((poll) => poll.waited < intervalMs - slackMs || poll.steady > lifeMs + slackMs || poll.wall > lifeMs));
  assert.deepEqual(broken, []);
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

// Intent: the page the browser shows says only what is known then. The code is still to be exchanged and saved,
// so a token refusal after it must not leave the browser saying the account is connected.
test("the ChatGPT return page says the sign-in was received, not connected, and a refused exchange saves nothing", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const provider = await providerStandIn({ "POST /oauth/token": json(400, { error: "invalid_grant" }) });
  t.after(provider.close);
  const port = await freePort();
  let state = "";
  const store = openAccounts(accountsHome, homes.packdeck);
  const connecting = connectCodex(store, {
    endpoints: provider.endpoints,
    callbackPort: port,
    emit: (event) => { if (event.event === "link") state = new URL(event.url).searchParams.get("state")!; },
  });
  connecting.catch(() => undefined);
  while (!state) await new Promise((resolve) => setTimeout(resolve, 10));
  const page = await (await fetch(`http://127.0.0.1:${port}/auth/callback?code=c&state=${state}`)).text();
  assert.match(page, /Packdeck received the sign-in\. Return to Packdeck, which says when the account is connected\./);
  assert.doesNotMatch(page, /signed in/i);
  await assert.rejects(connecting, (error: Error) => error.message === "ChatGPT sign-in failed (HTTP 400): invalid_grant");
  assert.equal(store.read("codex"), null);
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

test("the panel reports a taken ChatGPT return port, quitting stops a running Send and sign-in, and neither makes the panel say a program may run", async (t) => {
  const { homes, accountsHome } = scratch(t);
  let held = false;
  const provider = await providerStandIn({
    "POST /backend-api/codex/responses": (_seen, response) => { held = true; response.writeHead(200, { "content-type": "text/event-stream" }); response.write(": waiting\n\n"); },
    "POST /oauth2/device/code": json(200, { device_code: "dev-1", user_code: "ABCD-EFGH", verification_uri_complete: "https://accounts.x.ai/device?user_code=ABCD-EFGH", expires_in: 600, interval: 5 }),
  });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  // Whether a program AI work started may still run, as the desktop engine process passes it to the main process for a
  // quit after the engine process stopped. A sign-in and a Send through a Packdeck sign-in are calls the engine makes
  // itself, which end with it, so they never say one may.
  const reports: boolean[] = [];
  const requests = createPanelRequests(engine, { programs: (running) => reports.push(running) });
  const blocker = net.createServer();
  await new Promise<void>((resolve) => blocker.once("error", () => resolve()).listen(1455, "127.0.0.1", resolve));
  t.after(() => blocker.close());
  const codex = await requests["packdeck.account.connect"]({ route: "codex" });
  assert.equal(codex.portBusy, true);
  assert.equal(codex.event.event, "link");
  assert.deepEqual(reports, []);
  requests["packdeck.account.connect.cancel"]({ session: codex.session });
  await assert.rejects(requests["packdeck.account.connect.wait"]({ session: codex.session }), /sign-in cancelled/);

  connected(accountsHome, homes.packdeck, "codex");
  const mix = mixDraft(engine);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  const sending = requests["packdeck.send"]({ id: mix.id, agent: "codex", request: shown.sha256!, text: "Only testing skills" });
  const grok = await requests["packdeck.account.connect"]({ route: "grok" });
  while (!held) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(reports, []);
  const stoppedAt = Date.now();
  const settled: string[] = [];
  sending.catch(() => settled.push("send"));
  requests["packdeck.account.connect.wait"]({ session: grok.session }).catch(() => settled.push("grok"));
  // The quit goes ahead once stop-ai answers, so by then both must have finished stopping.
  assert.deepEqual(await requests["packdeck.stop-ai"](), { stopped: true });
  assert.deepEqual(settled.sort(), ["grok", "send"]);
  assert.deepEqual(reports, []);
  await assert.rejects(sending, /Send cancelled/);
  await assert.rejects(requests["packdeck.account.connect.wait"]({ session: grok.session }), /sign-in cancelled/);
  assert.ok(Date.now() - stoppedAt < 2000);
  assert.equal((engine.inspectDraft(mix.id) as { selection: unknown }).selection, null);
});

// Concurrent refresh creates lock directories beside the account, not inside the file being read.
test("Linux account reads tolerate competing lock claims but not shared permissions", { skip: process.platform !== "linux" }, async (t) => {
  const { homes, accountsHome } = scratch(t);
  const saved = connected(accountsHome, homes.packdeck, "grok");
  let claims = 0;
  const store = openAccounts(accountsHome, homes.packdeck, {
    checking(target) {
      if (target === accountsHome && claims < 3) {
        fs.mkdtempSync(path.join(accountsHome, ".grok-"));
        claims++;
      }
    },
  });
  assert.deepEqual(await store.readYielding("grok"), saved);
  assert.ok(claims > 0);
  fs.chmodSync(accountsHome, 0o750);
  await assert.rejects(store.readYielding("grok"), /can be opened by other users/);
});

// Step past coarse filesystem timestamp ticks so each test case moves the accounts directory stamp.
function touchSiblingLock(accountsHome: string, tag: string): void {
  const before = fs.lstatSync(accountsHome, { bigint: true });
  const step = () => {
    const claim = fs.mkdtempSync(path.join(accountsHome, `.grok-claim-${tag}-`));
    fs.rmdirSync(claim);
    return fs.lstatSync(accountsHome, { bigint: true });
  };
  let after = step();
  for (let attempt = 0; after.mtimeNs === before.mtimeNs && after.ctimeNs === before.ctimeNs && attempt < 50; attempt++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    after = step();
  }
  assert.notEqual(after.mtimeNs, before.mtimeNs, "sibling lock churn moved accountsHome mtime");
}

function widenWindowsFolder(accountsHome: string): void {
  const icacls = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
  const before = fs.lstatSync(accountsHome, { bigint: true });
  assert.equal(spawnSync(icacls, [accountsHome, "/grant", "*S-1-1-0:(R)", "/q"], { windowsHide: true }).status, 0);
  let after = fs.lstatSync(accountsHome, { bigint: true });
  for (let attempt = 0; after.ctimeNs === before.ctimeNs && attempt < 20; attempt++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    assert.equal(spawnSync(icacls, [accountsHome, "/remove:g", "*S-1-1-0", "/q"], { windowsHide: true }).status, 0);
    assert.equal(spawnSync(icacls, [accountsHome, "/grant", "*S-1-1-0:(R)", "/q"], { windowsHide: true }).status, 0);
    after = fs.lstatSync(accountsHome, { bigint: true });
  }
  assert.notEqual(after.ctimeNs, before.ctimeNs, "widening accountsHome moved its change time");
}

// Intent: docs/ai-routes.md ("refuses to read or save accounts in a folder or file another user may open").
// Concurrent sign-in refresh lock entries in accountsHome must not break private folder reads, while widening
// accountsHome must still be refused.
test("private files survive sibling lock entries in the accounts folder and still refuse shared folder access", async (t) => {
  const { homes, accountsHome } = scratch(t);
  const icacls = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
  const transcript = { name: "checklist.json", text: '{"question":"Ready?","answer":"Yes."}' };
  let churnLeft = 0;
  let homeChecks = 0;
  const files = openAccounts(accountsHome, homes.packdeck, {
    checking(target) {
      if (target !== accountsHome) return;
      homeChecks += 1;
      if (churnLeft > 0) {
        churnLeft -= 1;
        touchSiblingLock(accountsHome, `priv-${churnLeft}`);
      }
    },
  }).privateFiles("conversations");
  await files.write(transcript.name, transcript.text);

  churnLeft = 4;
  homeChecks = 0;
  assert.deepEqual(await files.read([transcript.name]), [transcript]);
  assert.equal(churnLeft, 0);
  assert.equal(homeChecks, 5);

  homeChecks = 0;
  let touchedAfterRead = false;
  const closeSync = fs.closeSync;
  const closeHook = t.mock.method(fs, "closeSync", (fd: number) => {
    closeSync(fd);
    if (!touchedAfterRead) {
      touchedAfterRead = true;
      touchSiblingLock(accountsHome, "after-close");
    }
  });
  try {
    assert.deepEqual(await files.read([transcript.name]), [transcript]);
  } finally {
    closeHook.mock.restore();
  }
  assert.equal(touchedAfterRead, true);
  assert.equal(homeChecks, 2);

  let widened = false;
  const widenHook = t.mock.method(fs, "closeSync", (fd: number) => {
    closeSync(fd);
    if (!widened) {
      widened = true;
      if (process.platform === "win32") widenWindowsFolder(accountsHome);
      else fs.chmodSync(accountsHome, 0o750);
    }
  });
  try {
    await assert.rejects(files.read([transcript.name]), process.platform === "win32" ? /can be opened by other accounts/ : /changed after it was checked/);
  } finally {
    widenHook.mock.restore();
    if (process.platform === "win32") spawnSync(icacls, [accountsHome, "/remove:g", "*S-1-1-0", "/q"], { windowsHide: true });
    else fs.chmodSync(accountsHome, 0o700);
  }
  assert.equal(widened, true);
});

// Intent: docs/ai-routes.md ("one process at a time per account", "refuses to read or save accounts in a folder
// or file another user may open") under concurrent Windows sign-in refresh.
// Formal verification (bounded check, 16 cases on real Windows NTFS and ACLs): when sibling lock entries change
// accountsHome timestamps during readYielding or saveYielding, Packdeck succeeds if accountsHome stays the same
// owner-only folder with its checked SDDL and the account file is unchanged, and refuses without returning data,
// writing tokens or replacing the account whenever accountsHome is widened, changes descriptor, is replaced, or
// keeps changing past HOME_PRIVACY_RETRIES.
test("Windows account reads and writes survive sibling lock entries and refuse unsafe folder changes", { skip: process.platform !== "win32" && "only Windows reads folder access lists through descriptors" }, async (t) => {
  const sid = spawnSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true }).stdout.match(/"(S-1-[0-9-]+)"/)![1];
  const replaceWithJunction = (root: string, accountsHome: string, tag: string) => {
    const outside = path.join(root, `outside-${tag}`);
    const moved = path.join(root, `moved-${tag}`);
    fs.mkdirSync(outside);
    fs.renameSync(accountsHome, moved);
    fs.symlinkSync(outside, accountsHome, "junction");
    return outside;
  };
  type Case =
    | { id: string; op: "read"; boundary: "during-inspect" | "after-read"; kind: "churn" | "widen" | "descriptor-change" | "replace" | "continuous-churn" }
    | { id: string; op: "write"; boundary: "before-open" | "before-write" | "before-rename"; kind: "churn" | "widen" | "descriptor-change" | "replace" | "continuous-churn" };
  const cases: Case[] = [
    { id: "read:during-inspect:churn", op: "read", boundary: "during-inspect", kind: "churn" },
    { id: "read:during-inspect:widen", op: "read", boundary: "during-inspect", kind: "widen" },
    { id: "read:after-read:churn", op: "read", boundary: "after-read", kind: "churn" },
    { id: "read:after-read:widen", op: "read", boundary: "after-read", kind: "widen" },
    { id: "read:after-read:descriptor-change", op: "read", boundary: "after-read", kind: "descriptor-change" },
    { id: "read:after-read:replace", op: "read", boundary: "after-read", kind: "replace" },
    { id: "write:before-open:churn", op: "write", boundary: "before-open", kind: "churn" },
    { id: "write:before-open:widen", op: "write", boundary: "before-open", kind: "widen" },
    { id: "write:before-open:replace", op: "write", boundary: "before-open", kind: "replace" },
    { id: "write:before-write:churn", op: "write", boundary: "before-write", kind: "churn" },
    { id: "write:before-write:widen", op: "write", boundary: "before-write", kind: "widen" },
    { id: "write:before-rename:churn", op: "write", boundary: "before-rename", kind: "churn" },
    { id: "write:before-rename:widen", op: "write", boundary: "before-rename", kind: "widen" },
    { id: "write:before-rename:descriptor-change", op: "write", boundary: "before-rename", kind: "descriptor-change" },
    { id: "read:during-inspect:continuous-churn", op: "read", boundary: "during-inspect", kind: "continuous-churn" },
    { id: "write:before-write:continuous-churn", op: "write", boundary: "before-write", kind: "continuous-churn" },
  ];
  assert.equal(cases.length, 16);

  for (const item of cases) {
    await t.test(item.id, async (sub) => {
      const { root, homes, accountsHome } = scratch(sub);
      const initial = connected(accountsHome, homes.packdeck, "grok");
      const refreshed: Account = { ...initial, access: "xai-access-2", refresh: "xai-refresh-2", expires: initial.expires + 3_600_000 };
      let homeReads = 0;
      let boundaryReads = 0;
      let triggered = false;
      let mutateNextDescriptor = false;
      let outside: string | undefined;
      let writeCalls = 0;
      const inWriteBoundary = () => {
        if (item.op !== "write") return false;
        const temps = fs.existsSync(accountsHome) ? fs.readdirSync(accountsHome).filter((name) => name.endsWith(".tmp")) : [];
        if (item.boundary === "before-open") return temps.length === 0;
        if (temps.length === 0) return false;
        const size = fs.statSync(path.join(accountsHome, temps[0])).size;
        return item.boundary === "before-write" ? size === 0 : size > 0;
      };
      const store = openAccounts(accountsHome, homes.packdeck, {
        descriptor(target, sddl) {
          if (target !== accountsHome) return sddl;
          homeReads += 1;
          if (mutateNextDescriptor) {
            mutateNextDescriptor = false;
            return `${sddl}(A;;FR;;;${sid})`;
          }
          if (item.op === "read" && item.boundary === "during-inspect") {
            boundaryReads += 1;
            if (item.kind === "churn" && boundaryReads <= 4) touchSiblingLock(accountsHome, `r-${boundaryReads}`);
            else if (item.kind === "widen" && !triggered) { triggered = true; widenWindowsFolder(accountsHome); }
            else if (item.kind === "continuous-churn") touchSiblingLock(accountsHome, `rc-${boundaryReads}`);
          } else if (item.op === "write" && inWriteBoundary()) {
            boundaryReads += 1;
            if (item.kind === "churn" && boundaryReads <= 4) touchSiblingLock(accountsHome, `w-${boundaryReads}`);
            else if (item.kind === "widen" && !triggered) { triggered = true; widenWindowsFolder(accountsHome); }
            else if (item.kind === "descriptor-change" && !triggered) { triggered = true; mutateNextDescriptor = true; touchSiblingLock(accountsHome, "wd"); }
            else if (item.kind === "replace" && !triggered) { triggered = true; outside = replaceWithJunction(root, accountsHome, "wr"); }
            else if (item.kind === "continuous-churn") touchSiblingLock(accountsHome, `wc-${boundaryReads}`);
          }
          return sddl;
        },
      });

      const closeSync = fs.closeSync;
      const writeFileSync = fs.writeFileSync;
      const closeHook = item.op === "read" && item.boundary === "after-read"
        ? sub.mock.method(fs, "closeSync", (fd: number) => {
          closeSync(fd);
          if (triggered) return;
          triggered = true;
          if (item.kind === "churn") touchSiblingLock(accountsHome, "ar");
          else if (item.kind === "widen") widenWindowsFolder(accountsHome);
          else if (item.kind === "descriptor-change") { mutateNextDescriptor = true; touchSiblingLock(accountsHome, "ard"); }
          else if (item.kind === "replace") outside = replaceWithJunction(root, accountsHome, "arr");
        })
        : undefined;
      const writeHook = item.op === "write" && item.boundary === "before-write" && item.kind === "widen"
        ? sub.mock.method(fs, "writeFileSync", (...args: Parameters<typeof writeFileSync>) => {
          if (typeof args[0] === "number") writeCalls += 1;
          return writeFileSync(...args);
        })
        : undefined;
      try {
        if (item.op === "read") {
          if (item.kind === "churn") {
            assert.deepEqual(await store.readYielding("grok"), initial);
            assert.equal(homeReads, item.boundary === "during-inspect" ? 5 : 2);
          } else if (item.kind === "widen") {
            await assert.rejects(store.readYielding("grok"), /can be opened by other accounts/);
            assert.equal(triggered, true);
          } else if (item.kind === "descriptor-change") {
            await assert.rejects(store.readYielding("grok"), /changed after it was checked/);
            assert.equal(triggered, true);
          } else if (item.kind === "replace") {
            await assert.rejects(store.readYielding("grok"), /is a link|changed after it was checked/);
            assert.equal(triggered, true);
            assert.deepEqual(fs.readdirSync(outside!), []);
          } else {
            await assert.rejects(store.readYielding("grok"), /changed after it was checked/);
            assert.equal(boundaryReads, HOME_PRIVACY_RETRIES + 1);
          }
        } else {
          if (item.kind === "churn") {
            await store.saveYielding(refreshed);
            assert.equal(boundaryReads, 5);
            assert.deepEqual(openAccounts(accountsHome, homes.packdeck).read("grok"), refreshed);
            assert.deepEqual(fs.readdirSync(accountsHome), ["grok.json"]);
          } else if (item.kind === "widen") {
            await assert.rejects(store.saveYielding(refreshed), /can be opened by other accounts/);
            assert.equal(triggered, true);
            if (item.boundary === "before-write") assert.equal(writeCalls, 0, "no token bytes were written after widening");
            assert.equal(JSON.parse(fs.readFileSync(path.join(accountsHome, "grok.json"), "utf8")).refresh, initial.refresh);
            assert.deepEqual(fs.readdirSync(accountsHome), ["grok.json"]);
          } else if (item.kind === "descriptor-change") {
            await assert.rejects(store.saveYielding(refreshed), /changed after it was checked/);
            assert.equal(triggered, true);
            assert.equal(JSON.parse(fs.readFileSync(path.join(accountsHome, "grok.json"), "utf8")).refresh, initial.refresh);
            assert.deepEqual(fs.readdirSync(accountsHome), ["grok.json"]);
          } else if (item.kind === "replace") {
            await assert.rejects(store.saveYielding(refreshed), /is a link|changed after it was checked/);
            assert.equal(triggered, true);
            assert.deepEqual(fs.readdirSync(outside!), []);
          } else {
            await assert.rejects(store.saveYielding(refreshed), /changed after it was checked/);
            assert.equal(boundaryReads, HOME_PRIVACY_RETRIES + 1);
            assert.equal(JSON.parse(fs.readFileSync(path.join(accountsHome, "grok.json"), "utf8")).refresh, initial.refresh);
            assert.deepEqual(fs.readdirSync(accountsHome), ["grok.json"]);
          }
        }
      } finally {
        closeHook?.mock.restore();
        writeHook?.mock.restore();
      }
    });
  }
});
