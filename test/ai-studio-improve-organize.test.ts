// Intent: the AI Studio goal. Improve or Fork copies an existing skill into a new thread, asks an AI to revise the copy
// through a connected route, shows the copy beside the original line by line and saves it as a new local pack without
// writing the original. The Library Organizer sends only bounded skill metadata and fingerprints, audits duplicates
// and drift on this computer, and tags nothing until the person applies the tags they keep.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MessageChannel } from "node:worker_threads";
import { finishOrganizerSend, organizerCompletion } from "../desktop/src/panel/organizer-review.ts";
import { fileURLToPath } from "node:url";
import { openAccounts } from "../src/accounts.ts";
import { sendableAgents } from "../src/ai-runner.ts";
import { CONVERSATION_LIMITS } from "../src/conversation.ts";
import { antigravityAllows, type AgyProgram } from "../src/antigravity.ts";
import { openEngine } from "../src/engine.ts";
import { boundedFingerprint, organizerRequest, parseOrganizerReply } from "../src/organizer.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { lineDiff, splitLines } from "../src/line-diff.ts";
import { REVIEW_REPLY_LIMITS } from "../src/replies.ts";
import { loadTags } from "../src/store.ts";
import { skillsConfigValue } from "../src/toml-edit.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const standIn = path.join(here, "claude-stand-in.ts");
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function workspace(t: import("node:test").TestContext, installedRoot?: "claude" | "codex" | "cursor") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-improve-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const claudeHome = path.join(root, "claude");
  const installed = path.join(root, installedRoot ?? "claude", "skills");
  const homes = { packdeck: path.join(root, "library"), claude: claudeHome, codex: path.join(root, "codex"), gemini: path.join(root, "gemini"), grok: path.join(root, "grok"), skillRoots: installedRoot ? [{ id: installedRoot, path: installed }] : [] };
  const replyFile = path.join(root, "reply.txt");
  const env = { ...process.env, CLAUDE_STAND_IN: "signed-in", CLAUDE_STAND_IN_RECORD: path.join(root, "claude-run.json"), CLAUDE_STAND_IN_REPLY_FILE: replyFile };
  const claude = { command: [process.execPath, "--experimental-strip-types", "--no-warnings", standIn], env };
  const reopen = (agy: () => AgyProgram | null = () => null) => openEngine({ home: homes.packdeck, homes, allowRoots: installedRoot ? [root] : [], registerWithCli: false, accountsHome: path.join(root, "accounts"), claude, agy });
  const engine = reopen();
  // Adds a folder of skills to the library as a pack and answers its pack id.
  const addPack = (folder: string) => {
    const staged = engine.stageFolder(folder);
    engine.validateDraft(staged.id, { selection: staged.choices.map((choice) => choice.code) });
    return (engine.confirmDraft(staged.id) as { id: string }).id;
  };
  return { root, engine, replyFile, addPack, installed, reopen };
}

const skillDir = (engine: ReturnType<typeof openEngine>, pack: string, name: string) =>
  engine.list().packs.find((item) => item.id === pack)!.skills.find((skill) => skill.name === name)!;

test("a line diff lines up the same, removed and added lines on both sides", () => {
  const rows = lineDiff("a\nb\nc\n", "a\nc\nd\n")!;
  assert.deepEqual(rows.map((row) => [row.kind, row.left?.text, row.right?.text]), [
    ["same", "a", "a"], ["removed", "b", undefined], ["same", "c", "c"], ["added", undefined, "d"],
  ]);
  assert.deepEqual(rows[2].left, { n: 3, text: "c" });
  assert.deepEqual(rows[2].right, { n: 2, text: "c" });
  assert.deepEqual(lineDiff("", "")!, []);
});

// Intent: the approved side-by-side comparison shows every change before Save, line endings included.
test("a line diff names a changed line ending or final line break, also beside a text edit", () => {
  const rows = lineDiff("a\r\nb\nc\n", "a\nB\nc")!;
  assert.deepEqual(rows.map((row) => [row.kind, row.left?.text, row.left?.end, row.right?.text, row.right?.end]), [
    ["same", "a", "CRLF", "a", undefined], ["removed", "b", undefined, undefined, undefined], ["added", undefined, undefined, "B", undefined], ["same", "c", undefined, "c", "no line break"],
  ]);
  assert.deepEqual(lineDiff("a\rb\n", "a\nb\n")!.map((row) => [row.left?.text, row.left?.end, row.right?.end]), [["a", "CR", undefined], ["b", undefined, undefined]]);
});

// Intent (AI Studio goal): the comparison before Save shows every character of both sides, with each line ending named.
// Rule, checked for every text of up to 6 of these characters: splitting into lines keeps every character in order,
// and cuts after each complete line ending and nowhere else.
test("splitting a text into lines loses nothing and leaves one ending to a line", () => {
  let texts = [""];
  for (let length = 0; length <= 6; length++) {
    for (const text of texts) {
      const parts = splitLines(text);
      assert.equal(parts.join(""), text, JSON.stringify(text));
      for (const [i, part] of parts.entries()) {
        const last = i === parts.length - 1;
        assert.match(part, last ? /^(?=[\s\S])[^\r\n]*(?:\r\n|\r|\n)?$/ : /^[^\r\n]*(?:\r\n|\r|\n)$/, JSON.stringify(text));
        assert.ok(last || !(part.endsWith("\r") && parts[i + 1].startsWith("\n")), `CRLF cut in two: ${JSON.stringify(text)}`);
      }
    }
    texts = texts.flatMap((text) => ["a", "\r", "\n", "␍"].map((next) => text + next));
  }
});

test("the comparison of a file too long to line up carries both sides whole", (t) => {
  const { engine, addPack, root } = workspace(t);
  const source = path.join(root, "long-source");
  fs.cpSync(path.join(here, "fixtures", "matt"), source, { recursive: true });
  const pack = addPack(source);
  const file = path.join(skillDir(engine, pack, "tdd").directory, "SKILL.md");
  fs.appendFileSync(file, Array.from({ length: 3500 }, (_, i) => `Step ${i + 1}: run the tests.`).join("\n") + "\nThe last line of a long skill.\n");
  const original = skillDir(engine, pack, "tdd");
  const text = fs.readFileSync(path.join(original.directory, "SKILL.md"), "utf8");

  const draft = engine.stageImprove({ pack, skill: "tdd", relativePath: original.relativePath, mode: "improve" }) as { id: string };
  const long = engine.improveDiff(draft.id).files.find((item) => item.path === "SKILL.md")!;
  assert.equal(long.rows, null);
  assert.equal(long.sides!.before, text);
  assert.equal(long.sides!.after, text.replace("name: tdd", "name: tdd-improved"));
});

test("Improve copies a skill under a new name, shows the diff, takes a revise Send and saves a local pack without writing the original", async (t) => {
  const { engine, replyFile, addPack } = workspace(t);
  const pack = addPack(path.join(here, "fixtures", "matt"));
  const original = skillDir(engine, pack, "tdd");
  const originalText = fs.readFileSync(path.join(original.directory, "SKILL.md"), "utf8");

  const draft = engine.stageImprove({ pack, skill: "tdd", relativePath: original.relativePath, mode: "improve" }) as { id: string; preview: { name: string; hash: string } };
  assert.equal(draft.preview.name, "tdd-improved");
  assert.equal(fs.readFileSync(path.join(original.directory, "SKILL.md"), "utf8"), originalText, "the original is only read");

  // Only the renamed front matter line differs from the original so far.
  const first = engine.improveDiff(draft.id);
  assert.deepEqual(first.from, { name: "tdd", pack, mode: "improve" });
  const changed = first.files.filter((file) => file.status !== "same");
  assert.deepEqual(changed.map((file) => [file.path, file.status]), [["SKILL.md", "changed"]]);
  assert.deepEqual(changed[0].rows!.filter((row) => row.kind !== "same").map((row) => [row.kind, row.left?.text ?? row.right?.text]), [["removed", "name: tdd"], ["added", "name: tdd-improved"]]);

  // A revise request goes to Claude Code, bound to its sha256; Antigravity is never offered it.
  const words = "Add a step that runs the tests last.";
  const request = engine.draftRequest(draft.id, words, { revise: true }) as { sha256: string; revision: string; prompt: { text: string } };
  assert.ok(request.prompt.text.includes(words));
  assert.deepEqual(sendableAgents({ prompt: "revise", draft: "build" }).sort(), ["claude", "codex", "grok"]);
  // A copy's files came from a skill someone may have written, so no request of it goes to Antigravity, fixes included.
  assert.ok(sendableAgents({ prompt: "fix-findings", draft: "build" }).includes("antigravity"));
  assert.deepEqual(sendableAgents({ prompt: "fix-findings", draft: "build", copied: true }).sort(), ["claude", "codex", "grok"]);
  assert.equal(antigravityAllows({ prompt: "fix-findings", draft: "build" }), true);
  assert.equal(antigravityAllows({ prompt: "fix-findings", draft: "build", copied: true }), false, "a copy's fix is never Antigravity's");

  const revised = { fix: true, name: "tdd-improved", description: "Test-driven development.", files: [{ path: "tdd-improved/SKILL.md", text: originalText.replace("name: tdd", "name: tdd-improved") + "\nRun the tests last.\n" }] };
  // A revise reply must carry the fix mark, or it would take the whole-build path and could replace the name.
  const { fix: _, ...unmarked } = revised;
  fs.writeFileSync(replyFile, JSON.stringify(unmarked));
  await assert.rejects(engine.send(draft.id, { agent: "claude", sha256: request.sha256, revision: request.revision, text: words, revise: true }), /must be marked "fix": true/);
  assert.equal(engine.inspectDraft(draft.id).preview.hash, first.hash, "the refused reply changed nothing");
  assert.throws(() => engine.validateDraft(draft.id, unmarked, { marked: true }), /must be marked "fix": true/);
  // Intent: a pasted marked reply is accepted only for the request that was shown, checked where it is applied.
  assert.throws(() => engine.validateDraft(draft.id, revised, { marked: true }, { request: sha("another request"), revision: request.revision, text: words }), /the skill changed since the request was shown/);
  assert.equal(engine.inspectDraft(draft.id).preview.hash, first.hash, "the stale paste changed nothing");
  // Intent: the shown request's local revision is checked beside its digest, so an unchanged digest does not accept a reply to an older revision.
  const olderRevision = sha("an older revision of the skill");
  assert.throws(() => engine.validateDraft(draft.id, revised, { marked: true }, { request: request.sha256, revision: olderRevision, text: words }), /the skill changed since the request was shown/);
  fs.writeFileSync(replyFile, JSON.stringify(revised));
  assert.throws(() => engine.validateDraft(draft.id, revised, { marked: true }, { request: request.sha256, text: words }), /the skill changed since the request was shown/);
  await assert.rejects(engine.send(draft.id, { agent: "claude", sha256: request.sha256, text: words, revise: true }), /the skill changed since the request was shown/);
  await assert.rejects(engine.send(draft.id, { agent: "claude", sha256: request.sha256, revision: olderRevision, text: words, revise: true }), /the skill changed since the request was shown/);
  assert.equal(engine.inspectDraft(draft.id).preview.hash, first.hash, "neither stale revision changed the draft");
  await assert.rejects(engine.send(draft.id, { agent: "claude", sha256: sha("another request"), text: words, revise: true }), /the request differs from the one shown/);
  const sent = await engine.send(draft.id, { agent: "claude", sha256: request.sha256, revision: request.revision, text: words, revise: true }) as { draft: { rounds: number }; send: { route: string } };
  assert.equal(sent.send.route, "claude-code");
  assert.equal(sent.draft.rounds, 2);
  const second = engine.improveDiff(draft.id);
  assert.ok(second.files.find((file) => file.path === "SKILL.md")!.rows!.some((row) => row.kind === "added" && row.right!.text === "Run the tests last."));

  assert.notEqual(second.hash, first.hash);
  assert.throws(() => engine.improveDiff(draft.id, first.hash), /changed after it was shown/);
  assert.equal(engine.improveDiff(draft.id, second.hash).hash, second.hash);

  const saved = engine.confirmDraft(draft.id, { person: true, via: "app" }) as { id: string; builtWithAi: { improvedFrom: unknown; aiSends?: Array<{ route: string; requestSha256: string }>; localCopy?: boolean } };
  assert.equal(saved.id, "built:tdd-improved");
  assert.deepEqual(saved.builtWithAi.aiSends?.map((item) => [item.route, item.requestSha256]), [["claude-code", request.sha256]], "the saved copy records which AI wrote its files");
  assert.equal(saved.builtWithAi.localCopy, undefined);
  assert.deepEqual(saved.builtWithAi.improvedFrom, { name: "tdd", pack, mode: "improve" });
  assert.equal(fs.readFileSync(path.join(original.directory, "SKILL.md"), "utf8"), originalText, "saving the copy leaves the original as it was");
  assert.throws(() => engine.stageImprove({ pack, skill: "tdd", relativePath: original.relativePath, mode: "improve" }), /already has a pack built with AI named tdd-improved/);
  const fork = engine.stageImprove({ pack, skill: "tdd", relativePath: original.relativePath, mode: "fork", name: "tdd-mine" }) as { preview: { name: string } };
  assert.equal(fork.preview.name, "tdd-mine");
  const local = engine.confirmDraft((fork as { id: string }).id, { person: true, via: "app" }) as { builtWithAi: { localCopy?: boolean; aiSends?: unknown } };
  assert.equal(local.builtWithAi.localCopy, true, "a copy saved with no AI reply says no AI wrote it");
  assert.equal(local.builtWithAi.aiSends, undefined);
  assert.throws(() => engine.stageImprove({ pack, skill: "tdd", mode: "fork", name: "Not Valid" }), /lowercase letters, digits and single hyphens/);
});

// A connected Revise is bound to the reviewed local copy even when redaction leaves its prompt digest unchanged.
test("a late Revise reply cannot overwrite a newer local revision with the same prompt", async (t) => {
  const { engine, replyFile, addPack } = workspace(t);
  const pack = addPack(path.join(here, "fixtures", "matt"));
  const draft = engine.stageImprove({ pack, skill: "tdd", mode: "improve" });
  const file = engine.readDraft(draft.id).files.find((name) => name.endsWith("/SKILL.md"))!;
  const original = engine.readDraft(draft.id, file).text!;
  const description = "Test-driven development.";
  const words = "Put the final checklist after the examples.";
  const record = (text: string) => ({ fix: true, name: "tdd-improved", description, files: [{ path: file, text }] });
  const firstText = `${original}\nCheck results in /var/tmp/test-results-first.md.\n`;
  const latestText = `${original}\nCheck results in /var/tmp/test-results-latest.md.\n`;
  engine.validateDraft(draft.id, record(firstText), { marked: true });
  const before = engine.draftRequest(draft.id, words, { revise: true }) as { sha256: string; revision: string };
  fs.writeFileSync(replyFile, JSON.stringify(record(`${original}\nRun the final checklist here.\n`)));
  let latest: typeof before | undefined;
  let draftAtReply: ReturnType<typeof engine.inspectDraft> | undefined;
  await assert.rejects(() => engine.send(draft.id, {
    agent: "claude", sha256: before.sha256, revision: before.revision, text: words, revise: true,
    onReply: () => {
      engine.validateDraft(draft.id, record(latestText), { marked: true });
      latest = engine.draftRequest(draft.id, words, { revise: true }) as typeof before;
      draftAtReply = engine.inspectDraft(draft.id);
    },
  }), /the skill changed since the request was shown/);
  assert.equal(latest?.sha256, before.sha256);
  assert.notEqual(latest?.revision, before.revision);
  assert.deepEqual(engine.inspectDraft(draft.id), draftAtReply);
  assert.equal(engine.readDraft(draft.id, file).text, latestText);
});

