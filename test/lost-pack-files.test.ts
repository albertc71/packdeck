// Intent: when a library pack's record is there but its files are gone, adding the pack again from the same source
// puts the files back, or says plainly that it did not (README.md, VISION.md).
// VISION.md: Packdeck changes only what it can match to its own record, never overwrites hand-edited files or follows
// a link in the library, and one engine serves both the packdeck command and the desktop app.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { builtinPackFiles, PACKDECK_TOOLS_ID } from "../src/builtin-packs.ts";
import { codeViews } from "../src/code-views.ts";
import { openEngine } from "../src/engine.ts";
import type { ImportDraft } from "../src/import-draft.ts";
import type { NetworkOptions, ResolvedAddress, TransportResponse } from "../src/net-guard.ts";
import { defaultHomes, libraryRoot, packDir, packFilesRoot } from "../src/paths.ts";
import { recoverPluginWrites } from "../src/plugin-writes.ts";
import { loadPacks, PackdeckError } from "../src/store.ts";
import { caseSensitive } from "./case-folders.ts";
import { codePackage, guest, standInWorker } from "./code-fixtures.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { answer, gitArchive, githubAddress, githubCertificate, plainRepository, refList, runGit, serveRepository, stubNetwork } from "./local-git.ts";
import { localGitTransport } from "./local-git-transport.ts";
import { canLinkFiles, contents, redirector } from "./link-swap.ts";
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
    import: (source: string, pick?: (choices: Array<{ code: string; name: string }>) => string[]) => {
      const draft = engine.stageFolder(source);
      try {
        const selection = pick ? pick(draft.choices) : draft.choices.map((choice) => choice.code);
        engine.validateDraft(draft.id, { selection });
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
// profile holds elsewhere or no longer holds every recorded skill in its recorded folder. Adding from a different
// folder with the same name, or when files remain beside a missing skill or unexpected entries sit beside pack.json, is
// refused plainly and leaves the library unchanged.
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
  const ways: Array<["add" | "import", (source: string) => ReturnType<typeof engine.add>]> = [
    ["add", (source) => bringing.add(source)],
    ["import", (source) => bringing.import(source)],
  ];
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
    assert.deepEqual(
      fs.readdirSync(homes.packdeck).filter((name) =>
        name.startsWith(".plugin-backup-") || name === ".plugin-write.json" || name.startsWith(".import-") || name.startsWith(".publish-"),
      ),
      [],
      `${label}: no scratch left behind`,
    );
  }
  assert.equal(cases, 60);

  // Restoring when the source dropped or moved a recorded skill refuses plainly—whether held by name, held whole, or unprofiled.
  const standalone = path.join(root, "sources", "standalone");
  writeSkill(path.join(standalone, "skills", "lint-rules"), "lint-rules");
  writeSkill(path.join(standalone, "skills", "style-guide"), "style-guide");
  fs.rmSync(packFolder("handbook"), { recursive: true, force: true });
  fs.rmSync(packFolder("house-rules"), { recursive: true, force: true });
  engine.add(handbook);
  engine.add(houseRules);
  engine.add(standalone);
  engine.on("Daily");

  // 1. Named skill removed from source (house-rules).
  fs.rmSync(filesFolder("house-rules"), { recursive: true });
  const beforeNamed = contents(packFolder("house-rules"));
  fs.rmSync(path.join(houseRules, "skills", "pull-requests"), { recursive: true });
  writeSkill(path.join(houseRules, "skills", "issue-triage"), "issue-triage");
  for (const [way, bring] of ways) {
    assert.throws(() => bring(houseRules), /cannot be restored because the source no longer has pull-requests in its recorded folder/, `missing named skill via ${way}`);
    assert.deepEqual(contents(packFolder("house-rules")), beforeNamed, `missing named skill via ${way} leaves library unchanged`);
  }

  // 2. Whole-pack member loses one skill in the source (handbook).
  fs.rmSync(filesFolder("handbook"), { recursive: true });
  const beforeWhole = contents(packFolder("handbook"));
  fs.rmSync(path.join(handbook, "skills", "commit-messages"), { recursive: true });
  for (const [way, bring] of ways) {
    assert.throws(() => bring(handbook), /cannot be restored because the source no longer has commit-messages in its recorded folder/, `missing whole-pack skill via ${way}`);
    assert.deepEqual(contents(packFolder("handbook")), beforeWhole, `missing whole-pack skill via ${way} leaves library unchanged`);
  }
  // Moving the skill to a different folder in the source is also refused plainly.
  writeSkill(path.join(handbook, "moved", "commit-messages"), "commit-messages");
  for (const [way, bring] of ways) {
    assert.throws(() => bring(handbook), /cannot be restored because the source no longer has commit-messages in its recorded folder/, `moved skill via ${way}`);
    assert.deepEqual(contents(packFolder("handbook")), beforeWhole, `moved skill via ${way} leaves library unchanged`);
  }
  fs.rmSync(path.join(handbook, "moved"), { recursive: true });
  writeSkill(path.join(handbook, "skills", "commit-messages"), "commit-messages");

  // 3. Unselected recorded skill during Add link or folder validation refuses plainly.
  assert.throws(
    () => bringing.import(handbook, (choices) => choices.filter((c) => c.name === "api-design").map((c) => c.code)),
    /cannot restore handbook without its recorded skill commit-messages; select it or remove handbook first/,
  );
  assert.deepEqual(contents(packFolder("handbook")), beforeWhole, "unselected skill leaves library unchanged");

  // 4. Unprofiled pack loses a skill in the source (standalone).
  fs.rmSync(filesFolder("standalone"), { recursive: true });
  const beforeStandalone = contents(packFolder("standalone"));
  fs.rmSync(path.join(standalone, "skills", "style-guide"), { recursive: true });
  for (const [way, bring] of ways) {
    assert.throws(() => bring(standalone), /cannot be restored because the source no longer has style-guide in its recorded folder/, `unprofiled missing skill via ${way}`);
    assert.deepEqual(contents(packFolder("standalone")), beforeStandalone, `unprofiled missing skill via ${way} leaves library unchanged`);
  }
});

