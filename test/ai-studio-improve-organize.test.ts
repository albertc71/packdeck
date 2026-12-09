// Intent: the AI Studio goal. Improve or Fork copies an existing skill into a new thread, asks an AI to revise the copy
// through a connected route, shows the copy beside the original line by line and saves it as a new local pack without
// writing the original. The Library Organizer sends only bounded skill metadata and fingerprints, audits duplicates
// and drift on this computer, and tags nothing until the person applies the tags they keep.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { sendableAgents } from "../src/ai-runner.ts";
import { openEngine } from "../src/engine.ts";
import { lineDiff } from "../src/line-diff.ts";
import { loadTags } from "../src/store.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const standIn = path.join(here, "claude-stand-in.ts");
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function workspace(t: import("node:test").TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-improve-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const homes = { packdeck: path.join(root, "library"), claude: path.join(root, "claude"), codex: path.join(root, "codex"), gemini: path.join(root, "gemini"), grok: path.join(root, "grok"), skillRoots: [] };
  const replyFile = path.join(root, "reply.txt");
  const env = { ...process.env, CLAUDE_STAND_IN: "signed-in", CLAUDE_STAND_IN_RECORD: path.join(root, "claude-run.json"), CLAUDE_STAND_IN_REPLY_FILE: replyFile };
  const claude = { command: [process.execPath, "--experimental-strip-types", "--no-warnings", standIn], env };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome: path.join(root, "accounts"), claude });
  // Adds a folder of skills to the library as a pack and answers its pack id.
  const addPack = (folder: string) => {
    const staged = engine.stageFolder(folder);
    engine.validateDraft(staged.id, { selection: staged.choices.map((choice) => choice.code) });
    return (engine.confirmDraft(staged.id) as { id: string }).id;
  };
  return { root, engine, replyFile, addPack };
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
  const request = engine.draftRequest(draft.id, words, { revise: true }) as { sha256: string; prompt: { text: string } };
  assert.ok(request.prompt.text.includes(words));
  assert.deepEqual(sendableAgents({ prompt: "revise", draft: "build" }).sort(), ["claude", "codex", "grok"]);
  const revised = { fix: true, name: "tdd-improved", description: "Test-driven development.", files: [{ path: "tdd-improved/SKILL.md", text: originalText.replace("name: tdd", "name: tdd-improved") + "\nRun the tests last.\n" }] };
  fs.writeFileSync(replyFile, JSON.stringify(revised));
  await assert.rejects(engine.send(draft.id, { agent: "claude", sha256: sha("another request"), text: words, revise: true }), /the request differs from the one shown/);
  const sent = await engine.send(draft.id, { agent: "claude", sha256: request.sha256, text: words, revise: true }) as { draft: { rounds: number }; send: { route: string } };
  assert.equal(sent.send.route, "claude-code");
  assert.equal(sent.draft.rounds, 2);
  const second = engine.improveDiff(draft.id);
  assert.ok(second.files.find((file) => file.path === "SKILL.md")!.rows!.some((row) => row.kind === "added" && row.right!.text === "Run the tests last."));

  const saved = engine.confirmDraft(draft.id, { person: true, via: "app" }) as { id: string; builtWithAi: { improvedFrom: unknown } };
  assert.equal(saved.id, "built:tdd-improved");
  assert.deepEqual(saved.builtWithAi.improvedFrom, { name: "tdd", pack, mode: "improve" });
  assert.equal(fs.readFileSync(path.join(original.directory, "SKILL.md"), "utf8"), originalText, "saving the copy leaves the original as it was");
  assert.throws(() => engine.stageImprove({ pack, skill: "tdd", relativePath: original.relativePath, mode: "improve" }), /already has a pack built with AI named tdd-improved/);
  const fork = engine.stageImprove({ pack, skill: "tdd", relativePath: original.relativePath, mode: "fork", name: "tdd-mine" }) as { preview: { name: string } };
  assert.equal(fork.preview.name, "tdd-mine");
  assert.throws(() => engine.stageImprove({ pack, skill: "tdd", mode: "fork", name: "Not Valid" }), /lowercase letters, digits and single hyphens/);
});

