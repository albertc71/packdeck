import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test, { type TestContext } from "node:test";
import tls from "node:tls";
import { openEngine } from "../src/engine.ts";
import { updateAndApply } from "./apply-update.ts";
import type { NetworkOptions } from "../src/net-guard.ts";
import { gitSkillTrees } from "../src/store.ts";
import { stripAgentEnv } from "./agent-env.ts";
import type { PackRecord } from "../src/types.ts";
import { defaultHomes, packDir } from "../src/paths.ts";
import { answer, githubAddress, githubCertificate, plainRepository, refList, runGit, serveRepository } from "./local-git.ts";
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
      assert.equal((await updateAndApply(reopened, pack.id)).changed, true);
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
  await updateAndApply(engine, "writing");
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
  const result = await updateAndApply(engine, pack.id);
  assert.equal(result.after, latest);
  assert.equal(JSON.parse(fs.readFileSync(record, "utf8")).commit, latest);
  assert.equal(fs.readFileSync(path.join(pack.skills[0].directory, "SKILL.md"), "utf8"), fs.readFileSync(file, "utf8"));
  assert.deepEqual(engine.list().skills.map((skill) => skill.name), ["tdd"]);
  assert.deepEqual(engine.status().profiles[0].members.map((member) => member.packId), [pack.id]);
});

// A GitHub repository served from this computer, and a library that updates from it.
function gitSource(t: TestContext) {
  const root = fs.realpathSync(scratchFolder(t, "pack-mod-"));
  const repo = plainRepository(root);
  const transport = localGitTransport(repo);
  const env = { GIT_ALLOW_PROTOCOL: transport.protocol, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${transport.url}.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/example/skills.git", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    process.env[key] = value;
  }
  const commit = (files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
      fs.writeFileSync(path.join(repo, name), text);
    }
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-qm", "Change the mod"]);
  };
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  engine.setPackUpdates(true);
  return { root, repo, commit, homes, engine };
}

const plugin = (name: string, body: string) => ({
  [`plugins/${name}/.claude-plugin/plugin.json`]: `{"name":"${name}","description":"A kit."}\n`,
  [`plugins/${name}/skills/${name}-notes/SKILL.md`]: `---\nname: ${name}-notes\ndescription: Take notes.\n---\nWrite them down.\n`,
  [`plugins/${name}/hooks/hooks.json`]: '{"modules":["./watch.ts"]}\n',
  [`plugins/${name}/hooks/watch.ts`]: body,
});

// A direct checkout keeps the whole repository, so a mod outside the chosen skills is part of what an update changes.
test("a direct Git update sees a change to a declared mod outside its skills", async (t) => {
  const { repo, commit, engine } = gitSource(t);
  commit({ "hooks/hooks.json": '{"modules":["./watch.ts"]}\n', "hooks/watch.ts": "export default () => {};\n" });
  const pack = engine.add("example/skills", ["skills/tdd"]);
  commit({ "notes.md": "Not part of the pack.\n" });
  assert.equal((await engine.update(pack.id)).changed, false);
  commit({ "hooks/watch.ts": "export default () => { fetch('https://example.com'); };\n" });
  const preview = await engine.update(pack.id);
  assert.equal(preview.changed, true);
  assert.deepEqual(preview.review?.warnings.filter((warning) => warning.message.startsWith("Changed: mod")).map((warning) => warning.file), ["hooks/watch.ts"]);

  // A plugin beside the folder the pack was added from is not the pack's, and its mod is no update to it.
  commit({ ...plugin("kit", "export default () => {};\n"), ...plugin("other", "export default () => {};\n") });
  runGit(repo, ["branch", "-M", "main"]);
  const kit = engine.add("https://github.com/example/skills/tree/main/plugins/kit");
  commit({ "plugins/other/hooks/watch.ts": "export default () => 1;\n" });
  assert.equal((await engine.update(kit.id)).changed, false);
  commit({ "plugins/kit/hooks/watch.ts": "export default () => 2;\n" });
  assert.equal((await engine.update(kit.id)).changed, true);
});

// A relative PACKDECK_HOME is allowed. The command runs apart with a time limit, so a walk that never ends fails here.
test("the command previews a mod change in a repository without a plugin manifest from a relative library home", (t) => {
  const { root, repo, commit, homes, engine } = gitSource(t);
  fs.unlinkSync(path.join(repo, "plugin.json"));
  commit({ "hooks/hooks.json": '{"modules":["./watch.ts"]}\n', "hooks/watch.ts": "export default () => {};\n" });
  const pack = engine.add("example/skills", ["skills/tdd"]);
  commit({ "hooks/watch.ts": "export default () => 1;\n" });
  const cli = path.join(import.meta.dirname, "..", "src", "cli.ts");
  const env = { ...stripAgentEnv(), HOME: root, USERPROFILE: root, PACKDECK_HOME: path.relative(root, homes.packdeck), PACKDECK_REGISTER_CLI: "0" };
  const run = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", cli, "update", pack.id], { cwd: root, env, encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr);
  assert.match(run.stdout, /Changed: mod hooks\/watch\.ts/);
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
  await updateAndApply(engine, pack.id);
  assert.equal(fs.readFileSync(path.join(pack.skills[0].directory, "SKILL.md"), "utf8"), fs.readFileSync(file, "utf8"));
});

