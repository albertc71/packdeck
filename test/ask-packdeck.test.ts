// Intent: Ask Packdeck changes plugins by talking. Each message is a change-plan v1 request the person reads before it
// leaves; it carries the plugin list's ids, kinds, states and one-line descriptions plus the change-set format, never
// skill files. The reply is text plus at most one change set under the usual reply size limit; the plugin list's own
// check runs on the set, a refusal names its reason and changes nothing, and only the person's Apply changes the list,
// with Undo after it. Every exchange is kept in Ask's private conversations.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startsProgram } from "../src/ai-programs.ts";
import { CONVERSATION_LIMITS } from "../src/conversation.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { pluginEffects, readHistory } from "../src/plugins.ts";
import { getPrompt } from "../src/prompts.ts";
import { loadSettings } from "../src/store.ts";
import { plainFolder } from "./scratch-folder.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const standIn = path.join(here, "claude-stand-in.ts");
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function workspace(t: import("node:test").TestContext) {
  const root = plainFolder("packdeck-ask-plan-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const homes = { packdeck: path.join(root, "library"), claude: path.join(root, "claude"), codex: path.join(root, "codex"), gemini: path.join(root, "gemini"), grok: path.join(root, "grok"), skillRoots: [], userHome: root };
  const replyFile = path.join(root, "reply.txt");
  const env = { ...process.env, CLAUDE_STAND_IN: "signed-in", CLAUDE_STAND_IN_RECORD: path.join(root, "claude-run.json"), CLAUDE_STAND_IN_REPLY_FILE: replyFile };
  const claude = { command: [process.execPath, "--experimental-strip-types", "--no-warnings", standIn], env };
  // Every network read the engine makes goes through this stand-in, which counts them and serves logo, when set.
  // With held set, a read calls it and then answers nothing until the read's signal stops it, as a stalled site would;
  // stoppedBy names what stopped it: AbortError for the caller's cancel, TimeoutError for a time limit.
  const network = {
    reads: 0, logo: null as Buffer | null, held: null as (() => void) | null, stoppedBy: null as string | null,
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async (_url: URL, _address: unknown, signal: AbortSignal) => {
      network.reads++;
      if (network.held) {
        network.held();
        return new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => { network.stoppedBy = signal.reason?.name; reject(signal.reason); }, { once: true }));
      }
      const bytes = network.logo;
      if (!bytes) throw new Error("no network in this test");
      return { status: 200, headers: {}, body: (async function* () { yield bytes; })(), close() {} };
    },
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome: path.join(root, "accounts"), claude, agy: () => null, network });
  const addPack = (folder: string) => {
    const staged = engine.stageFolder(folder);
    engine.validateDraft(staged.id, { selection: staged.choices.map((choice) => choice.code) });
    return (engine.confirmDraft(staged.id) as { id: string }).id;
  };
  // What a change must not touch unless Apply or Undo ran: the plugin list and its History, byte for byte.
  const written = () => ["plugins.json", "plugin-history.json"].map((name) => { try { return fs.readFileSync(path.join(homes.packdeck, name), "utf8"); } catch { return null; } });
  return { root, engine, homes, replyFile, addPack, written, network };
}

// Reply texts in the shapes Claude Code's -p result field carries for a JSON-only request.
const SWITCH_GROK_OFF = { title: "Stop sending through Grok Build", operations: [{ op: "switch", id: "route:grok", enabled: false }] };
const replyWith = (answer: string, changeSet?: unknown) => JSON.stringify(changeSet === undefined ? { answer } : { answer, changeSet });