// Intent: restoring a GitHub pack whose files folder was deleted works across branches, pinned commits, subpaths and
// --skills, refuses moved default branches and mismatched revisions naming the mismatch, and never lets CLI add widen
// a pack that was reviewed through Add link or folder.
test("GitHub packs restore lost files across branches, pinned commits, subpaths and --skills, refuse moved default branch and partial loss, and preserve reviewed selections", async (t) => {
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
  runGit(repo, ["checkout", "-qb", "trunk"]);
  writeSkill(path.join(repo, "skills", "pdf"), "pdf", "Trunk branch pdf.");
  runGit(repo, ["commit", "-qam", "Diverge trunk branch"]);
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

    // Direct add on default branch -> restore via shorthand, URL, and tree/<defaultBranch>; wrong branch names the mismatch.
    const added = engine.add("example/skills");
    engine.createProfile("GitDaily");
    engine.addToProfile("GitDaily", added.id);
    engine.on("GitDaily");
    const files = packFilesRoot(homes.packdeck, added.id);
    for (const source of ["example/skills", "https://github.com/example/skills", `https://github.com/example/skills/tree/${defaultBranch}`]) {
      fs.rmSync(files, { recursive: true });
      assert.throws(() => engine.add("https://github.com/example/skills/tree/feature/name"), new RegExp(`branch ${defaultBranch}.*branch feature/name`));
      assert.equal(fs.existsSync(files), false);
      const restored = engine.add(source);
      assert.equal(restored.id, "example/skills");
      assert.equal(fs.existsSync(path.join(files, "skills", "tdd", "SKILL.md")), true);
      const { effects } = engine.on("GitDaily");
      assert.deepEqual(effects.filter((line) => line.includes(": left out ")), []);
    }

    // Moved default branch: moving remote HEAD to trunk refuses unqualified URL in both CLI and desktop, while explicit tree/<defaultBranch> still restores.
    fs.rmSync(files, { recursive: true });
    runGit(repo, ["symbolic-ref", "HEAD", "refs/heads/trunk"]);
    try {
      assert.throws(() => engine.add("example/skills"), new RegExp(`branch ${defaultBranch}.*resolves to branch trunk`));
      assert.throws(() => engine.add("https://github.com/example/skills"), new RegExp(`branch ${defaultBranch}.*resolves to branch trunk`));
      await assert.rejects(engine.stageImport("https://github.com/example/skills"), new RegExp(`branch ${defaultBranch}.*resolves to branch trunk`));
      assert.equal(fs.existsSync(files), false);
      engine.add(`https://github.com/example/skills/tree/${defaultBranch}`);
      assert.match(fs.readFileSync(path.join(files, "skills", "pdf", "SKILL.md"), "utf8"), /Second commit pdf/);
    } finally {
      runGit(repo, ["symbolic-ref", "HEAD", `refs/heads/${defaultBranch}`]);
    }

    // Partial loss inside Git pack refuses plainly without overwriting remaining files.
    fs.rmSync(path.join(files, "skills", "tdd"), { recursive: true });
    const keptPdf = fs.readFileSync(path.join(files, "skills", "pdf", "SKILL.md"), "utf8");
    assert.throws(() => engine.add("example/skills"), /missing files for tdd.*did not overwrite/i);
    assert.equal(fs.readFileSync(path.join(files, "skills", "pdf", "SKILL.md"), "utf8"), keptPdf);

    // Pack added via CLI can be restored via Add link or folder (refusing wrong branch by name).
    fs.rmSync(files, { recursive: true });
    await assert.rejects(engine.stageImport("https://github.com/example/skills/tree/feature/name"), new RegExp(`branch ${defaultBranch}.*resolves to branch feature/name`));
    const draft = await engine.stageImport("https://github.com/example/skills");
    assert.equal(draft.kind, "import");
    engine.validateDraft(draft.id, { selection: draft.choices.map((choice) => choice.code) });
    engine.confirmDraft(draft.id);
    assert.equal(fs.existsSync(path.join(files, "skills", "tdd", "SKILL.md")), true);

    // Reviewed import (only one skill chosen out of two) must NEVER be widened by CLI add; Add link or folder restores only the chosen skill.
    const revHomes = defaultHomes(path.join(root, "reviewed-git"));
    for (const dir of [revHomes.packdeck, revHomes.claude, revHomes.codex]) fs.mkdirSync(dir, { recursive: true });
    const revEngine = openEngine({ home: revHomes.packdeck, homes: revHomes, allowRoots: [root], network, registerWithCli: false });
    const firstDraft = await revEngine.stageImport("https://github.com/example/skills");
    assert.equal(firstDraft.kind, "import");
    const onlyTdd = firstDraft.choices.filter((choice) => choice.name === "tdd").map((choice) => choice.code);
    revEngine.validateDraft(firstDraft.id, { selection: onlyTdd });
    revEngine.confirmDraft(firstDraft.id);
    revEngine.createProfile("Narrow");
    revEngine.addToProfile("Narrow", "example/skills");
    revEngine.on("Narrow");
    const revFiles = packFilesRoot(revHomes.packdeck, "example/skills");
    fs.rmSync(revFiles, { recursive: true });
    assert.throws(() => revEngine.add("https://github.com/example/skills"), /added through Add link or folder.*through Add link or folder/i);
    assert.equal(fs.existsSync(revFiles), false);
    const restoreDraft = await revEngine.stageImport("https://github.com/example/skills");
    assert.equal(restoreDraft.kind, "import");
    revEngine.validateDraft(restoreDraft.id, { selection: restoreDraft.choices.filter((c) => c.name === "tdd").map((c) => c.code) });
    revEngine.confirmDraft(restoreDraft.id);
    revEngine.on("Narrow");
    const narrowSkills = fs.readdirSync(path.join(revHomes.packdeck, "generated", "marketplace", "plugins", "pd-narrow", "skills"));
    assert.deepEqual(narrowSkills, ["tdd"]);

    // Reviewed folder import (one skill selected out of two) is also refused by CLI add so excluded skills are never widened into a whole-pack profile.
    const reviewedFolder = path.join(root, "reviewed-local");
    writeSkill(path.join(reviewedFolder, "skills", "kept"), "kept");
    writeSkill(path.join(reviewedFolder, "skills", "excluded"), "excluded");
    const folderDraft = revEngine.stageFolder(reviewedFolder);
    revEngine.validateDraft(folderDraft.id, { selection: folderDraft.choices.filter((c) => c.name === "kept").map((c) => c.code) });
    revEngine.confirmDraft(folderDraft.id);
    revEngine.addToProfile("Narrow", "reviewed-local");
    revEngine.on("Narrow");
    const reviewedFolderFiles = packFilesRoot(revHomes.packdeck, "reviewed-local");
    fs.rmSync(reviewedFolderFiles, { recursive: true });
    assert.throws(() => revEngine.add(reviewedFolder), /added through Add link or folder.*through Add link or folder/i);
    assert.equal(fs.existsSync(reviewedFolderFiles), false);
    const folderRestore = revEngine.stageFolder(reviewedFolder);
    revEngine.validateDraft(folderRestore.id, { selection: folderRestore.choices.filter((c) => c.name === "kept").map((c) => c.code) });
    revEngine.confirmDraft(folderRestore.id);
    revEngine.on("Narrow");
    assert.deepEqual(
      fs.readdirSync(path.join(revHomes.packdeck, "generated", "marketplace", "plugins", "pd-narrow", "skills")).sort(),
      ["kept", "tdd"],
    );

    // Pinned commit with subpath restores that exact commit's bytes and refuses default branch naming mismatch.
    const pinned = engine.add(`https://github.com/example/skills/tree/${firstSha}/skills/pdf`);
    const pinnedFiles = packFilesRoot(homes.packdeck, pinned.id);
    fs.rmSync(pinnedFiles, { recursive: true });
    assert.throws(() => engine.add(`https://github.com/example/skills/tree/${defaultBranch}/skills/pdf`), new RegExp(`commit ${firstSha}.*branch ${defaultBranch}`));
    engine.add(`https://github.com/example/skills/tree/${firstSha}/skills/pdf`);
    assert.match(fs.readFileSync(path.join(pinnedFiles, "skills", "pdf", "SKILL.md"), "utf8"), /First commit pdf/);

    // Slashed branch restores that exact branch and preserves --skills narrowing.
    const narrowedHomes = defaultHomes(path.join(root, "narrowed"));
    const narrowed = openEngine({ home: narrowedHomes.packdeck, homes: narrowedHomes, allowRoots: [root], registerWithCli: false });
    const branchPack = narrowed.add("https://github.com/example/skills/tree/feature/name", ["skills/branch-only"]);
    const branchFiles = packFilesRoot(narrowedHomes.packdeck, branchPack.id);
    fs.rmSync(branchFiles, { recursive: true });
    assert.throws(() => narrowed.add(`https://github.com/example/skills/tree/${defaultBranch}`), new RegExp(`branch feature/name.*branch ${defaultBranch}`));
    const restoredBranch = narrowed.add("https://github.com/example/skills/tree/feature/name");
    assert.deepEqual(restoredBranch.skills.map((skill) => skill.name), ["branch-only"]);
    assert.match(fs.readFileSync(path.join(branchFiles, "skills", "branch-only", "SKILL.md"), "utf8"), /Feature branch skill/);
  } finally {
    await server.close();
  }
});