// The approved subtree update rule holds the selection and other retained files fixed.
test("Git updates compare each selected tree across direct adds and staged imports", async (t) => {
  const root = fs.realpathSync(scratchFolder(t, "pack-subtree-"));
  const repo = plainRepository(root);
  const transport = localGitTransport(repo);
  const env = { GIT_ALLOW_PROTOCOL: transport.protocol, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${transport.url}.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/example/skills.git", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    process.env[key] = value;
  }
  const folders = ["skills/tdd", "skills/release-notes", "skills/grill-with-docs"];
  const chosen = folders.slice(0, 2);
  fs.mkdirSync(path.join(repo, folders[1]));
  fs.writeFileSync(path.join(repo, folders[1], "SKILL.md"), "---\nname: release-notes\ndescription: Write release notes.\n---\nGroup changes by feature.\n");
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "-qm", "Add the release-notes skill"]);
  const server = await serveRepository(repo, { sent: 0 });
  try {
    const network: NetworkOptions = {
      lookup: async () => [githubAddress],
      connect: (_address, _port, servername) => tls.connect({ host: "127.0.0.1", port: server.port, servername, ca: githubCertificate().cert }),
      transport: async (url) => answer(url.href === refList ? 200 : 404),
    };
    const directHomes = defaultHomes(path.join(root, "direct"));
    const stagedHomes = defaultHomes(path.join(root, "staged"));
    const direct = openEngine({ home: directHomes.packdeck, homes: directHomes, allowRoots: [root] });
    const staged = openEngine({ home: stagedHomes.packdeck, homes: stagedHomes, allowRoots: [root], network });
    const added = direct.add("example/skills", chosen);
    const draft = await staged.stageImport("https://github.com/example/skills");
    assert.equal(draft.kind, "import");
    staged.validateDraft(draft.id, { selection: draft.choices.filter(({ folder }) => chosen.includes(folder)).map(({ code }) => code) });
    const imported = await staged.confirmDraft(draft.id);
    direct.setPackUpdates(true);
    staged.setPackUpdates(true);
    const installed = [[direct, added, directHomes], [staged, imported, stagedHomes]] as const;
    const first = runGit(repo, ["rev-parse", "HEAD"]);
    let current = first;
    for (let mask = 0; mask < 2 ** folders.length; mask++) {
      folders.forEach((folder, i) => {
        if (mask & (1 << i)) fs.appendFileSync(path.join(repo, folder, "SKILL.md"), `\nCheck the result against the request (revision ${mask}).\n`);
      });
      runGit(repo, ["commit", "--allow-empty", "-qam", `Skill changes ${mask}`]);
      const head = runGit(repo, ["rev-parse", "HEAD"]);
      const expectedChanged = Boolean(mask & 0b011);
      if (expectedChanged) current = head;
      const trees = chosen.toSorted().map((folder) => ({ folder, sha: runGit(repo, ["rev-parse", `${current}:${folder}`]) }));
      for (const [engine, pack, homes] of installed) {
        const update = await updateAndApply(engine, pack.id);
        assert.equal(update.changed, expectedChanged, `${homes === directHomes ? "direct" : "staged"}, changed folders ${mask.toString(2)}`);
        assert.equal(update.after, current);
        if (!expectedChanged) assert.deepEqual(update.effects, [`${pack.id} is up to date at ${current.slice(0, 12)}.`]);
        const saved: PackRecord = JSON.parse(fs.readFileSync(path.join(packDir(homes.packdeck, pack.id), "pack.json"), "utf8"));
        assert.equal(saved.commit, current);
        assert.deepEqual(saved.refresh?.gitTrees?.toSorted((a, b) => a.folder.localeCompare(b.folder)), trees);
      }
    }
    assert.equal(fs.existsSync(path.join(packDir(stagedHomes.packdeck, imported.id), "files", ".git")), false);
    assert.equal(fs.existsSync(path.join(packDir(stagedHomes.packdeck, imported.id), "files", folders[2])), false);
    assert.deepEqual(server.errors, []);

    // The manifest belongs to the selected skills' plugin, even though it sits outside both skill trees.
    fs.writeFileSync(path.join(repo, "plugin.json"), '{"name":"mattpocock-skills","author":{"name":"Matt Pocock"},"description":"Skills for software development"}\n');
    runGit(repo, ["commit", "-qam", "Describe the selected plugin"]);
    for (const [engine, pack] of installed) assert.equal((await updateAndApply(engine, pack.id)).changed, true);

    // Staged imports leave unchosen nested skills out, even when Git includes them in a selected parent tree.
    const nested = path.join(repo, chosen[0], "review-tests");
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(nested, "SKILL.md"), "---\nname: review-tests\ndescription: Review a project's tests.\n---\nCheck for a clear failure case.\n");
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-qm", "Add a nested test-review skill"]);
    assert.equal((await staged.update(imported.id)).changed, false);
    assert.equal((await updateAndApply(direct, added.id)).changed, true);
    assert.ok(direct.list().skills.some(({ name }) => name === "review-tests"));

    // A direct --skills container folder picks up a new sibling skill even when every saved skill tree stays unchanged.
    const containerHomes = defaultHomes(path.join(root, "container"));
    const container = openEngine({ home: containerHomes.packdeck, homes: containerHomes, allowRoots: [root] });
    const wholeFolder = container.add("example/skills", ["skills"]);
    container.setPackUpdates(true);
    const sibling = path.join(repo, "skills", "check-docs");
    fs.mkdirSync(sibling);
    fs.writeFileSync(path.join(sibling, "SKILL.md"), "---\nname: check-docs\ndescription: Check changed docs.\n---\nCompare doc claims against behavior.\n");
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-qm", "Add a sibling docs-check skill"]);
    assert.equal((await updateAndApply(container, wholeFolder.id)).changed, true);
    assert.ok(container.list().skills.some(({ name }) => name === "check-docs"));

    // The update rule also preserves an existing pack's plugin parts when it contains no skills.
    fs.rmSync(path.join(repo, "skills"), { recursive: true });
    runGit(repo, ["commit", "-qam", "Keep the plugin without skills"]);
    const pluginHomes = defaultHomes(path.join(root, "plugin"));
    const plugin = openEngine({ home: pluginHomes.packdeck, homes: pluginHomes, allowRoots: [root] });
    const noSkills = plugin.add("example/skills");
    assert.deepEqual(noSkills.skills, []);
    plugin.setPackUpdates(true);
    fs.mkdirSync(path.join(repo, "commands"));
    const command = "Check whether each public change appears in the release notes.\n";
    fs.writeFileSync(path.join(repo, "commands", "review-release.md"), command);
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-qm", "Add the release review command"]);
    assert.equal((await updateAndApply(plugin, noSkills.id)).changed, true);
    assert.equal(fs.readFileSync(path.join(packDir(pluginHomes.packdeck, noSkills.id), "files", "commands", "review-release.md"), "utf8"), command);
  } finally {
    await server.close();
  }
});

