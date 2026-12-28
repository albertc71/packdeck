// Regression: Restore refreshed SKILL.md but left the previous helper files beside it until the next switch.
// See docs/plugin-parts.md, Cleaning a published plugin, for the limits on changing a published copy.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { OWNERSHIP_LIMITS, writeProfilePlugins } from "../src/apply.ts";
import { loadApprovals } from "../src/approvals.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import type { Inventory } from "../src/plugin-parts.ts";
import { updateAndApply } from "./apply-update.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const toolkit = fileURLToPath(new URL("fixtures/toolkit/", import.meta.url));
const DEEPSEEK = "installed:agent-deepseek-0";
const skillText = (name: string, body: string) =>
  `---\nname: ${name}\ndescription: Skill ${name} steps\n---\n\n${body}\n`;

function writeFile(file: string, content: string | Buffer, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (mode !== undefined && process.platform !== "win32") fs.chmodSync(file, mode);
}

type TreeSnapshot = { dirs: string[]; files: Record<string, { bytes: string; mode: number }> };

function snapshotFolder(root: string): TreeSnapshot {
  const dirs: string[] = [];
  const files: Record<string, { bytes: string; mode: number }> = {};
  if (!fs.existsSync(root)) return { dirs, files };
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join("/");
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) {
        dirs.push(rel);
        walk(full);
      } else if (stat.isFile()) {
        files[rel] = { bytes: fs.readFileSync(full).toString("base64"), mode: stat.mode & 0o777 };
      } else {
        throw new Error(`unexpected non-plain entry ${full}`);
      }
    }
  };
  walk(root);
  return { dirs: dirs.sort(), files };
}

function codexVersion(plugin: string): string {
  return (JSON.parse(fs.readFileSync(path.join(plugin, ".codex-plugin", "plugin.json"), "utf8")) as { version: string }).version;
}

function setup(t: TestContext) {
  const root = scratchFolder(t, "packdeck-restore-helpers-");
  const homes = defaultHomes(root);
  for (const folder of [homes.packdeck, homes.claude, homes.codex, homes.gemini, homes.grok]) {
    fs.mkdirSync(folder, { recursive: true });
  }
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const deepseekSkills = path.join(root, ".deepseek", "skills");
  fs.mkdirSync(deepseekSkills, { recursive: true });
  engine.plugins.apply({
    operations: [{
      op: "add",
      id: "agent:deepseek",
      manifest: {
        id: "deepseek",
        name: "DeepSeek Harness",
        reload: "open a fresh session",
        skills: [{ path: "~/.deepseek/skills", switch: "quarantine" }],
      },
    }],
  });
  const pluginDir = (profile: string) => path.join(homes.packdeck, "generated", "marketplace", "plugins", `pd-${profile.toLowerCase()}`);
  return { root, homes, engine, deepseekSkills, pluginDir };
}

