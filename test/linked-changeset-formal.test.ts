// Change-set writes (packdeck.plugins.apply, such as the desktop ProfileImpact preview dialog), file-set writes
// (applyFileSet), their Undo (including legacy pre-settingsFile registered-harness switches), and interrupted-write
// recovery succeed when Packdeck's own home folder (~/.packdeck) is a symlink or beneath a linked parent, while still
// refusing symlinks below the resolved Packdeck home, dangling home links, linked agent settings files on Apply,
// post-Apply linked agent homes on Undo, foreign copied-library targets/quarantine copies, forged unmarked targets,
// and home-link redirects across locking, capture, writes, History publication, durable commit, and recovery.
//
// Checks in this file:
// 1. Bounded layout, copied-home, case-only, and descendant-link checks:
//    - Across plain, linked-home, and linked-parent layouts, previewed profile switches, multi-op library/agent
//      change sets, applyFileSet, and Undo (including legacy pre-settingsFile registered-harness switches) match;
//      Undo works on History recorded before ~/.packdeck became a link and on a case-only PACKDECK_HOME reopening
//      on case-insensitive volumes without following descendant links.
//    - Copying a linked library keeps Undo inside the copy when configured spelling matches, refuses Undo when
//      unmarked History targets come from a different configured spelling or forged foreign targets, and refuses
//      pack/agent removal when a quarantinePath points outside the locked library.
//    - Every tested symlink below the resolved Packdeck home (including staged-sets on Apply/Undo and readLogo with
//      a valid canonical SVG hash), dangling home link, linked/dangling agent settings file on Apply, and post-Apply
//      linked agent home on Undo are refused without modifying external targets.
// 2. Real-engine replays of the bounded event-order spec (evidence/changeset-order-spec.mjs):
//    - Redirect after acquiring .write-lock before callback (Apply, applyFileSet, Undo, stagedSets.decide, stagedSets.undo);
//    - Redirect after capture before withPluginWrites starts (Apply, applyFileSet);
//    - Redirect mid-Apply (settings and library-only), mid-applyFileSet, mid-Undo, and between History publication
//      and durable journal commit (Apply, applyFileSet, and Undo);
//    - Abrupt child-process mid-write crash -> linked-home approval withdrawal -> locked recovery rebuilding plugins.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { loadApprovals, saveApprovals } from "../src/approvals.ts";
import { checkedLogo, logoHash, readLogo } from "../src/agent-logo.ts";
import { openEngine } from "../src/engine.ts";
import { RECORD_FILE, recordText, switchRecord, type Binding } from "../src/harness-switch.ts";
import { validateImport } from "../src/import-draft.ts";
import { defaultHomes, entityAllowRoots, packFilesRoot } from "../src/paths.ts";
import { applyChangeSet, applyFileSet, undoNewest } from "../src/plugins.ts";
import { writeDigest } from "../src/plugin-writes.ts";
import { quarantineSkill } from "../src/quarantine.ts";
import { removeTree } from "../src/remove-tree.ts";
import { loadPacks, loadProfiles, loadQuarantine, PackdeckError } from "../src/store.ts";
import { atomicWrite, atomicWriteSettings, withWriteLock } from "../src/transaction.ts";
import { installStandIns, stripAgentEnv } from "./agent-env.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

installStandIns("echo");

const LAYOUTS = ["plain", "linked home", "linked parent"] as const;
type Layout = typeof LAYOUTS[number];

const COMMAND_TEXT = "---\ndescription: Draft release notes\n---\nSummarize changes since the last release.\n";
const SKILL_TEXT = "---\nname: summarize\ndescription: Summarize a release\n---\nUse the original notes.\n";
const SVG_LOGO = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#3366ff"/></svg>').toString("base64")}`;

function makeFixture(t: TestContext, layout: Layout, options: { withGrok?: boolean; withServer?: boolean } = {}) {
  const root = scratchFolder(t, "packdeck-linked-changeset-");
  const homes = defaultHomes(root);
  const target = layout === "plain" ? homes.packdeck : path.join(root, "packdeck-data");
  fs.mkdirSync(target, { recursive: true });
  if (layout === "linked home") {
    fs.symlinkSync(target, homes.packdeck, "junction");
  } else if (layout === "linked parent") {
    const parent = path.join(root, "linked");
    fs.symlinkSync(root, parent, "junction");
    homes.packdeck = path.join(parent, path.basename(target));
  }
  const agentDirs = [homes.claude, homes.codex, ...(options.withGrok ? [homes.grok] : [])];
  for (const dir of agentDirs) fs.mkdirSync(dir, { recursive: true });
  const claudeSettings = path.join(homes.claude, "settings.json");
  const codexSettings = path.join(homes.codex, "config.toml");
  const grokSettings = path.join(homes.grok, "config.toml");
  const claudeOriginal = '{"model":"fixture"}\n';
  const codexOriginal = 'model = "fixture"\n';
  const grokOriginal = 'model = "fixture"\n';
  fs.writeFileSync(claudeSettings, claudeOriginal);
  fs.writeFileSync(codexSettings, codexOriginal);
  if (options.withGrok) fs.writeFileSync(grokSettings, grokOriginal);

  const pack = path.join(root, "notes");
  fs.mkdirSync(path.join(pack, "commands"), { recursive: true });
  fs.mkdirSync(path.join(pack, "skills", "summarize"), { recursive: true });
  fs.mkdirSync(path.join(pack, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(pack, ".claude-plugin", "plugin.json"), '{"name":"notes"}\n');
  fs.writeFileSync(path.join(pack, "commands", "draft-notes.md"), COMMAND_TEXT);
  fs.writeFileSync(path.join(pack, "skills", "summarize", "SKILL.md"), SKILL_TEXT);
  if (options.withServer) {
    fs.writeFileSync(path.join(pack, ".mcp.json"), '{"mcpServers":{"docs":{"type":"http","url":"https://docs.example.com/mcp"}}}\n');
  }

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });
  const { id: packId } = engine.add(pack);
  engine.createProfile("Notes");
  engine.addToProfile("Notes", packId);
  return { root, homes, target, engine, packId, pack, claudeSettings, codexSettings, grokSettings, claudeOriginal, codexOriginal, grokOriginal };
}

for (const layout of LAYOUTS) {
  test(`previewed profile switch and Undo match across a ${layout} Packdeck home`, (t) => {
    const { homes, target, engine, claudeSettings, codexSettings, grokSettings, claudeOriginal, codexOriginal, grokOriginal } = makeFixture(t, layout, { withGrok: true });
    const set = {
      title: "Turn on Notes",
      operations: [
        { op: "switch" as const, id: "profile:Notes", enabled: true },
        { op: "add" as const, id: "profile:Scratch" },
        { op: "switch" as const, id: "view:studio", enabled: false },
      ],
    };

    const checked = engine.plugins.check(set);
    assert.equal(checked.ok, true, JSON.stringify(checked.refusals));
    assert.equal(checked.touchesSettings, true);

    const applied = engine.plugins.apply(set, checked.digest);
    assert.equal(applied.steps.length, 3);
    assert.equal(loadProfiles(target).find((p) => p.name === "Notes")?.on, true);
    assert.ok(loadProfiles(target).some((p) => p.name === "Scratch"));
    assert.ok(engine.plugins.off().includes("view:studio"));

    const pubRecord = path.join(target, "generated", "published", "pd-notes.json");
    assert.ok(fs.lstatSync(pubRecord).isFile(), `${layout}: publishing record written`);
    const cmd = engine.commands().find((c) => c.sourceKind === "library");
    assert.deepEqual(cmd?.activeHarnesses ?? [], ["claude", "codex", "grok"]);

    // Agent settings still reference the configured marketplace spelling.
    const claudeAfter = fs.readFileSync(claudeSettings, "utf8");
    const codexAfter = fs.readFileSync(codexSettings, "utf8");
    const grokAfter = fs.readFileSync(grokSettings, "utf8");
    assert.notEqual(claudeAfter, claudeOriginal);
    assert.notEqual(codexAfter, codexOriginal);
    assert.notEqual(grokAfter, grokOriginal);
    assert.ok(claudeAfter.includes(path.join(homes.packdeck, "generated", "marketplace")));
    assert.ok(fs.lstatSync(path.join(homes.grok, "plugins", "pd-notes")).isDirectory());

    const hist = engine.plugins.history();
    assert.equal(hist.sets.length, 1);
    assert.equal(hist.sets[0].id, applied.id);

    const undone = engine.plugins.undo(applied.id);
    assert.equal(undone.id, applied.id);
    assert.equal(engine.plugins.history().sets.length, 0);
    assert.equal(fs.existsSync(path.join(target, "plugin-history")), false);
    assert.equal(loadProfiles(target).find((p) => p.name === "Notes")?.on, false);
    assert.equal(loadProfiles(target).some((p) => p.name === "Scratch"), false);
    assert.equal(engine.plugins.off().includes("view:studio"), false);
    assert.equal(fs.readFileSync(claudeSettings, "utf8"), claudeOriginal);
    assert.equal(fs.readFileSync(codexSettings, "utf8"), codexOriginal);
    assert.equal(fs.readFileSync(grokSettings, "utf8"), grokOriginal);
    assert.equal(fs.existsSync(path.join(homes.grok, "plugins", "pd-notes")), false);
  });

  test(`library, draft, logo, binding, and quarantine change sets succeed and undo in a ${layout} Packdeck home`, (t) => {
    const { root, homes, target, engine, packId } = makeFixture(t, layout);

    // 1. Add pack from staged import draft in a change set, then turn a profile holding it on and undo cleanly.
    const extraSource = path.join(root, "extra-pack");
    fs.mkdirSync(path.join(extraSource, "skills", "lint"), { recursive: true });
    fs.writeFileSync(path.join(extraSource, "skills", "lint", "SKILL.md"), "---\nname: lint\ndescription: Lint helper\n---\nCheck lint.\n");
    const staged = engine.stageFolder(extraSource);
    validateImport(homes.packdeck, staged.id, { selection: staged.choices.map((c) => c.code) });
    const addSet = {
      operations: [
        { op: "add" as const, id: `pack:${staged.packId}`, draft: staged.id },
        { op: "add" as const, id: "profile:Extra" },
        { op: "add-member" as const, profile: "profile:Extra", pack: `pack:${staged.packId}` },
        { op: "switch" as const, id: "profile:Extra", enabled: true },
      ],
    };
    const checkedAdd = engine.plugins.check(addSet);
    assert.equal(checkedAdd.ok, true, JSON.stringify(checkedAdd.refusals));
    const appliedAdd = engine.plugins.apply(addSet, checkedAdd.digest);
    assert.ok(loadPacks(target).some((p) => p.id === staged.packId));
    assert.equal(fs.existsSync(path.join(target, "drafts", staged.id)), false);
    assert.ok(fs.lstatSync(path.join(target, "generated", "published", "pd-extra.json")).isFile());
    engine.plugins.undo(appliedAdd.id);
    assert.equal(loadPacks(target).some((p) => p.id === staged.packId), false);
    assert.ok(fs.existsSync(path.join(target, "drafts", staged.id)));

    // 2. Custom agent with SVG logo: add, readLogo through linked home, clear logo, remove agent, then Undo.
    const customSkills = path.join(root, "custom-agent", "skills");
    fs.mkdirSync(customSkills, { recursive: true });
    const manifest = {
      id: "acme",
      name: "Acme Agent",
      logo: SVG_LOGO,
      skills: [{ path: "~/custom-agent/skills", switch: "quarantine" as const }],
      hooks: [],
      agents: [],
      reload: "Restart Acme Agent.",
    };
    const agentSet = { operations: [{ op: "add" as const, id: "agent:acme", manifest }] };
    const checkedAgent = engine.plugins.check(agentSet);
    assert.equal(checkedAgent.ok, true, JSON.stringify(checkedAgent.refusals));
    const appliedAgent = engine.plugins.apply(agentSet, checkedAgent.digest);
    const listed = engine.plugins.list().find((p) => p.id === "agent:acme");
    assert.ok(listed?.logo?.startsWith("data:image/svg+xml;base64,"), `${layout}: logo read back`);
    assert.ok(readLogo(homes.packdeck, "acme", listed!.settings.logo!), `${layout}: readLogo resolves linked home`);
    const clearLogoSet = { operations: [{ op: "set" as const, id: "agent:acme", key: "logo", value: null }] };
    engine.plugins.apply(clearLogoSet, engine.plugins.check(clearLogoSet).digest);
    assert.equal(engine.plugins.list().find((p) => p.id === "agent:acme")?.logo, undefined);
    engine.plugins.undo();
    assert.ok(engine.plugins.list().find((p) => p.id === "agent:acme")?.logo);
    engine.plugins.undo(appliedAgent.id);
    assert.equal(engine.plugins.list().some((p) => p.id === "agent:acme"), false);

    // 3. Remove member from off profile, remove profile with folder binding, and remove library pack, then Undo.
    const boundDir = path.join(root, "project-dir");
    fs.mkdirSync(boundDir);
    engine.bindFolder(boundDir, "Notes");
    const removeSet = {
      operations: [
        { op: "remove-member" as const, profile: "profile:Notes", pack: `pack:${packId}` },
        { op: "remove" as const, id: "profile:Notes" },
        { op: "remove" as const, id: `pack:${packId}` },
      ],
    };
    const checkedRemove = engine.plugins.check(removeSet);
    assert.equal(checkedRemove.ok, true, JSON.stringify(checkedRemove.refusals));
    engine.plugins.apply(removeSet, checkedRemove.digest);
    assert.equal(loadProfiles(target).some((p) => p.name === "Notes"), false);
    assert.equal(loadPacks(target).some((p) => p.id === packId), false);
    engine.plugins.undo();
    assert.ok(loadProfiles(target).some((p) => p.name === "Notes"));
    assert.ok(loadPacks(target).some((p) => p.id === packId));

    // 4. Removing an installed pack with a quarantined skill stored under the configured home spelling restores it and undoes cleanly.
    const piSkills = path.join(root, ".pi", "agent", "skills");
    const piSkillDir = path.join(piSkills, "local-skill");
    fs.mkdirSync(piSkillDir, { recursive: true });
    fs.writeFileSync(path.join(piSkillDir, "SKILL.md"), "---\nname: local-skill\ndescription: Local\n---\nBody.\n");
    engine.scan();
    const installedPack = loadPacks(target).find((p) => p.id === "installed:pi");
    assert.ok(installedPack);
    // Quarantine under target so quarantinePath is created cleanly, then rewrite manifest entry to configured spelling
    // to verify legacy manifests with linked-home quarantinePath are also handled.
    const entry = quarantineSkill(target, installedPack.skills[0], installedPack.skills, entityAllowRoots(homes), "pi");
    assert.equal(fs.existsSync(piSkillDir), false);
    const manifestPath = path.join(target, "disabled", "manifest.json");
    const legacyManifest = loadQuarantine(target).map((item) => ({
      ...item,
      quarantinePath: path.join(homes.packdeck, path.relative(target, item.quarantinePath)),
    }));
    fs.writeFileSync(manifestPath, JSON.stringify(legacyManifest, null, 2) + "\n");
    const removeInstalled = { operations: [{ op: "remove" as const, id: "pack:installed:pi" }] };
    const checkedQ = engine.plugins.check(removeInstalled);
    assert.equal(checkedQ.ok, true, JSON.stringify(checkedQ.refusals));
    engine.plugins.apply(removeInstalled, checkedQ.digest);
    assert.ok(fs.existsSync(piSkillDir), `${layout}: quarantined skill restored`);
    assert.equal(fs.existsSync(entry.quarantinePath), false);
    engine.plugins.undo();
    assert.equal(fs.existsSync(piSkillDir), false, `${layout}: Undo re-quarantines skill`);
  });
}

