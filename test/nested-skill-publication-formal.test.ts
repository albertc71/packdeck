// Intent: PACK-1814 ("No skill published inside another skill may carry a hook or tool server without the same
// approval and filtering required of a top-level skill, including after withdrawal and restore"), VISION.md ("Code
// runs only on a yes for its exact bytes") and docs/plugin-parts.md.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { activeCopies, OWNERSHIP_LIMITS, refreshUndoPlugins } from "../src/apply.ts";
import { loadApprovals } from "../src/approvals.ts";
import { pluginSkillHooks } from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, packFilesRoot } from "../src/paths.ts";
import { folderSource, readPayload } from "../src/plugin-parts.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const NOTIFY_SCRIPT = "process.stdout.write('ok\\n');\n";

function writeFile(file: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

type NestedShape = "plain" | "hook" | "server" | "unreadable-value" | "malformed" | "hook-and-server";

function nestedSkillContent(shape: NestedShape): { source: string; stripped: string | null } {
  const bare = "---\nname: child\ndescription: Checks changed files before commit.\n---\n\nRun the project checks before committing.\n";
  const hookBlock = [
    "hooks:",
    "  PostToolUse:",
    "    - matcher: Edit|Write",
    "      hooks:",
    "        - type: command",
    "          command: node ${CLAUDE_PLUGIN_ROOT}/scripts/notify.js",
  ].join("\n");
  const serverBlock = [
    "mcpServers:",
    "  - github",
    "  - tracker:",
    "      type: http",
    "      url: https://mcp.example.com/tracker",
  ].join("\n");
  switch (shape) {
    case "plain":
      return { source: bare, stripped: bare };
    case "hook":
      return { source: bare.replace("\n---\n", `\n${hookBlock}\n---\n`), stripped: bare };
    case "server":
      return { source: bare.replace("\n---\n", `\n${serverBlock}\n---\n`), stripped: bare };
    case "unreadable-value":
      return {
        source: bare.replace("\n---\n", "\nhooks: {Stop: [{hooks: [{type: command, command: node scripts/notify.js}]}]}\n---\n"),
        stripped: bare,
      };
    case "malformed":
      return {
        source: "---\n  hooks:\n    Stop: [{hooks: [{type: command, command: node scripts/notify.js}]}]\n---\n\nBody.\n",
        stripped: null,
      };
    case "hook-and-server":
      return { source: bare.replace("\n---\n", `\n${hookBlock}\n${serverBlock}\n---\n`), stripped: bare };
  }
}

function parentSkillContent(): string {
  return "---\nname: parent\ndescription: Coordinates release checks across the workspace.\n---\n\nFollow the checklist in notes.md.\n";
}

function setupHomes(t: TestContext, prefix: string) {
  const root = scratchFolder(t, prefix);
  const homes = defaultHomes(root);
  for (const folder of [homes.packdeck, homes.claude, homes.codex, homes.gemini, homes.grok]) {
    fs.mkdirSync(folder, { recursive: true });
  }
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  return { root, homes, engine };
}

function seedLegacyPublishedFile(home: string, slug: string, relFile: string, content: string): void {
  const pluginDir = path.join(home, "generated", "marketplace", "plugins", slug);
  const recordPath = path.join(home, "generated", "published", `${slug}.json`);
  const full = path.join(pluginDir, ...relFile.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const bytes = Buffer.from(content, "utf8");
  fs.writeFileSync(full, bytes);
  const stat = fs.lstatSync(full, { bigint: true });
  const made = (s: fs.BigIntStats) => ({ dev: String(s.dev), ino: String(s.ino), birth: String(s.birthtimeNs) });

  const record = JSON.parse(fs.readFileSync(recordPath, "utf8")) as {
    folder: unknown;
    leftOut?: unknown[];
    files: [string, unknown[]][];
    dirs: [string, unknown][];
  };
  const files = new Map<string, unknown[]>(record.files);
  files.set(relFile, [{ sum: sha256(bytes), len: bytes.length, made: made(stat) }]);
  const dirs = new Map<string, unknown>(record.dirs);
  const parts = relFile.split("/");
  for (let i = 1; i < parts.length; i += 1) {
    const relDir = parts.slice(0, i).join("/");
    if (!dirs.has(relDir)) {
      const dirStat = fs.lstatSync(path.join(pluginDir, ...parts.slice(0, i)), { bigint: true });
      dirs.set(relDir, made(dirStat));
    }
  }
  record.files = [...files.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  record.dirs = [...dirs.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  fs.writeFileSync(recordPath, JSON.stringify(record) + "\n");
}

function assertCleanCopy(pluginDir: string, slug: string, expectedHookFiles: string[], label: string): void {
  const payload = readPayload(folderSource(pluginDir));
  assert.deepEqual(payload.unreadable, [], `${label}: unreadable payload entries`);
  const nestedDecls = payload.declarations.filter((item) => /^(?:(?:claude|codex|antigravity|grok)-)?skills\/parent\//.test(item.file));
  assert.deepEqual(nestedDecls, [], `${label}: declarations leaked into nested skill file`);
  const declaredFiles = payload.declarations.filter((item) => !item.reference).map((item) => item.file).sort();
  assert.deepEqual(declaredFiles, [...expectedHookFiles].sort(), `${label}: unexpected non-reference declarations`);
  const scannedHookFiles = pluginSkillHooks(pluginDir, slug)
    .map((item) => path.relative(pluginDir, item.path).replaceAll("\\", "/"))
    .sort();
  assert.deepEqual(scannedHookFiles, [...expectedHookFiles].sort(), `${label}: pluginSkillHooks mismatch`);
}

// Rule: Across every profile selection, approval state, withdrawal and restore, no nested skill file published inside
// another skill's folder carries any front-matter hook, tool server or unreadable front matter, and an approved hook
// for a nested skill appears only in that skill's own top-level folder when the profile holds the whole pack.
// Bounded check on the real engine: 3 selection modes x 3 nested placements x 6 front-matter shapes = 54 cases,
// each traversing publish, approval (when an approvable hook exists), withdrawal and restore.
test("bounded check: nested skill files carry no unapproved hooks, tool servers or malformed front matter across publish, approval, withdrawal and restore", (t) => {
  const modes = ["library-single", "library-whole", "installed-single"] as const;
  const placements = ["child/SKILL.md", "sub/child/SKILL.md", "child/skill.md"] as const;
  const shapes: NestedShape[] = ["plain", "hook", "server", "unreadable-value", "malformed", "hook-and-server"];
  let cases = 0;

  for (const mode of modes) {
    for (const placement of placements) {
      for (const shape of shapes) {
        const label = `${mode} | ${placement} | ${shape}`;
        const { root, homes, engine } = setupHomes(t, "packdeck-nested-pub-");
        const { source: nestedRaw, stripped } = nestedSkillContent(shape);
        const pluginDir = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
        const grokDir = path.join(homes.grok, "plugins", "pd-work");
        // An installed Codex skill is omitted for Codex by dedupe and published to scoped folders for Claude, Grok and Antigravity.
        const pluginParentRoots = mode === "installed-single" ? ["claude-skills", "grok-skills", "antigravity-skills"] : ["skills"];
        const grokParentRoots = mode === "installed-single" ? ["grok-skills"] : ["skills"];
        const pluginNestedPaths = pluginParentRoots.map((dir) => path.join(pluginDir, dir, "parent", ...placement.split("/")));
        const grokNestedPaths = grokParentRoots.map((dir) => path.join(grokDir, dir, "parent", ...placement.split("/")));

        if (mode === "installed-single") {
          const parentDir = path.join(homes.codex, "skills", "parent");
          writeFile(path.join(parentDir, "SKILL.md"), parentSkillContent());
          writeFile(path.join(parentDir, "notes.md"), "Keep checks green.\n");
          writeFile(path.join(parentDir, ...placement.split("/")), nestedRaw);
          engine.scan();
          engine.createProfile("Work");
          engine.addToProfile("Work", "installed:codex", "parent");
        } else {
          const packSrc = path.join(root, "kit");
          writeFile(path.join(packSrc, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "kit" }));
          writeFile(path.join(packSrc, "scripts", "notify.js"), NOTIFY_SCRIPT);
          writeFile(path.join(packSrc, "skills", "parent", "SKILL.md"), parentSkillContent());
          writeFile(path.join(packSrc, "skills", "parent", "notes.md"), "Keep checks green.\n");
          writeFile(path.join(packSrc, "skills", "parent", ...placement.split("/")), nestedRaw);
          const pack = engine.add(packSrc);
          engine.createProfile("Work");
          if (mode === "library-whole") engine.addToProfile("Work", pack.id);
          else engine.addToProfile("Work", pack.id, "parent");
        }

        const onReport = engine.on("Work");
        for (const dir of pluginParentRoots) {
          assert.equal(fs.readFileSync(path.join(pluginDir, dir, "parent", "notes.md"), "utf8"), "Keep checks green.\n", `${label}: helper missing in ${dir}`);
        }
        if (stripped === null) {
          for (const file of pluginNestedPaths) assert.equal(fs.existsSync(file), false, `${label}: malformed nested file must be omitted`);
          for (const file of grokNestedPaths) assert.equal(fs.existsSync(file), false, `${label}: malformed nested file must be omitted from Grok`);
          assert.ok(onReport.effects.some((line) => line.includes(`${placement} of the skill parent`) && line.includes("front matter")), `${label}: missing malformed notice`);
        } else {
          for (const file of pluginNestedPaths) assert.equal(fs.readFileSync(file, "utf8"), stripped, `${label}: nested file must match stripped text`);
          for (const file of grokNestedPaths) assert.equal(fs.readFileSync(file, "utf8"), stripped, `${label}: Grok nested file must match stripped text`);
        }
        assertCleanCopy(pluginDir, "pd-work", [], `${label} (initial)`);
        assertCleanCopy(grokDir, "pd-work", [], `${label} (initial grok)`);
        assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), [], `${label} (initial activeCopies)`);

        const approvable = (engine.parts() as { id?: string; hash?: string; kind: string; status?: string }[])
          .find((part) => part.kind === "hook" && part.status === "needs-yes");
        const expectsApprovable = mode !== "installed-single" && placement !== "child/skill.md" && (shape === "hook" || shape === "hook-and-server");
        assert.equal(Boolean(approvable), expectsApprovable, `${label}: approvable hook presence`);

        if (approvable?.id && approvable.hash) {
          engine.allowPart(approvable.id, approvable.hash);
          const expectedFiles = mode === "library-whole" ? ["skills/child/SKILL.md"] : [];
          for (const file of pluginNestedPaths) assert.equal(fs.readFileSync(file, "utf8"), stripped, `${label}: nested copy stays hook-free after approval`);
          assertCleanCopy(pluginDir, "pd-work", expectedFiles, `${label} (approved)`);
          assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), [], `${label} (approved activeCopies)`);

          engine.denyPart(approvable.id);
          for (const file of pluginNestedPaths) assert.equal(fs.readFileSync(file, "utf8"), stripped, `${label}: nested copy stays hook-free after deny`);
          assertCleanCopy(pluginDir, "pd-work", [], `${label} (denied)`);
          assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), [], `${label} (denied activeCopies)`);

          engine.allowPart(approvable.id, approvable.hash);
          assertCleanCopy(pluginDir, "pd-work", expectedFiles, `${label} (re-approved)`);
        }

        const firstRestore = engine.restore();
        assert.equal(firstRestore.some((line) => line.includes("could not be checked") || line.includes("left pd-work as it is")), false, `${label}: restore refused plugin: ${firstRestore.join("\n")}`);
        if (stripped === null) {
          for (const file of pluginNestedPaths) assert.equal(fs.existsSync(file), false, `${label}: malformed nested file stayed absent after restore`);
        } else {
          for (const file of pluginNestedPaths) assert.equal(fs.readFileSync(file, "utf8"), stripped, `${label}: nested copy clean after restore`);
        }
        assertCleanCopy(pluginDir, "pd-work", [], `${label} (restored)`);
        assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), [], `${label} (restored activeCopies)`);

        const secondRestore = engine.restore();
        assert.equal(secondRestore.some((line) => line.includes("could not be checked") || line.includes("left pd-work as it is")), false, `${label}: second restore must keep valid published record`);
        cases += 1;
      }
    }
  }
  assert.equal(cases, 54);
  t.diagnostic(`${cases} bounded cases checked`);
});