test("change-plan v1 lists each plugin's id, kind, state and one-line description and the change-set format, never a skill file", async (t) => {
  const { engine, addPack } = workspace(t);
  const pack = addPack(path.join(here, "fixtures", "matt"));
  engine.plugins.apply({ operations: [{ op: "switch", id: "route:grok", enabled: false }] });
  const shown = await engine.changePlanRequest({ conversation: null, text: "Switch the Grok Build route back on" });
  const text = shown.prompt.text;
  assert.equal(shown.prompt.id, "change-plan");
  assert.equal(shown.prompt.version, 1);
  assert.equal(shown.sha256, sha(text));
  // An on plugin, an off plugin, a locked plugin and a pack from the library, each on its own line.
  assert.match(text, /^route:claude-code \| route \| on \| Claude Code: Send a request through this AI$/m);
  assert.match(text, /^route:grok \| route \| off \| Grok Build: Send a request through this AI$/m);
  assert.match(text, /^core:library \| core \| on, locked \| Library and write lock: the library folder, its single writer and every file it keeps$/m);
  assert.match(text, new RegExp(`^pack:${pack.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\| pack \\| on \\| ${pack.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: 2 skill files · 0 switched off in the library$`, "m"));
  assert.match(text, /^view:ask-packdeck \| view \| on \| Ask Packdeck$/m);
  assert.equal(shown.plugins, (await engine.plugins.list()).length);
  assert.equal(shown.leftOut, 0);
  // The format the parser reads, and the reply shape.
  assert.match(text, /A change set is \{"title": "<up to 200 characters>", "operations": \[<1 to 200 operations>\]\}/);
  assert.match(text, /\{"answer": "<your answer, plain text>", "changeSet": \{/);
  assert.match(text, /Newest message: Switch the Grok Build route back on/);
  // Never a skill file: the fixture skill's own body text stays at home.
  assert.doesNotMatch(text, /Write a failing test first/);
  assert.doesNotMatch(text, /Test-driven development\. Use when/);
});

test("a change-plan request removes local paths and refuses a credential before anything leaves", async (t) => {
  const { engine } = workspace(t);
  const home = os.homedir();
  const shown = await engine.changePlanRequest({ conversation: null, text: `Is "${path.join(home, "notes", "plan.md")}" a plugin?` });
  assert.doesNotMatch(shown.prompt.text, new RegExp(home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  await assert.rejects(engine.changePlanRequest({ conversation: null, text: "Use the key ghp_0123456789abcdefghijklmnopqrstuvwxyzAB please" }), /looks like it holds a credential/);
  assert.deepEqual(await engine.conversations.list(), []);
});

test("Ask Packdeck keeps the answer and its change set, and only Apply on the shown check changes the list; Undo takes it back", async (t) => {
  const { engine, homes, written } = workspace(t);
  const off = () => [...pluginEffects(homes.packdeck).off].sort();
  const input = { conversation: null, text: "Stop sending through Grok Build" };
  const shown = await engine.changePlanRequest(input);
  const before = written();
  const raw = replyWith("I can switch off the Grok Build route. Packdeck will then not offer it for Send.", SWITCH_GROK_OFF);
  const kept = await engine.changePlanReply({ ...input, sha256: shown.sha256, reply: raw });
  assert.equal(kept.kind, "plan");
  assert.deepEqual(kept.messages.map((m) => [m.role, m.text]), [["you", "Stop sending through Grok Build"], ["ai", "I can switch off the Grok Build route. Packdeck will then not offer it for Send."]]);
  const answer = kept.messages[1];
  assert.equal(answer.reply, raw);
  assert.deepEqual(answer.plan, { set: SWITCH_GROK_OFF, checked: { ok: true, steps: ["Switch route:grok off"], refusals: [], touchesSettings: false } });
  assert.deepEqual(written(), before, "a kept reply changes nothing");

  const checked = await engine.changePlanCheck({ conversation: kept.id, message: 1 });
  assert.equal(checked.ok, true);
  await assert.rejects(engine.changePlanDecide({ conversation: kept.id, message: 1, decision: "apply", digest: "0".repeat(64) }), /differs from what was shown, so nothing changed/);
  assert.deepEqual(written(), before, "a check that does not match the card changes nothing");
  assert.equal((await engine.conversations.get(kept.id))!.messages[1].plan!.decision, undefined, "the set can still be read and decided");

  const applied = await engine.changePlanDecide({ conversation: kept.id, message: 1, decision: "apply", digest: checked.digest });
  assert.deepEqual(off(), ["agent:infinitary-crew", "route:grok"]);
  assert.equal(applied.conversation.messages[1].plan!.decision, "applied");
  assert.equal(applied.conversation.messages[1].plan!.history, applied.applied!.id);
  assert.deepEqual(readHistory(homes.packdeck).sets.map((entry) => [entry.id, entry.title]), [[applied.applied!.id, "Stop sending through Grok Build"]]);
  await assert.rejects(engine.changePlanDecide({ conversation: kept.id, message: 1, decision: "apply", digest: checked.digest }), /already chose/);

  const undone = await engine.changePlanUndo({ conversation: kept.id, message: 1 });
  assert.deepEqual(off(), ["agent:infinitary-crew"]);
  assert.equal(undone.conversation.messages[1].plan!.decision, "undone");
  assert.equal((await engine.conversations.get(kept.id))!.messages[1].plan!.decision, "undone");
  await assert.rejects(engine.changePlanUndo({ conversation: kept.id, message: 1 }), /only an applied change set can be undone/);
});

// Intent (a stopped Apply leaves a staged set you cannot review again): this card applies sets as the staged set's card does.
test("an Apply that stops after the check offers the set again once all is put back, and never once the set took effect", async (t) => {
  const { engine, homes, written } = workspace(t);
  const input = { conversation: null, text: "Stop sending through Grok Build" };
  const shown = await engine.changePlanRequest(input);
  const kept = await engine.changePlanReply({ ...input, sha256: shown.sha256, reply: replyWith("I can switch it off.", SWITCH_GROK_OFF) });
  const { digest } = await engine.changePlanCheck({ conversation: kept.id, message: 1 });
  const before = written();
  const rename = fs.renameSync;
  // The first press cannot write the plugin list. The second saves that the set took effect, and then the disk reports a failure.
  let first = true;
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (first && path.basename(to) === "plugins.json") {
      first = false;
      throw new Error("the disk went away");
    }
    rename(from, to);
    if (path.basename(to) === ".plugin-write.json" && fs.readFileSync(to, "utf8").includes('"phase":"committed"')) throw new Error("the disk went away");
  });
  const press = () => engine.changePlanDecide({ conversation: kept.id, message: 1, decision: "apply", digest });
  await assert.rejects(press(), /the disk went away/);
  assert.deepEqual(written(), before);
  assert.equal((await engine.conversations.get(kept.id))!.messages[1].plan!.decision, undefined, "the set can still be read and decided");
  const unknown = await press();
  t.mock.restoreAll();
  assert.equal(readHistory(homes.packdeck).sets.length, 1);
  assert.equal(unknown.conversation.messages[1].plan!.decision, "unconfirmed");
});

// Intent: the same report. A set that another program applied is not this set's, so it never closes this card.
test("a press that finds the library changed by another program's set offers this set again", async (t) => {
  const { engine, homes } = workspace(t);
  const other = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false });
  engine.createProfile("Daily");
  const removal = { operations: [{ op: "remove", id: "profile:Daily" }] };
  const input = { conversation: null, text: "Remove the Daily profile" };
  const shown = await engine.changePlanRequest(input);
  const kept = await engine.changePlanReply({ ...input, sha256: shown.sha256, reply: replyWith("I can remove it.", removal) });
  const { digest } = await engine.changePlanCheck({ conversation: kept.id, message: 1 });
  // The other set is applied after the press and just before the press gets the write lock, so it reaches History first.
  const mkdtemp = fs.mkdtempSync;
  const wait = t.mock.method(fs, "mkdtempSync", (...args: Parameters<typeof mkdtemp>) => {
    if (path.basename(args[0]) === ".lock-") {
      wait.mock.restore();
      other.plugins.apply(removal);
    }
    return mkdtemp(...args);
  });
  await assert.rejects(engine.changePlanDecide({ conversation: kept.id, message: 1, decision: "apply", digest }), /nothing changed/);
  assert.equal(readHistory(homes.packdeck).sets.length, 1, "only the other program's set is in History");
  assert.equal((await engine.conversations.get(kept.id))!.messages[1].plan!.decision, undefined, "the set can still be read and decided");
});