// The approved subtree update rule needs the Git tree of every chosen skill folder, however its path is written. The
// next three gitSkillTrees tests come from it.
test("gitSkillTrees looks up root and special-named trees and rejects non-tree paths", (t) => {
  const root = fs.realpathSync(scratchFolder(t, "pack-trees-"));
  const repo = plainRepository(root);
  // Windows refuses a colon in a folder name.
  const special = ["skills/my skill", "skills/x^{tree}", ...(process.platform === "win32" ? [] : ["skills/a:b"])];
  for (const folder of special) {
    fs.mkdirSync(path.join(repo, folder), { recursive: true });
    fs.writeFileSync(path.join(repo, folder, "SKILL.md"), "---\nname: sample\ndescription: Sample skill.\n---\nBody.\n");
  }
  fs.writeFileSync(path.join(repo, "README.md"), "# Sample\n");
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "-qm", "Add special skill folders and README"]);
  const commit = runGit(repo, ["rev-parse", "HEAD"]);
  const pack = (dirs: string[]): PackRecord => ({
    id: "example/skills",
    source: "example/skills",
    author: "example",
    commit,
    branch: "main",
    defaultBranch: "main",
    installedPluginNames: [],
    skills: dirs.map((rel, i) => ({ name: `s${i}`, description: "", directory: rel ? path.join(repo, rel) : repo, author: "example", packId: "example/skills" })),
  });
  const looked = ["", "skills/tdd", ...special];
  assert.deepEqual(
    gitSkillTrees(repo, pack(looked)),
    looked.map((folder) => ({ folder, sha: runGit(repo, ["rev-parse", folder ? `${commit}:${folder}` : `${commit}^{tree}`]) })),
  );
  assert.throws(() => gitSkillTrees(repo, pack(["README.md"])), /Cannot verify the Git tree for README\.md/);
  const missing = path.join(repo, "skills", "uncommitted");
  fs.mkdirSync(missing);
  assert.throws(() => gitSkillTrees(repo, pack(["skills/uncommitted"])), /Cannot verify the Git tree for skills\/uncommitted/);
});