test("the Library Organizer sends names, bounded descriptions and fingerprints, never skill files, and audits duplicates and drift offline", async (t) => {
  const { root, engine, replyFile, addPack, reopen } = workspace(t);
  const first = addPack(path.join(here, "fixtures", "matt"));
  // The same pack again: grill-with-docs is identical, tdd keeps its name with other files and a long description.
  const copy = path.join(root, "matt-copy");
  fs.cpSync(path.join(here, "fixtures", "matt"), copy, { recursive: true });
  const tddCopy = path.join(copy, "skills", "tdd", "SKILL.md");
  fs.writeFileSync(tddCopy, `---\nname: tdd\ndescription: ${"Drives code by tests. ".repeat(30)}\n---\n\nSECRET-BODY-LINE only in the copy.\n`);
  const second = addPack(copy);
  assert.notEqual(first, second);

  const request = await engine.organizerRequest();
  assert.equal(request.prompt.id, "organize");
  assert.equal(request.sha256, sha(request.prompt.text));
  assert.equal(request.skills, 4);
  assert.equal(request.prompt.text.includes("SECRET-BODY-LINE"), false, "no skill file text leaves");
  assert.equal(request.prompt.text.includes("Read the docs, then ask what is still unclear."), false);
  assert.equal(request.prompt.text.includes(root), false, "no local path leaves");
  const lines = request.prompt.text.split("\n").filter((line) => line.startsWith("{\"id\"")).map((line) => JSON.parse(line) as { id: string; name: string; description: string; fingerprint: string });
  assert.equal(lines.length, 4);
  assert.ok(lines.every((line) => /^[0-9a-f]{16}$/.test(line.fingerprint) && [...line.description].length <= 160));
  assert.equal(lines.find((line) => request.ids[line.id] === `${second}:tdd`)!.description.length, 160);
  assert.equal(request.prompt.text.includes(`${first}:`), false, "pack-relative keys stay on this computer; the request names skills by id");
  const idOf = (key: string) => Object.keys(request.ids).find((id) => request.ids[id] === key)!;

  const keyOf = (pack: string, rel: string) => `${pack}:${rel}`;
  assert.deepEqual(request.audit.duplicates.map((group) => group.keys), [[keyOf(second, "grill-with-docs"), keyOf(first, "grill-with-docs")]]);
  assert.deepEqual(request.audit.drift.map((group) => group.keys), [[keyOf(second, "tdd"), keyOf(first, "tdd")]]);

  // A reply may name only skills the request carried, and only lowercase tags.
  const target = keyOf(first, "tdd");
  const check = async (reply: unknown) => engine.organizerCheck(reply, request.sha256, 0, request.snapshot);
  await assert.rejects(() => check({ tags: [{ id: "nope", add: ["testing"] }], duplicates: [], drift: [] }), /names a skill that was not in the request/);
  await assert.rejects(() => check({ tags: [{ id: idOf(target), add: ["Not A Tag"] }], duplicates: [], drift: [] }), /lowercase letters, digits and hyphens/);
  await assert.rejects(() => check({ tags: [], duplicates: [{ ids: [idOf(target)], why: "alone" }], drift: [] }), /needs at least two skills/);
  await assert.rejects(() => check({ tags: [], duplicates: [], drift: [], extra: 1 }), /has a key other than/);
  await assert.rejects(() => check({ tags: [{ id: idOf(target), add: ["a"] }, { id: idOf(target), add: ["b"] }], duplicates: [], drift: [] }), /names a skill twice/);
  await assert.rejects(async () => engine.organizerCheck({ tags: [], duplicates: [], drift: [] }, sha("stale"), 0, request.snapshot), /library changed since the request was shown/);
  // Intent: a reviewed later batch that has vanished is a changed library, not a missing page.
  await assert.rejects(async () => engine.organizerCheck({ tags: [], duplicates: [], drift: [] }, request.sha256, 3, request.snapshot), /library changed since the request was shown/);
  await assert.rejects(async () => engine.organizerApply([{ key: target, add: ["testing"] }], request.sha256, 3, request.snapshot), /library changed since the request was shown/);

  // The Send is bound to the sha256 shown and takes the reply through the same strict reading.
  const answer = { tags: [{ id: idOf(target), add: ["testing", "workflow"] }], duplicates: [], drift: [{ ids: [idOf(target), idOf(keyOf(second, "tdd"))], why: "Two versions of tdd" }] };
  const expected = { tags: [{ key: target, add: ["testing", "workflow"] }], duplicates: [], drift: [{ keys: [target, keyOf(second, "tdd")], why: "Two versions of tdd" }] };
  fs.writeFileSync(replyFile, JSON.stringify(answer));
  await assert.rejects(engine.organizerSend({ agent: "claude", sha256: sha("stale"), snapshot: request.snapshot }), /library changed since the request was shown/);
  const stages: string[] = [];
  const sent = await engine.organizerSend({ agent: "claude", sha256: request.sha256, snapshot: request.snapshot, onStage: (stage) => stages.push(stage) });
  assert.deepEqual(sent.reply, expected);
  assert.equal(sent.send.route, "claude-code");
  assert.deepEqual(stages, ["starting", "waiting", "checking"]);
  const restored = reopen();
  const afterRestart = await restored.organizerRequest();
  assert.equal(afterRestart.sha256, request.sha256);
  assert.deepEqual(afterRestart.reply, expected, "reopening restores the checked reply to the exact reviewed batch");
  assert.deepEqual(restored.organizerRouteUses(), [{ route: "claude-code", at: sent.send.sentAt }]);
  assert.deepEqual(loadTags(path.join(root, "library")), {}, "nothing is tagged until the person applies tags");

  await assert.rejects(async () => engine.organizerApply([{ key: "nope:x", add: ["testing"] }], request.sha256, 0, request.snapshot), /not in the request that was reviewed/);
  await assert.rejects(async () => engine.organizerApply([{ key: target, add: ["testing"] }], sha("stale"), 0, request.snapshot), /library changed since the request was shown/);
  await assert.rejects(async () => engine.organizerApply([{ key: target, add: ["testing"] }, { key: "nope:x", add: ["x"] }], request.sha256, 0, request.snapshot), /not in the request/);
  assert.deepEqual(loadTags(path.join(root, "library")), {}, "a refused pick leaves every tag as it was");
  await engine.organizerApply([{ key: target, add: ["testing"] }], request.sha256, 0, request.snapshot);
  assert.deepEqual(loadTags(path.join(root, "library")), { [target]: ["testing"] });
  assert.deepEqual(sendableAgents({ prompt: "organize", draft: "organize" }).sort(), ["claude", "codex", "grok"]);
});

test("Organizer restores the reviewed batch without reading other retained replies and refuses an oversized current reply", async (t) => {
  const { root, installed, engine, reopen } = workspace(t, "claude");
  const skill = path.join(installed, "tdd");
  fs.cpSync(path.join(here, "fixtures", "matt", "skills", "tdd"), skill, { recursive: true });
  const first = await engine.organizerRequest();
  const reply = (shown: typeof first, tag: string) => ({ tags: [{ id: Object.keys(shown.ids)[0], add: [tag] }], duplicates: [], drift: [] });
  await engine.organizerCheck(reply(first, "testing"), first.sha256, first.page, first.snapshot);
  const directory = path.join(root, "library", "organizer-replies");
  const [old] = fs.readdirSync(directory);
  assert.ok(old);
  const previous = path.join(directory, old);
  fs.truncateSync(previous, REVIEW_REPLY_LIMITS.replyBytes + 1);
  fs.appendFileSync(path.join(skill, "SKILL.md"), "\nRecord the failing test before changing code.\n");
  const second = await engine.organizerRequest();
  assert.notEqual(second.snapshot, first.snapshot);
  assert.equal(second.reply, null);
  const checked = await engine.organizerCheck(reply(second, "regression"), second.sha256, second.page, second.snapshot);
  assert.deepEqual((await reopen().organizerRequest()).reply, checked);
  assert.equal(fs.statSync(previous).size, REVIEW_REPLY_LIMITS.replyBytes + 1);
  const current = path.join(directory, fs.readdirSync(directory).find((file) => file !== old)!);
  fs.truncateSync(current, REVIEW_REPLY_LIMITS.replyBytes + 1);
  const reopened = reopen();
  const opened = t.mock.method(fs, "openSync");
  const refused = await reopened.organizerRequest();
  assert.equal(opened.mock.calls.some(({ arguments: [file] }) => file === current), false, "the oversized saved reply is never opened");
  assert.equal(refused.reply, null);
  assert.match(refused.replyWarning ?? "", /could not verify the saved reply/);
  assert.deepEqual(refused.audit, second.audit);
  assert.equal(refused.sha256, second.sha256);
  assert.deepEqual(await reopened.organizerCheck(reply(refused, "release"), refused.sha256, refused.page, refused.snapshot), {
    tags: [{ key: second.keys[0], add: ["release"] }], duplicates: [], drift: [],
  });
  assert.equal((await reopened.organizerRequest()).replyWarning, undefined);
});

// These requests may contain material the Antigravity agent is not allowed to receive, regardless of what the menu offers.
test("Ask, Organizer and a copied skill's Fix refuse Antigravity before starting its stand-in", async (t) => {
  const { root, reopen, addPack } = workspace(t);
  const log = path.join(root, "agy-launches.jsonl");
  const scenario = path.join(root, "agy-scenario.json");
  fs.writeFileSync(scenario, JSON.stringify({ log }));
  const engine = reopen(() => ({ command: process.execPath, args: [path.join(here, "agy-stand-in.mjs"), scenario] }));
  const pack = addPack(path.join(here, "fixtures", "matt"));
  const ask = { conversation: null, text: "Where do I add testing tags?", library: false };
  const question = await engine.converseRequest(ask);
  const original = skillDir(engine, pack, "tdd");
  fs.appendFileSync(path.join(original.directory, "SKILL.md"), `\nRead the test results${String.fromCodePoint(0x200b)} before changing code.\n`);
  const organize = await engine.organizerRequest();
  const draft = engine.stageImprove({ pack, skill: "tdd", mode: "improve" });
  const fix = engine.draftRequest(draft.id, undefined, { fix: true }) as { sha256: string; prompt: { text: string } };
  assert.match(fix.prompt.text, /"rule": "hidden-character"/);
  const refusal = /Antigravity takes only build, fix and mix requests of AI-built drafts/;
  await assert.rejects(() => engine.converseSend({ ...ask, agent: "antigravity", sha256: question.sha256 }), refusal);
  await assert.rejects(() => engine.organizerSend({ agent: "antigravity", sha256: organize.sha256, snapshot: organize.snapshot }), refusal);
  await assert.rejects(() => engine.send(draft.id, { agent: "antigravity", sha256: fix.sha256, fix: true }), refusal);
  assert.equal(fs.existsSync(log), false);
});

// The approved Organizer review is one selected batch; reading or changing unrelated audit scope must not retarget it.
test("Organizer rechecks only reviewed targets and refuses a stale Send, Check and Apply without effects", async (t) => {
  const { engine, installed, root, replyFile, reopen } = workspace(t, "claude");
  const fixture = path.join(here, "fixtures", "matt", "skills", "tdd");
  const selected = path.join(installed, "test-driven");
  const auditOnly = path.join(installed, "archived-tests");
  fs.cpSync(fixture, selected, { recursive: true });
  fs.cpSync(fixture, auditOnly, { recursive: true });
  fs.mkdirSync(path.join(auditOnly, ...Array.from({ length: 10 }, (_, index) => `archive-${index}`)), { recursive: true });
  const shown = await engine.organizerRequest();
  const key = "installed:claude:test-driven";
  assert.deepEqual(shown.keys, [key]);
  const request = { agent: "claude", sha256: shown.sha256, snapshot: shown.snapshot };
  const answer = { tags: [{ id: Object.keys(shown.ids)[0], add: ["testing"] }], duplicates: [], drift: [] };
  const reviewed = { tags: [{ key, add: ["testing"] }], duplicates: [], drift: [] };
  const opened = t.mock.method(fs, "opendirSync");
  fs.writeFileSync(replyFile, JSON.stringify(answer));
  const checked = await engine.organizerCheck(answer, shown.sha256, 0, shown.snapshot);
  assert.deepEqual(checked, reviewed);
  const sent = await engine.organizerSend(request);
  assert.deepEqual(sent.reply, reviewed);
  assert.equal(opened.mock.calls.some((call) => call.arguments[0] === auditOnly), false, "neither Check nor Send opens the unselected audit folder");
  const attempts = path.join(root, "claude-run.json.launches");
  const launched = fs.readFileSync(attempts, "utf8");
  fs.appendFileSync(path.join(auditOnly, "SKILL.md"), "\nReview archive notes before removal.\n");
  const restored = await reopen().organizerRequest();
  assert.equal(restored.sha256, shown.sha256);
  assert.deepEqual(restored.reply, reviewed, "an audit-only refresh retains the checked reply");

  fs.appendFileSync(path.join(selected, "SKILL.md"), "\nRun the regression suite before changing fixtures.\n");
  const stale = /library changed since the request was shown/;
  await assert.rejects(async () => engine.organizerCheck(answer, shown.sha256, 0, shown.snapshot), stale);
  await assert.rejects(() => engine.organizerSend(request), stale);
  await assert.rejects(async () => engine.organizerApply(reviewed.tags, shown.sha256, 0, shown.snapshot), stale);
  const fresh = await engine.organizerRequest();
  assert.equal(fresh.reply, null);
  await assert.rejects(async () => engine.organizerCheck(answer, fresh.sha256, 0, fresh.snapshot), /not in the request/);
  assert.equal(fs.readFileSync(attempts, "utf8"), launched);
  assert.deepEqual(loadTags(path.join(root, "library")), {});

  fs.writeFileSync(replyFile, "not an Organizer reply");
  await assert.rejects(() => engine.organizerSend({ ...request, sha256: fresh.sha256, snapshot: fresh.snapshot,
    onReply: () => fs.appendFileSync(path.join(selected, "SKILL.md"), "\nRecord the failing test first.\n"),
  }), stale);
  const afterReply = await engine.organizerRequest();
  assert.equal(afterReply.reply, null);
  assert.deepEqual(loadTags(path.join(root, "library")), {});
  const writeFile = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (file, ...args) => {
    Reflect.apply(writeFile, fs, [file, ...args]);
    if (typeof file === "string" && path.basename(file).startsWith(".tags.json.")) {
      fs.appendFileSync(path.join(selected, "SKILL.md"), "\nWrite the test result in the release checklist.\n");
    }
  });
  await assert.rejects(async () => engine.organizerApply(reviewed.tags, afterReply.sha256, 0, afterReply.snapshot), stale);
  assert.deepEqual(loadTags(path.join(root, "library")), {}, "a file changed during the prepared tag write is not tagged");
});