test("Undo succeeds on a History entry recorded before ~/.packdeck became a symlink", (t) => {
  const { root, homes, engine, claudeSettings, codexSettings, claudeOriginal, codexOriginal } = makeFixture(t, "plain");
  const set = { operations: [{ op: "switch" as const, id: "profile:Notes", enabled: true }] };
  const applied = engine.plugins.apply(set, engine.plugins.check(set).digest);
  assert.notEqual(fs.readFileSync(claudeSettings, "utf8"), claudeOriginal);

  // Relocate ~/.packdeck to another folder and replace ~/.packdeck with a symlink to it.
  const moved = path.join(root, "relocated-packdeck");
  fs.renameSync(homes.packdeck, moved);
  fs.symlinkSync(moved, homes.packdeck, "junction");

  const linkedEngine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });
  const undone = linkedEngine.plugins.undo(applied.id);
  assert.equal(undone.id, applied.id);
  assert.equal(linkedEngine.plugins.history().sets.length, 0);
  assert.equal(loadProfiles(moved).find((p) => p.name === "Notes")?.on, false);
  assert.equal(fs.readFileSync(claudeSettings, "utf8"), claudeOriginal);
  assert.equal(fs.readFileSync(codexSettings, "utf8"), codexOriginal);
});

test("linked Packdeck home still refuses every symlink below resolved home, dangling home, and linked agent files", async (t) => {
  const probeRoot = scratchFolder(t, "packdeck-link-probe-");
  const allowFileLinks = canLinkFiles(t, probeRoot);

  // 1. Below-home directory and file symlinks during profile-switch Apply.
  const switchCases: Array<{ rel: string; kind: "dir" | "file" }> = [
    { rel: "plugin-history", kind: "dir" },
    { rel: "generated", kind: "dir" },
    { rel: "generated/marketplace", kind: "dir" },
    { rel: "generated/marketplace/plugins/pd-notes", kind: "dir" },
    { rel: "generated/published", kind: "dir" },
    { rel: "backups", kind: "dir" },
    ...(allowFileLinks
      ? [
        { rel: "plugin-history.json", kind: "file" as const },
        { rel: "plugins.json", kind: "file" as const },
        { rel: "profiles.json", kind: "file" as const },
        { rel: "state.json", kind: "file" as const },
      ]
      : []),
  ];

  for (const { rel, kind } of switchCases) {
    const { root, target, engine, claudeSettings, codexSettings, claudeOriginal, codexOriginal } = makeFixture(t, "linked home");
    const outside = path.join(root, "outside-target");
    if (kind === "dir") {
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(outside, "sentinel.txt"), "untouched\n");
    } else {
      const placeholder = rel === "profiles.json"
        ? fs.readFileSync(path.join(target, "profiles.json"), "utf8")
        : rel === "plugin-history.json"
          ? '{"version":1,"keep":20,"sets":[]}\n'
          : rel === "plugins.json"
            ? '{"version":1,"plugins":[]}\n'
            : '{"version":1,"files":{},"takeovers":[]}\n';
      fs.writeFileSync(outside, placeholder);
    }
    const beforeOutside = writeDigest(outside);
    const place = path.join(target, ...rel.split("/"));
    fs.mkdirSync(path.dirname(place), { recursive: true });
    if (fs.lstatSync(place, { throwIfNoEntry: false })) removeTree(place, true);
    fs.symlinkSync(outside, place, kind === "dir" ? "junction" : "file");

    const set = { operations: [{ op: "switch" as const, id: "profile:Notes", enabled: true }] };
    assert.throws(() => engine.plugins.apply(set), /link|plain/i, `expected refusal for ${rel}`);
    assert.equal(writeDigest(outside), beforeOutside, `outside target untouched for ${rel}`);
    assert.equal(fs.readFileSync(claudeSettings, "utf8"), claudeOriginal, `claude settings untouched for ${rel}`);
    assert.equal(fs.readFileSync(codexSettings, "utf8"), codexOriginal, `codex settings untouched for ${rel}`);
    if (rel !== "plugin-history.json") assert.equal(engine.plugins.history().sets.length, 0, `no history for ${rel}`);
  }

  // 2. Linked library folder refused when removing pack via change set.
  {
    const { root, target, engine, packId } = makeFixture(t, "linked home");
    const movedLib = path.join(root, "moved-library");
    fs.renameSync(path.join(target, "library"), movedLib);
    fs.symlinkSync(movedLib, path.join(target, "library"), "junction");
    const beforeLib = writeDigest(movedLib);
    const set = {
      operations: [
        { op: "remove-member" as const, profile: "profile:Notes", pack: `pack:${packId}` },
        { op: "remove" as const, id: `pack:${packId}` },
      ],
    };
    assert.throws(() => engine.plugins.apply(set), /no pack|link|plain/i);
    assert.equal(writeDigest(movedLib), beforeLib);
  }

  // 3. Linked agents folder refused for saveLogo and readLogo (proving the exact SVG and valid hash succeed in a plain slot first).
  {
    const { root, homes, target, engine } = makeFixture(t, "linked home");
    const canonicalLogo = checkedLogo(SVG_LOGO);
    assert.ok(canonicalLogo, "fixture SVG logo is accepted by checkedLogo");
    const expectedHash = logoHash(canonicalLogo);
    const svgBytes = Buffer.from(canonicalLogo.slice(canonicalLogo.indexOf(",") + 1), "base64");
    const plainLogo = path.join(target, "agents", "acme", "logo");
    fs.mkdirSync(path.dirname(plainLogo), { recursive: true });
    fs.writeFileSync(plainLogo, svgBytes);
    assert.equal(readLogo(homes.packdeck, "acme", expectedHash), canonicalLogo, "plain agents slot returns verified SVG");
    removeTree(path.join(target, "agents"), true);

    const customSkills = path.join(root, "custom-agent", "skills");
    fs.mkdirSync(customSkills, { recursive: true });
    const outsideAgents = path.join(root, "outside-agents");
    fs.mkdirSync(outsideAgents);
    fs.writeFileSync(path.join(outsideAgents, "sentinel.txt"), "keep\n");
    const beforeAgents = writeDigest(outsideAgents);
    fs.symlinkSync(outsideAgents, path.join(target, "agents"), "junction");
    const set = {
      operations: [{
        op: "add" as const,
        id: "agent:acme",
        manifest: {
          id: "acme",
          name: "Acme",
          logo: SVG_LOGO,
          skills: [{ path: "~/custom-agent/skills", switch: "quarantine" as const }],
          hooks: [],
          agents: [],
          reload: "Restart Acme.",
        },
      }],
    };
    assert.throws(() => engine.plugins.apply(set), /not reached through a plain directory/);
    assert.equal(writeDigest(outsideAgents), beforeAgents);
    fs.mkdirSync(path.join(outsideAgents, "acme"), { recursive: true });
    fs.writeFileSync(path.join(outsideAgents, "acme", "logo"), svgBytes);
    assert.equal(readLogo(homes.packdeck, "acme", expectedHash), undefined, "linked agents slot refused even with valid logo hash");
  }

  // 4. Linked drafts folder refused when adding a pack from a draft.
  {
    const { root, homes, target, engine } = makeFixture(t, "linked home");
    const extraSource = path.join(root, "extra-pack");
    fs.mkdirSync(path.join(extraSource, "skills", "lint"), { recursive: true });
    fs.writeFileSync(path.join(extraSource, "skills", "lint", "SKILL.md"), "---\nname: lint\ndescription: Lint\n---\nLint.\n");
    const staged = engine.stageFolder(extraSource);
    validateImport(homes.packdeck, staged.id, { selection: staged.choices.map((c) => c.code) });
    const movedDrafts = path.join(root, "moved-drafts");
    fs.renameSync(path.join(target, "drafts"), movedDrafts);
    fs.symlinkSync(movedDrafts, path.join(target, "drafts"), "junction");
    const beforeDrafts = writeDigest(movedDrafts);
    const set = { operations: [{ op: "add" as const, id: `pack:${staged.packId}`, draft: staged.id }] };
    assert.throws(() => engine.plugins.apply(set), /link|plain/i);
    assert.equal(writeDigest(movedDrafts), beforeDrafts);
  }

  // 5. Dangling ~/.packdeck symlink refused by applyChangeSet and undoNewest.
  {
    const root = scratchFolder(t, "packdeck-dangling-");
    const dangling = path.join(root, ".packdeck");
    fs.symlinkSync(path.join(root, "missing"), dangling, "junction");
    assert.throws(
      () => applyChangeSet(dangling, {} as never, { operations: [{ op: "add", id: "profile:X" }] }, {} as never),
      (error: unknown) => error instanceof PackdeckError && /reached through a link/.test(error.message),
    );
    assert.throws(
      () => undoNewest(dangling, {} as never),
      (error: unknown) => error instanceof PackdeckError && /reached through a link/.test(error.message),
    );
  }

  // 6. Agent link refusals: symlinked or dangling ~/.codex/config.toml refused on Apply;
  // replacing plain ~/.codex with a symlink after Apply refused on Undo.
  if (allowFileLinks) {
    {
      const { root, homes, engine } = makeFixture(t, "linked home");
      const outsideToml = path.join(root, "outside-config.toml");
      fs.writeFileSync(outsideToml, 'model = "outside"\n');
      const beforeOutside = writeDigest(outsideToml);
      fs.unlinkSync(path.join(homes.codex, "config.toml"));
      fs.symlinkSync(outsideToml, path.join(homes.codex, "config.toml"), "file");
      const set = { operations: [{ op: "switch" as const, id: "profile:Notes", enabled: true }] };
      assert.throws(() => engine.plugins.apply(set), /link/i);
      assert.equal(writeDigest(outsideToml), beforeOutside);
    }
    {
      const { root, homes, engine } = makeFixture(t, "linked home");
      fs.unlinkSync(path.join(homes.codex, "config.toml"));
      fs.symlinkSync(path.join(root, "missing-config.toml"), path.join(homes.codex, "config.toml"), "file");
      const set = { operations: [{ op: "switch" as const, id: "profile:Notes", enabled: true }] };
      assert.throws(() => engine.plugins.apply(set), /link/i);
    }
  }
  {
    const { root, homes, engine } = makeFixture(t, "linked home");
    const set = { operations: [{ op: "switch" as const, id: "profile:Notes", enabled: true }] };
    engine.plugins.apply(set, engine.plugins.check(set).digest);
    const movedCodex = path.join(root, "moved-codex");
    fs.renameSync(homes.codex, movedCodex);
    fs.symlinkSync(movedCodex, homes.codex, "junction");
    const beforeCodex = writeDigest(movedCodex);
    assert.throws(() => engine.plugins.undo(), /not reached through a plain directory/);
    assert.equal(writeDigest(movedCodex), beforeCodex);
  }

  // 7. Post-Apply symlink replacements below resolved home refused on Undo.
  for (const rel of ["plugin-history", "generated"] as const) {
    const { root, target, engine } = makeFixture(t, "linked home");
    const set = { operations: [{ op: "switch" as const, id: "profile:Notes", enabled: true }] };
    engine.plugins.apply(set, engine.plugins.check(set).digest);
    const place = path.join(target, rel);
    const moved = path.join(root, `moved-${rel}`);
    fs.renameSync(place, moved);
    fs.symlinkSync(moved, place, "junction");
    const beforeMoved = writeDigest(moved);
    assert.throws(() => engine.plugins.undo(), /link|plain|changed after this set/i, `Undo refuses linked ${rel}`);
    assert.equal(writeDigest(moved), beforeMoved, `Undo leaves moved ${rel} untouched`);
  }

  if (allowFileLinks) {
    // Symlinked plugin-history.json on Undo when only 1 set exists (earlier === null must NOT unlink symlink!).
    {
      const { root, target, engine } = makeFixture(t, "linked home");
      const set = { operations: [{ op: "switch" as const, id: "profile:Notes", enabled: true }] };
      engine.plugins.apply(set, engine.plugins.check(set).digest);
      const histFile = path.join(target, "plugin-history.json");
      const movedHist = path.join(root, "moved-history.json");
      fs.renameSync(histFile, movedHist);
      fs.symlinkSync(movedHist, histFile, "file");
      const beforeMoved = writeDigest(movedHist);
      assert.throws(() => engine.plugins.undo(), /not a plain file/);
      assert.ok(fs.lstatSync(histFile).isSymbolicLink());
      assert.equal(writeDigest(movedHist), beforeMoved);
    }

    // Symlinked plugin-history/<id>/history.json on Undo when 2 sets exist.
    {
      const { root, target, engine } = makeFixture(t, "linked home");
      const set1 = { operations: [{ op: "add" as const, id: "profile:First" }] };
      const set2 = { operations: [{ op: "add" as const, id: "profile:Second" }] };
      engine.plugins.apply(set1, engine.plugins.check(set1).digest);
      const applied2 = engine.plugins.apply(set2, engine.plugins.check(set2).digest);
      const earlierFile = path.join(target, "plugin-history", applied2.id, "history.json");
      const movedEarlier = path.join(root, "moved-earlier.json");
      fs.renameSync(earlierFile, movedEarlier);
      fs.symlinkSync(movedEarlier, earlierFile, "file");
      const beforeMoved = writeDigest(movedEarlier);
      assert.throws(() => engine.plugins.undo(), /not a plain file/);
      assert.equal(writeDigest(movedEarlier), beforeMoved);
    }

    // Symlinked profiles.json on Undo.
    {
      const { root, target, engine } = makeFixture(t, "linked home");
      const set = { operations: [{ op: "switch" as const, id: "profile:Notes", enabled: true }] };
      engine.plugins.apply(set, engine.plugins.check(set).digest);
      const profilesFile = path.join(target, "profiles.json");
      const movedProfiles = path.join(root, "moved-profiles.json");
      fs.renameSync(profilesFile, movedProfiles);
      fs.symlinkSync(movedProfiles, profilesFile, "file");
      const beforeMoved = writeDigest(movedProfiles);
      assert.throws(() => engine.plugins.undo(), /changed after this set|link|plain/i);
      assert.equal(writeDigest(movedProfiles), beforeMoved);
    }
  }

  // 8. Linked staged-sets directory refused on stagedSets.decide (Apply) and stagedSets.undo without pruning or modifying outside target.
  {
    const { root, target, engine } = makeFixture(t, "linked home");
    const set = { operations: [{ op: "switch" as const, id: "profile:Notes", enabled: true }] };
    const staged = await engine.stagedSets.stage({ name: "notes.json", text: JSON.stringify(set) });
    const checked = engine.stagedSets.check({ id: staged.id });
    const outsideStaged = path.join(root, "outside-staged-apply");
    fs.renameSync(path.join(target, "staged-sets"), outsideStaged);
    const expired = path.join(outsideStaged, "00000000-0000-4000-8000-000000000001.json");
    fs.writeFileSync(expired, "expired-garbage\n");
    fs.utimesSync(expired, new Date(0), new Date(0));
    const beforeOutside = writeDigest(outsideStaged);
    fs.symlinkSync(outsideStaged, path.join(target, "staged-sets"), "junction");

    assert.throws(
      () => engine.stagedSets.decide({ id: staged.id, decision: "apply", digest: checked.digest, person: true }),
      /not a plain directory/,
    );
    assert.equal(writeDigest(outsideStaged), beforeOutside, "linked staged-sets outside target untouched on staged Apply");
    assert.equal(loadProfiles(target).find((p) => p.name === "Notes")?.on, false);
  }
  {
    const { root, target, engine } = makeFixture(t, "linked home");
    const set = { operations: [{ op: "switch" as const, id: "profile:Notes", enabled: true }] };
    const staged = await engine.stagedSets.stage({ name: "notes.json", text: JSON.stringify(set) });
    const checked = engine.stagedSets.check({ id: staged.id });
    engine.stagedSets.decide({ id: staged.id, decision: "apply", digest: checked.digest, person: true });
    assert.equal(loadProfiles(target).find((p) => p.name === "Notes")?.on, true);

    const outsideStaged = path.join(root, "outside-staged-undo");
    fs.renameSync(path.join(target, "staged-sets"), outsideStaged);
    const expired = path.join(outsideStaged, "00000000-0000-4000-8000-000000000002.json");
    fs.writeFileSync(expired, "expired-garbage\n");
    fs.utimesSync(expired, new Date(0), new Date(0));
    const beforeOutside = writeDigest(outsideStaged);
    fs.symlinkSync(outsideStaged, path.join(target, "staged-sets"), "junction");

    assert.throws(() => engine.stagedSets.undo({ id: staged.id }), /not a plain directory/);
    assert.equal(writeDigest(outsideStaged), beforeOutside, "linked staged-sets outside target untouched on staged Undo");
    assert.equal(loadProfiles(target).find((p) => p.name === "Notes")?.on, true);
  }
});