test("the Library Organizer sends names, bounded descriptions and fingerprints, never skill files, and audits duplicates and drift offline", async (t) => {
  const { root, engine, replyFile, addPack } = workspace(t);
  const first = addPack(path.join(here, "fixtures", "matt"));
  // The same pack again: grill-with-docs is identical, tdd keeps its name with other files and a long description.
  const copy = path.join(root, "matt-copy");
  fs.cpSync(path.join(here, "fixtures", "matt"), copy, { recursive: true });
  const tddCopy = path.join(copy, "skills", "tdd", "SKILL.md");
  fs.writeFileSync(tddCopy, `---\nname: tdd\ndescription: ${"Drives code by tests. ".repeat(30)}\n---\n\nSECRET-BODY-LINE only in the copy.\n`);
  const second = addPack(copy);
  assert.notEqual(first, second);

  const request = engine.organizerRequest();
  assert.equal(request.prompt.id, "organize");
  assert.equal(request.sha256, sha(request.prompt.text));
  assert.equal(request.skills, 4);
  assert.equal(request.prompt.text.includes("SECRET-BODY-LINE"), false, "no skill file text leaves");
  assert.equal(request.prompt.text.includes("Read the docs, then ask what is still unclear."), false);
  assert.equal(request.prompt.text.includes(root), false, "no local path leaves");
  const lines = request.prompt.text.split("\n").filter((line) => line.startsWith("{\"key\"")).map((line) => JSON.parse(line) as { key: string; name: string; description: string; fingerprint: string });
  assert.equal(lines.length, 4);
  assert.ok(lines.every((line) => /^[0-9a-f]{16}$/.test(line.fingerprint) && [...line.description].length <= 160));
  assert.equal(lines.find((line) => line.key === `${second}:tdd`)!.description.length, 160);

  const keyOf = (pack: string, rel: string) => `${pack}:${rel}`;
  assert.deepEqual(request.audit.duplicates.map((group) => group.keys), [[keyOf(second, "grill-with-docs"), keyOf(first, "grill-with-docs")]]);
  assert.deepEqual(request.audit.drift.map((group) => group.keys), [[keyOf(second, "tdd"), keyOf(first, "tdd")]]);

  // A reply may name only skills the request carried, and only lowercase tags.
  const target = keyOf(first, "tdd");
  assert.throws(() => engine.organizerCheck({ tags: [{ key: "nope:x", add: ["testing"] }], duplicates: [], drift: [] }), /names a skill that was not in the request/);
  assert.throws(() => engine.organizerCheck({ tags: [{ key: target, add: ["Not A Tag"] }], duplicates: [], drift: [] }), /lowercase letters, digits and hyphens/);
  assert.throws(() => engine.organizerCheck({ tags: [], duplicates: [{ keys: [target], why: "alone" }], drift: [] }), /needs at least two skills/);
  assert.throws(() => engine.organizerCheck({ tags: [], duplicates: [], drift: [], extra: 1 }), /has a key other than/);

  // The Send is bound to the sha256 shown and takes the reply through the same strict reading.
  const answer = { tags: [{ key: target, add: ["testing", "workflow"] }], duplicates: [], drift: [{ keys: [target, keyOf(second, "tdd")], why: "Two versions of tdd" }] };
  fs.writeFileSync(replyFile, JSON.stringify(answer));
  await assert.rejects(engine.organizerSend({ agent: "claude", sha256: sha("stale") }), /library changed since the request was shown/);
  const stages: string[] = [];
  const sent = await engine.organizerSend({ agent: "claude", sha256: request.sha256, onStage: (stage) => stages.push(stage) });
  assert.deepEqual(sent.reply, { ...answer, duplicates: [] });
  assert.equal(sent.send.route, "claude-code");
  assert.deepEqual(stages, ["starting", "waiting", "checking"]);
  assert.deepEqual(loadTags(path.join(root, "library")), {}, "nothing is tagged until the person applies tags");

  assert.throws(() => engine.organizerApply([{ key: "nope:x", add: ["testing"] }]), /no longer in the library/);
  engine.organizerApply([{ key: target, add: ["testing"] }]);
  assert.deepEqual(loadTags(path.join(root, "library"))[target], ["testing"]);
  assert.deepEqual(sendableAgents({ prompt: "organize", draft: "organize" }).sort(), ["claude", "codex", "grok"]);
});