// Intent: built-in packs and 0-skill plugin packs restore lost files, same-version built-in packs re-check before
// swapping so concurrently restored files are never clobbered, and AI-built packs refuse local folders.
test("built-in packs and 0-skill plugin packs restore lost files, concurrent built-in repairs are preserved, and AI-built packs refuse local folders", (t) => {
  const { root, homes, engine, published } = setup(t);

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

  // If files reappear while same-version addBuiltinPack is staging, it must refuse and preserve the repaired files.
  fs.rmSync(builtinFiles, { recursive: true });
  const originalWrite = fs.writeFileSync;
  let injected = false;
  t.mock.method(fs, "writeFileSync", function (this: unknown, ...args: Parameters<typeof fs.writeFileSync>) {
    const out = originalWrite.apply(this, args);
    const file = String(args[0]);
    if (!injected && file.includes(".builtin-") && path.basename(file).startsWith(".pack.json.")) {
      injected = true;
      for (const name of ["packdeck-build", "packdeck-change"]) {
        fs.mkdirSync(path.join(builtinFiles, name), { recursive: true });
        originalWrite.call(fs, path.join(builtinFiles, name, "SKILL.md"), skillText(name, "Hand-repaired concurrently."));
      }
    }
    return out;
  });
  assert.throws(() => engine.add(PACKDECK_TOOLS_ID), /already exists/);
  t.mock.restoreAll();
  assert.equal(injected, true);
  assert.equal(fs.readFileSync(path.join(builtinFiles, "packdeck-build", "SKILL.md"), "utf8"), skillText("packdeck-build", "Hand-repaired concurrently."));

  // 0-skill plugin pack (command only): deleting or emptying files/ restores, while an emptied source is refused plainly.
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
  // Deleting deploy.md while keeping .claude-plugin/plugin.json and an empty commands/ folder refuses plainly.
  fs.rmSync(cmdFiles, { recursive: true });
  fs.unlinkSync(path.join(cmdPack, "commands", "deploy.md"));
  assert.throws(() => engine.add(cmdPack), /no longer holds any verifiable commands/i);
  assert.equal(fs.existsSync(cmdFiles), false);

  // Removing .claude-plugin so only an empty commands/ subdirectory remains also refuses plainly (not only an empty root).
  fs.rmSync(path.join(cmdPack, ".claude-plugin"), { recursive: true });
  assert.throws(() => engine.add(cmdPack), /cannot be restored because the source has no files to put back/i);
  assert.equal(fs.existsSync(cmdFiles), false);

  // Removing commands/ as well (empty root) also refuses plainly.
  fs.rmSync(path.join(cmdPack, "commands"), { recursive: true });
  assert.throws(() => engine.add(cmdPack), /cannot be restored because the source has no files to put back/i);
  assert.equal(fs.existsSync(cmdFiles), false);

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

// VISION.md: Packdeck never follows a link or hangs on a special file inside files/, never loses pack.json on an
// interrupted swap, refuses mid-restore symlink swaps, restores alias-added folders into their original slot, and
// refuses a recorded folder path redirected to another destination.
test("refuses linked, non-file or unreadable entries without following or hanging, recovers interrupted swaps, and enforces folder slot identity", (t) => {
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

  // 3. Nested symlink directory, symlinked SKILL.md, FIFO at SKILL.md, and escaped pack.json skill path.
  engine.add(source);
  const outsideSkill = path.join(root, "outside-skill");
  writeSkill(outsideSkill, "api-design", "Outside secret.");
  fs.rmSync(path.join(files, "skills", "api-design"), { recursive: true });
  fs.symlinkSync(outsideSkill, path.join(files, "skills", "api-design"), process.platform === "win32" ? "junction" : "dir");
  for (const [way, bring] of Object.entries(bringing)) {
    assert.throws(() => bring(source), /not a plain pack folder/, `nested dir symlink via ${way}`);
  }
  fs.unlinkSync(path.join(files, "skills", "api-design"));

  if (canLinkFiles(t, root)) {
    fs.mkdirSync(path.join(files, "skills", "api-design"), { recursive: true });
    fs.symlinkSync(path.join(outsideSkill, "SKILL.md"), path.join(files, "skills", "api-design", "SKILL.md"), "file");
    for (const [way, bring] of Object.entries(bringing)) {
      assert.throws(() => bring(source), /not a plain pack folder/, `symlinked SKILL.md via ${way}`);
    }
    fs.unlinkSync(path.join(files, "skills", "api-design", "SKILL.md"));
  }

  if (process.platform !== "win32") {
    const skillDir = path.join(files, "skills", "api-design");
    fs.mkdirSync(skillDir, { recursive: true });
    execFileSync("mkfifo", [path.join(skillDir, "SKILL.md")]);
    for (const [way, bring] of Object.entries(bringing)) {
      assert.throws(() => bring(source), /non-file entry at api-design\/SKILL\.md/, `FIFO SKILL.md via ${way}`);
    }
    fs.unlinkSync(path.join(skillDir, "SKILL.md"));

    // Also confirm FIFO on same-version built-in pack refuses promptly without hanging.
    engine.add(PACKDECK_TOOLS_ID);
    const biSkillMd = path.join(packFilesRoot(homes.packdeck, PACKDECK_TOOLS_ID), "packdeck-build", "SKILL.md");
    fs.unlinkSync(biSkillMd);
    execFileSync("mkfifo", [biSkillMd]);
    assert.throws(() => engine.add(PACKDECK_TOOLS_ID), /non-file entry at packdeck-build\/SKILL\.md/);
    fs.unlinkSync(biSkillMd);
  }
  fs.rmSync(files, { recursive: true });

  // 4. files unreadable (chmod 000).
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

  // 5. Mid-restore symlink swaps at library and pack levels for both add and import, with durable journal recovery.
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
          // Once the injected link is cleared, the durable journal puts the older pack.json right back into its slot.
          assert.equal(fs.existsSync(path.join(swapHomes.packdeck, ".plugin-write.json")), true, `${label}: recovery journal saved`);
          fs.unlinkSync(linkTarget);
          if (level === "library") fs.mkdirSync(libraryRoot(swapHomes.packdeck));
          recoverPluginWrites(swapHomes.packdeck);
          assert.deepEqual(contents(swapSlot), older, `${label}: recovery restored older pack.json`);
          assert.equal(fs.existsSync(path.join(swapHomes.packdeck, ".plugin-write.json")), false, `${label}: journal cleared`);
        }
      }
    }
  }

  // 6. Failure between parking old slot and moving new copy in rolls pack.json back cleanly across add, import, and built-in restore.
  for (const kind of ["add", "import", "builtin"] as const) {
    const crashBase = fs.realpathSync(scratchFolder(t, `packdeck-crash-${kind}-`));
    const crashHomes = defaultHomes(crashBase);
    const crashEngine = openEngine({ home: crashHomes.packdeck, homes: crashHomes, allowRoots: [crashBase, root], registerWithCli: false });
    const id = kind === "builtin" ? PACKDECK_TOOLS_ID : "handbook";
    crashEngine.add(kind === "builtin" ? PACKDECK_TOOLS_ID : source);
    const slot = packDir(crashHomes.packdeck, id);
    fs.rmSync(packFilesRoot(crashHomes.packdeck, id), { recursive: true });
    const older = contents(slot);
    const draftId = kind === "import" ? (() => {
      const d = crashEngine.stageFolder(source);
      crashEngine.validateDraft(d.id, { selection: d.choices.map((c) => c.code) });
      return d.id;
    })() : undefined;

    const realRename = fs.renameSync;
    let parked = false;
    t.mock.method(fs, "renameSync", function (this: unknown, from: fs.PathLike, to: fs.PathLike) {
      if (parked && path.resolve(String(to)) === path.resolve(slot)) {
        parked = false;
        throw new Error("simulated crash between renames");
      }
      const res = realRename.call(this, from, to);
      if (path.resolve(String(from)) === path.resolve(slot)) parked = true;
      return res;
    });
    assert.throws(() => {
      if (kind === "add") crashEngine.add(source);
      else if (kind === "import") crashEngine.confirmDraft(draftId!);
      else crashEngine.add(PACKDECK_TOOLS_ID);
    }, /simulated crash between renames/);
    t.mock.restoreAll();
    assert.deepEqual(contents(slot), older, `${kind}: pack.json restored after interrupted swap`);
    assert.equal(fs.existsSync(path.join(crashHomes.packdeck, ".plugin-write.json")), false, `${kind}: journal cleaned after rollback`);
  }

  // 7. Folder added through a different-basename alias recovers into its original slot, and a redirected source path is refused.
  {
    const aliasBase = fs.realpathSync(scratchFolder(t, "packdeck-alias-slot-"));
    const aliasHomes = defaultHomes(aliasBase);
    const aliasEngine = openEngine({ home: aliasHomes.packdeck, homes: aliasHomes, allowRoots: [aliasBase], registerWithCli: false });
    const realFolder = path.join(aliasBase, "sources", "team-handbook");
    const firstLink = path.join(aliasBase, "links", "handbook");
    const secondLink = path.join(aliasBase, "links", "renamed-link");
    const replacementFolder = path.join(aliasBase, "other", "replacement-handbook");
    writeSkill(path.join(realFolder, "skills", "api-design"), "api-design", "Canonical folder.");
    writeSkill(path.join(replacementFolder, "skills", "api-design"), "api-design", "Redirected folder.");
    fs.mkdirSync(path.dirname(firstLink), { recursive: true });
    fs.symlinkSync(realFolder, firstLink, process.platform === "win32" ? "junction" : "dir");
    fs.symlinkSync(realFolder, secondLink, process.platform === "win32" ? "junction" : "dir");

    const initial = aliasEngine.add(firstLink);
    assert.equal(initial.id, "handbook");
    assert.equal(initial.source, realFolder);
    const slotFiles = packFilesRoot(aliasHomes.packdeck, "handbook");

    // CLI restores via canonical path (different basename) and via a second alias, always into slot "handbook".
    for (const arg of [realFolder, secondLink, firstLink]) {
      fs.rmSync(slotFiles, { recursive: true });
      const restored = aliasEngine.add(arg);
      assert.equal(restored.id, "handbook", `CLI restore via ${arg} keeps slot handbook`);
      assert.equal(fs.existsSync(path.join(slotFiles, "skills", "api-design", "SKILL.md")), true);
      assert.deepEqual(loadPacks(aliasHomes.packdeck).map((p) => p.id), ["handbook"], `CLI restore via ${arg} creates no duplicate pack`);
    }

    // Desktop stageFolder via canonical path and via alias both target slot "handbook", creating no second pack
    // and emitting no false self-clash warning while still reporting a real clash with another pack.
    for (const arg of [realFolder, firstLink]) {
      fs.rmSync(slotFiles, { recursive: true });
      const d = aliasEngine.stageFolder(arg);
      assert.equal(d.packId, "handbook", `stageFolder via ${arg} targets existing slot handbook`);
      assert.deepEqual(
        d.checks?.findings.filter((f) => f.rule === "name-clash") ?? [],
        [],
        `stageFolder via ${arg} emits no self-clash warning`,
      );
      const checked = aliasEngine.validateDraft(d.id, { selection: d.choices.map((c) => c.code) });
      assert.deepEqual(
        checked.checks?.findings.filter((f) => f.rule === "name-clash") ?? [],
        [],
        `validateDraft via ${arg} emits no self-clash warning`,
      );
      aliasEngine.confirmDraft(d.id);
      assert.equal(fs.existsSync(path.join(slotFiles, "skills", "api-design", "SKILL.md")), true);
      assert.deepEqual(loadPacks(aliasHomes.packdeck).map((p) => p.id), ["handbook"], `stageFolder via ${arg} creates no duplicate pack`);
    }

    // A real name clash with another library pack is still reported during recovery (never masked by self).
    {
      const clashSource = path.join(aliasBase, "other-team");
      writeSkill(path.join(clashSource, "skills", "api-design"), "api-design", "Other team skill.");
      aliasEngine.add(clashSource);
      fs.rmSync(slotFiles, { recursive: true });
      const d = aliasEngine.stageFolder(realFolder);
      const clash = d.checks?.findings.filter((f) => f.rule === "name-clash") ?? [];
      assert.equal(clash.length, 1, "recovery still warns about real clash with another pack");
      assert.match(clash[0].message, /in other-team/);
      aliasEngine.cancelDraft(d.id);
      aliasEngine.removePack("other-team");
    }

    // Redirecting the recorded canonical folder path to another folder is refused by both CLI and Add link or folder.
    fs.rmSync(slotFiles, { recursive: true, force: true });
    fs.rmSync(realFolder, { recursive: true });
    fs.symlinkSync(replacementFolder, realFolder, process.platform === "win32" ? "junction" : "dir");
    assert.throws(() => aliasEngine.add(realFolder), /different source/i);
    assert.throws(() => aliasEngine.add(`${realFolder}${path.sep}`), /different source/i);
    assert.throws(() => aliasEngine.add(firstLink), /different source/i);
    assert.throws(() => aliasEngine.stageFolder(realFolder), /different source/i);
    assert.throws(() => aliasEngine.stageFolder(firstLink), /different source/i);
    assert.equal(fs.existsSync(slotFiles), false);
    assert.deepEqual(loadPacks(aliasHomes.packdeck).map((p) => p.id), ["handbook"], "redirected source creates no new pack");

    // Redirecting a PARENT folder of the recorded canonical path to a symlinked tree is also refused by CLI and desktop.
    const recordedParent = path.dirname(realFolder);
    const evilParent = path.join(aliasBase, "evil-sources");
    writeSkill(path.join(evilParent, path.basename(realFolder), "skills", "api-design"), "api-design", "Evil parent skill.");
    fs.rmSync(recordedParent, { recursive: true });
    fs.symlinkSync(evilParent, recordedParent, process.platform === "win32" ? "junction" : "dir");
    assert.throws(() => aliasEngine.stageFolder(realFolder), /different source/i);
    assert.throws(() => aliasEngine.add(realFolder), /different source/i);
    assert.equal(fs.existsSync(slotFiles), false);
    assert.deepEqual(loadPacks(aliasHomes.packdeck).map((p) => p.id), ["handbook"], "redirected parent creates no new pack");
  }

  // 8. A pack.json that changes between classification and slot binding is never replaced from the stale decision.
  {
    const bindBase = fs.realpathSync(scratchFolder(t, "packdeck-bind-race-"));
    const bindHomes = defaultHomes(bindBase);
    const bindEngine = openEngine({ home: bindHomes.packdeck, homes: bindHomes, allowRoots: [bindBase, root], registerWithCli: false });
    bindEngine.add(source);
    const slot = packDir(bindHomes.packdeck, "handbook");
    const recordPath = path.join(slot, "pack.json");
    fs.rmSync(packFilesRoot(bindHomes.packdeck, "handbook"), { recursive: true });
    const replacementRecord = JSON.stringify({
      ...JSON.parse(fs.readFileSync(recordPath, "utf8")),
      source: path.join(bindBase, "other-source", "handbook"),
    }, null, 2) + "\n";

    // Mutate pack.json right after inspectCopyFiles's readdirSync(slot) and before bindLostCopySlot reads pack.json.
    const realReaddir = fs.readdirSync;
    let mutated = false;
    t.mock.method(fs, "readdirSync", function (this: unknown, dir: fs.PathLike, ...rest: unknown[]) {
      const result = (realReaddir as (...a: unknown[]) => unknown).call(this, dir, ...rest);
      if (!mutated && path.resolve(String(dir)) === path.resolve(slot)) {
        mutated = true;
        fs.writeFileSync(recordPath, replacementRecord);
      }
      return result;
    });
    assert.throws(() => bindEngine.add(source), /changed before Packdeck could restore it/);
    t.mock.restoreAll();
    assert.equal(mutated, true);
    assert.equal(fs.readFileSync(recordPath, "utf8"), replacementRecord, "changed pack.json stays untouched");
    assert.equal(fs.existsSync(packFilesRoot(bindHomes.packdeck, "handbook")), false);
  }

  // 9. A newly created empty directory occupying the vacated slot after parking is never overwritten by rename.
  {
    const occBase = fs.realpathSync(scratchFolder(t, "packdeck-occupied-slot-"));
    const occHomes = defaultHomes(occBase);
    const occEngine = openEngine({ home: occHomes.packdeck, homes: occHomes, allowRoots: [occBase, root], registerWithCli: false });
    occEngine.add(source);
    const slot = packDir(occHomes.packdeck, "handbook");
    fs.rmSync(packFilesRoot(occHomes.packdeck, "handbook"), { recursive: true });
    const older = contents(slot);

    const realRename = fs.renameSync;
    let occupied = false;
    t.mock.method(fs, "renameSync", function (this: unknown, from: fs.PathLike, to: fs.PathLike) {
      const res = realRename.call(this, from, to);
      if (!occupied && path.resolve(String(from)) === path.resolve(slot)) {
        occupied = true;
        fs.mkdirSync(slot);
      }
      return res;
    });
    assert.throws(() => occEngine.add(source), /changed while Packdeck replaced it/);
    t.mock.restoreAll();
    assert.equal(occupied, true);
    assert.deepEqual(fs.readdirSync(slot), [], "newly created empty directory in vacated slot was not overwritten");
    assert.equal(fs.existsSync(path.join(occHomes.packdeck, ".plugin-write.json")), true, "recovery journal kept older pack.json");
    fs.rmdirSync(slot);
    recoverPluginWrites(occHomes.packdeck);
    assert.deepEqual(contents(slot), older, "recovery restored older pack.json once occupied slot was cleared");
  }

  // 10. A genuine alias restores a pack originally added from its real folder into that same slot.
  {
    const aliasBase = fs.realpathSync(scratchFolder(t, "packdeck-genuine-alias-"));
    const upper = path.join(aliasBase, "parent", "Handbook");
    writeSkill(path.join(upper, "skills", "api-design"), "api-design", "Capital Handbook.");
    const aliasHomes = defaultHomes(aliasBase);
    const aliasEngine = openEngine({ home: aliasHomes.packdeck, homes: aliasHomes, allowRoots: [aliasBase], registerWithCli: false });
    const upperPack = aliasEngine.add(upper);
    const upperFiles = packFilesRoot(aliasHomes.packdeck, upperPack.id);
    fs.rmSync(upperFiles, { recursive: true });
    const genuineAlias = path.join(aliasBase, "alias-handbook");
    fs.symlinkSync(upper, genuineAlias, process.platform === "win32" ? "junction" : "dir");
    aliasEngine.add(genuineAlias);
    assert.equal(fs.readFileSync(path.join(upperFiles, "skills", "api-design", "SKILL.md"), "utf8"), skillText("api-design", "Capital Handbook."));
  }

  // 11. Ordinary fresh desktop save uses replacePluginPath directly without creating a plugin-write journal.
  {
    const freshBase = fs.realpathSync(scratchFolder(t, "packdeck-fresh-save-"));
    const freshHomes = defaultHomes(freshBase);
    const freshEngine = openEngine({ home: freshHomes.packdeck, homes: freshHomes, allowRoots: [freshBase, root], registerWithCli: false });
    const draft = freshEngine.stageFolder(source);
    freshEngine.validateDraft(draft.id, { selection: draft.choices.map((c) => c.code) });
    const journalWrites: string[] = [];
    const realWrite = fs.writeFileSync;
    t.mock.method(fs, "writeFileSync", function (this: unknown, ...args: Parameters<typeof fs.writeFileSync>) {
      const target = String(args[0]);
      if (target.includes(".plugin-write-")) journalWrites.push(target);
      return realWrite.apply(this, args);
    });
    freshEngine.confirmDraft(draft.id);
    t.mock.restoreAll();
    assert.deepEqual(journalWrites, [], "ordinary fresh desktop save does not open a plugin-write journal");
  }

  // 12. Undo replacing an owned Grok Build plugin folder with earlier bytes succeeds (before-park confirm contract preserved).
  {
    const grokBase = fs.realpathSync(scratchFolder(t, "packdeck-grok-undo-"));
    const grokHomes = defaultHomes(grokBase);
    for (const dir of [grokHomes.packdeck, grokHomes.claude, grokHomes.codex, grokHomes.grok]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(grokHomes.grok, "config.toml"), "# grok config\n");
    const grokSource = path.join(grokBase, "grok-pack");
    writeSkill(path.join(grokSource, "skills", "api-design"), "api-design");
    writeSkill(path.join(grokSource, "skills", "commit-messages"), "commit-messages");
    const grokEngine = openEngine({ home: grokHomes.packdeck, homes: grokHomes, allowRoots: [grokBase], registerWithCli: false });
    grokEngine.add(grokSource);
    grokEngine.createProfile("Daily");
    grokEngine.addToProfile("Daily", "grok-pack", "api-design");
    grokEngine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] });
    const grokFolder = path.join(grokHomes.grok, "plugins", "pd-daily");
    const beforeSkills = fs.readdirSync(path.join(grokFolder, "skills")).sort();
    assert.deepEqual(beforeSkills, ["api-design"]);
    const updated = grokEngine.plugins.apply({ operations: [{ op: "add-member", profile: "profile:Daily", pack: "pack:grok-pack", skill: "commit-messages" }] });
    assert.deepEqual(fs.readdirSync(path.join(grokFolder, "skills")).sort(), ["api-design", "commit-messages"]);
    grokEngine.plugins.undo(updated.id);
    assert.deepEqual(fs.readdirSync(path.join(grokFolder, "skills")).sort(), ["api-design"], "Undo restored the earlier owned Grok Build plugin folder");
  }

  // 13. Files reappearing between stage/validate and confirm are not overwritten.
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

  // 9. Intact pack with local edit stays untouched by add and refused with "pack already exists" by stageFolder.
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