test("copying a linked Packdeck library and repointing ~/.packdeck keeps Undo inside the copied library", (t) => {
  const { root, homes, target: libA, engine, claudeSettings, codexSettings, claudeOriginal, codexOriginal } = makeFixture(t, "linked home");
  const set = {
    title: "Switch Notes on and add Scratch",
    operations: [
      { op: "switch" as const, id: "profile:Notes", enabled: true },
      { op: "add" as const, id: "profile:Scratch" },
    ],
  };
  const applied = engine.plugins.apply(set, engine.plugins.check(set).digest);

  // Library-owned targets in plugin-history.json stay in configured-home spelling; external settings stay as written.
  const rawHistory = JSON.parse(fs.readFileSync(path.join(libA, "plugin-history.json"), "utf8")) as {
    sets: Array<{ targets: Array<{ path: string; settingsFile?: boolean }> }>;
  };
  const libraryTargets = rawHistory.sets[0].targets.filter((item) => !item.settingsFile);
  assert.ok(libraryTargets.length > 0);
  for (const item of libraryTargets) {
    assert.ok(item.path.startsWith(homes.packdeck + path.sep), `expected configured-home spelling in History: ${item.path}`);
    assert.equal(item.path.startsWith(libA + path.sep), false, `History must not record physical target path: ${item.path}`);
  }

  // Copy libA to libB and repoint ~/.packdeck -> libB, then Undo through ~/.packdeck.
  const libB = path.join(root, "packdeck-data-copy");
  fs.cpSync(libA, libB, { recursive: true, verbatimSymlinks: true });
  const beforeA = writeDigest(libA);
  fs.unlinkSync(homes.packdeck);
  fs.symlinkSync(libB, homes.packdeck, "junction");

  const copiedEngine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });
  const undone = copiedEngine.plugins.undo(applied.id);
  assert.equal(undone.id, applied.id);
  assert.equal(writeDigest(libA), beforeA, "original library libA must stay completely untouched");
  assert.equal(loadProfiles(libA).find((p) => p.name === "Notes")?.on, true);
  assert.equal(loadProfiles(libB).find((p) => p.name === "Notes")?.on, false);
  assert.equal(loadProfiles(libB).some((p) => p.name === "Scratch"), false);
  assert.equal(copiedEngine.plugins.history().sets.length, 0);
  assert.equal(fs.readFileSync(claudeSettings, "utf8"), claudeOriginal);
  assert.equal(fs.readFileSync(codexSettings, "utf8"), codexOriginal);

  // Copying a library with a profile-only (unmarked targets) History entry recorded under a DIFFERENT PACKDECK_HOME
  // spelling and opening the copy through linked ~/.packdeck must refuse Undo rather than restoring the unlocked original.
  {
    const orig = makeFixture(t, "plain");
    const profileOnly = { operations: [{ op: "add" as const, id: "profile:ForeignOnly" }] };
    const origApplied = orig.engine.plugins.apply(profileOnly, orig.engine.plugins.check(profileOnly).digest);
    const beforeOrig = writeDigest(orig.target);

    const otherRoot = scratchFolder(t, "packdeck-foreign-copy-");
    const otherHomes = defaultHomes(otherRoot);
    const copiedLib = path.join(otherRoot, "copied-packdeck");
    fs.cpSync(orig.target, copiedLib, { recursive: true, verbatimSymlinks: true });
    fs.symlinkSync(copiedLib, otherHomes.packdeck, "junction");
    const beforeCopied = writeDigest(copiedLib);

    const otherEngine = openEngine({ home: otherHomes.packdeck, homes: otherHomes, allowRoots: entityAllowRoots(otherHomes), registerWithCli: false });
    assert.throws(() => otherEngine.plugins.undo(origApplied.id), /does not belong to this Packdeck library/);
    assert.equal(writeDigest(orig.target), beforeOrig, "original library untouched when copied History has another configured spelling");
    assert.equal(writeDigest(copiedLib), beforeCopied, "copied library History not consumed when Undo refuses foreign targets");
  }

  // Copying a library whose disabled/manifest.json retains an absolute quarantinePath into the original library must
  // refuse pack removal (and custom agent removal) before capture, leaving the original quarantined copy untouched.
  {
    const orig = makeFixture(t, "plain");
    const piSkills = path.join(orig.root, ".pi", "agent", "skills");
    const piSkillDir = path.join(piSkills, "copied-skill");
    fs.mkdirSync(piSkillDir, { recursive: true });
    fs.writeFileSync(path.join(piSkillDir, "SKILL.md"), "---\nname: copied-skill\ndescription: Copied\n---\nBody.\n");
    orig.engine.scan();
    const installedPack = loadPacks(orig.target).find((p) => p.id === "installed:pi");
    assert.ok(installedPack);
    const entry = quarantineSkill(orig.target, installedPack.skills[0], installedPack.skills, entityAllowRoots(orig.homes), "pi");
    assert.equal(fs.existsSync(piSkillDir), false);
    assert.ok(fs.existsSync(entry.quarantinePath));
    const beforeOrig = writeDigest(orig.target);

    const copyRoot = scratchFolder(t, "packdeck-foreign-quarantine-");
    const copyHomes = defaultHomes(copyRoot);
    const copiedLib = path.join(copyRoot, "copied-packdeck");
    fs.cpSync(orig.target, copiedLib, { recursive: true, verbatimSymlinks: true });
    fs.symlinkSync(copiedLib, copyHomes.packdeck, "junction");
    const beforeCopied = writeDigest(copiedLib);

    const copyEngine = openEngine({ home: copyHomes.packdeck, homes: copyHomes, allowRoots: entityAllowRoots(copyHomes), registerWithCli: false });
    for (const op of [
      { op: "remove" as const, id: "pack:installed:pi" },
      { op: "remove" as const, id: "agent:pi" },
    ]) {
      const set = { operations: [op] };
      const checked = copyEngine.plugins.check(set);
      assert.equal(checked.ok, false);
      assert.match(checked.refusals.map((r) => r.text).join("; "), /does not belong to this Packdeck library/);
      assert.throws(() => copyEngine.plugins.apply(set), /does not belong to this Packdeck library/);
    }
    assert.equal(writeDigest(orig.target), beforeOrig, "original library quarantined copy untouched");
    assert.equal(writeDigest(copiedLib), beforeCopied, "copied library untouched after foreign quarantine refusal");
    assert.equal(fs.existsSync(piSkillDir), false, "external restore destination untouched");
  }

  // A malformed disabled/manifest.json row naming the disabled root itself (including case-aliased "Disabled")
  // must be refused for both pack removal and agent removal with the quarantine tree unchanged.
  {
    const fx = makeFixture(t, "linked home");
    const piSkills = path.join(fx.root, ".pi", "agent", "skills");
    const piSkillDir = path.join(piSkills, "root-alias-skill");
    fs.mkdirSync(piSkillDir, { recursive: true });
    fs.writeFileSync(path.join(piSkillDir, "SKILL.md"), "---\nname: root-alias-skill\ndescription: Root alias\n---\nBody.\n");
    fx.engine.scan();
    const installedPack = loadPacks(fx.target).find((p) => p.id === "installed:pi");
    assert.ok(installedPack);
    const savedEntry = quarantineSkill(fx.target, installedPack.skills[0], installedPack.skills, entityAllowRoots(fx.homes), "pi");
    assert.equal(fs.existsSync(piSkillDir), false);

    const manifestPath = path.join(fx.target, "disabled", "manifest.json");
    const rawManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Array<{ quarantinePath: string }>;
    assert.equal(rawManifest.length, 1);

    for (const badPath of [
      path.join(fx.homes.packdeck, "Disabled"),
      path.join(fx.target, "Disabled"),
      path.join(fx.homes.packdeck, "disabled"),
    ]) {
      rawManifest[0].quarantinePath = badPath;
      fs.writeFileSync(manifestPath, JSON.stringify(rawManifest, null, 2));
      const beforeDisabled = writeDigest(path.join(fx.target, "disabled"));
      for (const op of [
        { op: "remove" as const, id: "pack:installed:pi" },
        { op: "remove" as const, id: "agent:pi" },
      ]) {
        const set = { operations: [op] };
        const checked = fx.engine.plugins.check(set);
        assert.equal(checked.ok, false, `expected check refusal for quarantinePath=${badPath} on ${op.id}`);
        assert.match(checked.refusals.map((r) => r.text).join("; "), /does not belong to this Packdeck library/);
        assert.throws(() => fx.engine.plugins.apply(set), /does not belong to this Packdeck library/);
      }
      assert.equal(writeDigest(path.join(fx.target, "disabled")), beforeDisabled, `quarantine tree unchanged for ${badPath}`);
      assert.equal(fs.existsSync(piSkillDir), false);
    }

    // A quarantine path routed through a case-distinct "Disabled" symlink to plain "disabled" must be refused
    // before Check, capture, or restore on both pack removal and agent removal, leaving quarantine and destination untouched.
    {
      const realTarget = fs.realpathSync.native(fx.target);
      const realDisabled = path.join(realTarget, "disabled");
      const aliasDisabled = path.join(realTarget, "Disabled");
      assert.ok(fs.existsSync(savedEntry.quarantinePath));
      const relFromDisabled = path.relative(realDisabled, fs.realpathSync.native(savedEntry.quarantinePath));
      rawManifest[0].quarantinePath = path.join(fx.homes.packdeck, "Disabled", relFromDisabled);
      fs.writeFileSync(manifestPath, JSON.stringify(rawManifest, null, 2));
      const beforeDisabled = writeDigest(realDisabled);

      const caseInsensitive = fs.existsSync(aliasDisabled);
      let lstatMock: ReturnType<typeof t.mock.method> | undefined;
      if (!caseInsensitive) {
        fs.symlinkSync(realDisabled, aliasDisabled, "junction");
      } else {
        const realLstat = fs.lstatSync;
        const aliasResolved = path.resolve(aliasDisabled);
        lstatMock = t.mock.method(fs, "lstatSync", ((p: fs.PathLike, opts?: fs.StatSyncOptions) => {
          const st = realLstat(p, opts as never);
          if (st && path.resolve(String(p)) === aliasResolved) {
            return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
              isSymbolicLink: () => true,
              isDirectory: () => false,
            });
          }
          return st;
        }) as typeof fs.lstatSync);
      }
      try {
        for (const op of [
          { op: "remove" as const, id: "pack:installed:pi" },
          { op: "remove" as const, id: "agent:pi" },
        ]) {
          const set = { operations: [op] };
          const checked = fx.engine.plugins.check(set);
          assert.equal(checked.ok, false, `expected check refusal for linked case-alias Disabled on ${op.id}`);
          assert.match(checked.refusals.map((r) => r.text).join("; "), /does not belong to this Packdeck library/);
          assert.throws(() => fx.engine.plugins.apply(set), /does not belong to this Packdeck library/);
        }
      } finally {
        lstatMock?.mock.restore();
      }
      assert.equal(writeDigest(realDisabled), beforeDisabled, "quarantine tree unchanged after linked case-alias refusal");
      assert.equal(fs.existsSync(piSkillDir), false, "external restore destination unchanged after linked case-alias refusal");

      // An EACCES lookup error on a differently cased nested prefix must fail closed without escaping:
      // quarantine removal refuses cleanly as unowned, and profileOmissions falls back without aborting the response.
      const realLstat = fs.lstatSync;
      const aliasDisabledResolved = path.resolve(aliasDisabled);
      const aliasLibraryResolved = path.resolve(path.join(realTarget, "Library"));
      const eaccesMock = t.mock.method(fs, "lstatSync", ((p: fs.PathLike, opts?: fs.StatSyncOptions) => {
        const resolved = path.resolve(String(p));
        if (resolved === aliasDisabledResolved || resolved === aliasLibraryResolved) {
          throw Object.assign(new Error(`EACCES: permission denied, lstat '${resolved}'`), { code: "EACCES" });
        }
        return realLstat(p, opts as never);
      }) as typeof fs.lstatSync);
      try {
        const set = { operations: [{ op: "remove" as const, id: "pack:installed:pi" }] };
        const checked = fx.engine.plugins.check(set);
        assert.equal(checked.ok, false);
        assert.match(checked.refusals.map((r) => r.text).join("; "), /does not belong to this Packdeck library/);
        assert.throws(
          () => fx.engine.plugins.apply(set),
          (error: unknown) => error instanceof PackdeckError && /does not belong to this Packdeck library/.test(error.message),
        );
      } finally {
        eaccesMock.mock.restore();
      }
      assert.equal(writeDigest(realDisabled), beforeDisabled, "quarantine tree unchanged after EACCES lookup");

      // Also verify profileOmissions keeps returning its response when a differently cased nested pack prefix hits EACCES.
      const switchOn = { operations: [{ op: "switch" as const, id: "profile:Notes", enabled: true }] };
      fx.engine.plugins.apply(switchOn, fx.engine.plugins.check(switchOn).digest);
      const pubFile = path.join(realTarget, "generated", "published", "pd-notes.json");
      const pub = JSON.parse(fs.readFileSync(pubFile, "utf8")) as { leftOut?: unknown[] };
      const aliasedOmissionDir = path.join(
        packFilesRoot(realTarget, fx.packId).replace(`${path.sep}library${path.sep}`, `${path.sep}Library${path.sep}`),
        "summarize",
      );
      pub.leftOut = [{
        packId: fx.packId,
        name: "summarize",
        directory: aliasedOmissionDir,
        eligible: ["codex"],
        missing: ["codex"],
        reason: "unreadable",
      }];
      fs.writeFileSync(pubFile, JSON.stringify(pub, null, 2));
      const activeNotes = loadProfiles(realTarget).find((p) => p.name === "Notes");
      assert.ok(activeNotes?.on);

      const eaccesOmissionsMock = t.mock.method(fs, "lstatSync", ((p: fs.PathLike, opts?: fs.StatSyncOptions) => {
        if (path.resolve(String(p)) === aliasLibraryResolved) {
          throw Object.assign(new Error(`EACCES: permission denied, lstat '${aliasLibraryResolved}'`), { code: "EACCES" });
        }
        return realLstat(p, opts as never);
      }) as typeof fs.lstatSync);
      try {
        const omissions = fx.engine.profileOmissions(activeNotes, new Set(["codex"]));
        assert.equal(omissions.length, 1, "profileOmissions must not abort when nested case alias hits EACCES");
        assert.equal(omissions[0].directory, aliasedOmissionDir, "unverified nested alias keeps fallback spelling");
      } finally {
        eaccesOmissionsMock.mock.restore();
      }
    }
  }

  // Case-only PACKDECK_HOME reopening: succeeds on case-insensitive volumes (without following descendant links),
  // refuses distinct directories differing only by case on case-sensitive volumes, and refuses unequal canonical
  // case-only paths when directory identity is unavailable (zero inode).
  {
    const root = scratchFolder(t, "packdeck-case-home-");
    const target = path.join(root, "packdeck-data");
    fs.mkdirSync(target, { recursive: true });
    const upperLink = path.join(root, "PackdeckLink");
    const lowerLink = path.join(root, "packdecklink");
    fs.symlinkSync(target, upperLink, "junction");
    const caseInsensitive = fs.existsSync(lowerLink);
    const allowFileLinks = canLinkFiles(t, root);

    const homesUpper = { ...defaultHomes(root), packdeck: upperLink };
    const engineUpper = openEngine({ home: upperLink, homes: homesUpper, allowRoots: entityAllowRoots(homesUpper), registerWithCli: false });
    const profileOnly = { operations: [{ op: "add" as const, id: "profile:CaseCheck" }] };
    const applied = engineUpper.plugins.apply(profileOnly, engineUpper.plugins.check(profileOnly).digest);

    if (caseInsensitive) {
      const homesLower = { ...defaultHomes(root), packdeck: lowerLink };
      const engineLower = openEngine({ home: lowerLink, homes: homesLower, allowRoots: entityAllowRoots(homesLower), registerWithCli: false });
      const undone = engineLower.plugins.undo(applied.id);
      assert.equal(undone.id, applied.id);
      assert.equal(loadProfiles(target).some((p) => p.name === "CaseCheck"), false);

      // Even under a case-only reopened home, a symlink below resolved home is still refused.
      if (allowFileLinks) {
        const applied2 = engineUpper.plugins.apply(profileOnly, engineUpper.plugins.check(profileOnly).digest);
        const profilesFile = path.join(target, "profiles.json");
        const movedProfiles = path.join(root, "moved-case-profiles.json");
        fs.renameSync(profilesFile, movedProfiles);
        fs.symlinkSync(movedProfiles, profilesFile, "file");
        const beforeMoved = writeDigest(movedProfiles);
        assert.throws(() => engineLower.plugins.undo(applied2.id), /changed after this set|link|plain/i);
        assert.equal(writeDigest(movedProfiles), beforeMoved);
      }
    } else {
      // Case-sensitive volume: a distinct lowerLink pointing to a separate copy must be refused.
      const libB = path.join(root, "packdeck-data-b");
      fs.cpSync(target, libB, { recursive: true, verbatimSymlinks: true });
      fs.symlinkSync(libB, lowerLink, "junction");
      const beforeA = writeDigest(target);
      const beforeB = writeDigest(libB);
      const homesLower = { ...defaultHomes(root), packdeck: lowerLink };
      const engineLower = openEngine({ home: lowerLink, homes: homesLower, allowRoots: entityAllowRoots(homesLower), registerWithCli: false });
      assert.throws(() => engineLower.plugins.undo(applied.id), /does not belong to this Packdeck library/);
      assert.equal(writeDigest(target), beforeA);
      assert.equal(writeDigest(libB), beforeB);
    }

    // Unequal case-only canonical paths with unavailable directory identity (ino === 0n) must be refused,
    // while unequal case-only canonical paths with proven matching non-zero dev/ino still succeed.
    {
      const idRoot = scratchFolder(t, "packdeck-zero-ino-");
      const idTarget = path.join(idRoot, "packdeck-data");
      fs.mkdirSync(idTarget, { recursive: true });
      const realTarget = fs.realpathSync.native(idTarget);
      const upperCanonical = path.join(path.dirname(realTarget), path.basename(realTarget).toUpperCase());
      const idUpper = path.join(idRoot, "PackdeckZeroIno");
      const idLower = path.join(idRoot, "packdeckzeroino");
      fs.symlinkSync(idTarget, idUpper, "junction");
      if (!fs.existsSync(idLower)) fs.symlinkSync(idTarget, idLower, "junction");

      const hUp = { ...defaultHomes(idRoot), packdeck: idUpper };
      const eUp = openEngine({ home: idUpper, homes: hUp, allowRoots: entityAllowRoots(hUp), registerWithCli: false });
      const appliedId = eUp.plugins.apply(profileOnly, eUp.plugins.check(profileOnly).digest);
      const beforeIdTarget = writeDigest(idTarget);

      const hLow = { ...defaultHomes(idRoot), packdeck: idLower };
      const eLow = openEngine({ home: idLower, homes: hLow, allowRoots: entityAllowRoots(hLow), registerWithCli: false });

      const realNative = fs.realpathSync.native;
      const realStat = fs.statSync;
      let zeroIno = true;
      const mockRealpath = t.mock.method(fs.realpathSync, "native", ((p: fs.PathLike, opts?: fs.EncodingOption) => {
        if (path.resolve(String(p)) === path.resolve(idUpper)) return upperCanonical;
        return realNative(p, opts as never);
      }) as typeof fs.realpathSync.native);
      const mockStat = t.mock.method(fs, "statSync", ((p: fs.PathLike, opts?: fs.StatSyncOptions) => {
        const key = String(p);
        const mappedPath = key === upperCanonical ? realTarget : p;
        const st = realStat(mappedPath, opts as never);
        if (st && opts && typeof opts === "object" && "bigint" in opts && opts.bigint && zeroIno && (key === upperCanonical || key === realTarget)) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n });
        }
        return st;
      }) as typeof fs.statSync);

      try {
        assert.throws(
          () => eLow.plugins.undo(appliedId.id),
          /does not belong to this Packdeck library/,
          "unequal case-only canonical paths with zero inode must be refused",
        );
        assert.equal(writeDigest(idTarget), beforeIdTarget, "target untouched when directory identity is unavailable");

        // With positive dev/ino identity restored, unequal case-only canonical paths of the same directory still Undo.
        zeroIno = false;
        const undoneId = eLow.plugins.undo(appliedId.id);
        assert.equal(undoneId.id, appliedId.id);
        assert.equal(loadProfiles(idTarget).some((p) => p.name === "CaseCheck"), false);
      } finally {
        mockStat.mock.restore();
        mockRealpath.mock.restore();
      }
    }
  }
});