// Intent: the same report. What is left is read before the press gives up the write lock, so a set that another program applies
// right after the press stopped never closes this card either.
test("a press that stopped offers its set again although another program's set reaches History right after it", async (t) => {
  const { engine, homes } = workspace(t);
  const other = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false });
  const input = { conversation: null, text: "Stop sending through Grok Build" };
  const shown = await engine.changePlanRequest(input);
  const kept = await engine.changePlanReply({ ...input, sha256: shown.sha256, reply: replyWith("I can switch it off.", SWITCH_GROK_OFF) });
  const { digest } = await engine.changePlanCheck({ conversation: kept.id, message: 1 });
  const rename = fs.renameSync;
  const disk = t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (path.basename(to) === "plugins.json") throw new Error("the disk went away");
    rename(from, to);
    if (path.basename(from) === ".write-lock") {
      disk.mock.restore();
      other.plugins.apply({ operations: [{ op: "switch", id: "route:claude-code", enabled: false }] });
    }
  });
  await assert.rejects(engine.changePlanDecide({ conversation: kept.id, message: 1, decision: "apply", digest }), /the disk went away/);
  assert.equal(readHistory(homes.packdeck).sets.length, 1, "only the other program's set is in History");
  assert.equal((await engine.conversations.get(kept.id))!.messages[1].plan!.decision, undefined, "the set can still be read and decided");
});