// Cancel must keep the reviewed request but neither dispatch nor retain a reply when the selected files are still being checked.
test("Organizer Cancel during selected-batch preflight stops before starting Claude Code", async (t) => {
  const { engine, installed, root } = workspace(t, "claude");
  const selected = path.join(installed, "test-driven");
  fs.cpSync(path.join(here, "fixtures", "matt", "skills", "tdd"), selected, { recursive: true });
  const shown = await engine.organizerRequest();
  const panel = createPanelRequests(engine);
  const send = "cancel-reviewed-batch";
  const open = fs.opendirSync;
  t.mock.method(fs, "opendirSync", (...args: Parameters<typeof open>) => {
    if (args[0] === selected) assert.deepEqual(panel["packdeck.send.cancel"]({ send }), { cancelled: true });
    return Reflect.apply(open, fs, args);
  });
  await assert.rejects(() => panel["packdeck.organize.send"]({ agent: "claude", request: shown.sha256, snapshot: shown.snapshot, send }), /^PackdeckError: Send cancelled/);
  assert.equal(fs.existsSync(path.join(root, "claude-run.json.launches")), false);
  assert.equal(fs.existsSync(path.join(root, "library", "organizer-replies")), false);
  assert.deepEqual(loadTags(path.join(root, "library")), {});
});

test("Organizer completion only reaches its current panel selection and clears no newer Send", async (t) => {
  const { engine, installed } = workspace(t, "claude");
  const folder = path.join(installed, "test-driven");
  fs.cpSync(path.join(here, "fixtures", "matt", "skills", "tdd"), folder, { recursive: true });
  const sent = { ...await engine.organizerRequest(), send: "original" };
  const checked = (shown: Awaited<ReturnType<typeof engine.organizerRequest>>, tag: string) => engine.organizerCheck(
    { tags: [{ id: Object.keys(shown.ids)[0], add: [tag] }], duplicates: [], drift: [] }, shown.sha256, shown.page, shown.snapshot,
  );
  const answer = await checked(sent, "testing");
  fs.appendFileSync(path.join(folder, "SKILL.md"), "\nRecord the failing test before changing code.\n");
  const refreshed = await engine.organizerRequest();
  const earlierReply = await checked(refreshed, "workflow");
  assert.equal(refreshed.page, sent.page);
  const progress = (send: string) => ({ send, label: "Claude Code", model: null, startedAt: 1, cancelling: false, stage: "waiting" as const });
  const otherSends = { ask: progress("ask-question") };
  for (const [pending, selected, expected] of [
    [sent.send, sent, "current"],
    [sent.send, refreshed, "clear-progress"],
    [sent.send, undefined, "clear-progress"],
    ["newer-send", sent, "superseded"],
    ["newer-send", refreshed, "superseded"],
    [undefined, sent, "superseded"],
  ] as const) {
    assert.equal(organizerCompletion(pending, selected, sent), expected);
    for (const [reply, stale, done] of [
      [answer, false, { notice: "The reply was checked." }],
      [null, true, { error: "The library changed since the request was shown." }],
      [null, false, { error: "The reply could not be checked." }],
    ] as const) {
      const selection = selected ? { shown: selected, reply: selected === refreshed ? earlierReply : null, picked: [] } : null;
      const before = {
        organizer: selection,
        organizerSelections: {},
        sending: pending ? { ...otherSends, organizer: progress(pending) } : otherSends,
        notice: "Previous notice.", error: "",
      };
      const after = { ...before, ...finishOrganizerSend(before, sent, done, reply, stale) };
      assert.deepEqual(after.sending, expected === "superseded" ? before.sending : otherSends);
      if (expected !== "current") {
        assert.equal(after.organizer, selection);
        assert.equal(after.organizerSelections, before.organizerSelections);
        assert.equal(after.notice, before.notice);
        assert.equal(after.error, before.error);
      } else if (reply) {
        assert.equal(after.organizer?.shown.sha256, sent.sha256);
        assert.equal(after.organizer?.reply, answer);
        assert.deepEqual(after.organizer?.picked, [{ key: sent.keys[0], tag: "testing" }]);
        assert.equal(after.notice, done.notice);
      } else {
        assert.equal(after.organizer, stale ? null : selection);
        assert.equal(after.error, done.error);
      }
    }
  }
});

test("Organizer refuses publication when a selected file changes after its visit in the yielding final check", async (t) => {
  for (const action of ["check", "send", "apply"] as const) await t.test(action, async (t) => {
    const { engine, installed, root, replyFile } = workspace(t, "claude");
    const folder = path.join(installed, "test-driven");
    fs.cpSync(path.join(here, "fixtures", "matt", "skills", "tdd"), folder, { recursive: true });
    const skill = path.join(folder, "SKILL.md");
    const panel = createPanelRequests(engine);
    const shown = await panel["packdeck.organize.request"]({});
    const bound = { request: shown.sha256, snapshot: shown.snapshot };
    const reply = { tags: [{ id: Object.keys(shown.ids)[0], add: ["testing"] }], duplicates: [], drift: [] };
    fs.writeFileSync(replyFile, JSON.stringify(reply));
    const previous = fs.readFileSync(skill, "utf8");
    let staged = false, edited = false;
    const write = fs.writeFileSync;
    t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
      Reflect.apply(write, fs, args);
      const file = args[0];
      if (typeof file === "string" && file.endsWith(".tmp") && (path.dirname(file).endsWith("organizer-replies") || path.basename(file).startsWith(".tags.json."))) staged = true;
    });
    const stat = fs.lstatSync;
    t.mock.method(fs, "lstatSync", (...args: Parameters<typeof stat>) => {
      const result = Reflect.apply(stat, fs, args);
      // Let the check keep its real observation, then model an editor saving before the walk finishes.
      if (staged && !edited && args[0] === skill) {
        edited = true;
        queueMicrotask(() => fs.appendFileSync(skill, "\nWrite down the failing test before editing code.\n"));
      }
      return result;
    });
    const run = action === "check" ? () => panel["packdeck.organize.check"]({ ...bound, reply }) : action === "send"
      ? () => panel["packdeck.organize.send"]({ ...bound, agent: "claude", send: "stale-publication" })
      : () => panel["packdeck.organize.apply"]({ ...bound, picks: [{ key: shown.keys[0], add: ["testing"] }] });
    await assert.rejects(run, /library changed since the request was shown/);
    assert.ok(staged && edited);
    assert.notEqual(fs.readFileSync(skill, "utf8"), previous);
    assert.deepEqual(loadTags(path.join(root, "library")), {});
    const replies = path.join(root, "library", "organizer-replies");
    assert.deepEqual(fs.existsSync(replies) ? fs.readdirSync(replies) : [], []);
    assert.deepEqual(engine.organizerRouteUses(), []);
  });
});

// The approved request preview binds Send before the model receives the request.
test("Organizer refuses late Send preflight changes without starting the Claude Code request", async (t) => {
  const { engine, installed, root, replyFile } = workspace(t, "claude");
  const folder = path.join(installed, "test-driven");
  fs.cpSync(path.join(here, "fixtures", "matt", "skills", "tdd"), folder, { recursive: true });
  const skill = path.join(folder, "SKILL.md");
  const key = "installed:claude:test-driven";
  engine.setTags(key, ["workflow"]);
  const home = path.join(root, "library");
  const shown = await engine.organizerRequest();
  const reply = { tags: [{ id: Object.keys(shown.ids)[0], add: ["testing"] }], duplicates: [], drift: [] };
  fs.writeFileSync(replyFile, JSON.stringify(reply));
  let preflight = false, reads = 0;
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
    const result = Reflect.apply(read, fs, args);
    // The second tag read in the dispatch hook follows the yielding file walk; the tag data itself does not change.
    if (preflight && args[0] === path.join(home, "tags.json") && ++reads === 2) {
      fs.appendFileSync(skill, "\nWrite a failing test before changing source.\n");
    }
    return result;
  });
  await assert.rejects(() => engine.organizerSend({ agent: "claude", sha256: shown.sha256, snapshot: shown.snapshot,
    onStage: (stage) => { if (stage === "starting") preflight = true; },
  }), /library changed since the request was shown/);
  assert.match(fs.readFileSync(skill, "utf8"), /Write a failing test before changing source\./);
  assert.equal(fs.existsSync(path.join(root, "claude-run.json.launches")), false, "a stale preflight must not start a model request");
  assert.equal(fs.existsSync(path.join(home, "organizer-replies")), false);
  assert.deepEqual(engine.organizerRouteUses(), []);
  assert.deepEqual(loadTags(home), { [key]: ["workflow"] });
});

// The approved Check, Send and Apply steps preserve the previous review or tags when a checked write cannot publish.
test("Organizer keeps published bytes when the pending file changes during final confirmation", async (t) => {
  for (const action of ["check", "send", "apply"] as const) await t.test(action, async (t) => {
    const { engine, installed, root, replyFile } = workspace(t, "claude");
    const folder = path.join(installed, "test-driven");
    fs.cpSync(path.join(here, "fixtures", "matt", "skills", "tdd"), folder, { recursive: true });
    const skill = path.join(folder, "SKILL.md");
    const key = "installed:claude:test-driven";
    const home = path.join(root, "library");
    engine.setTags(key, ["workflow"]);
    const panel = createPanelRequests(engine);
    const shown = await panel["packdeck.organize.request"]({});
    const bound = { request: shown.sha256, snapshot: shown.snapshot };
    const reply = (tag: string) => ({ tags: [{ id: Object.keys(shown.ids)[0], add: [tag] }], duplicates: [], drift: [] });
    await panel["packdeck.organize.check"]({ ...bound, reply: reply("regression") });
    fs.writeFileSync(replyFile, JSON.stringify(reply("testing")));
    const replies = path.join(home, "organizer-replies");
    const [saved] = fs.readdirSync(replies);
    const published = action === "apply" ? path.join(home, "tags.json") : path.join(replies, saved);
    const before = fs.readFileSync(published);
    let pending: string | undefined, edited = false;
    const write = fs.writeFileSync;
    t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
      Reflect.apply(write, fs, args);
      const file = args[0];
      if (typeof file === "string" && path.dirname(file) === path.dirname(published) && path.basename(file).startsWith(`.${path.basename(published)}.`) && file.endsWith(".tmp")) pending = file;
    });
    const stat = fs.lstatSync;
    t.mock.method(fs, "lstatSync", (...args: Parameters<typeof stat>) => {
      const result = Reflect.apply(stat, fs, args);
      // The final scan stats entries directly after checking their parents; the yielding walk verifies each full path.
      if (pending && !edited && args[0] === skill && args[1]?.throwIfNoEntry === false) {
        const contents = action === "apply" ? { [key]: ["workflow", "documentation"] } : reply("documentation");
        write(pending, JSON.stringify(contents));
        edited = true;
      }
      return result;
    });
    const run = action === "check" ? () => panel["packdeck.organize.check"]({ ...bound, reply: reply("testing") }) : action === "send"
      ? () => panel["packdeck.organize.send"]({ ...bound, agent: "claude", send: "changed-pending-reply" })
      : () => panel["packdeck.organize.apply"]({ ...bound, picks: [{ key, add: ["testing"] }] });
    await assert.rejects(run, /pending write or its folder changed before publication/);
    assert.ok(pending && edited);
    assert.deepEqual(fs.readFileSync(published), before);
    assert.equal(fs.existsSync(pending), false);
    assert.deepEqual(loadTags(home), { [key]: ["workflow"] });
    assert.deepEqual(engine.organizerRouteUses(), []);
  });
});

test("Organizer handles a queued Cancel during reply publication without keeping the reply", async (t) => {
  const { engine, installed, root, replyFile } = workspace(t, "claude");
  fs.cpSync(path.join(here, "fixtures", "matt", "skills", "tdd"), path.join(installed, "test-driven"), { recursive: true });
  const shown = await engine.organizerRequest();
  const answer = { tags: [{ id: Object.keys(shown.ids)[0], add: ["testing"] }], duplicates: [], drift: [] };
  fs.writeFileSync(replyFile, JSON.stringify(answer));
  const programStates: boolean[] = [];
  const panel = createPanelRequests(engine, { programs: (running) => programStates.push(running) });
  const send = "cancel-publication";
  const { port1, port2 } = new MessageChannel();
  t.after(() => { port1.close(); port2.close(); });
  let cancelled: unknown;
  port1.once("message", (message) => { cancelled = panel["packdeck.send.cancel"](message); });
  const folder = path.join(root, "library", "organizer-replies");
  const write = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
    Reflect.apply(write, fs, args);
    const file = args[0];
    // Queue the message after staging, not inline with a preflight check or during the provider call.
    if (typeof file === "string" && path.dirname(file) === folder && file.endsWith(".tmp")) port2.postMessage({ send });
  });
  await assert.rejects(() => panel["packdeck.organize.send"]({ agent: "claude", request: shown.sha256, snapshot: shown.snapshot, send }), /^PackdeckError: Send cancelled/);
  assert.deepEqual(cancelled, { cancelled: true });
  assert.deepEqual(programStates, [true, false]);
  assert.equal(fs.existsSync(path.join(root, "claude-run.json.launches")), true);
  assert.deepEqual(fs.readdirSync(folder), []);
  assert.equal((await engine.organizerRequest()).reply, null);
  assert.deepEqual(engine.organizerRouteUses(), []);
  assert.deepEqual(loadTags(path.join(root, "library")), {});
});

// Intent: Organizer and Ask only read within the scope of the local library and managed skill roots.
test("Ask and Organizer inventory never opens a skill through a linked installed folder", async (t) => {
  const { root, engine, installed } = workspace(t, "claude");
  const outside = path.join(root, "other-library");
  fs.mkdirSync(installed, { recursive: true });
  fs.cpSync(path.join(here, "fixtures", "pstack", "skills"), outside, { recursive: true });
  const linked = path.join(installed, "linked-library");
  fs.symlinkSync(outside, linked, "junction");
  const open = t.mock.method(fs, "openSync");
  const request = await engine.organizerRequest();
  const ask = await engine.converseRequest({ conversation: null, text: "Which skills are available?", library: true });
  assert.deepEqual(open.mock.calls.map(({ arguments: [file] }) => file).filter((file) => typeof file === "string" && (file.startsWith(linked + path.sep) || file.startsWith(outside + path.sep))), []);
  assert.equal(request.skills, 0);
  assert.equal(ask.library, 0);
});

// Intent: the whole-library audit includes ordinary skills that Packdeck moved into managed quarantine.
test("Organizer keeps a managed quarantined skill eligible for tagging and the local audit", async (t) => {
  const { engine, installed } = workspace(t, "cursor");
  const fixture = path.join(here, "fixtures", "matt", "skills", "tdd");
  fs.cpSync(fixture, path.join(installed, "tdd"), { recursive: true });
  const before = await engine.organizerRequest();
  assert.deepEqual(before.keys, ["installed:cursor:tdd"]);
  engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "tdd", harness: "cursor", enabled: false });
  assert.equal(fs.existsSync(path.join(installed, "tdd")), false);
  const after = await engine.organizerRequest();
  assert.deepEqual(after.keys, before.keys);
  assert.equal(after.unaudited, 0);
  const fingerprint = before.prompt.text.match(/"fingerprint":"([0-9a-f]{16})"/)?.[1];
  assert.ok(fingerprint);
  assert.ok(after.prompt.text.includes(`"fingerprint":"${fingerprint}"`));
});