test("redirecting ~/.packdeck after acquiring .write-lock or mid-Apply/mid-Undo refuses without touching the unowned library", async (t) => {
  // 0a. Redirect after acquiring libA's .write-lock, before the Apply write callback runs.
  // libB is a copy of libA so checked.digest also matches libB; without lock-home binding Apply would mutate libB unlocked.
  {
    const libA = makeFixture(t, "linked home");
    const libB = path.join(libA.root, "libB-apply");
    fs.cpSync(libA.target, libB, { recursive: true, verbatimSymlinks: true });
    const beforeA = writeDigest(libA.target);
    const beforeB = writeDigest(libB);

    const set = { operations: [{ op: "switch" as const, id: "profile:Notes", enabled: true }] };
    const checked = libA.engine.plugins.check(set);

    const realRename = fs.renameSync;
    let redirected = false;
    const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      realRename(from, to);
      if (!redirected && String(to) === path.join(libA.target, ".write-lock")) {
        redirected = true;
        fs.unlinkSync(libA.homes.packdeck);
        fs.symlinkSync(libB, libA.homes.packdeck, "junction");
      }
    });

    assert.throws(() => libA.engine.plugins.apply(set, checked.digest), /moved while Packdeck was writing it/);
    mock.mock.restore();
    assert.equal(redirected, true);
    assert.equal(writeDigest(libA.target), beforeA, "libA untouched after lock-time Apply redirect");
    assert.equal(writeDigest(libB), beforeB, "libB untouched after lock-time Apply redirect");
    assert.equal(fs.existsSync(path.join(libA.target, ".write-lock")), false);
    assert.equal(fs.existsSync(path.join(libB, ".write-lock")), false);
    assert.equal(fs.readFileSync(libA.claudeSettings, "utf8"), libA.claudeOriginal);
    assert.equal(fs.readFileSync(libA.codexSettings, "utf8"), libA.codexOriginal);
  }

  // 0b. Redirect after acquiring libA's .write-lock, before the Undo write callback runs.
  {
    const libA = makeFixture(t, "linked home");
    const set = { operations: [{ op: "switch" as const, id: "profile:Notes", enabled: true }] };
    const applied = libA.engine.plugins.apply(set, libA.engine.plugins.check(set).digest);
    const libB = path.join(libA.root, "libB-copy");
    fs.cpSync(libA.target, libB, { recursive: true, verbatimSymlinks: true });
    const beforeA = writeDigest(libA.target);
    const beforeB = writeDigest(libB);
    const claudeApplied = fs.readFileSync(libA.claudeSettings, "utf8");
    const codexApplied = fs.readFileSync(libA.codexSettings, "utf8");

    const realRename = fs.renameSync;
    let redirected = false;
    const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      realRename(from, to);
      if (!redirected && String(to) === path.join(libA.target, ".write-lock")) {
        redirected = true;
        fs.unlinkSync(libA.homes.packdeck);
        fs.symlinkSync(libB, libA.homes.packdeck, "junction");
      }
    });

    assert.throws(() => libA.engine.plugins.undo(applied.id), /moved while Packdeck was writing it/);
    mock.mock.restore();
    assert.equal(redirected, true);
    assert.equal(writeDigest(libA.target), beforeA, "libA untouched after lock-time Undo redirect");
    assert.equal(writeDigest(libB), beforeB, "libB untouched after lock-time Undo redirect");
    assert.equal(fs.existsSync(path.join(libA.target, ".write-lock")), false);
    assert.equal(fs.existsSync(path.join(libB, ".write-lock")), false);
    assert.equal(fs.readFileSync(libA.claudeSettings, "utf8"), claudeApplied);
    assert.equal(fs.readFileSync(libA.codexSettings, "utf8"), codexApplied);
  }

  // 0c. Redirect after acquiring libA's .write-lock, before stagedSets.decide and stagedSets.undo run.
  {
    const libA = makeFixture(t, "linked home");
    const set = { operations: [{ op: "switch" as const, id: "profile:Notes", enabled: true }] };
    const staged = await libA.engine.stagedSets.stage({ name: "turn-on.json", text: JSON.stringify(set) });
    const checked = libA.engine.stagedSets.check({ id: staged.id });
    const libB = path.join(libA.root, "libB-staged");
    fs.cpSync(libA.target, libB, { recursive: true, verbatimSymlinks: true });
    const beforeA = writeDigest(libA.target);
    const beforeB = writeDigest(libB);

    const realRename = fs.renameSync;
    let redirected = false;
    const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      realRename(from, to);
      if (!redirected && String(to) === path.join(libA.target, ".write-lock")) {
        redirected = true;
        fs.unlinkSync(libA.homes.packdeck);
        fs.symlinkSync(libB, libA.homes.packdeck, "junction");
      }
    });

    assert.throws(
      () => libA.engine.stagedSets.decide({ id: staged.id, decision: "apply", digest: checked.digest, person: true }),
      /moved while Packdeck was writing it/,
    );
    mock.mock.restore();
    assert.equal(redirected, true);
    assert.equal(writeDigest(libA.target), beforeA, "libA staged set untouched after lock-time redirect");
    assert.equal(writeDigest(libB), beforeB, "libB staged set untouched after lock-time redirect");
    assert.equal(fs.existsSync(path.join(libA.target, ".write-lock")), false);

    // Point back to libA, apply staged set cleanly, copy to libB, then redirect at lock acquisition on stagedSets.undo.
    fs.unlinkSync(libA.homes.packdeck);
    fs.symlinkSync(libA.target, libA.homes.packdeck, "junction");
    libA.engine.stagedSets.decide({ id: staged.id, decision: "apply", digest: checked.digest, person: true });
    const libB2 = path.join(libA.root, "libB-staged-undo");
    fs.cpSync(libA.target, libB2, { recursive: true, verbatimSymlinks: true });
    const beforeA2 = writeDigest(libA.target);
    const beforeB2 = writeDigest(libB2);

    let redirectedUndo = false;
    const mockUndo = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      realRename(from, to);
      if (!redirectedUndo && String(to) === path.join(libA.target, ".write-lock")) {
        redirectedUndo = true;
        fs.unlinkSync(libA.homes.packdeck);
        fs.symlinkSync(libB2, libA.homes.packdeck, "junction");
      }
    });

    assert.throws(() => libA.engine.stagedSets.undo({ id: staged.id }), /moved while Packdeck was writing it/);
    mockUndo.mock.restore();
    assert.equal(redirectedUndo, true);
    assert.equal(writeDigest(libA.target), beforeA2, "libA untouched after lock-time staged Undo redirect");
    assert.equal(writeDigest(libB2), beforeB2, "libB2 untouched after lock-time staged Undo redirect");
    assert.equal(fs.existsSync(path.join(libA.target, ".write-lock")), false);
  }

  // 0d. Redirect AFTER capture(...) completes and BEFORE withPluginWrites(...) starts (matching spec trace).
  {
    const libA = makeFixture(t, "linked home");
    const initSet = { operations: [{ op: "add" as const, id: "profile:Seed" }] };
    libA.engine.plugins.apply(initSet, libA.engine.plugins.check(initSet).digest);
    const libB = path.join(libA.root, "libB-post-capture");
    fs.cpSync(libA.target, libB, { recursive: true, verbatimSymlinks: true });
    const beforeA = writeDigest(libA.target);
    const beforeB = writeDigest(libB);

    const set = { operations: [{ op: "switch" as const, id: "profile:Notes", enabled: true }] };
    const checked = libA.engine.plugins.check(set);

    const realWriteFile = fs.writeFileSync;
    const realRename = fs.renameSync;
    let redirected = false;
    let startedJournal = false;
    const mockWrite = t.mock.method(fs, "writeFileSync", ((file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
      realWriteFile(file, data, options);
      if (!redirected && typeof file === "string" && file.endsWith(`${path.sep}history.json`) && file.includes(`${path.sep}plugin-history${path.sep}`)) {
        redirected = true;
        fs.unlinkSync(libA.homes.packdeck);
        fs.symlinkSync(libB, libA.homes.packdeck, "junction");
      }
    }) as typeof fs.writeFileSync);
    const mockRename = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === path.join(libA.target, ".plugin-write.json")) startedJournal = true;
      realRename(from, to);
    });

    assert.throws(() => libA.engine.plugins.apply(set, checked.digest), /moved while Packdeck was writing it/);
    mockWrite.mock.restore();
    mockRename.mock.restore();
    assert.equal(redirected, true);
    assert.equal(startedJournal, false, "withPluginWrites must not start after post-capture redirect");
    assert.equal(writeDigest(libA.target), beforeA, "libA untouched after post-capture pre-write redirect");
    assert.equal(writeDigest(libB), beforeB, "libB untouched after post-capture pre-write redirect");
    assert.equal(fs.readFileSync(libA.claudeSettings, "utf8"), libA.claudeOriginal);
    assert.equal(fs.readFileSync(libA.codexSettings, "utf8"), libA.codexOriginal);
  }

  // 1. Mid-Apply redirect during a profile switch (settings + generated plugins).
  {
    const libA = makeFixture(t, "linked home");
    const libB = makeFixture(t, "plain");
    fs.writeFileSync(path.join(libB.target, "sentinel.txt"), "libB-untouched\n");
    const beforeB = writeDigest(libB.target);

    const set = { operations: [{ op: "switch" as const, id: "profile:Notes", enabled: true }] };
    const checked = libA.engine.plugins.check(set);

    const realMkdir = fs.mkdirSync;
    let redirected = false;
    const mock = t.mock.method(fs, "mkdirSync", ((file: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
      const made = realMkdir(file, options);
      if (!redirected && String(file).endsWith(path.join("skills")) && String(file).includes(".publish-")) {
        redirected = true;
        fs.unlinkSync(libA.homes.packdeck);
        fs.symlinkSync(libB.target, libA.homes.packdeck, "junction");
      }
      return made;
    }) as typeof fs.mkdirSync);

    assert.throws(() => libA.engine.plugins.apply(set, checked.digest), /moved while Packdeck was writing it/);
    mock.mock.restore();
    assert.equal(redirected, true);
    assert.equal(writeDigest(libB.target), beforeB, "libB completely untouched");
    assert.equal(loadProfiles(libA.target).find((p) => p.name === "Notes")?.on, false);
    assert.equal(fs.existsSync(path.join(libA.target, "plugin-history.json")), false);
    assert.equal(fs.readFileSync(libA.claudeSettings, "utf8"), libA.claudeOriginal);
    assert.equal(fs.readFileSync(libA.codexSettings, "utf8"), libA.codexOriginal);
  }

  // 2. Mid-Apply redirect during a library-only multi-op change set (before HISTORY_FILE commit).
  {
    const libA = makeFixture(t, "linked home");
    const libB = makeFixture(t, "plain");
    fs.writeFileSync(path.join(libB.target, "sentinel.txt"), "libB-untouched\n");
    const beforeB = writeDigest(libB.target);

    const set = {
      operations: [
        { op: "add" as const, id: "profile:Scratch" },
        { op: "switch" as const, id: "view:studio", enabled: false },
      ],
    };
    const checked = libA.engine.plugins.check(set);

    const realRename = fs.renameSync;
    let redirected = false;
    const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      realRename(from, to);
      if (!redirected && String(to) === path.join(libA.target, "profiles.json")) {
        redirected = true;
        fs.unlinkSync(libA.homes.packdeck);
        fs.symlinkSync(libB.target, libA.homes.packdeck, "junction");
      }
    });

    assert.throws(() => libA.engine.plugins.apply(set, checked.digest), /moved while Packdeck was writing it/);
    mock.mock.restore();
    assert.equal(redirected, true);
    assert.equal(writeDigest(libB.target), beforeB, "libB completely untouched");
    assert.equal(loadProfiles(libA.target).some((p) => p.name === "Scratch"), false);
    assert.equal(fs.existsSync(path.join(libA.target, "plugin-history.json")), false);
  }

  // 3. Mid-Undo redirect (before plugin-history.json is removed/committed).
  {
    const libA = makeFixture(t, "linked home");
    const libB = makeFixture(t, "plain");
    fs.writeFileSync(path.join(libB.target, "sentinel.txt"), "libB-untouched\n");
    const beforeB = writeDigest(libB.target);

    const set = { operations: [{ op: "switch" as const, id: "profile:Notes", enabled: true }] };
    const applied = libA.engine.plugins.apply(set, libA.engine.plugins.check(set).digest);
    const claudeApplied = fs.readFileSync(libA.claudeSettings, "utf8");
    const codexApplied = fs.readFileSync(libA.codexSettings, "utf8");

    const realRename = fs.renameSync;
    let redirected = false;
    const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      realRename(from, to);
      if (!redirected && String(to) === path.join(libA.target, "profiles.json")) {
        redirected = true;
        fs.unlinkSync(libA.homes.packdeck);
        fs.symlinkSync(libB.target, libA.homes.packdeck, "junction");
      }
    });

    assert.throws(() => libA.engine.plugins.undo(applied.id), /moved while Packdeck was writing it/);
    mock.mock.restore();
    assert.equal(redirected, true);
    assert.equal(writeDigest(libB.target), beforeB, "libB completely untouched");
    assert.equal(loadProfiles(libA.target).find((p) => p.name === "Notes")?.on, true);
    assert.equal(fs.readFileSync(libA.claudeSettings, "utf8"), claudeApplied);
    assert.equal(fs.readFileSync(libA.codexSettings, "utf8"), codexApplied);
    assert.ok(fs.existsSync(path.join(libA.target, "plugin-history.json")));
  }

  // 4a. Redirect during Apply AFTER plugin-history.json is published, right before .plugin-write.json commits durably.
  {
    const libA = makeFixture(t, "linked home");
    const libB = makeFixture(t, "plain");
    fs.writeFileSync(path.join(libB.target, "sentinel.txt"), "libB-untouched\n");
    const beforeB = writeDigest(libB.target);

    const set = { operations: [{ op: "switch" as const, id: "profile:Notes", enabled: true }] };
    const checked = libA.engine.plugins.check(set);

    const realRename = fs.renameSync;
    let redirected = false;
    const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      realRename(from, to);
      if (!redirected && String(to) === path.join(libA.target, "plugin-history.json")) {
        redirected = true;
        fs.unlinkSync(libA.homes.packdeck);
        fs.symlinkSync(libB.target, libA.homes.packdeck, "junction");
      }
    });

    assert.throws(() => libA.engine.plugins.apply(set, checked.digest), /moved while Packdeck was writing it/);
    mock.mock.restore();
    assert.equal(redirected, true);
    assert.equal(writeDigest(libB.target), beforeB, "libB untouched on Apply redirect after History publish");
    assert.equal(loadProfiles(libA.target).find((p) => p.name === "Notes")?.on, false, "libA profile rolled back");
    assert.equal(fs.existsSync(path.join(libA.target, "plugin-history.json")), false, "libA History rolled back");
    assert.equal(fs.readFileSync(libA.claudeSettings, "utf8"), libA.claudeOriginal);
    assert.equal(fs.readFileSync(libA.codexSettings, "utf8"), libA.codexOriginal);
  }

  // 4b. Redirect during Undo AFTER plugin-history.json is published, right before .plugin-write.json commits durably.
  {
    const libA = makeFixture(t, "linked home");
    const libB = makeFixture(t, "plain");
    fs.writeFileSync(path.join(libB.target, "sentinel.txt"), "libB-untouched\n");
    const beforeB = writeDigest(libB.target);

    const set1 = { operations: [{ op: "add" as const, id: "profile:First" }] };
    const set2 = { operations: [{ op: "switch" as const, id: "profile:Notes", enabled: true }] };
    libA.engine.plugins.apply(set1, libA.engine.plugins.check(set1).digest);
    const applied2 = libA.engine.plugins.apply(set2, libA.engine.plugins.check(set2).digest);
    const claudeApplied = fs.readFileSync(libA.claudeSettings, "utf8");
    const codexApplied = fs.readFileSync(libA.codexSettings, "utf8");

    const realRename = fs.renameSync;
    let redirected = false;
    const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      realRename(from, to);
      if (!redirected && String(to) === path.join(libA.target, "plugin-history.json")) {
        redirected = true;
        fs.unlinkSync(libA.homes.packdeck);
        fs.symlinkSync(libB.target, libA.homes.packdeck, "junction");
      }
    });

    assert.throws(() => libA.engine.plugins.undo(applied2.id), /moved while Packdeck was writing it/);
    mock.mock.restore();
    assert.equal(redirected, true);
    assert.equal(writeDigest(libB.target), beforeB, "libB untouched on Undo redirect after History publish");
    assert.equal(loadProfiles(libA.target).find((p) => p.name === "Notes")?.on, true, "libA Undo rolled back");
    assert.equal(fs.readFileSync(libA.claudeSettings, "utf8"), claudeApplied);
    assert.equal(fs.readFileSync(libA.codexSettings, "utf8"), codexApplied);
    const histAfter = JSON.parse(fs.readFileSync(path.join(libA.target, "plugin-history.json"), "utf8")) as { sets: unknown[] };
    assert.equal(histAfter.sets.length, 2, "libA History restored to both sets after Undo rollback");
  }
});