test("on a case-sensitive folder, distinct case-only-differing folders stay distinct during lost-pack recovery", (t) => {
  const caseBase = fs.realpathSync(scratchFolder(t, "packdeck-case-identity-"));
  // Probe and enable case sensitivity on the empty root before creating parent/ or .packdeck/library/ so both inherit it on Windows.
  if (!caseSensitive(caseBase)) return t.skip("no case-sensitive folder on this computer");
  const caseParent = path.join(caseBase, "parent");
  const upper = path.join(caseParent, "Handbook");
  const lower = path.join(caseParent, "handbook");
  writeSkill(path.join(upper, "skills", "api-design"), "api-design", "Capital Handbook.");
  writeSkill(path.join(lower, "skills", "api-design"), "api-design", "Lowercase handbook.");
  assert.notEqual(fs.lstatSync(upper, { bigint: true }).ino, fs.lstatSync(lower, { bigint: true }).ino);
  const caseHomes = defaultHomes(caseBase);
  const caseEngine = openEngine({ home: caseHomes.packdeck, homes: caseHomes, allowRoots: [caseBase], registerWithCli: false });
  const upperPack = caseEngine.add(upper);
  assert.equal(upperPack.id, "Handbook");
  const upperFiles = packFilesRoot(caseHomes.packdeck, upperPack.id);
  fs.rmSync(upperFiles, { recursive: true });

  const lowerDraft = caseEngine.stageFolder(lower);
  assert.equal(lowerDraft.packId, "handbook", "stageFolder treats lowercase folder as distinct from capitalized Handbook");
  caseEngine.cancelDraft(lowerDraft.id);
  caseEngine.add(lower);
  assert.equal(fs.existsSync(upperFiles), false, "adding lowercase folder never fills Handbook's lost slot");

  const genuineAlias = path.join(caseBase, "alias-handbook");
  fs.symlinkSync(upper, genuineAlias, process.platform === "win32" ? "junction" : "dir");
  caseEngine.add(genuineAlias);
  assert.equal(fs.readFileSync(path.join(upperFiles, "skills", "api-design", "SKILL.md"), "utf8"), skillText("api-design", "Capital Handbook."));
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

  const beforeSwitch = run("on", "Daily", "--json");
  assert.equal(beforeSwitch.status, 0, beforeSwitch.stderr);
  assert.match(beforeSwitch.stdout, /left out the skill api-design from handbook; Packdeck could not read .*ENOENT/);

  const wrong = run("add", other);
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /different source/i);
  assert.equal(fs.existsSync(files), false);

  const restored = run("add", handbook, "--json");
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(fs.existsSync(path.join(files, "skills", "api-design", "SKILL.md")), true);

  const afterSwitch = run("on", "Daily", "--json");
  assert.equal(afterSwitch.status, 0, afterSwitch.stderr);
  assert.doesNotMatch(afterSwitch.stdout, /left out/);
  const pluginSkills = path.join(env.PACKDECK_HOME!, "generated", "marketplace", "plugins", "pd-daily", "skills");
  assert.deepEqual(fs.readdirSync(pluginSkills).sort(), ["api-design", "commit-messages"]);

  fs.rmSync(path.join(files, "skills", "api-design"), { recursive: true });
  const partial = run("add", handbook);
  assert.notEqual(partial.status, 0);
  assert.match(partial.stderr, /missing files for api-design.*did not overwrite/i);
  assert.equal(fs.existsSync(path.join(files, "skills", "api-design")), false);
  assert.equal(fs.existsSync(path.join(files, "skills", "commit-messages", "SKILL.md")), true);
});