// Intent: the same report. What a stopped or undone set took back is gone for the rest of the app too: the organizer reads the
// skills of the agents Packdeck then has, and its request must not list those of an agent that is no longer there.
test("an agent that a stopped press or Undo took back leaves its skills out of the organizer's request", async (t) => {
  const { engine, root } = workspace(t);
  const skills = path.join(root, "orbit", "skills");
  fs.mkdirSync(path.join(skills, "changelog"), { recursive: true });
  fs.writeFileSync(path.join(skills, "changelog", "SKILL.md"), "---\nname: changelog\ndescription: How this team writes its changelog\n---\n");
  const input = { conversation: null, text: "Add Orbit" };
  const shown = await engine.changePlanRequest(input);
  const addOrbit = { operations: [{ op: "add", id: "agent:orbit", manifest: { id: "orbit", name: "Orbit", reload: "open a fresh session", skills: [{ path: skills, switch: "quarantine" }] } }] };
  const kept = await engine.changePlanReply({ ...input, sha256: shown.sha256, reply: replyWith("I can add it.", addOrbit) });
  const { digest } = await engine.changePlanCheck({ conversation: kept.id, message: 1 });
  const listed = async () => (await engine.organizerRequest()).prompt.text.includes("How this team writes its changelog");
  const press = () => engine.changePlanDecide({ conversation: kept.id, message: 1, decision: "apply", digest });
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (path.basename(to) === "plugin-history.json") throw new Error("the disk went away");
    rename(from, to);
  });
  await assert.rejects(press(), /the disk went away/);
  t.mock.restoreAll();
  assert.equal(await listed(), false, "after the stopped press");
  await press();
  assert.equal(await listed(), true, "while Orbit is there");
  await engine.changePlanUndo({ conversation: kept.id, message: 1 });
  assert.equal(await listed(), false, "after Undo");
});

test("a refused change set names its reason and changes nothing, and Discard records the choice", async (t) => {
  const { engine, written } = workspace(t);
  const input = { conversation: null, text: "Switch off the library" };
  const shown = await engine.changePlanRequest(input);
  const before = written();
  const kept = await engine.changePlanReply({ ...input, sha256: shown.sha256, reply: replyWith("Here is a set that switches the library off.", { operations: [{ op: "switch", id: "core:library", enabled: false }] }) });
  assert.deepEqual(kept.messages[1].plan!.checked, { ok: false, steps: [], refusals: [{ n: 1, text: "core:library is locked and is never changed by a set" }], touchesSettings: false });
  const checked = await engine.changePlanCheck({ conversation: kept.id, message: 1 });
  assert.equal(checked.ok, false);
  await assert.rejects(engine.changePlanDecide({ conversation: kept.id, message: 1, decision: "apply", digest: checked.digest }), /the set is refused and nothing changed: operation 1: core:library is locked/);
  assert.deepEqual(written(), before);
  assert.equal((await engine.conversations.get(kept.id))!.messages[1].plan!.decision, undefined);
  const discarded = await engine.changePlanDecide({ conversation: kept.id, message: 1, decision: "discard" });
  assert.equal(discarded.conversation.messages[1].plan!.decision, "discarded");
  assert.deepEqual(written(), before);
});