// Rule: after a skill's helper files change, Restore writes each saved profile's published copy of that skill with
// exactly the readable non-link files and subfolders the skill holds now (bytes and permissions), matching what the
// next switch writes, leaving the plugin's published record valid for a later Restore.
// Bounded check on the real engine: all 64 ordered transitions between 8 helper-file layouts (empty, root file,
// replaced root file, edited + executable script, nested subfolders, different subfolders with binary + empty files,
// file-vs-folder name swap, symlink + skipped .git folder) across two saved profiles (one on, one off).
test("across all 64 helper-file layout transitions, Restore updates every saved profile copy to match the skill's current files, permissions and subfolders", (t) => {
  const { root, engine, deepseekSkills, pluginDir } = setup(t);
  const links = canLinkFiles(t, root);
  const outside = path.join(root, "outside-secret.md");
  writeFile(outside, "must never be copied\n");
  const skillDir = path.join(deepseekSkills, "release-notes");
  const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff]);

  type Layout = {
    body: string;
    files: Record<string, { content: string | Buffer; mode?: number }>;
    extraLinks?: Record<string, string>;
    skipped?: Record<string, string>;
  };
  const layouts: Record<string, Layout> = {
    none: { body: "v0 no helpers", files: {} },
    root: { body: "v1 old helper", files: { "old-helper.md": { content: "old v1\n" } } },
    rootReplaced: { body: "v2 new helper", files: { "new-helper.md": { content: "new v2\n" } } },
    rootEditedExec: {
      body: "v3 edited and exec",
      files: {
        "old-helper.md": { content: "edited v3\n" },
        "run.sh": { content: "#!/bin/sh\necho hi\n", mode: 0o755 },
      },
    },
    nestedA: {
      body: "v4 nested templates",
      files: {
        "templates/a.md": { content: "template a\n" },
        "templates/deep/b.md": { content: "template b\n" },
      },
    },
    nestedB: {
      body: "v5 refs binary empty",
      files: {
        "refs/guide.md": { content: "guide text\n" },
        "assets/icon.bin": { content: binary },
        "assets/empty.txt": { content: "" },
      },
    },
    nameSwapFile: {
      body: "v6 file named templates",
      files: {
        templates: { content: "templates is a plain file now\n" },
        "refs/guide.md": { content: "guide text revised\n" },
      },
    },
    withLinkAndSkipped: {
      body: "v7 link and skipped git",
      files: { "new-helper.md": { content: "new beside link\n" } },
      extraLinks: links ? { "link.md": outside } : {},
      skipped: { ".git/HEAD": "ref: refs/heads/main\n" },
    },
  };

  const applyLayout = (name: string) => {
    fs.rmSync(skillDir, { recursive: true, force: true });
    const layout = layouts[name];
    writeFile(path.join(skillDir, "SKILL.md"), skillText("release-notes", layout.body));
    for (const [rel, spec] of Object.entries(layout.files)) {
      writeFile(path.join(skillDir, ...rel.split("/")), spec.content, spec.mode);
    }
    for (const [rel, target] of Object.entries(layout.extraLinks ?? {})) {
      const place = path.join(skillDir, ...rel.split("/"));
      fs.mkdirSync(path.dirname(place), { recursive: true });
      fs.symlinkSync(target, place, "file");
    }
    for (const [rel, text] of Object.entries(layout.skipped ?? {})) {
      writeFile(path.join(skillDir, ...rel.split("/")), text);
    }
  };

  const expectedFor = (name: string, skillMdMode: number): TreeSnapshot => {
    const layout = layouts[name];
    const dirs = new Set<string>();
    const files: Record<string, { bytes: string; mode: number }> = {
      "SKILL.md": { bytes: Buffer.from(skillText("release-notes", layout.body)).toString("base64"), mode: skillMdMode },
    };
    const defaultMode = fs.statSync(path.join(skillDir, "SKILL.md")).mode & 0o777;
    for (const [rel, spec] of Object.entries(layout.files)) {
      const buf = Buffer.isBuffer(spec.content) ? spec.content : Buffer.from(spec.content);
      const mode = process.platform === "win32" ? defaultMode : (spec.mode ?? defaultMode);
      files[rel] = { bytes: buf.toString("base64"), mode };
      for (let slash = rel.lastIndexOf("/"); slash > 0; slash = rel.lastIndexOf("/", slash - 1)) {
        dirs.add(rel.slice(0, slash));
      }
    }
    return { dirs: [...dirs].sort(), files };
  };

  applyLayout("none");
  engine.scan();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", DEEPSEEK);
  engine.createProfile("Weekly");
  engine.addToProfile("Weekly", DEEPSEEK);
  engine.on("Weekly");
  engine.off("Weekly");
  engine.on("Daily");

  const dailySkill = path.join(pluginDir("Daily"), "skills", "release-notes");
  const weeklySkill = path.join(pluginDir("Weekly"), "skills", "release-notes");
  const skillMdMode = fs.lstatSync(path.join(dailySkill, "SKILL.md")).mode & 0o777;
  const names = Object.keys(layouts);
  let transitions = 0;

  for (const from of names) {
    for (const to of names) {
      const label = `${from} -> ${to}`;
      applyLayout(from);
      engine.on("Daily");
      const beforeInodes = new Map(
        Object.keys(snapshotFolder(dailySkill).files).map((rel) => [rel, fs.lstatSync(path.join(dailySkill, ...rel.split("/")), { bigint: true }).ino]),
      );

      applyLayout(to);
      const said = engine.restore();
      assert.deepEqual(said.filter((line) => /does not match|did not finish|did not add/.test(line)), [], `${label}: ${said.join("\n")}`);
      if (to === "withLinkAndSkipped" && links) {
        for (const profile of ["Daily", "Weekly"]) {
          assert.ok(
            said.includes(`${profile}: left out link.md of the skill release-notes from ${DEEPSEEK}; it is a link, and in a skill's folder Packdeck follows no link but SKILL.md`),
            `${label} (${profile} link notice): ${said.join("\n")}`,
          );
        }
      }

      const expected = expectedFor(to, skillMdMode);
      const dailyAfter = snapshotFolder(dailySkill);
      const weeklyAfter = snapshotFolder(weeklySkill);
      assert.deepEqual(dailyAfter, expected, `Daily after restore (${label})`);
      assert.deepEqual(weeklyAfter, expected, `Weekly (off) after restore (${label})`);

      if (from === to) {
        for (const [rel, ino] of beforeInodes) {
          assert.equal(fs.lstatSync(path.join(dailySkill, ...rel.split("/")), { bigint: true }).ino, ino, `unchanged ${rel} kept inode (${label})`);
        }
      }

      const again = engine.restore();
      assert.deepEqual(again.filter((line) => /does not match|did not finish|did not add/.test(line)), [], `second restore (${label}): ${again.join("\n")}`);

      const verAfterRestore = codexVersion(pluginDir("Daily"));
      engine.on("Daily");
      assert.equal(codexVersion(pluginDir("Daily")), verAfterRestore, `Codex manifest version matches next switch (${label})`);
      assert.deepEqual(snapshotFolder(dailySkill), dailyAfter, `next switch matches Restore (${label})`);
      transitions += 1;
    }
  }
  assert.equal(transitions, 64);
});