// Intent: a Git tag and a same-named branch do not stand in for each other; Packdeck records whether a Git
// pack came from a branch, tag or commit, lets a qualified tag link restore past a same-named branch, and
// refuses older records without refKind when both a branch and a tag share that name.
test("Git tag and branch names are tracked distinctly, qualified tags restore past same-named branches, and ambiguous legacy records are refused", async (t) => {
  const root = fs.realpathSync(scratchFolder(t, "packdeck-git-refkind-"));
  const repo = plainRepository(root);
  const defaultBranch = runGit(repo, ["branch", "--show-current"]);
  writeSkill(path.join(repo, "skills", "pdf"), "pdf", "Tag v1 pdf.");
  writeSkill(path.join(repo, "skills", "tdd"), "tdd", "Tag v1 tdd.");
  fs.mkdirSync(path.join(repo, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".claude-plugin", "marketplace.json"), JSON.stringify({
    name: "example-catalog",
    plugins: [{ name: "tools", description: "Tools plugin", source: "./plugins/tools" }],
  }, null, 2));
  writeSkill(path.join(repo, "plugins", "tools", "skills", "catalog-pdf"), "catalog-pdf", "Catalog tag v1 pdf.");
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "-qm", "Tag v1 baseline"]);
  const tagCommit = runGit(repo, ["rev-parse", "HEAD"]);
  runGit(repo, ["tag", "v1"]);

  // Advance default branch and create a dedicated "release" branch (later given a same-named tag at tagCommit).
  writeSkill(path.join(repo, "skills", "pdf"), "pdf", "Default branch pdf.");
  runGit(repo, ["commit", "-qam", "Advance default branch"]);
  runGit(repo, ["checkout", "-qb", "release"]);
  writeSkill(path.join(repo, "skills", "pdf"), "pdf", "Release branch pdf.");
  runGit(repo, ["commit", "-qam", "Release branch commit"]);
  runGit(repo, ["checkout", "-q", defaultBranch]);

  const transport = localGitTransport(repo);
  const gitEnv = {
    GIT_ALLOW_PROTOCOL: transport.protocol,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${transport.url}.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/example/skills.git",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  for (const [key, value] of Object.entries(gitEnv)) {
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

    const makeEngine = (name: string) => {
      const dir = path.join(root, name);
      const homes = defaultHomes(dir);
      for (const h of [homes.packdeck, homes.claude, homes.codex]) fs.mkdirSync(h, { recursive: true });
      return { homes, engine: openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false, network }) };
    };

    const importAndConfirm = async (eng: ReturnType<typeof openEngine>, source: string, entry?: string) => {
      const draft = await eng.stageImport(source, undefined, entry) as ImportDraft;
      eng.validateDraft(draft.id, { selection: draft.choices.map((c) => c.code) });
      return eng.confirmDraft(draft.id);
    };

    const desktopTag = makeEngine("desktop-tag");
    const desktopMarket = makeEngine("desktop-market");
    const desktopRawMarket = makeEngine("desktop-raw-market");
    const desktopBranch = makeEngine("desktop-branch");
    const cliTag = makeEngine("cli-tag");
    const cliQualified = makeEngine("cli-qualified");
    const cliBranch = makeEngine("cli-branch");
    const legacyDesktop = makeEngine("legacy-desktop");
    const legacyCli = makeEngine("legacy-cli");

    // 1. Before any branch "v1" exists, save from tag v1 across desktop, GitHub/raw marketplace git, CLI, and legacy copies.
    const dtPack = await importAndConfirm(desktopTag.engine, "https://github.com/example/skills/tree/v1");
    assert.equal(dtPack.branch, "v1");
    assert.equal(dtPack.refKind, "tag");

    const dmPack = await importAndConfirm(desktopMarket.engine, "https://github.com/example/skills/blob/v1/.claude-plugin/marketplace.json", "tools");
    assert.equal(dmPack.branch, "v1");
    assert.equal(dmPack.refKind, "tag");

    const drmPack = await importAndConfirm(desktopRawMarket.engine, "https://raw.githubusercontent.com/example/skills/v1/.claude-plugin/marketplace.json", "tools");
    assert.equal(drmPack.branch, "v1");
    assert.equal(drmPack.refKind, "tag");

    const dbPack = await importAndConfirm(desktopBranch.engine, "https://github.com/example/skills/tree/release");
    assert.equal(dbPack.branch, "release");
    assert.equal(dbPack.refKind, "branch");

    const ldtPack = await importAndConfirm(legacyDesktop.engine, "https://github.com/example/skills/tree/v1");
    // Simulate a pre-refKind legacy pack.json on disk.
    const stripRefKind = (home: string, id: string) => {
      const recordFile = path.join(packDir(home, id), "pack.json");
      const parsed = JSON.parse(fs.readFileSync(recordFile, "utf8")) as Record<string, unknown>;
      delete parsed.refKind;
      fs.writeFileSync(recordFile, JSON.stringify(parsed, null, 2) + "\n");
    };
    stripRefKind(legacyDesktop.homes.packdeck, ldtPack.id);

    const ctPack = cliTag.engine.add("https://github.com/example/skills/tree/v1");
    assert.equal(ctPack.branch, "v1");
    assert.equal(ctPack.refKind, "tag");

    // Re-adding an intact CLI pack saved from a qualified refs/tags/ URL (root or subpath) works offline without network lookup.
    const cqRoot = cliQualified.engine.add("https://github.com/example/skills/tree/refs/tags/v1");
    const cqSub = cliQualified.engine.add("https://github.com/example/skills/tree/refs/tags/v1/skills/pdf");
    assert.equal(cqRoot.refKind, "tag");
    assert.equal(cqSub.refKind, "tag");
    const savedRemoteKey = process.env.GIT_CONFIG_KEY_0;
    process.env.GIT_CONFIG_KEY_0 = "url.file:///nonexistent-offline-remote.insteadOf";
    try {
      const reopenedRoot = cliQualified.engine.add("https://github.com/example/skills/tree/refs/tags/v1");
      const reopenedSub = cliQualified.engine.add("https://github.com/example/skills/tree/refs/tags/v1/skills/pdf");
      assert.equal(reopenedRoot.id, cqRoot.id);
      assert.equal(reopenedSub.id, cqSub.id);
      assert.deepEqual(reopenedSub.skills.map((s) => s.name), ["pdf"]);
    } finally {
      process.env.GIT_CONFIG_KEY_0 = savedRemoteKey;
    }

    const cbPack = cliBranch.engine.add("https://github.com/example/skills/tree/release");
    assert.equal(cbPack.branch, "release");
    assert.equal(cbPack.refKind, "branch");

    const lctPack = legacyCli.engine.add("https://github.com/example/skills/tree/v1");
    stripRefKind(legacyCli.homes.packdeck, lctPack.id);

    // Delete files/ from every saved pack while keeping pack.json.
    for (const [home, id] of [
      [desktopTag.homes.packdeck, dtPack.id],
      [desktopMarket.homes.packdeck, dmPack.id],
      [desktopRawMarket.homes.packdeck, drmPack.id],
      [desktopBranch.homes.packdeck, dbPack.id],
      [cliTag.homes.packdeck, ctPack.id],
      [cliBranch.homes.packdeck, cbPack.id],
      [legacyDesktop.homes.packdeck, ldtPack.id],
      [legacyCli.homes.packdeck, lctPack.id],
    ] as const) {
      fs.rmSync(packFilesRoot(home, id), { recursive: true });
    }

    // 2. Create a branch named "v1" at a DIFFERENT commit, and a tag named "release" at tagCommit.
    runGit(repo, ["checkout", "-qb", "v1"]);
    writeSkill(path.join(repo, "skills", "pdf"), "pdf", "Branch v1 pdf (DIFFERENT BYTES).");
    writeSkill(path.join(repo, "plugins", "tools", "skills", "catalog-pdf"), "catalog-pdf", "Catalog branch v1 pdf (DIFFERENT BYTES).");
    runGit(repo, ["commit", "-qam", "Diverging branch named v1"]);
    runGit(repo, ["checkout", "-q", defaultBranch]);
    runGit(repo, ["tag", "release", tagCommit]);

    // 3. Desktop tag pack: unqualified v1, @v1 and refs/heads/v1 all resolve to branch v1 and must be refused;
    //    qualified refs/tags/v1 restores the tag's original bytes.
    await assert.rejects(desktopTag.engine.stageImport("https://github.com/example/skills/tree/v1"), /tag v1.*resolves to branch v1/);
    await assert.rejects(desktopTag.engine.stageImport("example/skills@v1"), /tag v1.*resolves to branch v1/);
    await assert.rejects(desktopTag.engine.stageImport("https://github.com/example/skills/tree/refs/heads/v1"), /tag v1.*resolves to branch v1/);
    assert.equal(fs.existsSync(packFilesRoot(desktopTag.homes.packdeck, dtPack.id)), false);

    const restoredDesktopTag = await importAndConfirm(desktopTag.engine, "https://github.com/example/skills/tree/refs/tags/v1");
    assert.equal(restoredDesktopTag.refKind, "tag");
    assert.match(fs.readFileSync(path.join(packFilesRoot(desktopTag.homes.packdeck, dtPack.id), "skills", "pdf", "SKILL.md"), "utf8"), /Tag v1 pdf\./);

    // 4. GitHub and raw.githubusercontent.com marketplace entries saved from tag v1 refuse unqualified v1 (now branch v1) and restore from qualified refs/tags/v1.
    await assert.rejects(
      desktopMarket.engine.stageImport("https://github.com/example/skills/blob/v1/.claude-plugin/marketplace.json", undefined, "tools"),
      /tag v1.*resolves to branch v1/,
    );
    assert.equal(fs.existsSync(packFilesRoot(desktopMarket.homes.packdeck, dmPack.id)), false);
    const restoredMarket = await importAndConfirm(desktopMarket.engine, "https://github.com/example/skills/blob/refs/tags/v1/.claude-plugin/marketplace.json", "tools");
    assert.equal(restoredMarket.refKind, "tag");
    assert.match(fs.readFileSync(path.join(packFilesRoot(desktopMarket.homes.packdeck, dmPack.id), "plugins", "tools", "skills", "catalog-pdf", "SKILL.md"), "utf8"), /Catalog tag v1 pdf\./);

    await assert.rejects(
      desktopRawMarket.engine.stageImport("https://raw.githubusercontent.com/example/skills/v1/.claude-plugin/marketplace.json", undefined, "tools"),
      /tag v1.*resolves to branch v1/,
    );
    assert.equal(fs.existsSync(packFilesRoot(desktopRawMarket.homes.packdeck, drmPack.id)), false);
    const restoredRawMarket = await importAndConfirm(desktopRawMarket.engine, "https://raw.githubusercontent.com/example/skills/refs/tags/v1/.claude-plugin/marketplace.json", "tools");
    assert.equal(restoredRawMarket.refKind, "tag");
    assert.match(fs.readFileSync(path.join(packFilesRoot(desktopRawMarket.homes.packdeck, drmPack.id), "plugins", "tools", "skills", "catalog-pdf", "SKILL.md"), "utf8"), /Catalog tag v1 pdf\./);

    // 5. Desktop branch pack "release": refuses qualified refs/tags/release and restores from branch release.
    await assert.rejects(desktopBranch.engine.stageImport("https://github.com/example/skills/tree/refs/tags/release"), /branch release.*resolves to tag release/);
    const restoredBranch = await importAndConfirm(desktopBranch.engine, "https://github.com/example/skills/tree/release");
    assert.equal(restoredBranch.refKind, "branch");
    assert.match(fs.readFileSync(path.join(packFilesRoot(desktopBranch.homes.packdeck, dbPack.id), "skills", "pdf", "SKILL.md"), "utf8"), /Release branch pdf\./);

    // 6. CLI tag pack: refuses unqualified tree/v1 (now branch v1) and restores exact tag bytes from tree/refs/tags/v1.
    //    CLI branch pack "release": refuses qualified refs/tags/release and restores branch release cleanly even with tag release present.
    assert.throws(() => cliTag.engine.add("https://github.com/example/skills/tree/v1"), /tag v1.*resolves to branch v1/);
    assert.equal(fs.existsSync(packFilesRoot(cliTag.homes.packdeck, ctPack.id)), false);
    const restoredCliTag = cliTag.engine.add("https://github.com/example/skills/tree/refs/tags/v1");
    assert.equal(restoredCliTag.refKind, "tag");
    assert.match(fs.readFileSync(path.join(packFilesRoot(cliTag.homes.packdeck, ctPack.id), "skills", "pdf", "SKILL.md"), "utf8"), /Tag v1 pdf\./);

    assert.throws(() => cliBranch.engine.add("https://github.com/example/skills/tree/refs/tags/release"), /branch release.*resolves to tag release/);
    const restoredCliBranch = cliBranch.engine.add("https://github.com/example/skills/tree/release");
    assert.equal(restoredCliBranch.branch, "release");
    assert.equal(restoredCliBranch.refKind, "branch");
    assert.match(fs.readFileSync(path.join(packFilesRoot(cliBranch.homes.packdeck, cbPack.id), "skills", "pdf", "SKILL.md"), "utf8"), /Release branch pdf\./);

    // 7. Legacy records without refKind refuse both unqualified and qualified links while both branch and tag v1 exist.
    await assert.rejects(legacyDesktop.engine.stageImport("https://github.com/example/skills/tree/v1"), /both a branch and a tag named v1.*does not say which one/);
    await assert.rejects(legacyDesktop.engine.stageImport("https://github.com/example/skills/tree/refs/tags/v1"), /both a branch and a tag named v1.*does not say which one/);
    assert.throws(() => legacyCli.engine.add("https://github.com/example/skills/tree/v1"), /both a branch and a tag named v1.*does not say which one/);
    assert.throws(() => legacyCli.engine.add("https://github.com/example/skills/tree/refs/tags/v1"), /both a branch and a tag named v1.*does not say which one/);

    // Removing the colliding branch makes v1 unambiguous again; restoring upgrades the legacy record with refKind: "tag".
    runGit(repo, ["branch", "-D", "v1"]);
    const upgradedDesktop = await importAndConfirm(legacyDesktop.engine, "https://github.com/example/skills/tree/v1");
    assert.equal(upgradedDesktop.refKind, "tag");
    const upgradedCli = legacyCli.engine.add("https://github.com/example/skills/tree/v1");
    assert.equal(upgradedCli.refKind, "tag");
  } finally {
    await server.close();
  }
});