// The captain's choice on the review of logo links: fetch the AI's logo link once when the reply arrives. The answer keeps
// the fetched image, so the card's checks and Apply never reach the link again; a link that cannot be fetched is a
// letter tile, and a reply to a request that is no longer current reaches no address.
test("a logo link in a reply is fetched once when the reply arrives, and Apply saves that image", async (t) => {
  const { engine, homes, root, network } = workspace(t);
  fs.mkdirSync(path.join(root, ".deepseek", "skills"), { recursive: true });
  const icon = fs.readFileSync(path.join(here, "..", "desktop", "assets", "icon-256.png"));
  network.logo = icon;
  const link = "https://example.org/icon.png";
  const manifest = { id: "deepseek", name: "DeepSeek Harness", reload: "open a fresh session", skills: [{ path: "~/.deepseek/skills", switch: "quarantine" }], logo: link };
  const input = { conversation: null, text: "Add my DeepSeek harness with its logo" };
  const shown = await engine.changePlanRequest(input);
  const reply = replyWith("I can register DeepSeek Harness.", { title: "Add DeepSeek", operations: [{ op: "add", id: "agent:deepseek", manifest }] });
  await assert.rejects(engine.changePlanReply({ conversation: null, text: "Another message", sha256: shown.sha256, reply }), /changed since the request was shown/);
  assert.equal(network.reads, 0, "a stale reply reaches no address");

  const kept = await engine.changePlanReply({ ...input, sha256: shown.sha256, reply });
  assert.equal(network.reads, 1);
  assert.equal(kept.messages[1].reply, reply, "the raw reply keeps the link");
  assert.deepEqual(kept.messages[1].plan!.checked.steps, ["Add DeepSeek Harness · 0 skills"]);
  const first = await engine.changePlanCheck({ conversation: kept.id, message: 1 });
  const checked = await engine.changePlanCheck({ conversation: kept.id, message: 1 });
  assert.equal(checked.digest, first.digest);
  assert.equal(network.reads, 1, "the card's checks use the kept image");
  await engine.changePlanDecide({ conversation: kept.id, message: 1, decision: "apply", digest: checked.digest });
  assert.equal(network.reads, 1, "Apply uses the kept image");
  assert.deepEqual(fs.readFileSync(path.join(homes.packdeck, "agents", "deepseek", "logo")), icon);
  assert.equal(engine.harnesses().find((spec) => spec.id === "deepseek")?.label, "DeepSeek Harness");

  network.logo = null;
  const again = { conversation: kept.id, text: "Use the logo from its new website" };
  const second = await engine.changePlanRequest(again);
  const relogo = await engine.changePlanReply({ ...again, sha256: second.sha256, reply: replyWith("I can set its logo.", { title: "DeepSeek logo", operations: [{ op: "set", id: "agent:deepseek", key: "logo", value: "https://example.org/new.png" }] }) });
  assert.equal(network.reads, 2);
  assert.deepEqual(relogo.messages[3].plan!.checked.steps, ["Change DeepSeek Harness logo to a letter tile"]);
  const rechecked = await engine.changePlanCheck({ conversation: kept.id, message: 3 });
  await engine.changePlanDecide({ conversation: kept.id, message: 3, decision: "apply", digest: rechecked.digest });
  assert.equal(network.reads, 2);
  assert.equal(fs.existsSync(path.join(homes.packdeck, "agents", "deepseek", "logo")), false);
  assert.equal(engine.harnesses().find((spec) => spec.id === "deepseek")?.logo, undefined);
});

// Intent: Cancel or quitting stops a running Send at once (packdeck.stop-ai and the desktop README), and that holds
// while Packdeck fetches a logo link in the reply, after the AI has answered.
test("a Send cancelled while it fetches a reply's logo link stops at once and keeps nothing", async (t) => {
  const { engine, replyFile, written, network } = workspace(t);
  const manifest = { id: "deepseek", name: "DeepSeek Harness", reload: "open a fresh session", skills: [{ path: "~/.deepseek/skills", switch: "quarantine" }], logo: "https://example.org/icon.png" };
  fs.writeFileSync(replyFile, replyWith("I can register DeepSeek Harness.", { title: "Add DeepSeek", operations: [{ op: "add", id: "agent:deepseek", manifest }] }));
  const input = { conversation: null, text: "Add my DeepSeek harness with its logo" };
  const shown = await engine.changePlanRequest(input);
  const before = written();
  const fetching = new Promise<void>((resolve) => { network.held = resolve; });
  const controller = new AbortController();
  const sent = engine.changePlanSend({ ...input, agent: "claude", sha256: shown.sha256, signal: controller.signal });
  await Promise.race([fetching, sent]);
  controller.abort();
  await assert.rejects(sent, /^PackdeckError: Send cancelled$/);
  assert.equal(network.stoppedBy, "AbortError", "the cancel stops the logo fetch, not the fetch's own time limit");
  assert.equal(network.reads, 1);
  assert.deepEqual(await engine.conversations.list(), [], "a cancelled Send keeps no answer");
  assert.deepEqual(written(), before);
});

test("a reply that is not text plus at most one change set is refused and keeps nothing", async (t) => {
  const { engine, written } = workspace(t);
  const input = { conversation: null, text: "Switch off Grok Build" };
  const shown = await engine.changePlanRequest(input);
  const before = written();
  const set = JSON.stringify(SWITCH_GROK_OFF);
  for (const [reply, reason] of [
    [`{"answer": "Two sets.", "changeSet": ${set}, "changeSet": ${set}}`, /names the same key twice/],
    [`{"answer": "Two sets.", "changeSet": [${set}, ${set}]}`, /not a change set: it must be an object/],
    [`{"answer": "Done.", "changeSets": [${set}]}`, /only "answer" and an optional "changeSet"/],
    ["```json\n" + replyWith("Fenced.", SWITCH_GROK_OFF) + "\n```", /not a single JSON object/],
  ] as const) {
    await assert.rejects(engine.changePlanReply({ ...input, sha256: shown.sha256, reply }), reason);
  }
  assert.deepEqual(await engine.conversations.list(), []);
  assert.deepEqual(written(), before);
});