test("Restore updates helper files for library packs, built-in agent scoped copies and saved Create copies", async (t) => {
  const { root, homes, engine, pluginDir } = setup(t);
  const handbookSource = path.join(root, "handbook");
  writeFile(path.join(handbookSource, "skills", "api-design", "SKILL.md"), skillText("api-design", "api v1"));
  writeFile(path.join(handbookSource, "skills", "api-design", "old-guide.md"), "old guide\n");
  writeFile(path.join(handbookSource, "skills", "api-design", "keep.md"), "unchanged\n");

  const claudeSkill = path.join(homes.skillRoots.find((r) => r.id === "claude")!.path, "code-review");
  writeFile(path.join(claudeSkill, "SKILL.md"), skillText("code-review", "cr v1"));
  writeFile(path.join(claudeSkill, "checks", "old.md"), "old check\n");

  const codexSkill = path.join(homes.skillRoots.find((r) => r.id === "codex")!.path, "sql-lint");
  writeFile(path.join(codexSkill, "SKILL.md"), skillText("sql-lint", "sql v1"));
  writeFile(path.join(codexSkill, "old-rule.md"), "old sql rule\n");

  engine.setPackUpdates(true);
  engine.add(handbookSource);
  // Real Create copy forked from api-design, enabled only for Codex so it publishes under codex-skills/.
  const draft = engine.stageImprove({ pack: "handbook", skill: "api-design", mode: "fork", name: "draft-notes" });
  const saved = engine.confirmDraft(draft.id, { person: true, via: "app" });
  const draftSkill = engine.list().packs.find((item) => item.id === saved.id)!.skills[0];
  writeFile(path.join(draftSkill.directory, "old-draft.md"), "old draft\n");

  engine.scan();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "handbook");
  engine.addToProfile("Daily", draftSkill.packId, draftSkill.name);
  engine.addToProfile("Daily", "installed:claude", "code-review");
  engine.addToProfile("Daily", "installed:codex", "sql-lint");
  engine.skillSwitchMany([
    { packId: draftSkill.packId, name: draftSkill.name, harness: "claude", enabled: false },
    { packId: draftSkill.packId, name: draftSkill.name, harness: "codex", enabled: true },
    { packId: draftSkill.packId, name: draftSkill.name, harness: "antigravity", enabled: false },
    { packId: draftSkill.packId, name: draftSkill.name, harness: "grok", enabled: false },
  ]);
  engine.on("Daily");
  engine.off("Daily");

  const plugin = pluginDir("Daily");
  const keepInodeBefore = fs.lstatSync(path.join(plugin, "skills", "api-design", "keep.md"), { bigint: true }).ino;

  fs.rmSync(path.join(handbookSource, "skills", "api-design", "old-guide.md"));
  writeFile(path.join(handbookSource, "skills", "api-design", "SKILL.md"), skillText("api-design", "api v2"));
  writeFile(path.join(handbookSource, "skills", "api-design", "new-guide.md"), "new guide\n");
  writeFile(path.join(handbookSource, "skills", "api-design", "examples", "rest.md"), "rest example\n");
  await updateAndApply(engine, "handbook");

  fs.rmSync(path.join(draftSkill.directory, "old-draft.md"));
  fs.rmSync(path.join(draftSkill.directory, "old-guide.md"), { force: true });
  fs.rmSync(path.join(draftSkill.directory, "keep.md"), { force: true });
  writeFile(path.join(draftSkill.directory, "SKILL.md"), skillText("draft-notes", "draft v2"));
  writeFile(path.join(draftSkill.directory, "notes", "new-draft.md"), "new draft\n");

  fs.rmSync(path.join(claudeSkill, "checks"), { recursive: true });
  writeFile(path.join(claudeSkill, "SKILL.md"), skillText("code-review", "cr v2"));
  writeFile(path.join(claudeSkill, "rubric", "security.md"), "security rubric\n");

  fs.rmSync(path.join(codexSkill, "old-rule.md"));
  writeFile(path.join(codexSkill, "SKILL.md"), skillText("sql-lint", "sql v2"));
  writeFile(path.join(codexSkill, "rules", "indexes.md"), "index rule\n");

  const said = engine.restore();
  assert.deepEqual(said.filter((line) => /does not match|did not finish|did not add/.test(line)), [], said.join("\n"));

  const apiRestore = snapshotFolder(path.join(plugin, "skills", "api-design"));
  const draftRestore = snapshotFolder(path.join(plugin, "codex-skills", "draft-notes"));
  // Grok Build reads Claude Code's skills folder directly, so installed:claude publishes scoped copies for Codex and
  // Antigravity, while installed:codex publishes scoped copies for Claude, Antigravity and Grok.
  const claudeScopedRestore = ["codex", "antigravity"].map((agent) => snapshotFolder(path.join(plugin, `${agent}-skills`, "code-review")));
  const codexScopedRestore = ["claude", "antigravity", "grok"].map((agent) => snapshotFolder(path.join(plugin, `${agent}-skills`, "sql-lint")));
  assert.equal(fs.lstatSync(path.join(plugin, "skills", "api-design", "keep.md"), { bigint: true }).ino, keepInodeBefore, "unchanged helper kept its inode");
  assert.deepEqual(Object.keys(draftRestore.files).sort(), ["SKILL.md", "notes/new-draft.md"]);
  for (const snap of claudeScopedRestore) assert.deepEqual(Object.keys(snap.files).sort(), ["SKILL.md", "rubric/security.md"]);
  for (const snap of codexScopedRestore) assert.deepEqual(Object.keys(snap.files).sort(), ["SKILL.md", "rules/indexes.md"]);

  engine.on("Daily");
  assert.deepEqual(apiRestore, snapshotFolder(path.join(plugin, "skills", "api-design")));
  assert.deepEqual(draftRestore, snapshotFolder(path.join(plugin, "codex-skills", "draft-notes")));
  for (const [index, agent] of (["codex", "antigravity"] as const).entries()) {
    assert.deepEqual(claudeScopedRestore[index], snapshotFolder(path.join(plugin, `${agent}-skills`, "code-review")), `${agent}-skills code-review matches next switch`);
  }
  for (const [index, agent] of (["claude", "antigravity", "grok"] as const).entries()) {
    assert.deepEqual(codexScopedRestore[index], snapshotFolder(path.join(plugin, `${agent}-skills`, "sql-lint")), `${agent}-skills sql-lint matches next switch`);
  }
});