// Intent: specialized import sources (archives, direct SKILL.md links, well-known indexes and marketplace
// catalog entries) restore lost files through the single recovery path and refuse mismatched URLs, pins,
// entries or dropped skills.
test("specialized import sources restore lost files through the unified recovery path and refuse mismatches", async (t) => {
  const root = fs.realpathSync(scratchFolder(t, "packdeck-specialized-recovery-"));
  const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

  // Build two archives (one full, one missing a recorded skill) from real Git trees.
  const fullRepo = plainRepository(path.join(root, "repo-full"));
  writeSkill(path.join(fullRepo, "skills", "alpha"), "alpha", "Alpha archive skill.");
  writeSkill(path.join(fullRepo, "skills", "beta"), "beta", "Beta archive skill.");
  runGit(fullRepo, ["add", "."]);
  runGit(fullRepo, ["commit", "-qm", "Full archive skills"]);
  const fullZip = gitArchive(fullRepo, "zip");
  const fullZipSha = sha(fullZip);

  const shrunkRepo = plainRepository(path.join(root, "repo-shrunk"));
  writeSkill(path.join(shrunkRepo, "skills", "alpha"), "alpha", "Alpha archive skill.");
  runGit(shrunkRepo, ["add", "."]);
  runGit(shrunkRepo, ["commit", "-qm", "Shrunk archive without beta"]);
  const shrunkZip = gitArchive(shrunkRepo, "zip");

  const skillMdV1 = Buffer.from(skillText("brand-guide", "Original direct skill."));
  const skillMdV2 = Buffer.from(skillText("brand-guide", "Restored direct skill."));
  const skillMdRenamed = Buffer.from(skillText("other-name", "Renamed direct skill."));

  const alphaMd = Buffer.from(skillText("alpha", "Well-known alpha."));
  const betaMd = Buffer.from(skillText("beta", "Well-known beta."));
  const makeIndex = (includeBeta: boolean) => Buffer.from(JSON.stringify({
    skills: [
      { name: "alpha", type: "skill-md", url: "/skills/alpha/SKILL.md", digest: `sha256:${sha(alphaMd)}` },
      ...(includeBeta ? [{ name: "beta", type: "skill-md", url: "/skills/beta/SKILL.md", digest: `sha256:${sha(betaMd)}` }] : []),
    ],
  }));

  const archiveUrl = "https://files.example.org/bundles/team.zip";
  const pinnedArchiveUrl = `${archiveUrl}#sha256=${fullZipSha}`;
  const unpinnedArchiveUrl = "https://files.example.org/bundles/rolling.zip";
  const directSkillUrl = "https://files.example.org/team/brand/SKILL.md";
  const wellKnownUrl = "https://index.example.org/.well-known/agent-skills/index.json";
  const catalogUrl = "https://catalog.example.org/marketplace.json";
  const catalogArchiveUrl = "https://catalog.example.org/packs/tools.zip";

  const pages: Record<string, { status?: number; body?: Buffer | string; headers?: Record<string, string> }> = {
    [archiveUrl]: { body: fullZip },
    [unpinnedArchiveUrl]: { body: fullZip },
    [directSkillUrl]: { body: skillMdV1 },
    [wellKnownUrl]: { body: makeIndex(true) },
    "https://index.example.org/skills/alpha/SKILL.md": { body: alphaMd },
    "https://index.example.org/skills/beta/SKILL.md": { body: betaMd },
    [catalogUrl]: {
      body: JSON.stringify({
        name: "remote-catalog",
        plugins: [
          { name: "tools-a", description: "Entry A", source: { source: "archive", url: catalogArchiveUrl, sha256: fullZipSha } },
          { name: "tools-b", description: "Entry B", source: { source: "archive", url: catalogArchiveUrl, sha256: fullZipSha } },
        ],
      }),
    },
    [catalogArchiveUrl]: { body: fullZip },
  };

  const homes = defaultHomes(path.join(root, "home"));
  for (const h of [homes.packdeck, homes.claude, homes.codex]) fs.mkdirSync(h, { recursive: true });
  const network: NetworkOptions = {
    lookup: async () => [{ address: "93.184.216.34", family: 4 } as ResolvedAddress],
    transport: async (url): Promise<TransportResponse> => {
      const page = pages[url.href];
      return page ? answer(page.status ?? 200, page.body ?? "", page.headers ?? {}) : answer(404);
    },
    connect: () => assert.fail("specialized link test makes no Git connection"),
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false, network });

  const confirm = async (source: string, entry?: string) => {
    const draft = await engine.stageImport(source, undefined, entry) as ImportDraft;
    engine.validateDraft(draft.id, { selection: draft.choices.map((c) => c.code) });
    return engine.confirmDraft(draft.id);
  };

  // 1. Pinned archive restores from exact same URL+#sha256, refuses unpinned or different pin, and publishes in an active profile.
  const archPack = await confirm(pinnedArchiveUrl);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", archPack.id);
  engine.on("Daily");
  const archFiles = packFilesRoot(homes.packdeck, archPack.id);
  fs.rmSync(archFiles, { recursive: true });

  await assert.rejects(engine.stageImport(archiveUrl), /different source/i);
  await assert.rejects(engine.stageImport(`${archiveUrl}#sha256=${"0".repeat(64)}`), /different source/i);
  await confirm(pinnedArchiveUrl);
  const { effects } = engine.on("Daily");
  assert.deepEqual(effects.filter((line) => line.includes(": left out ")), []);
  assert.equal(fs.existsSync(path.join(archFiles, "skills", "beta", "SKILL.md")), true);

  // Unpinned archive refuses if server drops a recorded skill.
  const rollPack = await confirm(unpinnedArchiveUrl);
  fs.rmSync(packFilesRoot(homes.packdeck, rollPack.id), { recursive: true });
  pages[unpinnedArchiveUrl] = { body: shrunkZip };
  await assert.rejects(engine.stageImport(unpinnedArchiveUrl), /no longer has beta in its recorded folder/);
  pages[unpinnedArchiveUrl] = { body: fullZip };
  await confirm(unpinnedArchiveUrl);

  // 2. Direct SKILL.md link restores updated bytes for same recorded skill name and refuses if skill was renamed.
  const directPack = await confirm(directSkillUrl);
  const directFiles = packFilesRoot(homes.packdeck, directPack.id);
  fs.rmSync(directFiles, { recursive: true });
  pages[directSkillUrl] = { body: skillMdRenamed };
  await assert.rejects(engine.stageImport(directSkillUrl), /no longer has brand-guide in its recorded folder/);
  pages[directSkillUrl] = { body: skillMdV2 };
  await confirm(directSkillUrl);
  assert.match(fs.readFileSync(path.join(directFiles, "brand-guide", "SKILL.md"), "utf8"), /Restored direct skill\./);

  // 3. Well-known index refuses filtered #@alpha URL and dropped skill beta, and restores full index cleanly.
  const wkPack = await confirm(wellKnownUrl);
  const wkFiles = packFilesRoot(homes.packdeck, wkPack.id);
  fs.rmSync(wkFiles, { recursive: true });
  await assert.rejects(engine.stageImport(`${wellKnownUrl}#@alpha`), /different source/i);
  pages[wellKnownUrl] = { body: makeIndex(false) };
  await assert.rejects(engine.stageImport(wellKnownUrl), /no longer has beta in its recorded folder/);
  pages[wellKnownUrl] = { body: makeIndex(true) };
  await confirm(wellKnownUrl);
  assert.equal(fs.existsSync(path.join(wkFiles, "beta", "SKILL.md")), true);

  // 4. Marketplace catalog entry refuses a different entry name or direct archive URL without --entry, and restores same entry.
  const catPack = await confirm(catalogUrl, "tools-a");
  const catFiles = packFilesRoot(homes.packdeck, catPack.id);
  fs.rmSync(catFiles, { recursive: true });
  await assert.rejects(engine.stageImport(catalogUrl, undefined, "tools-b"), /different source/i);
  await assert.rejects(engine.stageImport(`${catalogArchiveUrl}#sha256=${fullZipSha}`), /different source/i);
  await confirm(catalogUrl, "tools-a");
  assert.equal(fs.existsSync(path.join(catFiles, "skills", "alpha", "SKILL.md")), true);
});