test("Ask Packdeck sends one call through Claude Code with tools off and keeps the reply only for the request it showed", async (t) => {
  const { root, engine, replyFile, written } = workspace(t);
  const panel = createPanelRequests(engine);
  const input = { conversation: null, text: "Stop sending through Grok Build" };
  const shown = await panel["packdeck.plan.request"](input);
  assert.deepEqual(shown.sendable, ["codex", "grok", "claude"]);
  const before = written();
  fs.writeFileSync(replyFile, replyWith("Switching off the Grok Build route stops Send through it.", SWITCH_GROK_OFF));
  const sent = await panel["packdeck.plan.send"]({ ...input, agent: "claude", request: shown.sha256 }) as { conversation: { id: string; messages: Array<{ route?: string; plan?: unknown }> }; route: string };
  assert.equal(sent.route, "claude-code");
  const run = JSON.parse(fs.readFileSync(path.join(root, "claude-run.json"), "utf8"));
  assert.equal(run.stdin, shown.prompt.text);
  assert.equal(run.args[run.args.indexOf("--tools") + 1], "");
  assert.equal(run.args[run.args.indexOf("--system-prompt") + 1], getPrompt("send").text);
  assert.equal(sent.conversation.messages[1].route, "claude-code");
  assert.ok(sent.conversation.messages[1].plan);
  assert.deepEqual(written(), before, "a Send changes nothing until Apply");
  assert.equal(startsProgram("packdeck.plan.send", { agent: "claude" }), true);
  assert.equal(startsProgram("packdeck.plan.send", { agent: "codex" }), false);

  // A request shown before the conversation moved on is stale, and nothing is dispatched for it.
  const launches = fs.readFileSync(path.join(root, "claude-run.json.launches"), "utf8");
  assert.deepEqual(await panel["packdeck.plan.send"]({ ...input, conversation: sent.conversation.id, agent: "claude", request: shown.sha256 }), {
    status: "stale-preview", message: "the conversation or the plugin list changed since the request was shown; read the new request and send it",
  });
  assert.equal(fs.readFileSync(path.join(root, "claude-run.json.launches"), "utf8"), launches);
  await assert.rejects(panel["packdeck.plan.send"]({ ...input, agent: "antigravity", request: shown.sha256 }), /Antigravity/);
});

test("Ask and Ask Packdeck keep their own conversations apart in the private store", async (t) => {
  const { engine } = workspace(t);
  const input = { conversation: null, text: "Stop sending through Grok Build" };
  const shown = await engine.changePlanRequest(input);
  const plan = await engine.changePlanReply({ ...input, sha256: shown.sha256, reply: replyWith("No change is needed.") });
  assert.equal(plan.messages[1].plan, undefined);
  assert.deepEqual((await engine.conversations.list()).map((item) => item.kind), ["plan"]);
  await assert.rejects(engine.converseRequest({ conversation: plan.id, text: "And now?", library: false }), /belongs to Ask Packdeck/);
  const asked = await engine.converseRequest({ conversation: null, text: "What is a pack?", library: false });
  const conversation = await engine.converseReply({ conversation: null, text: "What is a pack?", library: false, sha256: asked.sha256, reply: { answer: "A folder of skills." } });
  await assert.rejects(engine.changePlanRequest({ conversation: conversation.id, text: "Switch it off" }), /belongs to Ask in AI Studio/);
  // The next request carries the earlier answer, and what became of a set.
  const next = await engine.changePlanRequest({ conversation: plan.id, text: "Then switch it off" });
  assert.match(next.prompt.text, /Person: Stop sending through Grok Build\nAssistant: No change is needed\.\nNewest message: Then switch it off/);
  assert.equal(next.history, 2);
});

test("the Talk panel setting docks Ask Packdeck by default and keeps AI Studio once chosen", (t) => {
  const { engine, homes } = workspace(t);
  assert.equal(engine.status().askPanel, "dock");
  assert.deepEqual(engine.setAskPanel("studio"), { askPanel: "studio" });
  assert.equal(loadSettings(homes.packdeck).askPanel, "studio");
  assert.equal(JSON.parse(fs.readFileSync(path.join(homes.packdeck, "settings.json"), "utf8")).askPanel, "studio");
  assert.throws(() => engine.setAskPanel("side" as "dock"), /dock or studio/);
  engine.setAskPanel("dock");
  assert.equal(engine.status().askPanel, "dock");
  assert.equal(JSON.parse(fs.readFileSync(path.join(homes.packdeck, "settings.json"), "utf8")).askPanel, undefined);
});