test("when Restore moves a skill name from one skill to another, the copy holds only the winning skill's helper files", (t) => {
  const { root, engine, deepseekSkills, pluginDir } = setup(t);
  writeFile(path.join(deepseekSkills, "ds-only", "SKILL.md"), skillText("ds-only", "ds only"));
  const handbookSource = path.join(root, "handbook");
  writeFile(path.join(handbookSource, "skills", "release-notes", "SKILL.md"), skillText("release-notes", "From handbook"));
  writeFile(path.join(handbookSource, "skills", "release-notes", "handbook-helper.md"), "from handbook\n");
  writeFile(path.join(handbookSource, "skills", "release-notes", "hb", "notes.md"), "hb nested\n");

  engine.add(handbookSource);
  engine.scan();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", DEEPSEEK);
  engine.addToProfile("Daily", "handbook");
  engine.on("Daily");

  const copyDir = path.join(pluginDir("Daily"), "skills", "release-notes");
  assert.deepEqual(Object.keys(snapshotFolder(copyDir).files).sort(), ["SKILL.md", "handbook-helper.md", "hb/notes.md"]);

  // DeepSeek precedes handbook in Daily, so its release-notes takes over the name.
  const dsRn = path.join(deepseekSkills, "release-notes");
  writeFile(path.join(dsRn, "SKILL.md"), skillText("release-notes", "From DeepSeek"));
  writeFile(path.join(dsRn, "deepseek-helper.md"), "from deepseek\n");
  writeFile(path.join(dsRn, "ds", "checklist.md"), "ds nested\n");
  engine.scan();

  const swapToDs = engine.restore();
  assert.ok(swapToDs.some((line) => line.includes("Daily: left out the skill release-notes from handbook")), swapToDs.join("\n"));
  const dsRestore = snapshotFolder(copyDir);
  assert.deepEqual(Object.keys(dsRestore.files).sort(), ["SKILL.md", "deepseek-helper.md", "ds/checklist.md"]);
  assert.deepEqual(dsRestore.dirs, ["ds"]);
  engine.on("Daily");
  assert.deepEqual(dsRestore, snapshotFolder(copyDir));

  fs.rmSync(dsRn, { recursive: true });
  engine.scan();
  const swapToHb = engine.restore();
  assert.deepEqual(swapToHb.filter((line) => /does not match|did not finish|left out/.test(line)), [], swapToHb.join("\n"));
  const hbRestore = snapshotFolder(copyDir);
  assert.deepEqual(Object.keys(hbRestore.files).sort(), ["SKILL.md", "handbook-helper.md", "hb/notes.md"]);
  assert.deepEqual(hbRestore.dirs, ["hb"]);
  engine.on("Daily");
  assert.deepEqual(hbRestore, snapshotFolder(copyDir));
});