test("whole-pack nested hook respects per-skill switches, same-name shadowing and scoped parent roots", (t) => {
  const { root, homes, engine } = setupHomes(t, "packdeck-nested-scope-");
  const packB = path.join(root, "pack-b");
  writeFile(path.join(packB, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pack-b" }));
  writeFile(path.join(packB, "scripts", "notify.js"), NOTIFY_SCRIPT);
  writeFile(path.join(packB, "skills", "parent", "SKILL.md"), parentSkillContent());
  writeFile(path.join(packB, "skills", "parent", "child", "SKILL.md"), nestedSkillContent("hook").source);

  const b = engine.add(packB);
  engine.createProfile("Work");
  engine.addToProfile("Work", b.id);
  engine.on("Work");
  const hook = (engine.parts() as { id: string; hash: string; kind: string }[]).find((part) => part.kind === "hook")!;
  engine.allowPart(hook.id, hook.hash);

  const pluginDir = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  assertCleanCopy(pluginDir, "pd-work", ["skills/child/SKILL.md"], "before child switch-off");

  // Switching child off for Claude must leave no hook in skills/parent/child/SKILL.md either.
  engine.skillSwitch("child", false, b.id, { harness: "claude" });
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "child", "SKILL.md")), false);
  assert.equal(fs.existsSync(path.join(pluginDir, "claude-skills", "child", "SKILL.md")), false);
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "child", "SKILL.md"), "utf8"), nestedSkillContent("hook").stripped);
  assert.deepEqual(pluginSkillHooks(pluginDir, "pd-work"), []);

  // Switching parent off for Codex scopes parent to claude-skills/ and grok-skills/, still filtering child/SKILL.md.
  engine.skillSwitch("parent", false, b.id, { harness: "codex" });
  for (const scoped of ["claude-skills", "grok-skills"]) {
    assert.equal(
      fs.readFileSync(path.join(pluginDir, scoped, "parent", "child", "SKILL.md"), "utf8"),
      nestedSkillContent("hook").stripped,
      `nested child filtered in ${scoped}`,
    );
  }
  assert.deepEqual(pluginSkillHooks(pluginDir, "pd-work"), []);

  // When an earlier Codex folder in the same profile gains a skill named child, it claims child for Claude and
  // pack-b's shadowed child must not leak its approved hook through parent.
  engine.skillSwitch("child", true, b.id, { harness: "claude" });
  engine.createProfile("Shadowed");
  writeFile(path.join(homes.codex, "skills", "other", "SKILL.md"), "---\nname: other\ndescription: Initial installed skill.\n---\n\nOther body.\n");
  engine.scan();
  engine.addToProfile("Shadowed", "installed:codex");
  engine.addToProfile("Shadowed", b.id);
  writeFile(path.join(homes.codex, "skills", "child", "SKILL.md"), "---\nname: child\ndescription: Plain competing skill.\n---\n\nPlain body.\n");
  engine.scan();
  engine.on("Shadowed");
  const shadowedDir = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-shadowed");
  assert.match(fs.readFileSync(path.join(shadowedDir, "claude-skills", "child", "SKILL.md"), "utf8"), /Plain body\./);
  assert.equal(
    fs.readFileSync(path.join(shadowedDir, "claude-skills", "parent", "child", "SKILL.md"), "utf8"),
    nestedSkillContent("hook").stripped,
  );
  assert.deepEqual(pluginSkillHooks(shadowedDir, "pd-shadowed"), []);
});

