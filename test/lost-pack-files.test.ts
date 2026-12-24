// Intent: when a library pack's record is there but its files are gone, adding the pack again from the same source
// puts the files back, or says plainly that it did not (README.md, VISION.md).
// VISION.md: Packdeck changes only what it can match to its own record, never overwrites hand-edited files or follows
// a link in the library, and one engine serves both the packdeck command and the desktop app.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { builtinPackFiles, PACKDECK_TOOLS_ID } from "../src/builtin-packs.ts";
import { openEngine } from "../src/engine.ts";
import type { NetworkOptions } from "../src/net-guard.ts";
import { defaultHomes, libraryRoot, packDir, packFilesRoot } from "../src/paths.ts";
import { PackdeckError } from "../src/store.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { answer, githubAddress, githubCertificate, plainRepository, refList, runGit, serveRepository } from "./local-git.ts";
import { localGitTransport } from "./local-git-transport.ts";
import { contents, redirector } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/cli.ts");
const skillText = (name: string, body = "Follow the project instructions first.") =>
  `---\nname: ${name}\ndescription: The team's ${name} steps\n---\n\n${body}\n`;

function writeSkill(folder: string, name: string, body?: string): string {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "SKILL.md"), skillText(name, body));
  fs.writeFileSync(path.join(folder, "checklist.md"), "## Checklist\n");
  return folder;
}