test("Restore updates a helper file when only its permissions change, and handles read-only helper files", { skip: process.platform === "win32" && "POSIX execute bits are not stored on Windows" }, (t) => {
  const { engine, deepseekSkills, pluginDir } = setup(t);
  const skillDir = path.join(deepseekSkills, "release-notes");
  const script = path.join(skillDir, "scripts", "build.sh");
  const readonly = path.join(skillDir, "NOTICE.txt");
  writeFile(path.join(skillDir, "SKILL.md"), skillText("release-notes", "uses build.sh"));
  writeFile(script, "#!/bin/sh\necho build\n", 0o644);
  engine.scan();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", DEEPSEEK);
  engine.on("Daily");

  const publishedScript = path.join(pluginDir("Daily"), "skills", "release-notes", "scripts", "build.sh");
  const publishedReadonly = path.join(pluginDir("Daily"), "skills", "release-notes", "NOTICE.txt");
  assert.equal(fs.lstatSync(publishedScript).mode & 0o777, 0o644);

  fs.chmodSync(script, 0o755);
  writeFile(readonly, "read-only notice\n", 0o444);
  const said = engine.restore();
  assert.deepEqual(said.filter((line) => /does not match|did not finish/.test(line)), [], said.join("\n"));
  assert.equal(fs.lstatSync(publishedScript).mode & 0o777, 0o755);
  assert.equal(fs.lstatSync(publishedReadonly).mode & 0o777, 0o444);

  fs.chmodSync(script, 0o644);
  fs.rmSync(readonly);
  const said2 = engine.restore();
  assert.deepEqual(said2.filter((line) => /does not match|did not finish/.test(line)), [], said2.join("\n"));
  assert.equal(fs.lstatSync(publishedScript).mode & 0o777, 0o644);
  assert.equal(fs.existsSync(publishedReadonly), false);
});

test("Restore leaves out unreadable helpers with a notice, restores them once readable, and still does not add brand-new skills", { skip: readsEverything }, (t) => {
  const { engine, deepseekSkills, pluginDir } = setup(t);
  const skillDir = path.join(deepseekSkills, "release-notes");
  writeFile(path.join(skillDir, "SKILL.md"), skillText("release-notes", "ops"));
  const locked = path.join(skillDir, "locked.md");
  writeFile(locked, "secret helper\n");
  writeFile(path.join(skillDir, "old.md"), "old\n");
  engine.scan();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", DEEPSEEK);
  engine.on("Daily");

  const allow = denyRead(locked);
  try {
    fs.rmSync(path.join(skillDir, "old.md"));
    writeFile(path.join(skillDir, "fresh.md"), "fresh\n");
    const newer = path.join(deepseekSkills, "brand-new");
    writeFile(path.join(newer, "SKILL.md"), skillText("brand-new", "new skill"));
    writeFile(path.join(newer, "extra.md"), "must not be written without SKILL.md\n");
    engine.scan();

    const first = engine.restore();
    assert.ok(first.some((line) => line.startsWith("Daily: left out a file of the skill release-notes") && line.includes(locked)), first.join("\n"));
    assert.ok(first.some((line) => line.includes("Restore did not add the file skills/brand-new/SKILL.md")), first.join("\n"));
    assert.deepEqual(Object.keys(snapshotFolder(path.join(pluginDir("Daily"), "skills", "release-notes")).files).sort(), ["SKILL.md", "fresh.md"]);
    assert.equal(fs.existsSync(path.join(pluginDir("Daily"), "skills", "brand-new")), false, "brand-new skill and its helper were not added");
  } finally {
    allow();
  }

  const second = engine.restore();
  assert.deepEqual(second.filter((line) => line.includes("locked.md") || /does not match|did not finish/.test(line)), [], second.join("\n"));
  assert.deepEqual(Object.keys(snapshotFolder(path.join(pluginDir("Daily"), "skills", "release-notes")).files).sort(), ["SKILL.md", "fresh.md", "locked.md"]);
});

// README.md, Profiles: when a plain file becomes a link, Restore must name the link as well as remove the old copy.
test("when a published helper file becomes a link, Restore removes it and names it as a switch does", (t) => {
  const { root, engine, deepseekSkills, pluginDir } = setup(t);
  if (!canLinkFiles(t, root)) return t.skip("this account cannot make file links");
  const skillDir = path.join(deepseekSkills, "release-notes");
  const outside = path.join(root, "outside.md");
  writeFile(outside, "outside secret\n");
  writeFile(path.join(skillDir, "SKILL.md"), skillText("release-notes", "ops"));
  writeFile(path.join(skillDir, "template.md"), "plain template\n");
  engine.scan();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", DEEPSEEK);
  engine.on("Daily");

  const publishedHelper = path.join(pluginDir("Daily"), "skills", "release-notes", "template.md");
  assert.equal(fs.existsSync(publishedHelper), true);

  fs.rmSync(path.join(skillDir, "template.md"));
  fs.symlinkSync(outside, path.join(skillDir, "template.md"), "file");
  const said = engine.restore();
  assert.equal(fs.existsSync(publishedHelper), false, "linked helper removed from published copy");
  assert.ok(
    said.includes(`Daily: left out template.md of the skill release-notes from ${DEEPSEEK}; it is a link, and in a skill's folder Packdeck follows no link but SKILL.md`),
    said.join("\n"),
  );
});