test("Ask’s approved library opt-out excludes actual skill names, descriptions and tags", async (t) => {
  const { engine, addPack } = workspace(t);
  const pack = addPack(path.join(here, "fixtures", "matt"));
  const skill = skillDir(engine, pack, "tdd");
  engine.setTags(`${pack}:${skill.relativePath ?? skill.name}`, ["regression-testing"]);
  const input = { conversation: null, text: "How do I tag my skills?" };
  const listed = await engine.converseRequest({ ...input, library: true });
  const tdd = listed.prompt.text.split("\n").find((line) => /^tdd \[regression-testing\]: \S/.test(line));
  assert.ok(tdd);
  const omitted = await engine.converseRequest({ ...input, library: false });
  assert.doesNotMatch(omitted.prompt.text, /\btdd\b|grill-with-docs|regression-testing/);
  assert.equal(omitted.prompt.text.includes(tdd.slice(tdd.indexOf(": ") + 2)), false);
});

// Intent: the approved Ask flow: a private conversation that remembers, every request read first, kept until deleted; Forget only leaves earlier messages out of later requests.
test("Ask keeps each question and answer, shows the conversation so far in the next request, binds a Send to its sha256 and forgets on request", async (t) => {
  const { engine, replyFile } = workspace(t);
  const first = await engine.converseRequest({ conversation: null, text: "How do I tag my skills?", library: false });
  assert.equal(first.sha256, sha(first.prompt.text));
  assert.equal(first.history, 0);
  await assert.rejects(() => engine.converseRequest({ conversation: null, text: "  ", library: false }), /write your question first/);
  await assert.rejects(() => engine.converseRequest({ conversation: null, text: "my key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789", library: false }), /./);

  fs.writeFileSync(replyFile, JSON.stringify({ answer: "Open a skill in the Inspector and add a tag." }));
  await assert.rejects(engine.converseSend({ agent: "claude", conversation: null, text: "How do I tag my skills?", library: false, sha256: sha("stale") }), /conversation changed since the request was shown/);
  const sent = await engine.converseSend({ agent: "claude", conversation: null, text: "How do I tag my skills?", library: false, sha256: first.sha256 });
  assert.deepEqual(sent.conversation.messages.map((message) => [message.role, message.text]), [["you", "How do I tag my skills?"], ["ai", "Open a skill in the Inspector and add a tag."]]);
  assert.equal(sent.conversation.messages[1].route, "claude-code");

  const next = await engine.converseRequest({ conversation: sent.conversation.id, text: "And remove one?", library: false });
  assert.equal(next.history, 2);
  assert.ok(next.prompt.text.includes("Assistant: Open a skill in the Inspector and add a tag."), "the earlier answer is in the request the person reads");
  await assert.rejects(() => engine.converseReply({ conversation: sent.conversation.id, text: "And remove one?", library: false, sha256: first.sha256, reply: { answer: "x" } }), /conversation changed since the request was shown/);
  const pasted = await engine.converseReply({ conversation: sent.conversation.id, text: "And remove one?", library: false, sha256: next.sha256, reply: { answer: "Untick it." } });
  assert.equal(pasted.messages.length, 4);
  await assert.rejects(async () => engine.converseReply({ conversation: null, text: "q", library: false, sha256: (await engine.converseRequest({ conversation: null, text: "q", library: false })).sha256, reply: { answer: "a", extra: 1 } }), /only "answer"/);

  assert.deepEqual((await engine.conversations.list()).map((item) => [item.id, item.messages]), [[sent.conversation.id, 4]]);
  // Forget leaves the history out of the next request and keeps the thread; Delete removes it.
  await engine.conversations.forget(sent.conversation.id);
  assert.equal((await engine.conversations.list()).length, 1);
  const afterForget = await engine.converseRequest({ conversation: sent.conversation.id, text: "Fresh start", library: false });
  assert.equal(afterForget.history, 0);
  assert.equal(afterForget.prompt.text.includes("Untick it."), false);
  await engine.conversations.remove(sent.conversation.id);
  assert.deepEqual((await engine.conversations.list()), []);
  assert.deepEqual(sendableAgents({ prompt: "converse", draft: "converse" }).sort(), ["claude", "codex", "grok"]);
});

// Intent: the approved Ask plan shares skill files only from the selected attachment, in the reviewed request.
test("Ask previews only the attached skill and refuses a reply after its files change", async (t) => {
  const { engine, addPack } = workspace(t);
  const pack = addPack(path.join(here, "fixtures", "matt"));
  const skill = skillDir(engine, pack, "tdd");
  const notes = "# Running the tests\n\nRun the smallest regression test first.\n";
  fs.writeFileSync(path.join(skill.directory, "notes.md"), notes);
  fs.writeFileSync(path.join(skill.directory, ".env"), "APP_MODE=development\n");
  fs.writeFileSync(path.join(skill.directory, "marked.properties"), "\uFEFFdb.password   marked-hunter2\n");
  const child = path.join(skill.directory, "release");
  fs.mkdirSync(child);
  fs.writeFileSync(path.join(child, "SKILL.md"), "---\nname: release\ndescription: Prepare deployment.\n---\nChild deployment checklist.\n");
  fs.writeFileSync(path.join(child, "notes.md"), "Private deployment notes.");
  const question = { conversation: null, text: "How should I follow these test notes?", library: false };
  const unattached = await engine.converseRequest(question);
  assert.doesNotMatch(unattached.prompt.text, /smallest regression test first/);
  const input = { ...question, attachment: `${pack}:${skill.relativePath ?? skill.name}` };
  const attached = await engine.converseRequest(input);
  assert.deepEqual(attached.shared.map((file) => file.path).sort(), ["SKILL.md", "notes.md"]);
  assert.doesNotMatch(attached.prompt.text, /marked-hunter2|deployment/i);
  assert.ok(attached.omitted.some((item) => item.path === "release"));
  assert.match(attached.prompt.text, /smallest regression test first/);
  assert.doesNotMatch(attached.prompt.text, /grill-with-docs|APP_MODE=development/);
  assert.equal(attached.sha256, sha(attached.prompt.text));
  fs.writeFileSync(path.join(skill.directory, "notes.md"), notes.replace("first", "last"));
  await assert.rejects(engine.converseReply({ ...input, sha256: attached.sha256, reply: { answer: "Run the smallest test first." } }), /changed since the request was shown/);
  assert.deepEqual(await engine.conversations.list(), []);
});

test("the Ask Send handler marks an attachment that can no longer be shared as stale without dispatch", async (t) => {
  const { root, engine, addPack } = workspace(t);
  const pack = addPack(path.join(here, "fixtures", "matt"));
  const skill = skillDir(engine, pack, "tdd");
  const panel = createPanelRequests(engine);
  const input = { text: "What does this skill do?", library: false, attachment: `${pack}:${skill.relativePath ?? skill.name}` };
  const shown = await panel["packdeck.ask.request"](input);
  assert.deepEqual(shown.shared.map(({ path }) => path), ["SKILL.md"]);
  fs.writeFileSync(path.join(skill.directory, "SKILL.md"), "Unfinished document\0");
  assert.deepEqual(await panel["packdeck.ask.send"]({ ...input, agent: "claude", request: shown.sha256 }), {
    status: "stale-preview", message: "the attached skill has no shareable SKILL.md",
  });
  assert.equal(fs.existsSync(path.join(root, "claude-run.json.launches")), false);
  assert.deepEqual(await engine.conversations.list(), []);
});

test("Ask prioritises a changed attachment over a malformed connected reply", async (t) => {
  const { root, engine, addPack, replyFile } = workspace(t);
  const pack = addPack(path.join(here, "fixtures", "matt"));
  const skill = skillDir(engine, pack, "tdd");
  const file = path.join(skill.directory, "SKILL.md");
  const panel = createPanelRequests(engine);
  const input = { text: "What does this skill do?", library: false, attachment: `${pack}:${skill.relativePath ?? skill.name}` };
  const shown = await panel["packdeck.ask.request"](input);
  const send = { ...input, agent: "claude", request: shown.sha256 };
  const record = path.join(root, "claude-run.json");
  fs.writeFileSync(replyFile, '{"answer":false}');

  await assert.rejects(panel["packdeck.ask.send"](send), /invalid reply/);
  assert.equal(JSON.parse(fs.readFileSync(record, "utf8")).stdin, shown.prompt.text);
  assert.deepEqual(await engine.conversations.list(), []);

  const originalSend = engine.converseSend;
  t.mock.method(engine, "converseSend", (input: Parameters<typeof engine.converseSend>[0]) => originalSend({
    ...input,
    onStage: (stage) => {
      // The provider has already answered; this edit falls between dispatch and final reply checking.
      if (stage === "checking") fs.appendFileSync(file, "\nRun the relevant end-to-end tests before merging.\n");
      input.onStage?.(stage);
    },
  }));
  assert.deepEqual(await panel["packdeck.ask.send"](send), {
    status: "stale-preview", message: "the conversation changed since the request was shown; read the new request and send it",
  });
  assert.equal(fs.readFileSync(`${record}.launches`, "utf8").trim().split("\n").length, 2);
  assert.equal(JSON.parse(fs.readFileSync(record, "utf8")).stdin, shown.prompt.text);
  assert.deepEqual(await engine.conversations.list(), []);
});

test("Ask only switches off a reviewed skill when the person accepts its suggestion", async (t) => {
  const { root, engine, installed } = workspace(t, "codex");
  const source = path.join(here, "fixtures", "matt", "skills", "tdd");
  fs.cpSync(source, path.join(installed, "primary", "tdd"), { recursive: true });
  fs.cpSync(source, path.join(installed, "secondary", "tdd"), { recursive: true });
  const claude = path.join(root, "claude", "settings.json");
  const gemini = path.join(root, "gemini", "config.json");
  for (const file of [claude, gemini]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{}\n");
  }
  const input = { conversation: null, text: "Should I switch off the test-driven development skill?", library: true };
  const request = await engine.converseRequest(input);
  const id = request.targets.find((target) => target.key === "installed:codex:primary/tdd")?.id;
  assert.ok(id && request.prompt.text.includes(`[can switch off: ${id}]`));
  const stale = request.targets.find((target) => target.key === "installed:codex:secondary/tdd")!;
  const reply = { answer: "You can switch off either copy of tdd.", suggestions: [id, stale.id].map((skill) => ({ action: "switch-off", skill })) };
  const withoutLibrary = await engine.converseRequest({ ...input, library: false });
  await assert.rejects(engine.converseReply({ ...input, library: false, sha256: withoutLibrary.sha256, reply }), /not in the request/);
  const kept = await engine.converseReply({ ...input, sha256: request.sha256, reply });
  const action = { conversation: kept.id, message: 1, suggestion: id, decision: "switch-off" };
  const config = path.join(root, "codex", "config.toml");
  assert.equal(fs.existsSync(config), false);
  await assert.rejects(engine.converseSuggestion({ ...action, decision: undefined }), /choose whether/);
  await assert.rejects(engine.converseSuggestion({ ...action, message: 0 }), /no such suggestion/);
  assert.equal(fs.existsSync(config), false);
  const primary = path.join(installed, "primary", "tdd", "SKILL.md");
  const secondary = path.join(installed, "secondary", "tdd", "SKILL.md");
  fs.renameSync(secondary, path.join(root, "earlier-SKILL.md"));
  fs.copyFileSync(path.join(root, "earlier-SKILL.md"), secondary);
  await assert.rejects(engine.converseReply({ ...input, sha256: request.sha256, reply }), /changed since the request was shown/);
  await assert.rejects(engine.converseSuggestion({ ...action, suggestion: stale.id }), /suggested skill changed/);
  assert.equal(fs.existsSync(config), false);
  const chosen = await engine.converseSuggestion(action);
  assert.equal(chosen.warning, undefined);
  const saved = fs.readFileSync(config, "utf8");
  assert.equal(skillsConfigValue(saved, primary), "false");
  assert.equal(skillsConfigValue(saved, secondary), "absent");
  assert.equal(fs.readFileSync(claude, "utf8"), "{}\n");
  assert.equal(fs.readFileSync(gemini, "utf8"), "{}\n");
  assert.equal((await engine.converseRequest(input)).targets.some((target) => target.id === id), false);
});

test("Ask preserves other Codex entries when the skill paths differ only in case", async (t) => {
  const { root, engine, installed } = workspace(t, "codex");
  const source = path.join(here, "fixtures", "matt", "skills", "tdd");
  const lower = path.join(installed, "personal", "SKILL.md");
  const upper = path.join(installed, "Personal", "SKILL.md");
  fs.cpSync(source, path.dirname(lower), { recursive: true });
  if (fs.existsSync(upper)) return t.skip("requires a case-sensitive skill folder");
  fs.cpSync(source, path.dirname(upper), { recursive: true });
  const block = (file: string) => `[[skills.config]]\npath = ${JSON.stringify(file)}\nenabled = true\n`;
  const config = path.join(root, "codex", "config.toml");
  const input = { conversation: null, text: "Can I switch off my personal copy of tdd?", library: true };
  for (const order of [[upper, lower], [lower, upper]]) {
    const before = order.map(block).join("\n");
    fs.writeFileSync(config, before);
    const request = await engine.converseRequest(input);
    const id = request.targets.find(({ key }) => key === "installed:codex:personal")!.id;
    const kept = await engine.converseReply({ ...input, sha256: request.sha256, reply: { answer: "Yes.", suggestions: [{ action: "switch-off", skill: id }] } });
    await engine.converseSuggestion({ conversation: kept.id, message: 1, suggestion: id, decision: "switch-off" });
    assert.equal(fs.readFileSync(config, "utf8"), before.replace(block(lower), block(lower).replace("enabled = true", "enabled = false")));
    assert.deepEqual((await engine.converseRequest(input)).targets.map(({ key }) => key), ["installed:codex:Personal"]);
  }
});

test("Ask neither offers nor writes an ambiguous Codex setting for one file", async (t) => {
  const { root, engine, installed } = workspace(t, "codex");
  fs.cpSync(path.join(here, "fixtures", "matt", "skills", "tdd"), path.join(installed, "tdd"), { recursive: true });
  const selected = path.join(installed, "tdd", "SKILL.md");
  const config = path.join(root, "codex", "config.toml");
  const entry = (file: string) => `[[skills.config]]\npath = ${JSON.stringify(file)}\nenabled = true\n`;
  fs.writeFileSync(config, entry(selected));
  const input = { conversation: null, text: "Can I switch off tdd?", library: true };
  const request = await engine.converseRequest(input);
  const id = request.targets[0].id;
  const kept = await engine.converseReply({ ...input, sha256: request.sha256, reply: { answer: "Yes.", suggestions: [{ action: "switch-off", skill: id }] } });
  const alternate = `${path.dirname(selected)}${path.sep}.${path.sep}SKILL.md`;
  for (const order of [[selected, alternate], [alternate, selected]]) {
    const ambiguous = order.map(entry).join("\n");
    fs.writeFileSync(config, ambiguous);
    await assert.rejects(engine.converseSuggestion({ conversation: kept.id, message: 1, suggestion: id, decision: "switch-off" }), /setting could not be checked/);
    assert.deepEqual((await engine.converseRequest(input)).targets, []);
    assert.equal(fs.readFileSync(config, "utf8"), ambiguous);
  }
});