test("legacy published nested skill files are caught by audit, cleaned by Restore even over helper limits or ENOSPC, and rebuilt by switch and Undo", (t) => {
  const { root, homes, engine } = setupHomes(t, "packdeck-nested-legacy-");
  const packSrc = path.join(root, "legacy-kit");
  writeFile(path.join(packSrc, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "legacy-kit" }));
  writeFile(path.join(packSrc, "scripts", "notify.js"), NOTIFY_SCRIPT);
  writeFile(path.join(packSrc, "skills", "parent", "SKILL.md"), parentSkillContent());
  writeFile(path.join(packSrc, "skills", "parent", "helper.md"), "v1 helper\n");
  writeFile(path.join(packSrc, "skills", "parent", "hooked", "SKILL.md"), nestedSkillContent("hook").source);
  writeFile(path.join(packSrc, "skills", "parent", "servered", "skill.md"), nestedSkillContent("server").source);
  writeFile(path.join(packSrc, "skills", "parent", "broken", "SKILL.md"), nestedSkillContent("malformed").source);
  writeFile(path.join(packSrc, "skills", "parent", "only-nested", "SKILL.md"), nestedSkillContent("plain").source);
  const pack = engine.add(packSrc);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id, "parent");
  engine.on("Work");

  const pluginDir = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const libParent = path.join(packFilesRoot(homes.packdeck, pack.id), "skills", "parent");

  const seedLegacy = () => {
    seedLegacyPublishedFile(homes.packdeck, "pd-work", "skills/parent/hooked/SKILL.md", nestedSkillContent("hook").source);
    seedLegacyPublishedFile(homes.packdeck, "pd-work", "skills/parent/servered/skill.md", nestedSkillContent("server").source);
    seedLegacyPublishedFile(homes.packdeck, "pd-work", "skills/parent/broken/SKILL.md", nestedSkillContent("malformed").source);
    // A nested SKILL.md whose source was deleted is in neither target nor unread.places; Restore must still clean it before helper limits.
    seedLegacyPublishedFile(homes.packdeck, "pd-work", "skills/parent/gone/SKILL.md", nestedSkillContent("hook").source);
  };

  // 1. Copy audit catches unfiltered SKILL.md, case-variant skill.md, malformed front matter, and deleted-source hooked SKILL.md.
  seedLegacy();
  const audited = activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck));
  const flagged = audited.map((item) => path.relative(pluginDir, item.where).replaceAll("\\", "/"));
  assert.ok(flagged.includes("skills/parent/hooked/SKILL.md"), flagged.join("\n"));
  assert.ok(flagged.includes("skills/parent/servered/skill.md"), flagged.join("\n"));
  assert.ok(flagged.includes("skills/parent/broken/SKILL.md"), flagged.join("\n"));
  assert.ok(flagged.includes("skills/parent/gone/SKILL.md"), flagged.join("\n"));

  // 2. Normal Restore cleans hooks/servers, removes malformed/gone files and their empty dirs, keeps only-nested/SKILL.md.
  const restored = engine.restore();
  assert.equal(restored.some((line) => line.includes("left pd-work as it is")), false, restored.join("\n"));
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "hooked", "SKILL.md"), "utf8"), nestedSkillContent("hook").stripped);
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "servered", "skill.md"), "utf8"), nestedSkillContent("server").stripped);
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "broken", "SKILL.md")), false);
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "broken")), false);
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "gone", "SKILL.md")), false);
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "gone")), false);
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "only-nested", "SKILL.md"), "utf8"), nestedSkillContent("plain").stripped);
  assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), []);

  // 3. Restore still cleans nested SKILL.md files (including deleted-source hooked ones) when helper updates exceed OWNERSHIP_LIMITS.
  engine.on("Work");
  seedLegacy();
  const savedLimits = { ...OWNERSHIP_LIMITS };
  t.after(() => { Object.assign(OWNERSHIP_LIMITS, savedLimits); });
  const recordPath = path.join(homes.packdeck, "generated", "published", "pd-work.json");
  const record = JSON.parse(fs.readFileSync(recordPath, "utf8")) as { files: unknown[]; dirs: unknown[] };
  OWNERSHIP_LIMITS.entries = record.files.length + record.dirs.length + 12;
  for (let i = 0; i < 20; i += 1) writeFile(path.join(libParent, `extra-${i}.md`), `extra ${i}\n`);
  const overNotices = engine.restore();
  Object.assign(OWNERSHIP_LIMITS, savedLimits);
  for (let i = 0; i < 20; i += 1) fs.rmSync(path.join(libParent, `extra-${i}.md`), { force: true });
  assert.ok(overNotices.some((line) => line.includes("kept the published helper files")), overNotices.join("\n"));
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "hooked", "SKILL.md"), "utf8"), nestedSkillContent("hook").stripped);
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "servered", "skill.md"), "utf8"), nestedSkillContent("server").stripped);
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "broken", "SKILL.md")), false);
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "gone", "SKILL.md")), false);
  assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), []);

  // 4. Restore cleans nested SKILL.md files BEFORE helper writes, even if a helper write fails with ENOSPC.
  engine.on("Work");
  seedLegacy();
  writeFile(path.join(libParent, "helper.md"), "v2 helper\n");
  const originalOpen = fs.openSync;
  const helperTarget = path.join(pluginDir, "skills", "parent", "helper.md");
  fs.openSync = ((file: fs.PathLike, ...args: unknown[]) => {
    if (String(file).startsWith(`${helperTarget}.`) && String(file).endsWith(".restore")) {
      assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "hooked", "SKILL.md"), "utf8"), nestedSkillContent("hook").stripped);
      assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "broken", "SKILL.md")), false);
      assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "gone", "SKILL.md")), false);
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    }
    return (originalOpen as (...args: unknown[]) => number)(file, ...args);
  }) as typeof fs.openSync;
  try {
    const enospcNotices = engine.restore();
    assert.ok(enospcNotices.some((line) => line.includes("could not finish updating the skill helper files")), enospcNotices.join("\n"));
  } finally {
    fs.openSync = originalOpen;
  }
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "hooked", "SKILL.md"), "utf8"), nestedSkillContent("hook").stripped);
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "broken", "SKILL.md")), false);
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "gone", "SKILL.md")), false);
  assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), []);

  // 5. Switch with keepUnchanged (alreadyPublished) detects legacy unfiltered bytes and rebuilds clean.
  engine.on("Work");
  seedLegacy();
  engine.on("Work");
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "hooked", "SKILL.md"), "utf8"), nestedSkillContent("hook").stripped);
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "servered", "skill.md"), "utf8"), nestedSkillContent("server").stripped);
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "broken", "SKILL.md")), false);

  // 6. refreshUndoPlugins detects legacy unfiltered nested SKILL.md in a saved plugin tree and rebuilds clean.
  seedLegacy();
  const undoEffects = refreshUndoPlugins(homes.packdeck, homes.packdeck, false, undefined, homes);
  assert.ok(undoEffects.some((line) => line.includes("Rebuilt Work's plugin")), undoEffects.join("\n"));
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "hooked", "SKILL.md"), "utf8"), nestedSkillContent("hook").stripped);
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "broken", "SKILL.md")), false);
});