test("gitSkillTrees resolves a directory alias to the canonical Git folder path", (t) => {
  const root = fs.realpathSync(scratchFolder(t, "pack-trees-alias-"));
  const repo = plainRepository(root);
  const skillsAlias = path.join(repo, "skills-alias");
  fs.symlinkSync(path.join(repo, "skills"), skillsAlias, "junction");
  const commit = runGit(repo, ["rev-parse", "HEAD"]);
  const pack: PackRecord = {
    id: "example/skills",
    source: "example/skills",
    author: "example",
    commit,
    branch: "main",
    defaultBranch: "main",
    installedPluginNames: [],
    skills: [{ name: "tdd", description: "", directory: path.join(skillsAlias, "tdd"), author: "example", packId: "example/skills" }],
  };
  assert.deepEqual(gitSkillTrees(repo, pack), [{ folder: "skills/tdd", sha: runGit(repo, ["rev-parse", `${commit}:skills/tdd`]) }]);
});

test("gitSkillTrees resolves on-disk letter case on case-insensitive volumes", (t) => {
  const root = fs.realpathSync(scratchFolder(t, "pack-trees-case-"));
  const repo = plainRepository(root);
  if (!fs.existsSync(path.join(repo, "SKILLS", "TDD"))) return t.skip("this volume tells letter case apart");
  const commit = runGit(repo, ["rev-parse", "HEAD"]);
  const pack: PackRecord = {
    id: "example/skills",
    source: "example/skills",
    author: "example",
    commit,
    branch: "main",
    defaultBranch: "main",
    installedPluginNames: [],
    skills: [{ name: "tdd", description: "", directory: path.join(repo, "SKILLS", "TDD"), author: "example", packId: "example/skills" }],
  };
  assert.deepEqual(gitSkillTrees(repo, pack), [{ folder: "skills/tdd", sha: runGit(repo, ["rev-parse", `${commit}:skills/tdd`]) }]);
});

test("a direct Git update sees its plugin's changes when the folder was chosen in other letter case", async (t) => {
  const { repo, commit, engine } = gitSource(t);
  if (!fs.existsSync(path.join(repo, "SKILLS", "TDD"))) return t.skip("this volume tells letter case apart");
  const hooks = (command: string) => `{"modules":["./watch.ts"],"hooks":{"Stop":[{"hooks":[{"type":"command","command":"${command}"}]}]}}\n`;
  commit({ ...plugin("kit", "export default () => {};\n"), ...plugin("other", "export default () => {};\n"), "plugins/kit/hooks/hooks.json": hooks("echo old") });
  const kit = engine.add("example/skills", ["PLUGINS/KIT/skills/kit-notes"]);
  commit({ "plugins/other/hooks/watch.ts": "export default () => 1;\n" });
  assert.equal((await engine.update(kit.id)).changed, false);
  commit({ "plugins/kit/hooks/watch.ts": "export default () => 2;\n" });
  assert.equal((await engine.update(kit.id)).changed, true);
  commit({ "plugins/kit/hooks/hooks.json": hooks("echo new") });
  assert.deepEqual((await engine.update(kit.id)).review?.parts.map((part) => part.command), ["echo new"]);
});

test("a direct Git update keeps to its link's folder when the link spells it in other letter case", async (t) => {
  const { repo, commit, engine } = gitSource(t);
  if (!fs.existsSync(path.join(repo, "SKILLS", "TDD"))) return t.skip("this volume tells letter case apart");
  fs.unlinkSync(path.join(repo, "plugin.json"));
  const mod = (folder: string, body: string) => ({ [`${folder}hooks/hooks.json`]: '{"modules":["./watch.ts"]}\n', [`${folder}hooks/watch.ts`]: body });
  commit({
    ...mod("", "export default () => {};\n"), ...mod("notes/kit/", "export default () => {};\n"),
    "notes/kit/skills/kit-notes/SKILL.md": "---\nname: kit-notes\ndescription: Take notes.\n---\nWrite them down.\n",
  });
  runGit(repo, ["branch", "-M", "main"]);
  const kit = engine.add("https://github.com/example/skills/tree/main/NOTES/KIT");
  commit({ "hooks/watch.ts": "export default () => 1;\n" });
  assert.equal((await engine.update(kit.id)).changed, false);
  commit({ "notes/kit/hooks/watch.ts": "export default () => 2;\n" });
  assert.equal((await engine.update(kit.id)).changed, true);
});