function setup(t: TestContext) {
  const root = fs.realpathSync(scratchFolder(t, "packdeck-lost-files-"));
  const homes = defaultHomes(root);
  for (const home of [homes.packdeck, homes.claude, homes.codex]) fs.mkdirSync(home, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const published = (profile: string) => {
    const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", `pd-${profile.toLowerCase()}`);
    if (!fs.existsSync(plugin)) return [];
    const roots = fs.readdirSync(plugin).filter((name) => name === "skills" || name.endsWith("-skills"));
    const folders = roots.flatMap((name) =>
      fs.readdirSync(path.join(plugin, name)).filter((folder) => fs.readdirSync(path.join(plugin, name, folder)).length > 0),
    );
    return [...new Set(folders)].sort();
  };
  const bringing = {
    add: (source: string) => engine.add(source),
    import: (source: string) => {
      const draft = engine.stageFolder(source);
      try {
        engine.validateDraft(draft.id, { selection: draft.choices.map((choice) => choice.code) });
        return engine.confirmDraft(draft.id);
      } catch (error) {
        try { engine.cancelDraft(draft.id); } catch {}
        throw error;
      }
    },
  };
  return { root, homes, engine, published, bringing };
}

type LossShape = "files deleted" | "files emptied" | "empty subfolders" | "partial loss" | "unexpected sibling";
type SiblingState = "intact" | "files deleted" | "whole pack lost";

// Bounded check of one rule on the real engine: whenever a copied library pack's pack.json is there while its files
// folder is gone (missing, empty, or holding only empty directories), adding it again from the same source—by packdeck
// add or through Add link or folder, with its profile off or on, and while another pack is intact, missing its files or
// wholly lost—puts its files back and the next switch publishes every skill, unless the source brings a name the
// profile holds elsewhere or drops a skill an active profile holds by name. Adding from a different folder with the
// same name, or when files remain beside a missing skill or unexpected entries sit beside pack.json, is refused plainly
// and leaves the library unchanged.
test("bounded check: restoring a pack whose record is there and files are gone across loss shapes, profile states, sibling losses and both add paths", (t) => {
  const { root, homes, engine, published, bringing } = setup(t);
  const claude = homes.skillRoots.find((item) => item.id === "claude")!.path;
  writeSkill(path.join(claude, "release-notes"), "release-notes");
  const handbook = path.join(root, "sources", "handbook");
  const houseRules = path.join(root, "sources", "house-rules");
  const otherHandbook = path.join(root, "other", "handbook");
  const aliasParent = path.join(root, "alias");
  writeSkill(path.join(handbook, "skills", "api-design"), "api-design");
  writeSkill(path.join(handbook, "skills", "commit-messages"), "commit-messages");
  writeSkill(path.join(houseRules, "skills", "pull-requests"), "pull-requests");
  writeSkill(path.join(otherHandbook, "skills", "api-design"), "api-design", "Different source body.");
  fs.symlinkSync(path.join(root, "sources"), aliasParent, process.platform === "win32" ? "junction" : "dir");

  engine.add(handbook);
  engine.add(houseRules);
  engine.scan();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "installed:claude", "release-notes", "release-notes");
  engine.addToProfile("Daily", "handbook");
  engine.addToProfile("Daily", "house-rules", "pull-requests");

  const shapes: LossShape[] = ["files deleted", "files emptied", "empty subfolders", "partial loss", "unexpected sibling"];
  const siblings: SiblingState[] = ["intact", "files deleted", "whole pack lost"];
  const ways = Object.entries(bringing);
  const packFolder = (id: string) => packDir(homes.packdeck, id);
  const filesFolder = (id: string) => packFilesRoot(homes.packdeck, id);

  let cases = 0;
  let version = 0;
  for (const shape of shapes) for (const on of [false, true]) for (const sibling of siblings) for (const [way, bring] of ways) {
    cases += 1;
    const label = `${shape}, Daily ${on ? "on" : "off"}, house-rules ${sibling}, via ${way}`;
    fs.rmSync(packFolder("handbook"), { recursive: true, force: true });
    fs.rmSync(packFolder("house-rules"), { recursive: true, force: true });
    engine.add(handbook);
    engine.add(houseRules);
    if (on) engine.on("Daily");
    else engine.off("Daily");

    if (sibling === "files deleted") fs.rmSync(filesFolder("house-rules"), { recursive: true });
    else if (sibling === "whole pack lost") fs.rmSync(packFolder("house-rules"), { recursive: true });

    if (shape === "files deleted") {
      fs.rmSync(filesFolder("handbook"), { recursive: true });
    } else if (shape === "files emptied") {
      for (const entry of fs.readdirSync(filesFolder("handbook"))) {
        fs.rmSync(path.join(filesFolder("handbook"), entry), { recursive: true });
      }
    } else if (shape === "empty subfolders") {
      for (const name of ["api-design", "commit-messages"]) {
        fs.rmSync(path.join(filesFolder("handbook"), "skills", name), { recursive: true });
      }
    } else if (shape === "partial loss") {
      fs.rmSync(path.join(filesFolder("handbook"), "skills", "api-design"), { recursive: true });
    } else if (shape === "unexpected sibling") {
      fs.rmSync(filesFolder("handbook"), { recursive: true });
      fs.writeFileSync(path.join(packFolder("handbook"), "notes.txt"), "kept by user\n");
    }

    const beforeSnapshot = contents(packFolder("handbook"));
    const updatedBody = `Restored version ${version += 1}.`;
    fs.writeFileSync(path.join(handbook, "skills", "api-design", "SKILL.md"), skillText("api-design", updatedBody));

    if (shape === "partial loss") {
      assert.throws(() => bring(handbook), /missing files for api-design.*did not overwrite/i, label);
      if (way === "add") {
        assert.throws(() => engine.add(handbook, ["skills/api-design"]), /missing files for api-design.*did not overwrite/i, `${label} --skills`);
      }
      assert.deepEqual(contents(packFolder("handbook")), beforeSnapshot, `${label}: library unchanged`);
      continue;
    }
    if (shape === "unexpected sibling") {
      assert.throws(() => bring(handbook), /unexpected entries beside pack\.json.*did not replace/i, label);
      assert.deepEqual(contents(packFolder("handbook")), beforeSnapshot, `${label}: library unchanged`);
      continue;
    }

    assert.throws(() => bring(otherHandbook), /already in the library.*did not replace it from a different source/i, `${label}: different source`);
    assert.deepEqual(contents(packFolder("handbook")), beforeSnapshot, `${label}: different source leaves library unchanged`);

    // A profile that is off keeps no name from a wholly lost library pack, while installed skills stay taken.
    const takenNames = sibling === "whole pack lost" && !on ? ["release-notes"] : ["release-notes", "pull-requests"];
    for (const clash of takenNames) {
      const clashDir = path.join(handbook, "skills", clash);
      writeSkill(clashDir, clash);
      assert.throws(() => bring(handbook), new RegExp(`Daily already holds a skill named ${clash}`), `${label}: clash ${clash}`);
      assert.deepEqual(contents(packFolder("handbook")), beforeSnapshot, `${label}: clash ${clash} leaves library unchanged`);
      fs.rmSync(clashDir, { recursive: true });
    }

    const sourceArg = cases % 2 === 0 ? path.join(aliasParent, "handbook") : handbook;
    const restored = bring(sourceArg);
    assert.equal(restored.source, handbook, `${label}: preserves recorded source`);
    const restoredFile = path.join(filesFolder("handbook"), "skills", "api-design", "SKILL.md");
    assert.equal(fs.readFileSync(restoredFile, "utf8"), skillText("api-design", updatedBody), `${label}: restored bytes`);
    assert.equal(fs.existsSync(path.join(filesFolder("handbook"), "skills", "commit-messages", "SKILL.md")), true, `${label}: second skill back`);

    if (sibling !== "intact") bring(houseRules);
    const { effects } = engine.on("Daily");
    assert.deepEqual(published("Daily"), ["api-design", "commit-messages", "pull-requests", "release-notes"], `${label}: published`);
    assert.deepEqual(effects.filter((line) => line.includes(": left out ")), [], `${label}: no left-out notices`);
    assert.deepEqual(fs.readdirSync(homes.packdeck).filter((name) => name.startsWith(".pack-retired-") || name.startsWith(".import-") || name.startsWith(".publish-")), [], `${label}: no scratch left behind`);
  }
  assert.equal(cases, 60);

  // An active profile holding a skill by name refuses restoration when the source no longer has that skill.
  fs.rmSync(packFolder("handbook"), { recursive: true, force: true });
  fs.rmSync(packFolder("house-rules"), { recursive: true, force: true });
  engine.add(handbook);
  engine.add(houseRules);
  engine.on("Daily");
  fs.rmSync(filesFolder("house-rules"), { recursive: true });
  const beforeMissing = contents(packFolder("house-rules"));
  fs.rmSync(path.join(houseRules, "skills", "pull-requests"), { recursive: true });
  writeSkill(path.join(houseRules, "skills", "issue-triage"), "issue-triage");
  for (const [way, bring] of ways) {
    assert.throws(() => bring(houseRules), /no skill pull-requests in house-rules/, `missing held skill via ${way}`);
    assert.deepEqual(contents(packFolder("house-rules")), beforeMissing, `missing held skill via ${way} leaves library unchanged`);
  }
});