test("late-added, unreadable, symlinked nested skill files and switchPreviewed follow the same safety gates", (t) => {
  const { root, homes, engine } = setupHomes(t, "packdeck-nested-edge-");
  const packSrc = path.join(root, "edge-kit");
  writeFile(path.join(packSrc, "skills", "parent", "SKILL.md"), parentSkillContent());
  writeFile(path.join(packSrc, "skills", "parent", "child", "SKILL.md"), nestedSkillContent("plain").source);
  const pack = engine.add(packSrc);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id, "parent");

  // With only a plain nested SKILL.md, switchPreviewed can switch after preview scope is marked.
  engine.markProfilePreviewed("Work", engine.profileScope("Work"));
  assert.equal(engine.switchPreviewed({ name: "Work", enabled: true, exclusive: false }).switched, true);

  const pluginDir = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const libParent = path.join(packFilesRoot(homes.packdeck, pack.id), "skills", "parent");

  // A nested SKILL.md added on disk after add/scan is not added by Restore and is filtered on the next switch.
  writeFile(path.join(libParent, "late", "SKILL.md"), nestedSkillContent("hook").source);
  const restoreLate = engine.restore();
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "late", "SKILL.md")), false);
  assert.ok(restoreLate.some((line) => line.includes("Restore did not add the file skills/parent/late/SKILL.md")), restoreLate.join("\n"));

  // Adding a hook to a nested SKILL.md makes switchPreviewed refuse to skip the preview.
  engine.markProfilePreviewed("Work", engine.profileScope("Work"));
  assert.equal(engine.switchPreviewed({ name: "Work", enabled: true, exclusive: false }).switched, false);

  engine.on("Work");
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "late", "SKILL.md"), "utf8"), nestedSkillContent("hook").stripped);
  assertCleanCopy(pluginDir, "pd-work", [], "late-added nested file");

  // Unreadable nested SKILL.md is left out on switch and removed in cleanRemove on Restore.
  if (!readsEverything) {
    const childFile = path.join(libParent, "child", "SKILL.md");
    const restoreRead = denyRead(childFile);
    try {
      const notices = engine.restore();
      assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "child", "SKILL.md")), false);
      assert.ok(notices.some((line) => line.includes(childFile)), notices.join("\n"));
    } finally {
      restoreRead();
    }
    engine.on("Work");
    assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "child", "SKILL.md")), true);
  }

  // Replacing a published nested SKILL.md with a symlink omits it on Restore and on switch.
  if (canLinkFiles(t, root)) {
    const external = path.join(root, "outside-SKILL.md");
    writeFile(external, nestedSkillContent("hook").source);
    const childFile = path.join(libParent, "child", "SKILL.md");
    fs.rmSync(childFile);
    fs.symlinkSync(external, childFile);
    const notices = engine.restore();
    assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "child", "SKILL.md")), false);
    assert.ok(notices.some((line) => line.includes("child/SKILL.md") && line.includes("link")), notices.join("\n"));
    engine.on("Work");
    assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "child", "SKILL.md")), false);
  }
});