test("approval withdrawal through a linked home after an interrupted change set rebuilds plugins without restoring the withdrawn part", (t) => {
  const { root, homes, target, engine } = makeFixture(t, "linked home", { withGrok: true, withServer: true });
  const part = engine.parts().find((item) => item.kind === "server");
  assert.ok(part && "id" in part && "hash" in part);
  engine.allowPart(part.id, part.hash);

  const onSet = { operations: [{ op: "switch" as const, id: "profile:Notes", enabled: true }] };
  engine.plugins.apply(onSet, engine.plugins.check(onSet).digest);
  const pluginDir = path.join(target, "generated", "marketplace", "plugins", "pd-notes");
  const grokPluginDir = path.join(homes.grok, "plugins", "pd-notes");
  assert.ok(fs.existsSync(path.join(pluginDir, ".mcp.json")), "approved server present before interruption");
  assert.ok(fs.existsSync(path.join(grokPluginDir, ".mcp.json")), "approved server present in Grok copy");

  // Run a real change set in an isolated child process that aborts immediately after replacing generated inside
  // withPluginWrites, producing a genuine engine-written .plugin-write.json and dead-writer .write-lock.
  const engineUrl = pathToFileURL(path.resolve("src/engine.ts")).href;
  const pathsUrl = pathToFileURL(path.resolve("src/paths.ts")).href;
  const crashScript = [
    `import fs from "node:fs";`,
    `import path from "node:path";`,
    `import { openEngine } from ${JSON.stringify(engineUrl)};`,
    `import { defaultHomes, entityAllowRoots } from ${JSON.stringify(pathsUrl)};`,
    `const root = process.env.CRASH_ROOT;`,
    `const target = process.env.CRASH_TARGET;`,
    `const homes = defaultHomes(root);`,
    `const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });`,
    `const offSet = { operations: [{ op: "switch", id: "profile:Notes", enabled: false }] };`,
    `const checked = engine.plugins.check(offSet);`,
    `const realRename = fs.renameSync;`,
    `fs.renameSync = (from, to) => {`,
    `  realRename(from, to);`,
    `  if (String(to) === path.join(target, "generated") && fs.existsSync(path.join(target, ".plugin-write.json"))) process.exit(42);`,
    `};`,
    `engine.plugins.apply(offSet, checked.digest);`,
  ].join("\n");
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", crashScript], {
    env: { ...stripAgentEnv(), HOME: root, USERPROFILE: root, PACKDECK_OFFLINE_CHECK: "1", CRASH_ROOT: root, CRASH_TARGET: target },
    encoding: "utf8",
  });
  assert.equal(child.status, 42, `expected simulated mid-write crash exit 42, got ${child.status}: ${child.stderr}`);
  assert.equal(fs.existsSync(path.join(target, ".plugin-write.json")), true, "real engine wrote .plugin-write.json before crash");
  assert.equal(fs.existsSync(path.join(target, ".write-lock")), true, "real engine left dead-writer .write-lock");

  // Withdraw the approval through the LINKED home path (exercising releasePluginRecovery + applyRevoked).
  saveApprovals(homes.packdeck, []);
  assert.deepEqual(loadApprovals(target), []);

  // Next locked engine write through the linked home recovers the dead lock and pending write, rebuilding plugins
  // from standing approvals without restoring the withdrawn server.
  const freshEngine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });
  const afterCrash = { operations: [{ op: "add" as const, id: "profile:AfterCrash" }] };
  freshEngine.plugins.apply(afterCrash, freshEngine.plugins.check(afterCrash).digest);

  assert.equal(fs.existsSync(path.join(target, ".plugin-write.json")), false);
  assert.equal(fs.existsSync(path.join(target, ".write-lock")), false);
  assert.ok(loadProfiles(target).some((p) => p.name === "AfterCrash"));
  assert.equal(loadProfiles(target).find((p) => p.name === "Notes")?.on, true, "interrupted Notes-off switch was rolled back");
  assert.deepEqual(loadApprovals(target), []);

  // Verify recovery rebuilt both plugins with unaffected fixture content while omitting the withdrawn server.
  assert.ok(fs.lstatSync(path.join(target, "generated", "published", "pd-notes.json")).isFile(), "rebuilt publishing record kept");
  assert.ok(fs.existsSync(path.join(pluginDir, ".claude-plugin", "plugin.json")), "rebuilt generated plugin manifest kept");
  assert.match(fs.readFileSync(path.join(pluginDir, "skills", "summarize", "SKILL.md"), "utf8"), /Use the original notes\./);
  assert.match(fs.readFileSync(path.join(pluginDir, "commands", "draft-notes.md"), "utf8"), /Draft release notes/);
  assert.ok(fs.existsSync(path.join(grokPluginDir, "plugin.json")), "rebuilt Grok Build plugin manifest kept");
  assert.match(fs.readFileSync(path.join(grokPluginDir, "skills", "summarize", "SKILL.md"), "utf8"), /Use the original notes\./);
  assert.match(fs.readFileSync(path.join(grokPluginDir, "commands", "draft-notes.md"), "utf8"), /Draft release notes/);
  assert.equal(fs.existsSync(path.join(pluginDir, ".mcp.json")), false, "withdrawn server stripped from generated plugin");
  assert.equal(fs.existsSync(path.join(grokPluginDir, ".mcp.json")), false, "withdrawn server stripped from Grok copy");
});