// Intent: restoring a GitHub pack whose files folder was deleted works for both packdeck add and Add link or folder
// (including cross-way restore, branches, pinned commits, subpaths and --skills), while a mismatched branch or partial
// loss is refused plainly.
test("GitHub packs restore lost files across branches, pinned commits, subpaths, --skills and both add paths, and refuse mismatched versions or partial loss", async (t) => {
  const root = fs.realpathSync(scratchFolder(t, "packdeck-lost-git-"));
  const repo = plainRepository(root);
  runGit(repo, ["config", "uploadpack.allowReachableSHA1InWant", "true"]);
  const defaultBranch = runGit(repo, ["branch", "--show-current"]);
  writeSkill(path.join(repo, "skills", "pdf"), "pdf", "First commit pdf.");
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "-qm", "Add pdf skill"]);
  const firstSha = runGit(repo, ["rev-parse", "HEAD"]);
  writeSkill(path.join(repo, "skills", "pdf"), "pdf", "Second commit pdf.");
  runGit(repo, ["commit", "-qam", "Update pdf skill"]);
  runGit(repo, ["checkout", "-qb", "feature/name"]);
  writeSkill(path.join(repo, "skills", "branch-only"), "branch-only", "Feature branch skill.");
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "-qm", "Add feature branch skill"]);
  runGit(repo, ["checkout", "-q", defaultBranch]);

  const transport = localGitTransport(repo);
  const env = {
    GIT_ALLOW_PROTOCOL: transport.protocol,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${transport.url}.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/example/skills.git",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    process.env[key] = value;
  }

  const server = await serveRepository(repo, { sent: 0 });
  try {
    const network: NetworkOptions = {
      lookup: async () => [githubAddress],
      connect: (_address, _port, servername) => tls.connect({ host: "127.0.0.1", port: server.port, servername, ca: githubCertificate().cert }),
      transport: async (url) => answer(url.href === refList ? 200 : 404),
    };
    const homes = defaultHomes(path.join(root, "home"));
    for (const dir of [homes.packdeck, homes.claude, homes.codex]) fs.mkdirSync(dir, { recursive: true });
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], network, registerWithCli: false });

    // 1. Direct add on default branch -> delete files/ -> restore via shorthand, URL, and tree/main, and reject wrong branch.
    const added = engine.add("example/skills");
    engine.createProfile("GitDaily");
    engine.addToProfile("GitDaily", added.id);
    engine.on("GitDaily");
    const files = packFilesRoot(homes.packdeck, added.id);
    for (const source of ["example/skills", "https://github.com/example/skills", `https://github.com/example/skills/tree/${defaultBranch}`]) {
      fs.rmSync(files, { recursive: true });
      assert.throws(() => engine.add("https://github.com/example/skills/tree/feature/name"), /already added/);
      assert.equal(fs.existsSync(files), false);
      const restored = engine.add(source);
      assert.equal(restored.id, "example/skills");
      assert.equal(fs.existsSync(path.join(files, "skills", "tdd", "SKILL.md")), true);
      const { effects } = engine.on("GitDaily");
      assert.deepEqual(effects.filter((line) => line.includes(": left out ")), []);
    }

    // 2. Partial loss inside Git pack refuses plainly without overwriting remaining files.
    fs.rmSync(path.join(files, "skills", "tdd"), { recursive: true });
    const keptPdf = fs.readFileSync(path.join(files, "skills", "pdf", "SKILL.md"), "utf8");
    assert.throws(() => engine.add("example/skills"), /missing files for tdd.*did not overwrite/i);
    assert.equal(fs.readFileSync(path.join(files, "skills", "pdf", "SKILL.md"), "utf8"), keptPdf);

    // 3. Cross-way restore: added via packdeck add, restored via Add link or folder (stageImport), refusing wrong branch.
    fs.rmSync(files, { recursive: true });
    await assert.rejects(engine.stageImport("https://github.com/example/skills/tree/feature/name"), /different source/i);
    const draft = await engine.stageImport("https://github.com/example/skills");
    assert.equal(draft.kind, "import");
    engine.validateDraft(draft.id, { selection: draft.choices.map((choice) => choice.code) });
    engine.confirmDraft(draft.id);
    assert.equal(fs.existsSync(path.join(files, "skills", "tdd", "SKILL.md")), true);

    // 4. Reverse cross-way restore: restored via packdeck add after stageImport.
    fs.rmSync(files, { recursive: true });
    engine.add("https://github.com/example/skills");
    assert.equal(fs.existsSync(path.join(files, "skills", "tdd", "SKILL.md")), true);

    // 5. Pinned commit with subpath restores that exact commit's bytes.
    const pinned = engine.add(`https://github.com/example/skills/tree/${firstSha}/skills/pdf`);
    const pinnedFiles = packFilesRoot(homes.packdeck, pinned.id);
    fs.rmSync(pinnedFiles, { recursive: true });
    assert.throws(() => engine.add(`https://github.com/example/skills/tree/${defaultBranch}/skills/pdf`), /already added/);
    engine.add(`https://github.com/example/skills/tree/${firstSha}/skills/pdf`);
    assert.match(fs.readFileSync(path.join(pinnedFiles, "skills", "pdf", "SKILL.md"), "utf8"), /First commit pdf/);

    // 6. Slashed branch restores that exact branch and preserves --skills narrowing.
    const narrowedHomes = defaultHomes(path.join(root, "narrowed"));
    const narrowed = openEngine({ home: narrowedHomes.packdeck, homes: narrowedHomes, allowRoots: [root], registerWithCli: false });
    const branchPack = narrowed.add("https://github.com/example/skills/tree/feature/name", ["skills/branch-only"]);
    const branchFiles = packFilesRoot(narrowedHomes.packdeck, branchPack.id);
    fs.rmSync(branchFiles, { recursive: true });
    assert.throws(() => narrowed.add(`https://github.com/example/skills/tree/${defaultBranch}`), /already added/);
    const restoredBranch = narrowed.add("https://github.com/example/skills/tree/feature/name");
    assert.deepEqual(restoredBranch.skills.map((skill) => skill.name), ["branch-only"]);
    assert.match(fs.readFileSync(path.join(branchFiles, "skills", "branch-only", "SKILL.md"), "utf8"), /Feature branch skill/);
  } finally {
    await server.close();
  }
});