function hookedProfile(t: TestContext, secondProfile?: string) {
  const { root, homes, engine, pluginDir } = setup(t);
  const packCopy = path.join(root, "toolkit-copy");
  fs.cpSync(toolkit, packCopy, { recursive: true });
  const sourceSkill = path.join(packCopy, "skills", "release-notes");
  writeFile(path.join(sourceSkill, "SKILL.md"), skillText("release-notes", "toolkit v1"));
  writeFile(path.join(sourceSkill, "old-dir", "old.md"), "old nested\n");
  writeFile(path.join(sourceSkill, "edited.md"), "v1\n");
  writeFile(path.join(sourceSkill, "keep.md"), "keep\n");

  const pack = engine.add(packCopy);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  if (secondProfile) {
    engine.createProfile(secondProfile);
    engine.addToProfile(secondProfile, pack.id);
  }
  const part = engine.parts().find((item) => "hash" in item && item.label === "hook on PostToolUse matching Edit|Write") as { id: string; hash: string };
  const libSkill = pack.skills.find((skill) => skill.name === "release-notes")!.directory;
  const plugin = pluginDir("Work");
  const published = path.join(homes.packdeck, "generated", "published");
  const recordPath = path.join(published, "pd-work.json");

  engine.allowPart(part.id, part.hash);
  engine.on("Work");
  const approvals = loadApprovals(homes.packdeck);
  // Keep parsed pack parts cached across refusals; never cache the generated plugin, record or route observations.
  const inventory: Inventory = new Map();

  const hooksExist = (folder = plugin) => ["hooks/hooks.json", "hooks/codex-hooks.json", "hooks.json"].some((rel) => fs.existsSync(path.join(folder, rel)));
  const publishThenMutate = () => {
    fs.rmSync(libSkill, { recursive: true, force: true });
    writeFile(path.join(libSkill, "SKILL.md"), skillText("release-notes", "toolkit v1"));
    writeFile(path.join(libSkill, "old-dir", "old.md"), "old nested\n");
    writeFile(path.join(libSkill, "edited.md"), "v1\n");
    writeFile(path.join(libSkill, "keep.md"), "keep\n");
    writeProfilePlugins(homes.packdeck, approvals, inventory);
    assert.ok(hooksExist(), "the published plugin must start with an approved hook");
    fs.rmSync(path.join(libSkill, "old-dir"), { recursive: true });
    writeFile(path.join(libSkill, "edited.md"), "v2\n");
    writeFile(path.join(libSkill, "new-dir", "sub", "new.md"), "brand new nested\n");
  };

  return { homes, engine, plugin, pluginDir, published, recordPath, inventory, libSkill, publishThenMutate, hooksExist };
}

// Cleaning a published plugin: a helper limit must not turn an otherwise verifiable plugin into a refusal.
// Each limit leaves room for the original record and its cleanup, but not the helper update.
test("Restore removes hooks and names the skipped helper update when its record, file count or bytes exceed the limit", (t) => {
  const { engine, plugin, recordPath, libSkill, publishThenMutate, hooksExist } = hookedProfile(t);
  const saved = { ...OWNERSHIP_LIMITS };
  t.after(() => { Object.assign(OWNERSHIP_LIMITS, saved); });
  for (const limit of ["in-flight record", "file count", "bytes"]) {
    publishThenMutate();
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    const entries = record.files.length + record.dirs.length;
    if (limit === "bytes") {
      const published = Object.values(snapshotFolder(plugin).files).reduce((sum, f) => sum + Buffer.byteLength(f.bytes, "base64"), 0);
      OWNERSHIP_LIMITS.bytes = published + 4096;
      writeFile(path.join(libSkill, "guide.md"), Buffer.alloc(OWNERSHIP_LIMITS.bytes + 1, 0x41));
    } else {
      OWNERSHIP_LIMITS.entries = entries + 15;
      // Ten extra files fit at their final names, but not alongside the temporary copies Restore must record.
      const count = limit === "in-flight record" ? 10 : OWNERSHIP_LIMITS.entries + 1;
      for (let i = 0; i < count; i += 1) writeFile(path.join(libSkill, `extra-${i}.md`), `extra ${i}\n`);
    }
    const copy = path.join(plugin, "skills", "release-notes");
    const before = snapshotFolder(copy);
    const notices = engine.restore();
    Object.assign(OWNERSHIP_LIMITS, saved);
    assert.equal(hooksExist(), false, `${limit}: hooks left behind`);
    assert.deepEqual(snapshotFolder(copy), before, `${limit}: changed the published helpers`);
    assert.ok(notices.some((line) => line.includes("pd-work") && line.includes("kept the published helper files")), notices.join("\n"));
    assert.ok(!notices.some((line) => line.includes("holds more than Packdeck checks")), notices.join("\n"));
  }
});

