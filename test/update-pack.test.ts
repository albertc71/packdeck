import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, packDir } from "../src/paths.ts";
import { plainRepository, runGit } from "./local-git.ts";
import { localGitTransport } from "./local-git-transport.ts";
import { scratchFolder } from "./scratch-folder.ts";

// VISION.md and the manual update choice: neither enabling updates nor reopening a pack fetches it.
test("only an enabled Update replaces an unedited library copy", async (t) => {
  for (const enabled of [false, true]) for (const edit of [false, true]) for (const action of ["add", "update"]) {
    const root = fs.realpathSync(scratchFolder(t, "pack-update-"));
    const homes = defaultHomes(root);
    const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
    const source = path.join(root, "writing");
    fs.mkdirSync(source);
    const first = "---\nname: notes\ndescription: Write release notes.\n---\nList changes.\n";
    const latest = first + "Group by feature.\n";
    const local = first + "Use our house style.\n";
    const file = path.join(source, "SKILL.md");
    fs.writeFileSync(file, first);
    const engine = open();
    const pack = engine.add(source);
    const saved = path.join(pack.skills[0].directory, "SKILL.md");
    if (edit) fs.writeFileSync(saved, local);
    fs.writeFileSync(file, latest);
    if (enabled) engine.setPackUpdates(true);
    const reopened = open();
    if (action === "add") reopened.add(source);
    else if (!enabled || edit) await assert.rejects(reopened.update(pack.id), enabled ? /edited locally/ : /Allow pack updates/);
    else {
      assert.equal((await reopened.update(pack.id)).changed, true);
      assert.equal((await reopened.update(pack.id)).changed, false);
    }
    assert.equal(fs.readFileSync(saved, "utf8"), edit ? local : enabled && action === "update" ? latest : first);
    assert.equal(fs.readFileSync(file, "utf8"), latest);
  }
});

// The import selection belongs to the person, not the source's next ordering of choices.
test("updating a folder import keeps the chosen skill and refuses its removal", async (t) => {
  const root = fs.realpathSync(scratchFolder(t, "pack-selection-"));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const source = path.join(root, "writing");
  function skill(name: string) {
    const folder = path.join(source, name);
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, "SKILL.md");
    fs.writeFileSync(file, `---\nname: ${name}\ndescription: Write ${name}.\n---\nUse Markdown.\n`);
    return file;
  }
  const notes = skill("notes");
  skill("reports");
  const draft = engine.stageFolder(source);
  engine.validateDraft(draft.id, { selection: [draft.choices.find((choice) => choice.name === "notes")!.code] });
  engine.confirmDraft(draft.id);
  engine.setPackUpdates(true);
  skill("articles");
  fs.appendFileSync(notes, "Group by feature.\n");
  const latest = fs.readFileSync(notes, "utf8");
  await engine.update("writing");
  const files = path.join(packDir(homes.packdeck, "writing"), "files");
  assert.deepEqual(fs.readdirSync(files), ["notes"]);
  fs.unlinkSync(notes);
  await assert.rejects(engine.update("writing"), /no longer has notes/);
  assert.equal(fs.readFileSync(path.join(files, "notes", "SKILL.md"), "utf8"), latest);
});