test("Ask refuses an inline Codex settings array without breaking the Skills snapshot", async (t) => {
  const { root, engine, installed } = workspace(t, "codex");
  fs.cpSync(path.join(here, "fixtures", "matt", "skills", "tdd"), path.join(installed, "tdd"), { recursive: true });
  const panel = createPanelRequests(engine);
  const input = { conversation: null, text: "Can I switch off tdd?", library: true };
  const request = await engine.converseRequest(input);
  const id = request.targets[0].id;
  const kept = await engine.converseReply({ ...input, sha256: request.sha256, reply: { answer: "Yes.", suggestions: [{ action: "switch-off", skill: id }] } });
  const config = path.join(root, "codex", "config.toml");
  const entries = `[{ path = ${JSON.stringify(path.join(installed, "tdd", "SKILL.md"))}, enabled = true }]`;
  for (const inline of [`[skills]\nconfig = ${entries}\n`, `"skills".'config' = ${entries}\n`, `skills = { config = ${entries} }\n`]) {
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, inline);
    assert.deepEqual((await engine.converseRequest(input)).targets, []);
    await assert.rejects(panel["packdeck.ask.suggestion"]({ conversation: kept.id, message: 1, suggestion: id, decision: "switch-off" }), /setting could not be checked/);
    const snapshot = await panel["packdeck.snapshot"]();
    const state = snapshot.installed.find(({ name }) => name === "tdd")!.states.find(({ harness }) => harness === "codex")!;
    assert.equal(state.canToggle, false);
    assert.match(state.detail!, /Codex.*could not be checked/);
    assert.equal(fs.readFileSync(config, "utf8"), inline);
  }
});

test("a Codex row with ambiguous settings does not prevent copying or switching another skill", async (t) => {
  const { root, engine, installed } = workspace(t, "codex");
  const fixtures = path.join(here, "fixtures", "matt", "skills");
  for (const name of ["tdd", "grill-with-docs"]) fs.cpSync(path.join(fixtures, name), path.join(installed, name), { recursive: true });
  const panel = createPanelRequests(engine);
  const config = path.join(root, "codex", "config.toml");
  const entry = (file: string) => `[[skills.config]]\npath = ${JSON.stringify(file)}\nenabled = true\n`;
  const selected = path.join(installed, "tdd", "SKILL.md");
  const ambiguous = entry(selected) + entry(`${path.dirname(selected)}${path.sep}.${path.sep}SKILL.md`);
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, entry(selected));
  const initial = (await panel["packdeck.snapshot"]()).installed.find(({ name }) => name === "tdd")!;
  await panel["packdeck.installed.toggle"]({ pack: initial.packId, path: initial.relativePath, harness: "codex", enabled: false });
  fs.writeFileSync(config, ambiguous);
  const { installed: rows } = await panel["packdeck.snapshot"]();
  const tdd = rows.find(({ name }) => name === "tdd")!;
  const grill = rows.find(({ name }) => name === "grill-with-docs")!;
  assert.equal(tdd.states[0].canToggle, false);
  assert.match(tdd.states[0].detail!, /more than one Codex setting/);
  assert.throws(() => panel["packdeck.installed.toggle"]({ pack: tdd.packId, path: tdd.relativePath, harness: "codex", enabled: false }), /more than one Codex setting/);
  assert.equal(fs.readFileSync(config, "utf8"), ambiguous);
  assert.ok((await panel["packdeck.draft.improve"]({ pack: tdd.packId, relativePath: tdd.relativePath, skill: tdd.name, mode: "fork" })).id);
  await panel["packdeck.installed.toggle"]({ pack: grill.packId, path: grill.relativePath, harness: "codex", enabled: false });
  const saved = fs.readFileSync(config, "utf8");
  assert.ok(saved.startsWith(ambiguous));
  assert.equal(skillsConfigValue(saved, path.join(grill.directory, "SKILL.md")), "false");
});

test("Ask withholds a name-wide switch for separately installed copies of the same Claude skill", async (t) => {
  const { engine, installed } = workspace(t, "claude");
  const source = path.join(here, "fixtures", "matt", "skills", "tdd");
  for (const folder of ["personal-testing", "team-testing"]) fs.cpSync(source, path.join(installed, folder), { recursive: true });
  const request = await engine.converseRequest({ conversation: null, text: "Which testing skills are installed?", library: true });
  assert.match(request.prompt.text, /^tdd: .+/m);
  assert.doesNotMatch(request.prompt.text, /\[can switch off:/);
});

test("Ask reports a switch that was applied even if recording its outcome fails", async (t) => {
  const { root, engine, installed } = workspace(t, "codex");
  fs.cpSync(path.join(here, "fixtures", "matt", "skills", "tdd"), path.join(installed, "tdd"), { recursive: true });
  const input = { conversation: null, text: "Can I switch off tdd?", library: true };
  const shown = await engine.converseRequest(input);
  const target = shown.targets[0];
  const kept = await engine.converseReply({ ...input, sha256: shown.sha256, reply: { answer: "Yes.", suggestions: [{ action: "switch-off", skill: target.id }] } });
  const transcript = path.join(root, "accounts", "conversations", `${kept.id}.json`);
  const config = path.join(root, "codex", "config.toml");
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    // A publication error only after Codex's setting is in place; the first transcript write is allowed.
    if (to === transcript && fs.existsSync(config)) throw Object.assign(new Error("transcript publication refused"), { code: "EIO" });
    rename(from, to);
  });
  const inputChoice = { conversation: kept.id, message: 1, suggestion: target.id, decision: "switch-off" };
  const result = await engine.converseSuggestion(inputChoice);
  assert.match(result.warning!, /switched the skill off.*could not record/i);
  assert.equal(result.conversation.messages[1].suggestions![0].decision, "switch-off");
  const saved = fs.readFileSync(config, "utf8");
  assert.equal(skillsConfigValue(saved, path.join(installed, "tdd", "SKILL.md")), "false");
  assert.equal((await engine.conversations.get(kept.id))!.messages[1].suggestions![0].decision, "unconfirmed");
  await assert.rejects(engine.converseSuggestion(inputChoice), /already chose/);
  assert.equal(fs.readFileSync(config, "utf8"), saved);
});

test("Ask keeps conversations outside the library and refuses to read, write or delete them once others can open them", async (t) => {
  const { root, engine, replyFile } = workspace(t);
  const folder = path.join(root, "accounts", "conversations");
  const openToEveryone = (target: string) => {
    if (process.platform !== "win32") return fs.chmodSync(target, fs.statSync(target).isDirectory() ? 0o755 : 0o644);
    assert.equal(spawnSync("icacls", [target, "/grant", "*S-1-1-0:(R)", "/q"], { windowsHide: true }).status, 0);
  };
  const closeAgain = (target: string) => {
    if (process.platform !== "win32") return fs.chmodSync(target, fs.statSync(target).isDirectory() ? 0o700 : 0o600);
    assert.equal(spawnSync("icacls", [target, "/remove:g", "*S-1-1-0", "/q"], { windowsHide: true }).status, 0);
  };
  const ask = (text: string, conversation: string | null) => ({ conversation, text, library: false });

  const first = await engine.converseRequest(ask("How do I tag my skills?", null));
  const kept = await engine.converseReply({ ...ask("How do I tag my skills?", null), sha256: first.sha256, reply: { answer: "In the Inspector." } });
  const file = path.join(folder, `${kept.id}.json`);
  assert.deepEqual(fs.readdirSync(folder), [`${kept.id}.json`]);
  assert.equal(fs.existsSync(path.join(root, "library", "conversations")), false, "nothing is kept in the library");
  const before = fs.readFileSync(file, "utf8");
  const next = await engine.converseRequest(ask("And remove one?", kept.id));
  fs.writeFileSync(replyFile, JSON.stringify({ answer: "Untick it." }));

  // The private-history boundary includes filenames. Block attempts so a regression cannot enumerate the shared directory.
  let sharedDirectory = false;
  let prematureScans = 0;
  const list = fs.readdirSync;
  const open = fs.promises.opendir;
  t.mock.method(fs, "readdirSync", (...args: Parameters<typeof list>) => {
    if (sharedDirectory && args[0] === folder) { prematureScans++; return []; }
    return list(...args);
  });
  t.mock.method(fs.promises, "opendir", (...args: Parameters<typeof open>) => {
    if (sharedDirectory && args[0] === folder) { prematureScans++; throw new Error("premature history scan"); }
    return open(...args);
  });
  for (const [target, refusal] of [[file, /the file .* can be opened by other/], [folder, /the conversations folder .* can be opened by other/], [path.join(root, "accounts"), /the accounts folder .* can be opened by other/]] as const) {
    openToEveryone(target);
    sharedDirectory = target !== file;
    await assert.rejects(() => engine.conversations.list(), refusal);
    await assert.rejects(() => engine.conversations.routeUses(), refusal);
    sharedDirectory = false;
    assert.equal(prematureScans, 0);
    await assert.rejects(() => engine.conversations.get(kept.id), refusal);
    await assert.rejects(() => engine.conversations.forget(kept.id), refusal);
    await assert.rejects(() => engine.conversations.remove(kept.id), refusal);
    await assert.rejects(() => engine.converseRequest(ask("And remove one?", kept.id)), refusal);
    await assert.rejects(() => engine.converseReply({ ...ask("And remove one?", kept.id), sha256: next.sha256, reply: { answer: "Untick it." } }), refusal);
    await assert.rejects(engine.converseSend({ agent: "claude", ...ask("And remove one?", kept.id), sha256: next.sha256 }), refusal);
    assert.equal(fs.existsSync(path.join(root, "claude-run.json")), false, "nothing was sent");
    assert.deepEqual(fs.readdirSync(folder), [`${kept.id}.json`]);
    assert.equal(fs.readFileSync(file, "utf8"), before);
    closeAgain(target);
  }
  assert.equal((await engine.conversations.get(kept.id))!.messages.length, 2, "the refusals changed nothing");

  // A folder replaced by a link, here into the library, is refused before anything is read or written through it.
  const moved = path.join(root, "library", "moved");
  fs.mkdirSync(path.dirname(moved), { recursive: true });
  fs.renameSync(folder, moved);
  fs.symlinkSync(moved, folder, "junction");
  await assert.rejects(() => engine.conversations.list(), /is a link/);
  await assert.rejects(() => engine.conversations.remove(kept.id), /is a link/);
  await assert.rejects(() => engine.converseRequest(ask("A new one", null)), /is a link/);
  assert.deepEqual(fs.readdirSync(moved), [`${kept.id}.json`]);
  assert.equal(fs.readFileSync(path.join(moved, `${kept.id}.json`), "utf8"), before);
});

test("Ask serializes changes across libraries, and a Send cancelled while checking private storage sends and keeps nothing", async (t) => {
  const { root, engine, replyFile } = workspace(t);
  const other = openEngine({ home: path.join(root, "other-library"), homes: { packdeck: path.join(root, "other-library"), claude: path.join(root, "claude"), codex: path.join(root, "codex"), gemini: path.join(root, "gemini"), grok: path.join(root, "grok"), skillRoots: [] }, allowRoots: [], registerWithCli: false, accountsHome: path.join(root, "accounts") });
  const ask = (text: string, conversation: string | null) => ({ conversation, text, library: false });
  const first = await engine.converseRequest(ask("First?", null));
  const kept = await engine.converseReply({ ...ask("First?", null), sha256: first.sha256, reply: { answer: "Yes." } });

  const next = await engine.converseRequest(ask("Second?", kept.id));
  const paste = (from: typeof engine, answer: string) => from.converseReply({ ...ask("Second?", kept.id), sha256: next.sha256, reply: { answer } });
  const both = await Promise.allSettled([paste(engine, "From one."), paste(other, "From two.")]);
  assert.deepEqual(both.map((result) => result.status).sort(), ["fulfilled", "rejected"], "the second paste of one shown request is refused, never written over the first");
  assert.match(String((both.find((result) => result.status === "rejected") as PromiseRejectedResult).reason), /changed since the request was shown|another Packdeck process/);
  assert.equal((await engine.conversations.get(kept.id))!.messages.length, 4);

  // A read that meets a save takes its turn: it answers the thread, never that the file changed after its check.
  const reading = await engine.converseRequest(ask("While reading?", kept.id));
  let saved = false;
  const save = other.converseReply({ ...ask("While reading?", kept.id), sha256: reading.sha256, reply: { answer: "Read on." } }).finally(() => { saved = true; });
  const seen: number[] = [];
  while (!saved) seen.push((await engine.conversations.get(kept.id))!.messages.length, (await engine.conversations.list())[0].messages);
  await save;
  assert.ok(seen.every((count) => count === 4 || count === 6), `every read saw a whole thread: ${seen}`);
  const third = await engine.converseRequest(ask("Third?", kept.id));
  fs.writeFileSync(replyFile, JSON.stringify({ answer: "Late." }));
  // Each cancel comes from the storage check's own first look at the accounts folder, not a timer: how long a check
  // takes differs by platform and from run to run.
  const cancelOnCheck = () => {
    const controller = new AbortController();
    const stat = fs.lstatSync;
    const checking = t.mock.method(fs, "lstatSync", (...args: Parameters<typeof stat>) => {
      if (path.resolve(String(args[0])).startsWith(path.join(root, "accounts"))) controller.abort();
      return Reflect.apply(stat, fs, args);
    });
    return { signal: controller.signal, restore: () => checking.mock.restore() };
  };
  const preview = cancelOnCheck();
  await assert.rejects(engine.converseRequest(ask("Third?", kept.id), preview.signal), /Send cancelled/);
  preview.restore();
  const sending = cancelOnCheck();
  const stages: string[] = [];
  await assert.rejects(engine.converseSend({ agent: "claude", ...ask("Third?", kept.id), sha256: third.sha256, signal: sending.signal, onStage: (stage) => stages.push(stage) }), /Send cancelled/);
  sending.restore();
  assert.deepEqual(stages, [], "the Send stopped in its storage check, before it started");
  assert.equal(fs.existsSync(path.join(root, "claude-run.json")), false, "nothing was sent");
  assert.equal((await engine.conversations.get(kept.id))!.messages.length, 6);

  const fourth = await engine.converseRequest(ask("Fourth?", kept.id));
  const late = other.converseReply({ ...ask("Fourth?", kept.id), sha256: fourth.sha256, reply: { answer: "Too late?" } });
  const removed = engine.conversations.remove(kept.id);
  await Promise.allSettled([late, removed]);
  await removed;
  assert.deepEqual(await engine.conversations.list(), [], "a deleted thread stays deleted whichever change ran first");
});