// A full disk on a helper write must not strand hooks in later profiles or prevent settings cleanup.
test("Restore cleans hooks before a helper write fails and still updates Codex, later profiles and agent settings", (t) => {
  const { homes, engine, plugin, pluginDir, publishThenMutate, hooksExist } = hookedProfile(t, "Weekly");
  publishThenMutate();
  const weekly = pluginDir("Weekly");
  const settings = path.join(homes.claude, "settings.json");
  const manifest = () => JSON.parse(fs.readFileSync(path.join(plugin, ".codex-plugin", "plugin.json"), "utf8"));
  const version = manifest().version;
  assert.ok(manifest().hooks);
  assert.ok(hooksExist(weekly));
  assert.ok(JSON.parse(fs.readFileSync(settings, "utf8")).enabledPlugins["pd-work@packdeck"]);
  const original = fs.openSync;
  const helper = path.join(plugin, "skills", "release-notes", "edited.md");
  fs.openSync = ((file: fs.PathLike, ...args: unknown[]) => {
    if (String(file).startsWith(`${helper}.`) && String(file).endsWith(".restore")) {
      assert.equal(hooksExist(), false);
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    }
    return (original as (...args: unknown[]) => number)(file, ...args);
  }) as typeof fs.openSync;
  try {
    const notices = engine.restore();
    assert.ok(notices.some((line) => line.includes("pd-work") && line.includes("no space left on device") && line.includes("next switch")), notices.join("\n"));
  } finally {
    fs.openSync = original;
  }
  assert.equal(fs.readFileSync(helper, "utf8"), "v1\n");
  assert.equal(manifest().hooks, undefined);
  assert.notEqual(manifest().version, version);
  assert.equal(hooksExist(weekly), false);
  assert.equal(fs.readFileSync(path.join(weekly, "skills", "release-notes", "edited.md"), "utf8"), "v2\n");
  assert.equal(fs.existsSync(settings), false);
});