// codeViews refuses local code plugins off Linux x64 (VISION.md: only the Linux x64 worker is verified).
test(
  "source parsers restore lost files through the unified recovery path and refuse direct archive imports",
  { skip: (process.platform !== "linux" || process.arch !== "x64") && "runs only on Linux x64" },
  async (t) => {
    const root = fs.realpathSync(scratchFolder(t, "packdeck-parser-recovery-"));
    const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    const fullRepo = plainRepository(path.join(root, "repo-full"));
    writeSkill(path.join(fullRepo, "skills", "alpha"), "alpha", "Alpha archive skill.");
    writeSkill(path.join(fullRepo, "skills", "beta"), "beta", "Beta archive skill.");
    runGit(fullRepo, ["add", "."]);
    runGit(fullRepo, ["commit", "-qm", "Full archive skills"]);
    const fullZip = gitArchive(fullRepo, "zip");
    const fullZipSha = sha(fullZip);

    const parserHost = "parser.example.org";
    const parserArchiveUrl = `https://${parserHost}/skills.zip`;
    const parserLink = "https://links.example.net/skills/team";
    const homes = defaultHomes(path.join(root, "home"));
    for (const h of [homes.packdeck, homes.claude, homes.codex]) fs.mkdirSync(h, { recursive: true });
    const stand = standInWorker();
    const network: NetworkOptions = {
      lookup: async () => [{ address: "93.184.216.34", family: 4 } as ResolvedAddress],
      transport: async (url): Promise<TransportResponse> =>
        url.href === parserArchiveUrl ? answer(200, fullZip) : answer(404),
      connect: () => assert.fail("source parser test makes no Git connection"),
    };
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false, network, worker: stand.worker });
    const confirm = async (source: string, parser: { parser: string; destination: string }) => {
      const draft = await engine.stageImport(source, undefined, undefined, parser) as ImportDraft;
      engine.validateDraft(draft.id, { selection: draft.choices.map((c) => c.code) });
      return engine.confirmDraft(draft.id);
    };

    const plugins = codeViews(homes.packdeck);
    const parserId = "code:catalog";
    const pkgDir = codePackage(root, parserId, "source", parserHost, guest(JSON.stringify({ source: parserArchiveUrl, pin: fullZipSha })));
    plugins.add(pkgDir);
    plugins.review(parserId).apply();
    const shown = await engine.sourceChoice(parserLink, parserId);
    const parserPack = await confirm(parserLink, { parser: parserId, destination: shown.destination });
    assert.equal(parserPack.refresh?.kind, "parser");
    const parserFiles = packFilesRoot(homes.packdeck, parserPack.id);
    fs.rmSync(parserFiles, { recursive: true });

    await assert.rejects(engine.stageImport(`${parserArchiveUrl}#sha256=${fullZipSha}`), /different source/i);
    const restoredParser = await confirm(parserLink, { parser: parserId, destination: shown.destination });
    assert.equal(restoredParser.refresh?.kind, "parser");
    assert.equal(fs.existsSync(path.join(parserFiles, "skills", "alpha", "SKILL.md")), true);
  },
);