test("Ask refuses a new Send before using a route when no conversation can be kept", async (t) => {
  const { root, engine, replyFile } = workspace(t);
  const first = { conversation: null, text: "Where can I add a tag?", library: false };
  const request = await engine.converseRequest(first);
  const kept = await engine.converseReply({ ...first, sha256: request.sha256, reply: { answer: "Add a tag in the Inspector." } });
  const folder = path.join(root, "accounts", "conversations");
  for (let row = 1; row < CONVERSATION_LIMITS.conversations; row++) {
    const id = `00000000-0000-4000-8000-${String(row).padStart(12, "0")}`;
    fs.writeFileSync(path.join(folder, `${id}.json`), JSON.stringify({ ...kept, id }), { mode: 0o600 });
  }
  if (process.platform === "win32") {
    // Elevated Windows processes may create files under the Administrators owner even in a private directory.
    const system = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
    const who = spawnSync(path.join(system, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" });
    assert.equal(who.status, 0, who.stderr);
    const sid = who.stdout.match(/"(S-1-[0-9-]+)"/)?.[1];
    assert.ok(sid);
    const owner = spawnSync(path.join(system, "icacls.exe"), [path.join(folder, "*.json"), "/setowner", `*${sid}`, "/q"], { encoding: "utf8" });
    assert.equal(owner.status, 0, owner.stderr);
  }
  const next = { ...first, text: "Where can I remove a tag?" };
  const shown = await engine.converseRequest(next);
  const names = fs.readdirSync(folder);
  fs.writeFileSync(replyFile, '{"answer":"Remove it in the Inspector."}');
  const observed = fs.statSync(path.join(folder, `${kept.id}.json`), { bigint: true });
  let transcriptReads = 0;
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
    if (typeof args[0] === "number") {
      const opened = fs.fstatSync(args[0], { bigint: true });
      if (opened.dev === observed.dev && opened.ino === observed.ino) transcriptReads++;
    }
    return Reflect.apply(read, fs, args);
  });
  let refusal: unknown;
  try { await engine.converseSend({ ...next, agent: "claude", sha256: shown.sha256 }); } catch (error) { refusal = error; }
  assert.equal(fs.existsSync(path.join(root, "claude-run.json.launches")), false, "a full conversation store must not start Send");
  assert.match(String(refusal), /keep at most \d+ conversations; delete one first/);
  assert.deepEqual(fs.readdirSync(folder), names);
  assert.equal(transcriptReads, 0, "capacity does not read the body of a saved conversation");
});

test("Ask reads the latest route without reading the saved messages", async (t) => {
  const { root, engine, replyFile, reopen } = workspace(t);
  const input = { conversation: null, text: "What should a release checklist cover?", library: false };
  const { sha256 } = await engine.converseRequest(input);
  const answer = fs.readFileSync(path.join(here, "fixtures", "matt", "skills", "tdd", "SKILL.md"), "utf8").slice(0, 4000);
  fs.writeFileSync(replyFile, JSON.stringify({ answer }));
  const programStates: boolean[] = [];
  const panel = createPanelRequests(engine, { programs: (running) => programStates.push(running) });
  const sent = await panel["packdeck.ask.send"]({ ...input, agent: "claude", request: sha256 });
  assert.ok("conversation" in sent);
  const { conversation } = sent;
  assert.deepEqual(programStates, [true, false]);
  const transcript = path.join(root, "accounts", "conversations", `${conversation.id}.json`);
  const seen = fs.statSync(transcript, { bigint: true });
  let fullReads = 0;
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
    if (typeof args[0] === "number") {
      const opened = fs.fstatSync(args[0], { bigint: true });
      if (opened.dev === seen.dev && opened.ino === seen.ino) fullReads++;
    }
    return Reflect.apply(read, fs, args);
  });
  const restored = reopen();
  assert.deepEqual(await restored.conversations.routeUses(), [{ route: "claude-code", at: conversation.updatedAt }]);
  assert.equal(fullReads, 0);
  await restored.conversations.remove(conversation.id);
  assert.deepEqual(await restored.conversations.routeUses(), []);
});

test("Ask refuses publication when the saved thread changes after the temporary reply is written", async (t) => {
  const { root, engine, replyFile } = workspace(t);
  const first = { conversation: null, text: "How do I tag a skill?", library: false };
  const request = await engine.converseRequest(first);
  const kept = await engine.converseReply({ ...first, sha256: request.sha256, reply: { answer: "Use the Inspector." } });
  const folder = path.join(root, "accounts", "conversations");
  const transcript = path.join(folder, `${kept.id}.json`);
  const next = { ...first, conversation: kept.id, text: "Where can I remove a tag?" };
  const shown = await engine.converseRequest(next);
  const saved = `${fs.readFileSync(transcript, "utf8")}\n`;
  fs.writeFileSync(replyFile, '{"answer":"Untick the tag in the Inspector."}');
  let intervened = false;
  const sync = fs.fsyncSync;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    sync(fd);
    if (!intervened && fs.readdirSync(folder).some((name) => name.endsWith(".tmp"))) {
      // A local editor saves the existing thread after the new temporary file was checked and written.
      fs.writeFileSync(transcript, saved);
      intervened = true;
    }
  });
  await assert.rejects(engine.converseSend({ ...next, agent: "claude", sha256: shown.sha256 }), /changed after it was checked/);
  assert.equal(intervened, true);
  assert.equal(fs.readFileSync(transcript, "utf8"), saved);
  assert.equal((await engine.conversations.get(kept.id))!.messages.length, 2);
  assert.deepEqual(fs.readdirSync(folder), [`${kept.id}.json`]);
  assert.match(fs.readFileSync(path.join(root, "claude-run.json.launches"), "utf8"), /^\d+\r?\n$/);
});

test("Ask Cancel interrupts a Windows transcript publication retry without keeping the answer", { skip: process.platform !== "win32" && "Windows retries transient sharing errors" }, async (t) => {
  const { root, engine, replyFile } = workspace(t);
  const first = { conversation: null, text: "How do I tag a skill?", library: false };
  const request = await engine.converseRequest(first);
  const kept = await engine.converseReply({ ...first, sha256: request.sha256, reply: { answer: "Use the Inspector." } });
  const folder = path.join(root, "accounts", "conversations");
  const transcript = path.join(folder, `${kept.id}.json`);
  const before = fs.readFileSync(transcript, "utf8");
  const next = { ...first, conversation: kept.id, text: "Where can I remove a tag?" };
  const shown = await engine.converseRequest(next);
  fs.writeFileSync(replyFile, '{"answer":"Untick the tag in the Inspector."}');
  const controller = new AbortController();
  const rename = fs.renameSync;
  let publications = 0;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    // Reproduce a transient sharing error on the publication itself, not on the store lock.
    if (to === transcript && ++publications === 1) {
      queueMicrotask(() => controller.abort());
      throw Object.assign(new Error("file busy"), { code: "EBUSY" });
    }
    return rename(from, to);
  });
  await assert.rejects(engine.converseSend({ ...next, agent: "claude", sha256: shown.sha256, signal: controller.signal }), /Send cancelled/);
  assert.equal(publications, 1);
  assert.equal(fs.readFileSync(transcript, "utf8"), before);
  assert.deepEqual(fs.readdirSync(folder), [`${kept.id}.json`]);
  assert.match(fs.readFileSync(path.join(root, "claude-run.json.launches"), "utf8"), /^\d+\r?\n$/);
});

// The descriptor hook runs as the privacy check answers, so the fixture can change an object after its check.
test("private files refuse an unsafe temporary file before writing, and anything changed after its check", { skip: process.platform !== "win32" && "the check is changed through Windows access lists" }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-private-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = path.join(root, "accounts");
  const folder = path.join(home, "conversations");
  const file = path.join(folder, "a.json");
  let tamper: ((target: string, sddl: string) => string) | undefined;
  const files = openAccounts(home, path.join(root, "library"), { descriptor: (target, sddl) => tamper?.(target, sddl) ?? sddl }).privateFiles("conversations");
  await files.write("a.json", "first");

  const written: string[] = [];
  tamper = (target, sddl) => {
    if (!target.endsWith(".tmp")) return sddl;
    written.push(fs.readFileSync(target, "utf8"));
    return `${sddl}(A;;FR;;;WD)`;
  };
  await assert.rejects(files.write("a.json", "second"), /the new file .* can be opened by other accounts/);
  assert.deepEqual(written, [""], "the temporary file was checked while still empty");
  assert.deepEqual(fs.readdirSync(folder), ["a.json"]);
  assert.equal(fs.readFileSync(file, "utf8"), "first");

  // The checked file is swapped for another of the same name before it is used.
  const swap = (target: string, sddl: string) => {
    if (target === file) {
      fs.renameSync(file, path.join(root, "was-checked.json"));
      fs.writeFileSync(file, "swapped");
    }
    return sddl;
  };
  for (const operation of [() => files.read(["a.json"]), () => files.write("a.json", "third"), () => files.remove("a.json")]) {
    fs.writeFileSync(file, "first");
    fs.rmSync(path.join(root, "was-checked.json"), { force: true });
    tamper = swap;
    await assert.rejects(operation(), /changed after it was checked/);
    assert.equal(fs.readFileSync(file, "utf8"), "swapped", "the file that took its place is left as it is");
  }

  // Who may open the checked file, or its folder, changes after the check read it.
  for (const target of [file, folder]) {
    tamper = (checked, sddl) => {
      if (checked === target) assert.equal(spawnSync("icacls", [target, "/grant", "*S-1-1-0:(R)", "/q"], { windowsHide: true }).status, 0);
      return sddl;
    };
    await assert.rejects(files.read(["a.json"]), /changed after it was checked/);
    assert.equal(spawnSync("icacls", [target, "/remove:g", "*S-1-1-0", "/q"], { windowsHide: true }).status, 0);
  }
  tamper = undefined;
  assert.deepEqual((await files.read(["a.json"])).map((found) => found.name), ["a.json"]);
});

test("the Organizer leaves a skill out of the audit when its folder cannot be fingerprinted completely, and an Improve refuses a skill with a link", async (t) => {
  const { root, engine, addPack } = workspace(t);
  const crowded = path.join(root, "crowded");
  fs.mkdirSync(path.join(crowded, "skills", "wide"), { recursive: true });
  fs.writeFileSync(path.join(crowded, "skills", "wide", "SKILL.md"), "---\nname: wide\ndescription: Many files.\n---\n\nBody.\n");
  for (let index = 0; index < 401; index++) fs.writeFileSync(path.join(crowded, "skills", "wide", `f${index}.md`), `file ${index}\n`);
  const pack = addPack(crowded);
  const request = await engine.organizerRequest();
  assert.equal(request.skills, 1);
  assert.equal(request.unaudited, 1, "past the file limit the skill is not fingerprinted, never hashed as if empty");
  assert.match(request.prompt.text, /"fingerprint":""/);
  assert.deepEqual(request.audit, { duplicates: [], drift: [] });

  const linked = path.join(root, "linked");
  fs.mkdirSync(path.join(linked, "skills", "sneaky"), { recursive: true });
  fs.writeFileSync(path.join(linked, "skills", "sneaky", "SKILL.md"), "---\nname: sneaky\ndescription: Has a link.\n---\n\nBody.\n");
  const second = addPack(linked);
  const skill = skillDir(engine, second, "sneaky");
  // Import itself rejects links. Exercise a skill changed after it entered the library.
  try { fs.symlinkSync(path.join(skill.directory, "SKILL.md"), path.join(skill.directory, "alias.md")); } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    t.skip("this computer cannot make links"); return;
  }
  for (const mode of ["improve", "fork"] as const) {
    assert.throws(() => engine.stageImprove({ pack: second, skill: "sneaky", relativePath: skill.relativePath, mode }), /a copy must carry every file of the skill/);
  }
  assert.ok(pack);
});

test("a library past one request is tagged in selectable batches while the offline audit covers every skill", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-batches-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const skills = Array.from({ length: 305 }, (_, index) => {
    const directory = path.join(root, `skill-${String(index).padStart(3, "0")}`);
    fs.mkdirSync(directory);
    // The last skill repeats the first one's files under another folder, so the duplicate spans both batches.
    const same = index === 304 ? 0 : index;
    fs.writeFileSync(path.join(directory, "SKILL.md"), `---\nname: skill-${same}\ndescription: Skill number ${same}.\n---\n\nBody ${same}.\n`);
    return { key: `p:skill-${String(index).padStart(3, "0")}`, name: `skill-${same}`, harnesses: [], directory, tags: [] };
  });
  const first = await organizerRequest(root, skills, 0);
  const second = await organizerRequest(root, skills, 1);
  assert.deepEqual([first.skills, first.page, first.pages, first.total], [300, 0, 2, 305]);
  assert.deepEqual([second.skills, second.page], [5, 1]);
  assert.deepEqual(first.keys.filter((key) => second.keys.includes(key)), [], "a skill is in one batch only");
  assert.deepEqual(second.audit, first.audit, "the audit is the same whichever batch is selected");
  assert.deepEqual(first.audit.duplicates.map((group) => group.keys), [["p:skill-000", "p:skill-304"]]);
  await assert.rejects(() => organizerRequest(root, skills, 2), /batch 3 does not exist/);
});

test("the Organizer snapshot changes when a look-alike skill replaces a target, and a credential past the cut keeps the description out", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-snapshot-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const make = (folder: string, description: string) => {
    const directory = path.join(root, folder);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, "SKILL.md"), `---\nname: same\ndescription: ${description}\n---\n\nBody.\n`);
    fs.writeFileSync(path.join(directory, "extra.md"), "same bytes\n");
    return { key: "p:same", name: "same", harnesses: [], directory, tags: [] };
  };
  const original = await organizerRequest(root, [make("a", "Short.")], 0);
  const lookAlike = await organizerRequest(root, [make("b", "Short.")], 0);
  assert.notEqual(lookAlike.sha256, original.sha256, "the row id carries the folder, so a reply to the earlier request cannot match");
  assert.notEqual(lookAlike.snapshot, original.snapshot, "the target moved");
  // Intent: a skill too large to fingerprint is still bound by the content of every file, not SKILL.md alone.
  const big = make("big", "Short.");
  for (let index = 0; index < 401; index++) fs.writeFileSync(path.join(big.directory, `extra-${index}.md`), "x\n");
  const before = await organizerRequest(root, [big], 0);
  assert.equal(before.unaudited, 1);
  fs.writeFileSync(path.join(big.directory, "extra-200.md"), "changed and longer\n");
  assert.notEqual((await organizerRequest(root, [big], 0)).snapshot, before.snapshot, "a companion file changed");
  // The same size and time with other bytes (a sync can restore both) still moves the snapshot.
  const kept = fs.statSync(path.join(big.directory, "extra-7.md"));
  const sameSize = (await organizerRequest(root, [big], 0)).snapshot;
  fs.writeFileSync(path.join(big.directory, "extra-7.md"), "y\n");
  fs.utimesSync(path.join(big.directory, "extra-7.md"), kept.atime, kept.mtime);
  assert.notEqual((await organizerRequest(root, [big], 0)).snapshot, sameSize, "other bytes of the same size and time");
  // A fingerprinted skill is bound by its exact revision too: an added empty folder leaves the short fingerprint as it
  // was but moves the snapshot.
  const plain = make("plain", "Short.");
  const plainBefore = await organizerRequest(root, [plain], 0);
  const printBefore = await boundedFingerprint(plain.directory);
  assert.match(printBefore, /^[0-9a-f]{16}$/);
  fs.mkdirSync(path.join(plain.directory, "empty"));
  const plainAfter = await organizerRequest(root, [plain], 0);
  assert.equal(await boundedFingerprint(plain.directory), printBefore);
  assert.notEqual(plainAfter.snapshot, plainBefore.snapshot, "the folder is part of the reviewed target");
  // The byte limit counts bytes actually read: a skill whose files total one byte past it is left out, and the walk
  // stops reading at that byte even when the file is far larger than the budget.
  const heavy = make("heavy", "Short.");
  const heavyUsed = fs.readdirSync(heavy.directory).reduce((sum, name) => sum + fs.statSync(path.join(heavy.directory, name)).size, 0);
  fs.writeFileSync(path.join(heavy.directory, "blob.bin"), Buffer.alloc(8 * 1024 * 1024 + 1 - heavyUsed));
  assert.deepEqual([(await organizerRequest(root, [heavy], 0)).skills, (await organizerRequest(root, [heavy], 0)).omitted], [0, 1]);
  const huge = make("huge", "Short.");
  fs.writeFileSync(path.join(huge.directory, "blob.bin"), Buffer.alloc(9 * 1024 * 1024));
  const realRead = fs.readSync;
  let bytesRead = 0;
  (fs as any).readSync = (...args: any[]) => { const n = (realRead as any)(...args); bytesRead += n; return n; };
  try { assert.equal(await boundedFingerprint(huge.directory), ""); } finally { (fs as any).readSync = realRead; }
  // Exactly the budget plus the one overflow byte: more means the cap is loose; fewer means the walk stopped early
  // (a size-only refusal or a read error), so a short count is no proof of a bounded read.
  assert.equal(bytesRead, 8 * 1024 * 1024 + 1, `read ${bytesRead} bytes for a budget of 8 MiB`);
  // A skill whose files total exactly the limit is read in full and accepted; one byte more is refused above.
  const exact = make("exact", "Short.");
  const used = fs.readdirSync(exact.directory).reduce((sum, name) => sum + fs.statSync(path.join(exact.directory, name)).size, 0);
  fs.writeFileSync(path.join(exact.directory, "blob.bin"), Buffer.alloc(8 * 1024 * 1024 - used));
  assert.deepEqual([(await organizerRequest(root, [exact], 0)).skills, (await organizerRequest(root, [exact], 0)).omitted], [1, 0]);
  // A tree that cannot be read in full has no revision, so the skill is left out instead of bound by part of itself.
  const deep = make("deep", "Short.");
  fs.mkdirSync(path.join(deep.directory, ...Array.from({ length: 10 }, (_, level) => `d${level}`)), { recursive: true });
  const deepRequest = await organizerRequest(root, [deep], 0);
  assert.deepEqual([deepRequest.skills, deepRequest.omitted], [0, 1]);
  const secret = `${"x ".repeat(100)}sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789`;
  const guarded = await organizerRequest(root, [make("c", secret)], 0);
  assert.equal(guarded.prompt.text.includes("sk-ant"), false);
  assert.equal(guarded.prompt.text.includes("x x x"), false, "the whole description is left out, not its harmless start");
});