// Bounded check of Restore's route-order and crash-recovery guarantees while updating helper files and subfolders:
// every read and change under the plugin or published record follows an accepted route check, nothing follows a lasting
// refusal, and an unrefused retry Restore always finishes to the exact healthy files with a steady-state record.
test("updating helper files and subfolders obeys every route check, recovers from refusal at any check and leaves tampered plugins alone", (t) => {
  type RouteEvent = { op: "look"; places: string[]; plain: boolean } | { op: "read" | "change"; places: string[]; handle?: true };
  const everyEffectIsLookedAt = (trace: RouteEvent[], within: string[]): boolean => {
    const inside = (place: string) => within.some((root) => place === root || place.startsWith(root + path.sep));
    let accepted = new Set<string>();
    for (const event of trace) {
      if (event.op === "look") {
        accepted = event.plain ? new Set([...accepted, ...event.places]) : new Set();
        continue;
      }
      const guarded = event.places.filter(inside);
      if (guarded.length === 0) continue;
      if (!guarded.every((place) => accepted.has(place))) return false;
      accepted = new Set();
    }
    return true;
  };

  const kinds: Record<string, "read" | "change"> = {
    readFileSync: "read", opendirSync: "read", readdirSync: "read",
    mkdirSync: "change", writeFileSync: "change", rmSync: "change", rmdirSync: "change", unlinkSync: "change", renameSync: "change", chmodSync: "change",
  };
  const methods = fs as unknown as Record<string, (...args: unknown[]) => unknown>;
  const originals = Object.fromEntries([...Object.keys(kinds), "openSync", "readSync"].map((name) => [name, methods[name]]));
  t.after(() => { Object.assign(fs, originals); });

  const { homes, engine, plugin, published, recordPath, inventory, libSkill, publishThenMutate } = hookedProfile(t);
  const plugins = path.dirname(plugin);
  const within = [plugin, published];
  const inside = (place: string) => within.some((dir) => place === dir || place.startsWith(dir + path.sep));
  let trace: RouteEvent[] | null = null;
  let depth = 0;
  const recorded = <T>(op: "read" | "change", files: unknown[], call: () => T): T => {
    if (trace && depth === 0) {
      const places = files.filter((file) => typeof file === "string" || file instanceof URL).map((file) => path.resolve(String(file)));
      if (places.some(inside)) trace.push({ op, places });
    }
    depth += 1;
    try { return call(); } finally { depth -= 1; }
  };
  for (const [name, op] of Object.entries(kinds)) {
    const original = methods[name];
    methods[name] = (...args: unknown[]) => recorded(op, name === "renameSync" ? [args[0], args[1]] : [args[0]], () => original(...args));
  }
  const open = fs.openSync;
  const handles = new Map<number, string>();
  fs.openSync = ((file: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
    const writes = typeof flags === "number" ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT)) !== 0 : flags !== undefined && flags !== "r";
    const own = trace !== null && depth === 0;
    const fd = recorded(writes ? "change" : "read", [file], () => (open as (...args: unknown[]) => number)(file, flags, ...rest));
    const place = path.resolve(String(file));
    if (own && !writes && inside(place)) handles.set(fd, place);
    else handles.delete(fd);
    return fd;
  }) as typeof fs.openSync;
  const readSync = fs.readSync;
  fs.readSync = ((fd: number, ...rest: unknown[]) => {
    const place = handles.get(fd);
    if (trace && depth === 0 && place !== undefined) {
      handles.delete(fd);
      trace.push({ op: "read", places: [place], handle: true });
    }
    return (readSync as (...args: unknown[]) => number)(fd, ...rest);
  }) as typeof fs.readSync;

  const lstat = fs.lstatSync;
  const runWith = (refused: (at: number) => boolean, reset: boolean) => {
    if (reset) publishThenMutate();
    const events: RouteEvent[] = [];
    const skipped: string[] = [];
    let checks = 0;
    const allows = (slug: string, place?: string, seen?: { places?: Map<string, (fs.BigIntStats | "absent")[]> }) => {
      const places = [path.join(plugins, slug), ...(place === undefined ? [] : [path.resolve(place)])];
      for (const where of places) {
        let sight: fs.BigIntStats | "absent";
        try { sight = lstat(where, { bigint: true, throwIfNoEntry: false }) ?? "absent"; } catch { sight = "absent"; }
        seen?.places?.set(where, [...(seen.places.get(where) ?? []), sight]);
      }
      checks += 1;
      const plain = !refused(checks);
      events.push({ op: "look", places, plain });
      return plain ? null : "link";
    };
    trace = events;
    let notices: string[];
    try {
      notices = writeProfilePlugins(homes.packdeck, [], inventory, new Map(), { allows, absent: () => false, skipped });
    } finally {
      trace = null;
    }
    return { events, skipped, checks, notices };
  };

  const healthy = runWith(() => false, true);
  t.diagnostic(`Checked ${healthy.checks} route positions with both single and lasting refusals`);
  assert.equal(everyEffectIsLookedAt(healthy.events, within), true, JSON.stringify(healthy.events));
  assert.deepEqual(healthy.skipped, []);
  const finished = snapshotFolder(libSkill);
  assert.deepEqual(snapshotFolder(path.join(plugin, "skills", "release-notes")), finished);
  assert.equal(fs.existsSync(path.join(plugin, "hooks", "hooks.json")), false, "hook removed alongside helper updates");

  let partial = 0;
  for (let index = 1; index <= healthy.checks; index += 1) {
    for (const lasts of [false, true]) {
      const run = runWith((at) => (lasts ? at >= index : at === index), true);
      const where = `check ${index}${lasts ? " and after" : " alone"}`;
      const refusal = run.events.findIndex((event) => event.op === "look" && !event.plain);
      assert.ok(refusal >= 0, where);
      assert.equal(everyEffectIsLookedAt(run.events, within), true, where);
      assert.ok(run.skipped.some((line) => line.startsWith("pd-work (")), where);
      if (lasts) assert.ok(!run.events.slice(refusal).some((event) => event.op !== "look"), `nothing follows a lasting refusal (${where})`);
      if (run.skipped.some((line) => /Packdeck had already /.test(line))) partial += 1;

      const retry = runWith(() => false, false);
      assert.deepEqual(retry.skipped, [], `retry skipped (${where}): ${retry.skipped.join("\n")}`);
      const now = snapshotFolder(path.join(plugin, "skills", "release-notes"));
      const nonLeftoverFiles = Object.fromEntries(Object.entries(now.files).filter(([rel]) => !(rel.endsWith(".restore") && retry.notices.some((line) => line.includes(" Restore left ") && line.includes(rel)))));
      assert.deepEqual(nonLeftoverFiles, finished.files, `retry files (${where})`);
      const savedRecord = JSON.parse(fs.readFileSync(recordPath, "utf8")) as { dirs: [string, unknown][] };
      assert.ok(savedRecord.dirs.every(([, val]) => !Array.isArray(val)), `steady-state dirs record (${where}): ${JSON.stringify(savedRecord.dirs)}`);
    }
  }
  assert.ok(partial > 0, "at least one refusal occurred mid-mutation");

  Object.assign(fs, originals);

  publishThenMutate();
  writeFile(path.join(plugin, "skills", "release-notes", "foreign.txt"), "not packdeck's\n");
  const beforeTampered = snapshotFolder(plugin);
  const tamperedOut = engine.restore();
  assert.ok(tamperedOut.some((line) => line.includes("pd-work (the folder at its name does not match Packdeck's record")), tamperedOut.join("\n"));
  assert.deepEqual(snapshotFolder(plugin), beforeTampered);

  publishThenMutate();
  engine.off("Work");
  engine.deleteProfile("Work");
  const parsed = JSON.parse(fs.readFileSync(recordPath, "utf8")) as { dirs: [string, unknown][] };
  parsed.dirs.push(["skills/release-notes/inflight", ["absent", null]]);
  fs.writeFileSync(recordPath, JSON.stringify(parsed) + "\n");
  const orphanOut = engine.restore();
  assert.ok(orphanOut.some((line) => line.includes("Packdeck removed ") && line.includes("pd-work")), orphanOut.join("\n"));
  assert.equal(fs.existsSync(plugin), false);
});