// Formal verification, bounded check. Rule: Packdeck takes a reply only when it is one JSON object holding a text
// answer and at most one valid change set within 64 KB; every other reply is refused and keeps nothing.
// Every combination below runs through the engine's paste path; the verdict is worked out from the case's parts alone.
test("bounded: a reply is kept only as one JSON object with a text answer and at most one valid change set within the size limit", async (t) => {
  const { engine, written } = workspace(t);
  const input = { conversation: null, text: "Stop sending through Grok Build" };
  const shown = await engine.changePlanRequest(input);
  const before = written();
  const limit = CONVERSATION_LIMITS.replyBytes;
  const most = CONVERSATION_LIMITS.answerChars;
  const answers: Array<[string, unknown, boolean]> = [
    ["text", "Switching off the Grok Build route stops Send through it.", true],
    ["longest text", "a".repeat(most), true],
    ["text over the limit", "a".repeat(most + 1), false],
    ["empty text", "", false],
    ["only spaces", "   ", false],
    ["a number", 3, false],
    ["missing", undefined, false],
  ];
  const LIBRARY_OFF = { title: "Switch the library off", operations: [{ op: "switch", id: "core:library", enabled: false }] };
  const sets: Array<[string, unknown, "none" | "set" | "refused"]> = [
    ["absent", undefined, "none"],
    ["null", null, "none"],
    ["a valid set", SWITCH_GROK_OFF, "set"],
    ["a valid set the check refuses", LIBRARY_OFF, "set"],
    ["an unknown operation", { title: "Rename", operations: [{ op: "rename", id: "route:grok" }] }, "refused"],
    ["two sets in a list", [SWITCH_GROK_OFF, LIBRARY_OFF], "refused"],
    ["a set with an unknown key", { ...SWITCH_GROK_OFF, why: "asked" }, "refused"],
  ];
  const extras = ["none", "an extra key", "a repeated key"] as const;
  const wraps: Array<[string, (json: string) => string, boolean]> = [
    ["bare", (json) => json, true],
    ["byte order mark", (json) => `﻿${json}`, true],
    ["Markdown fence", (json) => "```json\n" + json + "\n```", false],
    ["prose first", (json) => `Here is the change:\n${json}`, false],
  ];
  const sizes: Array<[string, number | null, boolean]> = [["as written", null, true], ["padded to the limit", limit, true], ["one byte over", limit + 1, false]];
  let cases = 0;
  let kept = 0;
  for (const [answerName, answer, answerOk] of answers) for (const [setName, set, setKind] of sets) for (const extra of extras) for (const [wrapName, wrap, wrapOk] of wraps) for (const [sizeName, size, sizeOk] of sizes) {
    const members: string[] = [];
    if (answer !== undefined) members.push(`"answer": ${JSON.stringify(answer)}`);
    if (set !== undefined) members.push(`"changeSet": ${JSON.stringify(set)}`);
    if (extra === "an extra key") members.push(`"changeSets": []`);
    const repeats = extra === "a repeated key" && members.length > 0;
    if (repeats) members.push(members[0]);
    let reply = wrap(`{${members.join(", ")}}`);
    if (size !== null) reply += " ".repeat(size - Buffer.byteLength(reply, "utf8"));
    const takes = answerOk && setKind !== "refused" && extra !== "an extra key" && !repeats && wrapOk && sizeOk;
    const name = `answer ${answerName}, change set ${setName}, extra ${extra}, ${wrapName}, ${sizeName}`;
    cases += 1;
    if (!takes) {
      await assert.rejects(engine.changePlanReply({ ...input, sha256: shown.sha256, reply }), /^PackdeckError: invalid reply: /, name);
      continue;
    }
    kept += 1;
    const conversation = await engine.changePlanReply({ ...input, sha256: shown.sha256, reply });
    const message = conversation.messages[1];
    assert.equal(message.text, (answer as string).trim(), name);
    assert.equal(message.reply, reply, name);
    assert.deepEqual(message.plan?.set, setKind === "set" ? set : undefined, name);
    assert.equal(message.plan?.checked.ok, setKind === "set" ? set === SWITCH_GROK_OFF : undefined, name);
  }
  assert.equal(cases, 7 * 7 * 3 * 4 * 3);
  assert.equal(kept, 2 * 4 * 2 * 2);
  // Each kept reply starts one conversation, so any refused reply that kept something would show here.
  assert.equal((await engine.conversations.list()).length, kept);
  assert.deepEqual(written(), before, "no reply changes the plugin list or its History");
});