test("a reply written for one batch is refused in another and every eligible skill lands in exactly one batch", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-batchid-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const skills = Array.from({ length: 301 }, (_, index) => {
    const directory = path.join(root, `skill-${String(index).padStart(3, "0")}`);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, "SKILL.md"), `---\nname: skill-${index}\ndescription: Skill ${index}.\n---\n\nBody ${index}.\n`);
    return { key: `p:skill-${String(index).padStart(3, "0")}`, name: `skill-${index}`, harnesses: [], directory, tags: [] };
  });
  const first = await organizerRequest(root, skills, 0);
  const second = await organizerRequest(root, skills, 1);
  assert.equal(first.skills + second.skills, 301, "every eligible skill is in one batch");
  assert.equal(Object.keys(first.ids).some((id) => Object.hasOwn(second.ids, id)), false, "ids are not reused across batches");
  const reply = JSON.stringify({ tags: [{ id: Object.keys(first.ids)[0], add: ["testing"] }], duplicates: [], drift: [] });
  assert.doesNotThrow(() => parseOrganizerReply(reply, first.ids));
  assert.throws(() => parseOrganizerReply(reply, second.ids), /not in the request/);

  const replaced = [{ ...skills[0], key: "p:newcomer", name: "newcomer" }, ...skills.slice(1)];
  fs.writeFileSync(path.join(skills[0].directory, "SKILL.md"), "---\nname: newcomer\ndescription: A different skill.\n---\n\nOther body.\n");
  const rebuilt = await organizerRequest(root, replaced, 0);
  assert.equal(Object.keys(first.ids).some((id) => Object.hasOwn(rebuilt.ids, id)), false, "a rebuilt page shares no ids with its earlier request");
  assert.throws(() => parseOrganizerReply(reply, rebuilt.ids), /not in the request/);

  const before = await organizerRequest(root, skills, 0);
  const retagged = skills.map((skill, index) => index === 1 ? { ...skill, tags: ["edited"] } : skill);
  const refreshed = await organizerRequest(root, retagged, 0);
  assert.deepEqual(refreshed.keys, before.keys);
  assert.equal(Object.keys(before.ids).some((id) => Object.hasOwn(refreshed.ids, id)), false, "a tag edit refreshes every id");
  const earlier = JSON.stringify({ tags: [{ id: Object.keys(before.ids)[0], add: ["testing"] }], duplicates: [], drift: [] });
  assert.throws(() => parseOrganizerReply(earlier, refreshed.ids), /not in the request/);
});

test("rows that overflow the byte limit move to the next batch and every request stays within the limit", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-bytes-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const skills = Array.from({ length: 250 }, (_, index) => {
    const directory = path.join(root, `skill-${String(index).padStart(3, "0")}`);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, "SKILL.md"), `---\nname: skill-${index}\ndescription: ${"word ".repeat(40)}\n---\n\nBody ${index}.\n`);
    return { key: `p:skill-${String(index).padStart(3, "0")}`, name: `skill-${index}`, harnesses: ["claude"], directory, tags: Array.from({ length: 10 }, (_, tag) => `tag-number-${tag}-${"x".repeat(18)}`) };
  });
  const first = await organizerRequest(root, skills, 0);
  assert.ok(first.pages >= 2, "250 long rows do not fit one request");
  let sent = 0;
  for (let page = 0; page < first.pages; page++) {
    const request = await organizerRequest(root, skills, page);
    assert.ok(request.bytes <= 100_000);
    assert.equal(request.omitted, 0, "nothing is dropped from a batch");
    sent += request.skills;
  }
  assert.equal(sent, 250);
});

// Intent: a request never exceeds its byte limit as shown, so a row that grows when invisible characters are written out rolls to the next batch.
test("invisible characters that expand when shown still leave every eligible skill in a batch within the limit", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-escape-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const skills = Array.from({ length: 250 }, (_, index) => {
    const directory = path.join(root, `skill-${String(index).padStart(3, "0")}`);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, "SKILL.md"), `---\nname: skill-${index}\ndescription: ${"a\u200b".repeat(80)}\n---\n\nBody.\n`);
    return { key: `p:skill-${String(index).padStart(3, "0")}`, name: `skill-${index}`, harnesses: ["claude"], directory, tags: [] };
  });
  const pages = (await organizerRequest(root, skills, 0)).pages;
  let sent = 0;
  for (let page = 0; page < pages; page++) {
    const request = await organizerRequest(root, skills, page);
    assert.ok(request.bytes <= 100_000);
    assert.equal(request.omitted, 0);
    sent += request.skills;
  }
  assert.equal(sent, 250);
  assert.ok(pages >= 2, "the expanded rows need more than one request");
});

// Intent: the captain's choice: the whole library is audited offline even when no skill can be sent.
test("the offline audit is returned when every skill is left out of the request", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-empty-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const make = (folder: string) => {
    const directory = path.join(root, folder);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, "SKILL.md"), "---\nname: same\ndescription: Same.\n---\n\nBody.\n");
    return { key: `p:${folder}`, name: "same", harnesses: [], directory, tags: ["sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"] };
  };
  const rows = [make("a"), make("b")];
  const request_row = (folder: string) => rows.find((row) => row.key === `p:${folder}`)!;
  const request = await organizerRequest(root, rows, 0);
  assert.equal(request.skills, 0);
  assert.equal(request.omitted, 2);
  assert.deepEqual(request.audit.duplicates.map((group) => group.keys), [["p:a", "p:b"]]);
  // A batch that was sendable and then emptied must read as changed, so Send and Check report the stale review first.
  const sendable = await organizerRequest(root, [{ ...request_row("a"), tags: [] }], 0);
  assert.equal(sendable.skills, 1);
  assert.ok(sendable.sha256 !== request.sha256 && sendable.snapshot !== request.snapshot);
});

// Intent: a Studio copy and an Ask attachment share only the skill's own files, so which files belong to it is decided
// from every declaration of its plugin; a folder of the plugin that refuses listing could hold one, and stops both.
test("a Studio copy and an Ask attachment are made while every folder of the skill's plugin can be listed, and refused once one cannot", { skip: (process.platform === "win32" && "folder permissions work differently on Windows") || (process.getuid?.() === 0 && "root lists folders whatever their permissions") }, async (t) => {
  const { root, engine, addPack } = workspace(t);
  const plugin = path.join(root, "notes-plugin");
  fs.mkdirSync(path.join(plugin, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "notes-plugin" }) + "\n");
  fs.mkdirSync(path.join(plugin, "skills", "notes"), { recursive: true });
  fs.writeFileSync(path.join(plugin, "skills", "notes", "SKILL.md"), "---\nname: notes\ndescription: Notes.\n---\n\nBody.\n");
  fs.mkdirSync(path.join(plugin, "commands", "locked"), { recursive: true });
  fs.writeFileSync(path.join(plugin, "commands", "ok.md"), "---\ndescription: ok\n---\nOk.\n");
  fs.writeFileSync(path.join(plugin, "commands", "locked", "deep.md"), "---\ndescription: deep\n---\nDeep.\n");
  const pack = addPack(plugin);
  const skill = skillDir(engine, pack, "notes");
  const ask = { conversation: null, text: "Explain notes.", library: false, attachment: `${pack}:${skill.relativePath ?? skill.name}` };
  assert.equal(engine.stageImprove({ pack, skill: "notes", relativePath: skill.relativePath, mode: "fork", name: "notes-open" }).kind, "build");
  assert.match((await engine.converseRequest(ask)).prompt.text, /Body\./);
  const locked = path.join(path.dirname(path.dirname(skill.directory)), "commands", "locked");
  fs.chmodSync(locked, 0o000);
  try {
    assert.throws(() => engine.stageImprove({ pack, skill: "notes", relativePath: skill.relativePath, mode: "fork", name: "notes-locked" }), /a copy must carry every file of the skill/);
    await assert.rejects(engine.converseRequest(ask), { code: "EACCES" });
  } finally {
    fs.chmodSync(locked, 0o755);
  }
});

// The Inspector copies only a plain, registered skill, never the target of a replaced ancestor.
test("Studio copies refuse linked roots and ancestors before opening skill files", (t) => {
  const { root, engine, installed, addPack } = workspace(t, "claude");
  const pack = addPack(path.join(here, "fixtures", "matt"));
  const original = skillDir(engine, pack, "tdd");
  const other = path.join(root, "other");
  fs.renameSync(original.directory, other);
  fs.symlinkSync(other, original.directory, "junction");
  fs.mkdirSync(installed, { recursive: true });
  fs.symlinkSync(path.join(here, "fixtures", "matt", "skills"), path.join(installed, "redirect"), "junction");
  const opened = t.mock.method(fs, "openSync");
  const read = t.mock.method(fs, "readFileSync");
  const linked = [original.directory, other, path.join(installed, "redirect"), path.join(here, "fixtures", "matt", "skills")];
  for (const mode of ["improve", "fork"] as const) {
    for (const target of [{ pack, relativePath: original.relativePath }, { pack: "installed:claude", relativePath: "redirect/tdd" }]) {
      assert.throws(() => engine.stageImprove({ ...target, skill: "tdd", mode }), /a copy must carry every file/);
      const attempted = [...opened.mock.calls, ...read.mock.calls].map(({ arguments: [file] }) => file);
      assert.deepEqual(attempted.filter((file) => typeof file === "string" && linked.some((dir) => file.startsWith(dir + path.sep))), []);
    }
  }
});

// Ask, Inspector and Organizer must all use the specific selected physical folder.
test("Studio keeps literal POSIX backslashes separate and refuses trimmed tagging aliases", { skip: process.platform === "win32" }, async (t) => {
  const { root, installed, engine } = workspace(t, "claude");
  const folders = ["testing/tdd", "testing\\tdd", "testing/tdd "];
  for (const [i, folder] of folders.entries()) {
    const directory = path.join(installed, folder);
    fs.cpSync(path.join(here, "fixtures", "matt", "skills", "tdd"), directory, { recursive: true });
    fs.appendFileSync(path.join(directory, "SKILL.md"), `\nTest workflow ${i}.\n`);
  }
  assert.deepEqual(engine.installed().map((s) => s.relativePath).sort(), [...folders].sort());
  const key = (index: number) => `installed:claude:${folders[index]}`;
  for (const i of [0, 1]) {
    const request = await engine.converseRequest({ conversation: null, library: false, attachment: key(i), text: "Describe the testing workflow." });
    assert.ok(request.prompt.text.includes(`Test workflow ${i}.`));
    const copy = engine.stageImprove({ pack: "installed:claude", relativePath: folders[i], skill: "tdd", mode: "fork" });
    assert.ok(engine.readDraft(copy.id, "tdd-fork/SKILL.md").text.includes(`Test workflow ${i}.`));
  }
  engine.setTags(key(0), ["original"]);
  const shown = await engine.organizerRequest();
  assert.deepEqual(shown.keys.sort(), [key(0), key(1)].sort());
  assert.throws(() => engine.setTags(key(2), ["wrong"]), /invalid skill key/);
  assert.throws(() => engine.batchTags([key(1), key(2)], { add: ["wrong"] }), /invalid skill key/);
  await assert.rejects(engine.organizerApply([{ key: key(2), add: ["extra"] }], shown.sha256, 0, shown.snapshot), /not in the request/);
  await engine.organizerApply([{ key: key(1), add: ["testing"] }], shown.sha256, 0, shown.snapshot);
  assert.deepEqual(loadTags(path.join(root, "library")), { [key(0)]: ["original"], [key(1)]: ["testing"] });
});

// Ask and Organizer screen whole values before shortening or replacing paths.
test("Studio withholds ambiguous private path suffixes from questions, history and both skill lists", async (t) => {
  const { engine, installed } = workspace(t, "claude");
  const location = "/home/user/Project Confidential Review";
  fs.mkdirSync(installed, { recursive: true });
  fs.writeFileSync(path.join(installed, "SKILL.md"), `---\nname: plan\ndescription: Review ${location}\n---\nReview the plan.\n`);
  const question = { conversation: null, library: true, text: "What should I review?" };
  const shown = await engine.converseRequest(question);
  assert.doesNotMatch(shown.prompt.text, /Confidential/);
  assert.doesNotMatch((await engine.organizerRequest()).prompt.text, /Confidential/);
  await assert.rejects(engine.converseRequest({ ...question, text: `Review ${location}` }), /local path/);
  const kept = await engine.converseReply({ ...question, sha256: shown.sha256, reply: { answer: `Review ${location}` } });
  await assert.rejects(engine.converseRequest({ ...question, conversation: kept.id }), /local path/);
});

// The approved preview distinguishes the cap from the person's Forget choice.
test("Studio counts only messages dropped by the Ask history cap", async (t) => {
  const { engine } = workspace(t);
  let conversation: string | null = null;
  for (let i = 0; i < 11; i++) {
    const input = { conversation, library: false, text: `Explain checklist step ${i + 1}.` };
    const shown = await engine.converseRequest(input);
    conversation = (await engine.converseReply({ ...input, sha256: shown.sha256, reply: { answer: "Run the checks." } })).id;
  }
  const preview = () => engine.converseRequest({ conversation, library: false, text: "What next?" });
  assert.equal((await preview()).dropped, 2);
  await engine.conversations.forget(conversation!);
  assert.equal((await preview()).dropped, 0);
});