// A pack fetched before updates existed must be able to leave its first commit without losing a selection.
test("an older Git checkout updates from its branch without changing profile membership", async (t) => {
  const root = fs.realpathSync(scratchFolder(t, "pack-branch-"));
  const repo = plainRepository(root);
  // The update fetches the pack's recorded commit, which the commit below leaves without a branch. GitHub serves such
  // reachable commits; on Windows this transport speaks Git's protocol version 0, which refuses them unless allowed.
  runGit(repo, ["config", "uploadpack.allowReachableSHA1InWant", "true"]);
  const transport = localGitTransport(repo);
  const env = { GIT_ALLOW_PROTOCOL: transport.protocol, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${transport.url}.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/example/skills.git", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    process.env[key] = value;
  }
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add("example/skills", ["skills/tdd"]);
  const record = path.join(packDir(homes.packdeck, pack.id), "pack.json");
  delete pack.refresh;
  fs.writeFileSync(record, JSON.stringify(pack));
  engine.createProfile("testing");
  engine.addToProfile("testing", pack.id);
  const file = path.join(repo, "skills/tdd/SKILL.md");
  fs.appendFileSync(file, "\nRun the failing test first.\n");
  runGit(repo, ["commit", "-am", "Clarify test order"]);
  const latest = runGit(repo, ["rev-parse", "HEAD"]);
  engine.setPackUpdates(true);
  const result = await engine.update(pack.id);
  assert.equal(result.after, latest);
  assert.equal(JSON.parse(fs.readFileSync(record, "utf8")).commit, latest);
  assert.equal(fs.readFileSync(path.join(pack.skills[0].directory, "SKILL.md"), "utf8"), fs.readFileSync(file, "utf8"));
  assert.deepEqual(engine.list().skills.map((skill) => skill.name), ["tdd"]);
  assert.deepEqual(engine.status().profiles[0].members.map((member) => member.packId), [pack.id]);
});

// Direct folder updates must use the original folder, even if an alias in the path later moves.
test("a folder added through a link keeps its source and library id", async (t) => {
  const root = fs.realpathSync(scratchFolder(t, "pack-alias-"));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const original = path.join(root, "original", "writing");
  const alias = path.join(root, "projects");
  fs.mkdirSync(original, { recursive: true });
  const file = path.join(original, "SKILL.md");
  fs.writeFileSync(file, "---\nname: notes\ndescription: Write release notes.\n---\nList changes.\n");
  fs.symlinkSync(path.dirname(original), alias, "junction");
  const pack = engine.add(path.join(alias, "writing"));
  assert.equal(pack.id, "writing");
  fs.unlinkSync(alias);
  fs.appendFileSync(file, "Group by feature.\n");
  engine.setPackUpdates(true);
  await engine.update(pack.id);
  assert.equal(fs.readFileSync(path.join(pack.skills[0].directory, "SKILL.md"), "utf8"), fs.readFileSync(file, "utf8"));
});

// PACK-394: a pack taken from part of a monorepo must not report an update when only other folders changed.
test("a Git pack updates only when a chosen skill's folder changed, not when the repository's HEAD moved", async (t) => {
  const root = fs.realpathSync(scratchFolder(t, "pack-subtree-"));
  const repo = plainRepository(root);
  const transport = localGitTransport(repo);
  const env = { GIT_ALLOW_PROTOCOL: transport.protocol, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${transport.url}.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/example/skills.git", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    process.env[key] = value;
  }
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add("example/skills", ["skills/tdd"]);
  const record = path.join(packDir(homes.packdeck, pack.id), "pack.json");
  const first = runGit(repo, ["rev-parse", "HEAD"]);
  engine.setPackUpdates(true);

  fs.appendFileSync(path.join(repo, "skills/grill-with-docs/SKILL.md"), "\nAsk one question at a time.\n");
  runGit(repo, ["commit", "-qam", "Change a skill this pack did not choose"]);
  const unrelated = await engine.update(pack.id);
  assert.equal(unrelated.changed, false);
  assert.equal(JSON.parse(fs.readFileSync(record, "utf8")).commit, first);

  fs.appendFileSync(path.join(repo, "skills/tdd/SKILL.md"), "\nRun the failing test first.\n");
  runGit(repo, ["commit", "-qam", "Change the chosen skill"]);
  const latest = runGit(repo, ["rev-parse", "HEAD"]);
  const related = await engine.update(pack.id);
  assert.equal(related.changed, true);
  assert.equal(related.after, latest);
  assert.equal(JSON.parse(fs.readFileSync(record, "utf8")).commit, latest);
  assert.equal(fs.readFileSync(path.join(pack.skills[0].directory, "SKILL.md"), "utf8"), fs.readFileSync(path.join(repo, "skills/tdd/SKILL.md"), "utf8"));
});