// Intent: built-in packs and 0-skill plugin packs also restore lost files, while AI-built packs refuse a folder with
// the same id and partial loss on built-in packs refuses plainly.
test("built-in packs and 0-skill plugin packs restore lost files, and AI-built packs refuse local folders", (t) => {
  const { root, homes, engine, published } = setup(t);

  // Built-in pack: missing files and emptied files restore; partial loss refuses plainly.
  engine.add(PACKDECK_TOOLS_ID);
  engine.createProfile("Tools");
  engine.addToProfile("Tools", PACKDECK_TOOLS_ID);
  engine.on("Tools");
  const builtinFiles = packFilesRoot(homes.packdeck, PACKDECK_TOOLS_ID);
  for (const mode of ["deleted", "emptied"] as const) {
    if (mode === "deleted") fs.rmSync(builtinFiles, { recursive: true });
    else for (const entry of fs.readdirSync(builtinFiles)) fs.rmSync(path.join(builtinFiles, entry), { recursive: true });
    engine.add(PACKDECK_TOOLS_ID);
    assert.equal(fs.readFileSync(path.join(builtinFiles, "packdeck-build", "SKILL.md"), "utf8"), builtinPackFiles(PACKDECK_TOOLS_ID)!["packdeck-build/SKILL.md"]);
    const { effects } = engine.on("Tools");
    assert.deepEqual(published("Tools"), ["packdeck-build", "packdeck-change"]);
    assert.deepEqual(effects.filter((line) => line.includes(": left out ")), []);
  }
  fs.rmSync(path.join(builtinFiles, "packdeck-build"), { recursive: true });
  assert.throws(() => engine.add(PACKDECK_TOOLS_ID), /missing files for packdeck-build.*did not overwrite/i);

  // 0-skill plugin pack (command only): deleting or emptying files/ restores the command file.
  const cmdPack = path.join(root, "ops-commands");
  fs.mkdirSync(path.join(cmdPack, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(cmdPack, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "ops-commands" }));
  fs.mkdirSync(path.join(cmdPack, "commands"), { recursive: true });
  fs.writeFileSync(path.join(cmdPack, "commands", "deploy.md"), "---\ndescription: Deploy\n---\nRun deploy.\n");
  engine.add(cmdPack);
  const cmdFiles = packFilesRoot(homes.packdeck, "ops-commands");
  for (const mode of ["deleted", "emptied"] as const) {
    if (mode === "deleted") fs.rmSync(cmdFiles, { recursive: true });
    else for (const entry of fs.readdirSync(cmdFiles)) fs.rmSync(path.join(cmdFiles, entry), { recursive: true });
    engine.add(cmdPack);
    assert.match(fs.readFileSync(path.join(cmdFiles, "commands", "deploy.md"), "utf8"), /Run deploy\./);
  }

  // AI-built pack: deleting files/ refuses a local folder that collides with its id.
  if (process.platform !== "win32") {
    const builtDraft = engine.stageBuild("A skill that writes release notes", ["claude"], "skill") as { id: string };
    engine.validateDraft(builtDraft.id, JSON.stringify({
      name: "release-notes",
      description: "Writes release notes from git log.",
      files: [{ path: "release-notes/SKILL.md", text: skillText("release-notes") }],
    }));
    const built = engine.confirmDraft(builtDraft.id) as { id: string };
    const builtFiles = packFilesRoot(homes.packdeck, built.id);
    fs.rmSync(builtFiles, { recursive: true });
    const collidingFolder = path.join(root, built.id);
    writeSkill(path.join(collidingFolder, "skills", "release-notes"), "release-notes");
    assert.throws(() => engine.add(collidingFolder), /built with AI and its files are gone/i);
    assert.throws(() => engine.stageFolder(collidingFolder), /built with AI and its files are gone/i);
    assert.equal(fs.existsSync(builtFiles), false);
  }
});