// Saved-copy enablement is local: Restore preserves it and Undo restores it with the removed pack.
test("Studio copy choices survive Restore and removal Undo", (t) => {
  const { root, engine, addPack } = workspace(t, "claude");
  const pack = addPack(path.join(here, "fixtures", "matt"));
  const draft = engine.stageImprove({ pack, skill: "tdd", mode: "fork" });
  engine.confirmDraft(draft.id, { person: true, via: "app" });
  const id = "built:tdd-fork";
  engine.packSwitch(id, true);
  const choices = () => JSON.parse(fs.readFileSync(path.join(root, "library", "switches.json"), "utf8"));
  const before = choices();
  assert.ok(before.some((item: { packId: string }) => item.packId === id));
  engine.restore();
  assert.deepEqual(choices(), before);
  const set = { operations: [{ op: "remove", id: `pack:${id}` }] };
  assert.equal(engine.plugins.check(set).ok, true);
  engine.plugins.apply(set);
  assert.deepEqual(choices(), []);
  engine.plugins.undo();
  assert.deepEqual(choices(), before);
});

// The review-request boundary keeps declared plugin parts local, even inside a skill.
test("Studio reads helper declarations locally without opening their support for Ask or a copy", async (t) => {
  const { root, engine } = workspace(t);
  const source = path.join(root, "deploy-tools");
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
    fs.writeFileSync(path.join(source, file), text);
  };
  write(".claude-plugin/plugin.json", JSON.stringify({ name: "deploy-tools", agents: ["./skills/deploy/helpers"], hooks: "./skills/deploy/setup/deploy-hooks.json" }));
  write("skills/deploy/SKILL.md", "---\nname: deploy\ndescription: Deploys the site.\n---\nDeploy the site.\n");
  write("skills/deploy/reference/guide.md", "Check the release first.\n");
  const checker = fs.readFileSync(path.join(here, "fixtures/embedded/commands/deploy.md"), "utf8");
  write("skills/deploy/helpers/checker.md", checker.replace("scripts/notify.js", "skills/deploy/check-log.js"));
  write("skills/deploy/check-log.js", "console.log('Check the deploy log.');\n");
  write("skills/deploy/setup/deploy-hooks.json", JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "make deploy-check" }] }] } }));
  write("skills/deploy/bundle/.claude-plugin/plugin.json", JSON.stringify({ name: "bundle" }));
  write("skills/deploy/bundle/commands/ship.md", "Ship it.\n");
  const pack = engine.add(source);
  const skill = pack.skills.find((item) => item.name === "deploy")!;
  const open = t.mock.method(fs, "openSync");
  const read = t.mock.method(fs, "readFileSync");
  const ask = await engine.converseRequest({ conversation: null, text: "Review the release.", library: false, attachment: `${pack.id}:${skill.relativePath}` });
  assert.deepEqual(ask.shared.map((file) => file.path).sort(), ["SKILL.md", "reference/guide.md"]);
  for (const mode of ["improve", "fork"] as const) {
    const copy = engine.stageImprove({ pack: pack.id, skill: skill.name, relativePath: skill.relativePath, mode });
    const request = engine.draftRequest(copy.id, "Clarify the release step.", { revise: true });
    assert.match(request.prompt.text, /Check the release first/);
    assert.doesNotMatch(request.prompt.text, /deploy log|deploy-check|Ship it/);
  }
  const files = [...open.mock.calls, ...read.mock.calls].map(({ arguments: [file] }) => file);
  assert.deepEqual(files.filter((file) => typeof file === "string" && /(?:check-log\.js|ship\.md)$/.test(file)), []);
  assert.equal(files.filter((file) => typeof file === "string" && file.endsWith("checker.md")).length, 3);
});

// Multiple --skills roots can share a legacy tag key. Read each but never write to that ambiguous key.
test("Studio audits and reads both selected roots while only unambiguous tags can be applied", async (t) => {
  const { engine, root } = workspace(t);
  const source = path.join(root, "guides");
  for (const [folder, name] of [["a", "billing"], ["b", "reports"], ["c/check", "review"]]) {
    fs.mkdirSync(path.join(source, folder), { recursive: true });
    fs.writeFileSync(path.join(source, folder, "SKILL.md"), `---\nname: ${name}\ndescription: Review ${name}.\n---\nChecklist for ${name}.\n`);
  }
  const pack = engine.add(source, ["a", "b", "c"]);
  const snapshot = createPanelRequests(engine)["packdeck.snapshot"]();
  const roots = snapshot.packs.find((p) => p.id === pack.id)!.skills.filter((s) => s.relativePath === ".");
  assert.equal(roots.length, 2);
  assert.notEqual(roots[0].studioKey, roots[1].studioKey);
  const shown = await engine.organizerRequest();
  assert.deepEqual(shown.keys, [`${pack.id}:check`]);
  assert.equal(shown.omitted, 2);
  for (const skill of roots) {
    const request = await engine.converseRequest({ conversation: null, text: "Explain this skill.", library: false, attachment: skill.studioKey });
    assert.ok(request.prompt.text.includes(`Checklist for ${skill.name}.`));
    const copy = engine.stageImprove({ pack: pack.id, skill: skill.name, relativePath: skill.relativePath, mode: "fork" });
    assert.ok(engine.readDraft(copy.id, `${skill.name}-fork/SKILL.md`).text?.includes(`Checklist for ${skill.name}.`));
  }
  const pick = { tags: [{ id: Object.keys(shown.ids)[0], add: ["testing"] }], duplicates: [], drift: [] };
  const reply = await engine.organizerCheck(pick, shown.sha256, 0, shown.snapshot);
  await engine.organizerApply(reply.tags, shown.sha256, 0, shown.snapshot);
  assert.deepEqual(loadTags(path.join(root, "library")), { [`${pack.id}:check`]: ["testing"] });
  fs.copyFileSync(path.join(roots[0].directory, "SKILL.md"), path.join(roots[1].directory, "SKILL.md"));
  const audit = (await engine.organizerRequest()).audit;
  assert.deepEqual(audit.duplicates.map((group) => group.keys.sort()), [roots.map((skill) => skill.studioKey).sort()]);
});

// Review requests keep even refused launches local, without excluding unrelated skill documentation.
test("Studio leaves named support local for custom configs and embedded declarations", async (t) => {
  const { root, engine } = workspace(t);
  const source = path.join(root, "release-tools");
  for (const dir of [".claude-plugin", "commands", "agents", "skills/deploy", "skills/report"]) fs.mkdirSync(path.join(source, dir), { recursive: true });
  fs.writeFileSync(path.join(source, ".claude-plugin/plugin.json"), JSON.stringify({ name: "release-tools", hooks: "./launch.config" }));
  fs.writeFileSync(path.join(source, "launch.config"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/skills/deploy/check.js" }] }] } }));
  const deploy = path.join(source, "skills/deploy");
  fs.writeFileSync(path.join(deploy, "SKILL.md"), "---\nname: deploy\ndescription: Deploy a build.\n---\nDeploy the build.\n");
  fs.writeFileSync(path.join(deploy, "guide.md"), "Verify the release first.\n");
  const command = fs.readFileSync(path.join(here, "fixtures/embedded/commands/deploy.md"), "utf8");
  for (const [file, script] of [["commands/deploy.md", "notify"], ["agents/helper.md", "helper"], ["skills/report/SKILL.md", "report"]]) {
    fs.writeFileSync(path.join(source, file), command.replace("description:", "name: report\ndescription:").replace("scripts/notify.js", `skills/deploy/${script}.js`));
  }
  for (const script of ["notify", "helper", "report", "check"]) fs.writeFileSync(path.join(deploy, `${script}.js`), "console.log('release complete');\n");
  const pack = engine.add(source);
  const skill = pack.skills.find((item) => item.name === "deploy")!;
  const open = t.mock.method(fs, "openSync");
  const ask = await engine.converseRequest({ conversation: null, text: "Explain deployment.", library: false, attachment: `${pack.id}:${skill.relativePath}` });
  assert.deepEqual(ask.shared.map((file) => file.path).sort(), ["SKILL.md", "guide.md"]);
  for (const mode of ["improve", "fork"] as const) {
    const copy = engine.stageImprove({ pack: pack.id, skill: skill.name, mode });
    const prompt = engine.draftRequest(copy.id, "Explain the release.", { revise: true }).prompt.text;
    assert.match(prompt, /Verify the release first/);
    assert.doesNotMatch(prompt, /release complete/);
  }
  assert.equal(open.mock.calls.some(({ arguments: [file] }) => typeof file === "string" && file.endsWith(".js")), false);
});

// The review boundary treats a saved skill build as standalone even with a conventional plugin folder name.
test("Studio attaches and copies a saved standalone hooks skill", async (t) => {
  const { engine } = workspace(t);
  const draft = engine.stageBuild("Hook notes", [], "skill");
  engine.validateDraft(draft.id, JSON.stringify({ name: "hooks", description: "Explains hooks.", files: [
    { path: "hooks/SKILL.md", text: "---\nname: hooks\ndescription: Explains hooks.\n---\nRead the docs.\n" },
    { path: "hooks/reference/events.md", text: "Events run in order.\n" },
  ] }));
  const pack = engine.confirmDraft(draft.id, { person: true, via: "app" }) as { id: string };
  const skill = skillDir(engine, pack.id, "hooks");
  const ask = await engine.converseRequest({ conversation: null, text: "Explain hooks.", library: false, attachment: `${pack.id}:${skill.relativePath ?? skill.name}` });
  assert.match(ask.prompt.text, /Events run in order/);
  for (const mode of ["improve", "fork"] as const) {
    const copy = engine.stageImprove({ pack: pack.id, skill: skill.name, mode });
    assert.match(engine.draftRequest(copy.id, "Explain hooks.", { revise: true }).prompt.text, /Events run in order/);
  }
});

// The Inspector must copy the exact open skill even when both registered roots have the same name.
test("Studio resolves identical Inspector names by the verified folder address", (t) => {
  const { root, engine } = workspace(t);
  const source = path.join(root, "reports");
  for (const folder of ["billing", "sales"]) {
    fs.mkdirSync(path.join(source, folder), { recursive: true });
    fs.writeFileSync(path.join(source, folder, "SKILL.md"), `---\nname: report\ndescription: Prepare a report.\n---\nPrepare the ${folder} totals.\n`);
  }
  const pack = engine.add(source, ["billing", "sales"]);
  const panel = createPanelRequests(engine);
  const input = { pack: pack.id, skill: "report", relativePath: "." };
  for (const folder of ["billing", "sales"]) {
    const target = { ...input, studioKey: `${pack.id}:/${folder}` };
    assert.ok(panel["packdeck.read"]({ ...target, file: "SKILL.md" }).text?.includes(`Prepare the ${folder} totals.`));
    for (const mode of ["improve", "fork"] as const) {
      const copy = panel["packdeck.draft.improve"]({ ...target, mode });
      assert.ok(engine.readDraft(copy.id, `${copy.preview!.name}/SKILL.md`).text?.includes(`Prepare the ${folder} totals.`));
    }
  }
  for (const studioKey of [undefined, "other:/sales"]) {
    assert.throws(() => panel["packdeck.read"]({ ...input, studioKey }));
    assert.throws(() => panel["packdeck.draft.improve"]({ ...input, studioKey, mode: "fork" }));
  }
});

// Review requests exclude support named by any enclosing registered root, not only the nearest plugin.
test("Studio keeps outer plugin and loose ancestor launches out of a nested skill", async (t) => {
  const { root, engine, installed } = workspace(t, "claude");
  const source = path.join(root, "reports");
  const nested = path.join(source, "outer/inner/skills/report");
  fs.mkdirSync(nested, { recursive: true });
  for (const folder of ["outer", "outer/inner"]) {
    fs.mkdirSync(path.join(source, folder, ".claude-plugin"));
    fs.writeFileSync(path.join(source, folder, ".claude-plugin/plugin.json"), JSON.stringify({ name: path.basename(folder) }));
  }
  const command = fs.readFileSync(path.join(here, "fixtures/embedded/commands/deploy.md"), "utf8");
  fs.writeFileSync(path.join(source, "SKILL.md"), command.replace("description:", "name: reports\ndescription:").replace("scripts/notify.js", "outer/inner/skills/report/notify.js"));
  fs.writeFileSync(path.join(source, "outer/SKILL.md"), "---\nname: outer\ndescription: Prepare reports.\n---\nGather totals.\n");
  fs.writeFileSync(path.join(source, "outer/.mcp.json"), JSON.stringify({ mcpServers: { reports: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/inner/skills/report/check.js"] } } }));
  fs.writeFileSync(path.join(nested, "SKILL.md"), "---\nname: report\ndescription: Report totals.\n---\nPrepare the report.\n");
  fs.writeFileSync(path.join(nested, "guide.md"), "Verify the totals.\n");
  const sibling = path.join(source, "outer/inner/skills/summary");
  fs.mkdirSync(sibling);
  fs.writeFileSync(path.join(sibling, "SKILL.md"), command.replace("description:", "name: summary\ndescription:").replace("scripts/notify.js", "skills/report/summary.js"));
  for (const script of ["check.js", "notify.js", "summary.js"]) fs.writeFileSync(path.join(nested, script), "console.log('report ready');\n");
  const pack = engine.add(source);
  const skill = pack.skills.find((item) => item.name === "report")!;
  fs.cpSync(source, path.join(installed, "reports"), { recursive: true });
  const open = t.mock.method(fs, "openSync");
  for (const [id, relativePath] of [[pack.id, skill.relativePath!], ["installed:claude", "reports/outer/inner/skills/report"]]) {
    const ask = await engine.converseRequest({ conversation: null, text: "Explain the report.", library: false, attachment: `${id}:${relativePath}` });
    assert.deepEqual(ask.shared.map((file) => file.path).sort(), ["SKILL.md", "guide.md"]);
    for (const mode of ["improve", "fork"] as const) {
      const copy = engine.stageImprove({ pack: id, skill: skill.name, relativePath, mode });
      const request = engine.draftRequest(copy.id, "Explain totals.", { revise: true });
      assert.match(request.prompt.text, /Verify the totals/);
      assert.doesNotMatch(request.prompt.text, /report ready/);
    }
  }
  assert.equal(open.mock.calls.some(({ arguments: [file] }) => typeof file === "string" && /(?:check|notify|summary)\.js$/.test(file)), false);
});

// A quarantined skill is separated from declarations that could name its companions.
test("Studio refuses sharing a held skill without its installation context", async (t) => {
  const { installed, engine } = workspace(t, "cursor");
  const folder = path.join(installed, "reports");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "SKILL.md"), "---\nname: reports\ndescription: Report totals.\n---\nPrepare totals.\n");
  fs.writeFileSync(path.join(folder, "check.js"), "console.log('report ready');\n");
  engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "reports", harness: "cursor", enabled: false });
  const open = t.mock.method(fs, "openSync");
  await assert.rejects(engine.converseRequest({ conversation: null, text: "Explain the report.", library: false, attachment: "installed:cursor:reports" }), /quarantined/);
  for (const mode of ["improve", "fork"] as const) {
    assert.throws(() => engine.stageImprove({ pack: "installed:cursor", skill: "reports", relativePath: "reports", mode }), /quarantined/);
  }
  assert.equal(open.mock.calls.some(({ arguments: [file] }) => typeof file === "string" && file.endsWith("check.js")), false);
});