test("applyFileSet and legacy pre-settingsFile registered-harness Undo succeed across linked homes while preserving cross-library confinement and redirect rollback", (t) => {
  const posix = process.platform !== "win32";
  const allowFileLinks = canLinkFiles(t, scratchFolder(t, "packdeck-fileset-link-probe-"));
  const formats = [
    {
      template: "json-disabled-list" as const,
      fileName: "settings.json",
      field: "skills.disabled",
      before: '{"skills":{"disabled":["beta"]}}\n',
      after: '{"skills":{"disabled":["beta","alpha"]}}\n',
    },
    {
      template: "toml-disabled-list" as const,
      fileName: "config.toml",
      field: "skills.disabled",
      before: '[skills]\ndisabled = ["beta"]\n',
      after: '[skills]\ndisabled = ["beta", "alpha"]\n',
    },
  ];

  function runHarnessFileSet(configuredHome: string, orbitDir: string, spec: typeof formats[number], existingSwitches: ReturnType<typeof switchRecord>[] = []) {
    const settingsPath = path.join(orbitDir, spec.fileName);
    const orbitStat = fs.statSync(orbitDir, { bigint: true });
    const binding: Binding = {
      agent: "agent:orbit",
      name: "Orbit",
      reload: "Restart Orbit.",
      template: spec.template,
      file: settingsPath,
      field: spec.field,
      folders: [],
      identity: `${orbitStat.dev}:${orbitStat.ino}`,
    };
    const record = path.join(configuredHome, RECORD_FILE);
    return withWriteLock(configuredHome, () =>
      applyFileSet(
        configuredHome,
        `Switch alpha off for Orbit in ${settingsPath}`,
        [record, { path: settingsPath, settingsFile: true }],
        (resolvedHome) => {
          atomicWrite(path.join(resolvedHome, RECORD_FILE), recordText([...existingSwitches, switchRecord(binding, "alpha", false, spec.before, spec.after)]));
          atomicWriteSettings(settingsPath, spec.after);
        },
      ));
  }

  function stripSettingsFile(targetDir: string) {
    const historyPath = path.join(targetDir, "plugin-history.json");
    const history = JSON.parse(fs.readFileSync(historyPath, "utf8")) as { sets: Array<{ targets: Array<Record<string, unknown>> }> };
    for (const set of history.sets) {
      for (const target of set.targets) delete target.settingsFile;
    }
    fs.writeFileSync(historyPath, JSON.stringify(history, null, 2) + "\n");
  }

  // 1. applyFileSet + Undo (both modern settingsFile: true and legacy pre-settingsFile) across all 3 home layouts and JSON/TOML.
  for (const layout of LAYOUTS) {
    for (const spec of formats) {
      for (const legacy of [false, true]) {
        const { root, homes, target, engine } = makeFixture(t, layout);
        const orbitDir = path.join(root, ".orbit");
        fs.mkdirSync(orbitDir, { recursive: true });
        const settingsPath = path.join(orbitDir, spec.fileName);
        fs.writeFileSync(settingsPath, spec.before);
        if (posix) fs.chmodSync(settingsPath, 0o600);

        const setId = runHarnessFileSet(homes.packdeck, orbitDir, spec);
        assert.equal(fs.readFileSync(settingsPath, "utf8"), spec.after);
        assert.ok(fs.existsSync(path.join(target, RECORD_FILE)));

        // Library-owned target in plugin-history.json keeps configured-home spelling; external settings stays as written.
        const rawHistory = JSON.parse(fs.readFileSync(path.join(target, "plugin-history.json"), "utf8")) as {
          sets: Array<{ id: string; touchesSettings: boolean; targets: Array<{ path: string; settingsFile?: boolean }> }>;
        };
        assert.equal(rawHistory.sets[0].touchesSettings, false);
        assert.equal(rawHistory.sets[0].targets[0].path, path.join(homes.packdeck, RECORD_FILE));
        assert.equal(rawHistory.sets[0].targets[1].path, settingsPath);

        if (legacy) stripSettingsFile(target);

        const undone = engine.plugins.undo(setId);
        assert.equal(undone.id, setId);
        assert.equal(fs.readFileSync(settingsPath, "utf8"), spec.before, `${layout} ${spec.template} legacy=${legacy}`);
        assert.equal(fs.existsSync(path.join(target, RECORD_FILE)), false);
        assert.equal(engine.plugins.history().sets.length, 0);
        if (posix) assert.equal(fs.lstatSync(settingsPath).mode & 0o777, 0o600);
      }
    }
  }

  // 2. Legacy registered-harness Undo recorded before ~/.packdeck became a symlink, plus post-switch tightening.
  {
    const { root, homes, engine } = makeFixture(t, "plain");
    const orbitDir = path.join(root, ".orbit");
    fs.mkdirSync(orbitDir, { recursive: true });
    const settingsPath = path.join(orbitDir, formats[0].fileName);
    fs.writeFileSync(settingsPath, formats[0].before);
    if (posix) fs.chmodSync(settingsPath, 0o644);
    const setId = runHarnessFileSet(homes.packdeck, orbitDir, formats[0]);
    if (posix) fs.chmodSync(settingsPath, 0o600);
    stripSettingsFile(homes.packdeck);

    const relocated = path.join(root, "relocated-harness-home");
    fs.renameSync(homes.packdeck, relocated);
    fs.symlinkSync(relocated, homes.packdeck, "junction");
    const linkedEngine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });
    const undone = linkedEngine.plugins.undo(setId);
    assert.equal(undone.id, setId);
    assert.equal(fs.readFileSync(settingsPath, "utf8"), formats[0].before);
    assert.equal(fs.existsSync(path.join(relocated, RECORD_FILE)), false);
    if (posix) assert.equal(fs.lstatSync(settingsPath).mode & 0o777, 0o600, "post-switch tightening kept on legacy Undo");
    assert.equal(linkedEngine.plugins.history().sets.length, 0);
  }

  // 3. Copied linked library keeps legacy registered-harness Undo inside the copy when configured spelling matches,
  // and refuses when copied under a different configured spelling.
  {
    const { root, homes, target: libA } = makeFixture(t, "linked home");
    const orbitDir = path.join(root, ".orbit");
    fs.mkdirSync(orbitDir, { recursive: true });
    const settingsPath = path.join(orbitDir, formats[0].fileName);
    fs.writeFileSync(settingsPath, formats[0].before);
    const setId = runHarnessFileSet(homes.packdeck, orbitDir, formats[0]);
    stripSettingsFile(libA);

    const libB = path.join(root, "packdeck-harness-copy");
    fs.cpSync(libA, libB, { recursive: true, verbatimSymlinks: true });
    const beforeA = writeDigest(libA);
    fs.unlinkSync(homes.packdeck);
    fs.symlinkSync(libB, homes.packdeck, "junction");

    const copiedEngine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });
    const undone = copiedEngine.plugins.undo(setId);
    assert.equal(undone.id, setId);
    assert.equal(writeDigest(libA), beforeA, "original library untouched when copied linked library undoes legacy harness switch");
    assert.equal(fs.existsSync(path.join(libA, RECORD_FILE)), true);
    assert.equal(fs.existsSync(path.join(libB, RECORD_FILE)), false);
    assert.equal(fs.readFileSync(settingsPath, "utf8"), formats[0].before);
  }
  {
    const orig = makeFixture(t, "plain");
    const orbitDir = path.join(orig.root, ".orbit");
    fs.mkdirSync(orbitDir, { recursive: true });
    const settingsPath = path.join(orbitDir, formats[0].fileName);
    fs.writeFileSync(settingsPath, formats[0].before);
    const setId = runHarnessFileSet(orig.homes.packdeck, orbitDir, formats[0]);
    stripSettingsFile(orig.target);
    const beforeOrig = writeDigest(orig.target);

    const otherRoot = scratchFolder(t, "packdeck-foreign-harness-");
    const otherHomes = defaultHomes(otherRoot);
    const copiedLib = path.join(otherRoot, "copied-packdeck");
    fs.cpSync(orig.target, copiedLib, { recursive: true, verbatimSymlinks: true });
    fs.symlinkSync(copiedLib, otherHomes.packdeck, "junction");
    const beforeCopied = writeDigest(copiedLib);

    const otherEngine = openEngine({ home: otherHomes.packdeck, homes: otherHomes, allowRoots: entityAllowRoots(otherHomes), registerWithCli: false });
    assert.throws(
      () => otherEngine.plugins.undo(setId),
      (error: unknown) => error instanceof PackdeckError && error.cliCode === "REFUSED" && /does not belong to this Packdeck library/.test(error.message),
    );
    assert.equal(writeDigest(orig.target), beforeOrig, "original library untouched on foreign legacy harness Undo");
    assert.equal(writeDigest(copiedLib), beforeCopied, "copied library untouched on foreign legacy harness Undo");
    assert.equal(fs.readFileSync(settingsPath, "utf8"), formats[0].after, "external harness settings untouched on refusal");
  }

  // 4. Forged touchesSettings: false entries pairing owned harness-switches.json with unrecorded or non-harness foreign
  // files (including a foreign library's settings.json, unknown library file, 3-target list, or unchanged record) stay refused.
  {
    const foreign = makeFixture(t, "plain");
    const foreignProfiles = path.join(foreign.target, "profiles.json");
    const foreignBindings = path.join(foreign.target, "bindings.json");
    const foreignSettings = path.join(foreign.target, "settings.json");
    fs.writeFileSync(foreignBindings, '{"version":1,"bindings":[]}\n');
    fs.writeFileSync(foreignSettings, '{"singleSkillSwitch":"on"}\n');
    const beforeForeign = writeDigest(foreign.target);

    const cases: Array<{ name: string; mutate: (entry: { targets: Array<Record<string, unknown>> }, beforeCopy: string) => void }> = [
      {
        name: "foreign profiles.json",
        mutate: (entry, beforeCopy) => {
          fs.writeFileSync(beforeCopy, '{"version":1,"profiles":[]}\n');
          entry.targets[1] = { path: foreignProfiles, before: writeDigest(beforeCopy), after: writeDigest(foreignProfiles) };
        },
      },
      {
        name: "foreign unmarked bindings.json",
        mutate: (entry, beforeCopy) => {
          fs.writeFileSync(beforeCopy, '{"version":1,"bindings":[{"forged":true}]}\n');
          entry.targets[1] = { path: foreignBindings, before: writeDigest(beforeCopy), after: writeDigest(foreignBindings) };
        },
      },
      {
        name: "unrecorded foreign settings.json",
        mutate: (entry, beforeCopy) => {
          fs.writeFileSync(beforeCopy, '{"singleSkillSwitch":"off"}\n');
          entry.targets[1] = { path: foreignSettings, before: writeDigest(beforeCopy), after: writeDigest(foreignSettings) };
        },
      },
      {
        name: "three-target entry appending foreign settings.json",
        mutate: (entry, beforeCopy) => {
          const extraCopy = path.join(path.dirname(beforeCopy), "2");
          fs.writeFileSync(extraCopy, '{"singleSkillSwitch":"off"}\n');
          entry.targets.push({ path: foreignSettings, before: writeDigest(extraCopy), after: writeDigest(foreignSettings) });
        },
      },
      {
        name: "unchanged harness-switches.json paired with recorded settings.json",
        mutate: (entry) => {
          entry.targets[0].before = entry.targets[0].after;
        },
      },
    ];

    for (const testCase of cases) {
      const fx = makeFixture(t, "linked home");
      const orbitDir = path.join(fx.root, ".orbit");
      fs.mkdirSync(orbitDir, { recursive: true });
      const orbitSettings = path.join(orbitDir, formats[0].fileName);
      fs.writeFileSync(orbitSettings, formats[0].before);
      const setId = runHarnessFileSet(fx.homes.packdeck, orbitDir, formats[0]);
      stripSettingsFile(fx.target);

      const historyPath = path.join(fx.target, "plugin-history.json");
      const history = JSON.parse(fs.readFileSync(historyPath, "utf8")) as { sets: Array<{ targets: Array<Record<string, unknown>> }> };
      const beforeCopy = path.join(fx.target, "plugin-history", setId, "before", "1");
      testCase.mutate(history.sets[0], beforeCopy);
      fs.writeFileSync(historyPath, JSON.stringify(history, null, 2) + "\n");
      const beforeFx = writeDigest(fx.target);

      assert.throws(
        () => fx.engine.plugins.undo(setId),
        (error: unknown) => error instanceof PackdeckError && error.cliCode === "REFUSED" && /does not belong to this Packdeck library/.test(error.message),
        `expected cross-library refusal for ${testCase.name}`,
      );
      assert.equal(writeDigest(foreign.target), beforeForeign, `foreign library untouched for ${testCase.name}`);
      assert.equal(writeDigest(fx.target), beforeFx, `local library untouched for ${testCase.name}`);
      assert.equal(fs.readFileSync(orbitSettings, "utf8"), formats[0].after, `orbit settings untouched for ${testCase.name}`);
    }
  }

  // 5. applyFileSet refuses dangling home links and symlinks below resolved home, and legacy Undo refuses symlinked harness-switches.json.
  {
    const root = scratchFolder(t, "packdeck-fileset-dangling-");
    const dangling = path.join(root, ".packdeck");
    fs.symlinkSync(path.join(root, "missing"), dangling, "junction");
    assert.throws(
      () => applyFileSet(dangling, "dangling", [path.join(dangling, RECORD_FILE)], () => {}),
      (error: unknown) => error instanceof PackdeckError && error.cliCode === "REFUSED" && /reached through a link/.test(error.message),
    );
  }
  {
    const fx = makeFixture(t, "linked home");
    const outsideHistory = path.join(fx.root, "outside-fileset-history");
    fs.mkdirSync(outsideHistory);
    fs.writeFileSync(path.join(outsideHistory, "sentinel.txt"), "keep\n");
    const beforeOutside = writeDigest(outsideHistory);
    fs.symlinkSync(outsideHistory, path.join(fx.target, "plugin-history"), "junction");
    const orbitDir = path.join(fx.root, ".orbit");
    fs.mkdirSync(orbitDir, { recursive: true });
    const settingsPath = path.join(orbitDir, formats[0].fileName);
    fs.writeFileSync(settingsPath, formats[0].before);
    assert.throws(() => runHarnessFileSet(fx.homes.packdeck, orbitDir, formats[0]), /not reached through a plain directory/);
    assert.equal(writeDigest(outsideHistory), beforeOutside);
    assert.equal(fs.readFileSync(settingsPath, "utf8"), formats[0].before);
  }
  if (allowFileLinks) {
    const fx = makeFixture(t, "linked home");
    const orbitDir = path.join(fx.root, ".orbit");
    fs.mkdirSync(orbitDir, { recursive: true });
    const settingsPath = path.join(orbitDir, formats[0].fileName);
    fs.writeFileSync(settingsPath, formats[0].before);
    const outsideHistFile = path.join(fx.root, "outside-history.json");
    fs.writeFileSync(outsideHistFile, '{"version":1,"keep":20,"sets":[]}\n');
    const beforeOutside = writeDigest(outsideHistFile);
    fs.symlinkSync(outsideHistFile, path.join(fx.target, "plugin-history.json"), "file");
    assert.throws(
      () => runHarnessFileSet(fx.homes.packdeck, orbitDir, formats[0]),
      (error: unknown) => error instanceof PackdeckError && error.cliCode === "REFUSED" && /not a plain file/.test(error.message),
    );
    assert.equal(writeDigest(outsideHistFile), beforeOutside);
    assert.equal(fs.readFileSync(settingsPath, "utf8"), formats[0].before);

    // Symlinked harness-switches.json below resolved home refused on legacy Undo without following the link.
    const fx2 = makeFixture(t, "linked home");
    const orbit2 = path.join(fx2.root, ".orbit");
    fs.mkdirSync(orbit2, { recursive: true });
    const settings2 = path.join(orbit2, formats[0].fileName);
    fs.writeFileSync(settings2, formats[0].before);
    const setId = runHarnessFileSet(fx2.homes.packdeck, orbit2, formats[0]);
    stripSettingsFile(fx2.target);
    const movedRecord = path.join(fx2.root, "moved-harness-switches.json");
    fs.renameSync(path.join(fx2.target, RECORD_FILE), movedRecord);
    fs.symlinkSync(movedRecord, path.join(fx2.target, RECORD_FILE), "file");
    const beforeMoved = writeDigest(movedRecord);
    assert.throws(
      () => fx2.engine.plugins.undo(setId),
      (error: unknown) => error instanceof PackdeckError && error.cliCode === "REFUSED" && /does not belong to this Packdeck library/.test(error.message),
    );
    assert.equal(writeDigest(movedRecord), beforeMoved);
    assert.equal(fs.readFileSync(settings2, "utf8"), formats[0].after);
  }

  // 6. applyFileSet refuses home-link redirects across lock acquisition, post-capture pre-write, mid-write, and durable commit.
  for (const stage of ["lock", "post-capture", "mid-write", "post-history"] as const) {
    const libA = makeFixture(t, "linked home");
    const orbitDir = path.join(libA.root, ".orbit");
    fs.mkdirSync(orbitDir, { recursive: true });
    const settingsPath = path.join(orbitDir, formats[0].fileName);
    fs.writeFileSync(settingsPath, formats[0].before);
    // Seed History so post-capture history.json write fires on stage === "post-capture".
    libA.engine.plugins.apply({ operations: [{ op: "add", id: "profile:Seed" }] });
    const libB = path.join(libA.root, `libB-fileset-${stage}`);
    fs.cpSync(libA.target, libB, { recursive: true, verbatimSymlinks: true });
    const beforeA = writeDigest(libA.target);
    const beforeB = writeDigest(libB);

    let redirected = false;
    let startedJournal = false;
    const redirect = () => {
      redirected = true;
      fs.unlinkSync(libA.homes.packdeck);
      fs.symlinkSync(libB, libA.homes.packdeck, "junction");
    };

    const realRename = fs.renameSync;
    const realWriteFile = fs.writeFileSync;
    const mockRename = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (stage === "post-capture" && String(to) === path.join(libA.target, ".plugin-write.json")) startedJournal = true;
      realRename(from, to);
      if (!redirected && stage === "lock" && String(to) === path.join(libA.target, ".write-lock")) redirect();
      if (!redirected && stage === "mid-write" && String(to) === path.join(libA.target, RECORD_FILE)) redirect();
      if (!redirected && stage === "post-history" && String(to) === path.join(libA.target, "plugin-history.json")) redirect();
    });
    const mockWrite = t.mock.method(fs, "writeFileSync", ((file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
      realWriteFile(file, data, options);
      if (!redirected && stage === "post-capture" && typeof file === "string" && file.endsWith(`${path.sep}history.json`) && file.includes(`${path.sep}plugin-history${path.sep}`)) {
        redirect();
      }
    }) as typeof fs.writeFileSync);

    assert.throws(
      () => runHarnessFileSet(libA.homes.packdeck, orbitDir, formats[0]),
      (error: unknown) => error instanceof PackdeckError && error.cliCode === "REFUSED" && /moved while Packdeck was writing it/.test(error.message),
      `expected redirect refusal during applyFileSet (${stage})`,
    );
    mockRename.mock.restore();
    mockWrite.mock.restore();
    assert.equal(redirected, true, `redirect triggered (${stage})`);
    if (stage === "post-capture") assert.equal(startedJournal, false, "applyFileSet must not start journal after post-capture redirect");
    assert.equal(writeDigest(libA.target), beforeA, `libA untouched after applyFileSet redirect (${stage})`);
    assert.equal(writeDigest(libB), beforeB, `libB untouched after applyFileSet redirect (${stage})`);
    assert.equal(fs.readFileSync(settingsPath, "utf8"), formats[0].before, `external settings rolled back (${stage})`);
    assert.equal(fs.existsSync(path.join(libA.target, ".write-lock")), false);
  }
});