// VISION.md: Packdeck never follows a link or overwrites a non-directory or unreadable files entry, and never swaps
// through a library or pack folder that becomes a link mid-restore.
test("refuses linked, non-directory or unreadable files entries and refuses symlink swaps during restore", (t) => {
  const { root, homes, engine, bringing } = setup(t);
  const source = path.join(root, "handbook");
  writeSkill(path.join(source, "skills", "api-design"), "api-design");
  engine.add(source);
  const files = packFilesRoot(homes.packdeck, "handbook");

  // 1. files replaced by a symlink to an outside directory.
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret.txt"), "keep\n");
  fs.rmSync(files, { recursive: true });
  fs.symlinkSync(outside, files, process.platform === "win32" ? "junction" : "dir");
  for (const [way, bring] of Object.entries(bringing)) {
    assert.throws(() => bring(source), /not a plain pack folder/, `symlink files via ${way}`);
    assert.equal(fs.lstatSync(files).isSymbolicLink(), true, `symlink stays via ${way}`);
    assert.equal(fs.readFileSync(path.join(outside, "secret.txt"), "utf8"), "keep\n");
  }
  fs.unlinkSync(files);

  // 2. files replaced by a regular file.
  fs.writeFileSync(files, "handwritten file\n");
  for (const [way, bring] of Object.entries(bringing)) {
    assert.throws(() => bring(source), /file where its files folder belongs.*did not replace/i, `regular file via ${way}`);
    assert.equal(fs.readFileSync(files, "utf8"), "handwritten file\n");
  }
  fs.unlinkSync(files);

  // 3. files unreadable (chmod 000).
  if (!readsEverything) {
    fs.mkdirSync(files);
    const reopen = denyRead(files);
    try {
      for (const [way, bring] of Object.entries(bringing)) {
        assert.throws(() => bring(source), /could not read handbook's files folder/i, `unreadable files via ${way}`);
      }
    } finally {
      reopen();
    }
    fs.rmSync(files, { recursive: true });
  }

  // 4. Mid-restore symlink swaps at library and pack levels for both add and import.
  for (const level of ["library", "pack"] as const) {
    for (const way of ["add", "import"] as const) {
      for (const stage of ["before the command", "after staging the record", "after the older copy moved aside"] as const) {
        const base = fs.realpathSync(scratchFolder(t, "packdeck-swap-restore-"));
        const swapHomes = defaultHomes(base);
        const swapEngine = openEngine({ home: swapHomes.packdeck, homes: swapHomes, allowRoots: [base, root], registerWithCli: false });
        swapEngine.add(source);
        const swapSlot = packDir(swapHomes.packdeck, "handbook");
        fs.rmSync(packFilesRoot(swapHomes.packdeck, "handbook"), { recursive: true });
        const older = contents(swapSlot);
        const draftId = way === "import" ? (() => {
          const d = swapEngine.stageFolder(source);
          swapEngine.validateDraft(d.id, { selection: d.choices.map((c) => c.code) });
          return d.id;
        })() : undefined;

        const linkTarget = level === "library" ? libraryRoot(swapHomes.packdeck) : swapSlot;
        const moved = path.join(base, "moved");
        if (level === "pack" && stage === "after the older copy moved aside") {
          fs.mkdirSync(moved);
          fs.writeFileSync(path.join(moved, "NOTES.md"), "not Packdeck's\n");
        }
        const { redirect, after, held } = redirector(t, linkTarget, moved);
        if (stage === "before the command") redirect();
        else if (stage === "after staging the record") {
          const prefix = way === "add" ? ".import-" : ".publish-";
          after("writeFileSync", (file) => file.includes(prefix) && path.basename(file).startsWith(".pack.json."));
        } else {
          after("renameSync", (file) => file === swapSlot);
        }

        let failure: unknown;
        try {
          if (way === "add") swapEngine.add(source);
          else swapEngine.confirmDraft(draftId!);
        } catch (error) {
          failure = error;
        }
        t.mock.restoreAll();
        const label = `${level} ${way} ${stage}`;
        assert.ok(held(), `${label}: link swap triggered`);
        assert.equal(fs.lstatSync(linkTarget, { throwIfNoEntry: false })?.isSymbolicLink(), true, `${label}: link stays`);
        assert.deepEqual(contents(moved), held(), `${label}: nothing changed behind link`);
        assert.ok(failure instanceof PackdeckError, `${label}: threw PackdeckError: ${String(failure)}`);
        if (stage === "after the older copy moved aside") {
          const kept = /; Packdeck kept the older copy of handbook as (\.pack-retired-[0-9a-f-]+) in its own folder: /.exec(failure.message);
          assert.ok(kept, `${label}: names retired copy: ${failure.message}`);
          assert.deepEqual(contents(path.join(swapHomes.packdeck, kept[1])), older, `${label}: retired copy intact`);
        }
      }
    }
  }

  // 5. Files reappearing between stage/validate and confirm are not overwritten.
  const raceBase = fs.realpathSync(scratchFolder(t, "packdeck-race-restore-"));
  const raceHomes = defaultHomes(raceBase);
  const raceEngine = openEngine({ home: raceHomes.packdeck, homes: raceHomes, allowRoots: [raceBase, root], registerWithCli: false });
  raceEngine.add(source);
  const raceFiles = packFilesRoot(raceHomes.packdeck, "handbook");
  fs.rmSync(raceFiles, { recursive: true });
  const racedDraft = raceEngine.stageFolder(source);
  raceEngine.validateDraft(racedDraft.id, { selection: racedDraft.choices.map((c) => c.code) });
  fs.mkdirSync(path.join(raceFiles, "skills", "api-design"), { recursive: true });
  fs.writeFileSync(path.join(raceFiles, "skills", "api-design", "SKILL.md"), skillText("api-design", "Restored manually."));
  assert.throws(() => raceEngine.confirmDraft(racedDraft.id), /pack already exists/);
  assert.equal(fs.readFileSync(path.join(raceFiles, "skills", "api-design", "SKILL.md"), "utf8"), skillText("api-design", "Restored manually."));

  // 6. Intact pack with local edit stays untouched by add and refused with "pack already exists" by stageFolder.
  const intactBase = fs.realpathSync(scratchFolder(t, "packdeck-intact-"));
  const intactHomes = defaultHomes(intactBase);
  const intactEngine = openEngine({ home: intactHomes.packdeck, homes: intactHomes, allowRoots: [intactBase, root], registerWithCli: false });
  intactEngine.add(source);
  const savedSkill = path.join(packFilesRoot(intactHomes.packdeck, "handbook"), "skills", "api-design", "SKILL.md");
  fs.writeFileSync(savedSkill, skillText("api-design", "Local hand edit."));
  intactEngine.add(source);
  assert.equal(fs.readFileSync(savedSkill, "utf8"), skillText("api-design", "Local hand edit."));
  assert.throws(() => intactEngine.stageFolder(source), /^PackdeckError: pack already exists$|pack already exists/);
});

// End-to-end CLI reproduction: pack.json remains while files/ is deleted under an active profile.
test("packdeck CLI restores lost files from the same folder and refuses different folder or partial loss", (t) => {
  const root = fs.realpathSync(scratchFolder(t, "packdeck-cli-lost-files-"));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PACKDECK_HOME: path.join(root, "packdeck"),
    PACKDECK_CLAUDE_HOME: path.join(root, "claude"),
    PACKDECK_CODEX_HOME: path.join(root, "codex"),
    PACKDECK_GEMINI_HOME: path.join(root, "gemini"),
    PACKDECK_GROK_HOME: path.join(root, "grok"),
    PACKDECK_AGENTS_SKILLS: path.join(root, "agents-skills"),
    PACKDECK_GEMINI_SKILLS: path.join(root, "gemini-skills"),
    PACKDECK_CURSOR_SKILLS: path.join(root, "cursor-skills"),
    PACKDECK_CURSOR_SYSTEM_SKILLS: path.join(root, "cursor-system"),
    PACKDECK_PI_SKILLS: path.join(root, "pi-skills"),
    PACKDECK_REGISTER_CLI: "0",
  };
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", cli, ...args], { encoding: "utf8", env, stdio: ["pipe", "pipe", "pipe"] });

  const handbook = path.join(root, "handbook");
  const other = path.join(root, "other", "handbook");
  writeSkill(path.join(handbook, "skills", "api-design"), "api-design");
  writeSkill(path.join(handbook, "skills", "commit-messages"), "commit-messages");
  writeSkill(path.join(other, "skills", "api-design"), "api-design", "Other copy.");

  for (const step of [["add", handbook], ["profile", "create", "Daily"], ["profile", "add", "Daily", "--pack", "handbook"], ["on", "Daily"]]) {
    const res = run(...step);
    assert.equal(res.status, 0, `${step.join(" ")}: ${res.stderr}`);
  }

  const files = packFilesRoot(env.PACKDECK_HOME!, "handbook");
  fs.rmSync(files, { recursive: true });

  // Confirm switch names the missing file before restore.
  const beforeSwitch = run("on", "Daily", "--json");
  assert.equal(beforeSwitch.status, 0, beforeSwitch.stderr);
  assert.match(beforeSwitch.stdout, /left out the skill api-design from handbook; Packdeck could not read .*ENOENT/);

  // Adding a different folder with the same name refuses plainly.
  const wrong = run("add", other);
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /different source/i);
  assert.equal(fs.existsSync(files), false);

  // Adding the same folder puts the files back and the next switch publishes both skills cleanly.
  const restored = run("add", handbook, "--json");
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(fs.existsSync(path.join(files, "skills", "api-design", "SKILL.md")), true);

  const afterSwitch = run("on", "Daily", "--json");
  assert.equal(afterSwitch.status, 0, afterSwitch.stderr);
  assert.doesNotMatch(afterSwitch.stdout, /left out/);
  const pluginSkills = path.join(env.PACKDECK_HOME!, "generated", "marketplace", "plugins", "pd-daily", "skills");
  assert.deepEqual(fs.readdirSync(pluginSkills).sort(), ["api-design", "commit-messages"]);

  // Partial loss: deleting one skill while another remains refuses plainly without overwriting.
  fs.rmSync(path.join(files, "skills", "api-design"), { recursive: true });
  const partial = run("add", handbook);
  assert.notEqual(partial.status, 0);
  assert.match(partial.stderr, /missing files for api-design.*did not overwrite/i);
  assert.equal(fs.existsSync(path.join(files, "skills", "api-design")), false);
  assert.equal(fs.existsSync(path.join(files, "skills", "commit-messages", "SKILL.md")), true);
});