// Formal verification, bounded check. Rule: the plugin list and its History change only when the person presses Apply
// on a change set whose check passed and matches the card's digest, or Undo on an applied one; a reply, a refused set,
// Discard, a second press or a mismatched digest changes nothing. Every sequence of up to three presses and replies
// runs on a fresh library; the expected state comes from a small record of the presses, not from Packdeck's code.
test("bounded: only Apply on a passed, shown check or Undo on an applied set changes the plugin list and its History", async (t) => {
  type Event = "reply" | "refused reply" | "apply" | "apply another check" | "discard" | "undo";
  const events: Event[] = ["reply", "refused reply", "apply", "apply another check", "discard", "undo"];
  const LIBRARY_OFF = { title: "Switch the library off", operations: [{ op: "switch", id: "core:library", enabled: false }] };
  const sequences: Event[][] = [];
  const grow = (prefix: Event[]) => { if (prefix.length) sequences.push(prefix); if (prefix.length < 3) for (const event of events) grow([...prefix, event]); };
  grow([]);
  assert.equal(sequences.length, 6 + 36 + 216);
  for (const sequence of sequences) {
    const { engine, homes, written } = workspace(t);
    const name = sequence.join(", ");
    // The record: each answer's set, what the person chose, and the History the presses made.
    const answers: Array<{ refused: boolean; decision?: "applied" | "discarded" | "undone"; history?: string }> = [];
    const history: Array<{ id: string; grokOffBefore: boolean }> = [];
    let grokOff = false;
    let conversation: string | null = null;
    for (const [step, event] of sequence.entries()) {
      const at = `${name} (press ${step + 1})`;
      const before = written();
      const newest = answers.length - 1;
      const message = 2 * newest + 1;
      if (event === "reply" || event === "refused reply") {
        const input = { conversation, text: event === "reply" ? "Stop sending through Grok Build" : "Switch the library off" };
        const shown = await engine.changePlanRequest(input);
        const kept = await engine.changePlanReply({ ...input, sha256: shown.sha256, reply: replyWith("Here is the set.", event === "reply" ? SWITCH_GROK_OFF : LIBRARY_OFF) });
        conversation = kept.id;
        answers.push({ refused: event === "refused reply" });
        assert.deepEqual(written(), before, at);
        continue;
      }
      const target = newest >= 0 ? answers[newest] : undefined;
      const id = conversation ?? "00000000-0000-4000-8000-000000000000";
      if (event === "undo") {
        if (target?.decision !== "applied") {
          await assert.rejects(engine.changePlanUndo({ conversation: id, message }), at);
          assert.deepEqual(written(), before, at);
          continue;
        }
        await engine.changePlanUndo({ conversation: id, message });
        const undone = history.pop()!;
        assert.equal(undone.id, target.history, at);
        grokOff = undone.grokOffBefore;
        target.decision = "undone";
      } else if (event === "discard") {
        if (!target || target.decision) await assert.rejects(engine.changePlanDecide({ conversation: id, message, decision: "discard" }), at);
        else {
          await engine.changePlanDecide({ conversation: id, message, decision: "discard" });
          target.decision = "discarded";
        }
        assert.deepEqual(written(), before, at);
      } else {
        const digest = event === "apply" && target ? (await engine.changePlanCheck({ conversation: id, message })).digest : "0".repeat(64);
        if (event === "apply another check" || !target || target.decision || target.refused) {
          await assert.rejects(engine.changePlanDecide({ conversation: id, message, decision: "apply", digest }), at);
          assert.deepEqual(written(), before, at);
          continue;
        }
        const applied = await engine.changePlanDecide({ conversation: id, message, decision: "apply", digest });
        history.push({ id: applied.applied!.id, grokOffBefore: grokOff });
        grokOff = true;
        target.decision = "applied";
        target.history = applied.applied!.id;
      }
      assert.equal(pluginEffects(homes.packdeck).off.has("route:grok"), grokOff, at);
      assert.deepEqual(readHistory(homes.packdeck).sets.map((entry) => entry.id), history.map((entry) => entry.id), at);
    }
    if (conversation) {
      const stored = (await engine.conversations.get(conversation))!.messages.filter((item) => item.role === "ai").map((item) => item.plan?.decision);
      assert.deepEqual(stored, answers.map((answer) => answer.decision), `${name}: each answer keeps what the person chose`);
    }
  }
});
