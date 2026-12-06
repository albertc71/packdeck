import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";

function setup(t: import("node:test").TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-installed-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.packdeck, { recursive: true });
  fs.mkdirSync(homes.claude, { recursive: true });
  fs.mkdirSync(homes.codex, { recursive: true });
  fs.mkdirSync(homes.gemini, { recursive: true });
  fs.mkdirSync(homes.grok, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  return { root, homes, engine };
}

function writeSkill(dir: string, name: string, body = "body") {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} desc\n---\n${body}\n`);
}

test("scanner skips .trash/.staging, tags .system and symlinks, prunes empty roots, and reads external states", (t) => {
  const { root, homes, engine } = setup(t);
  const claudeRoot = homes.skillRoots.find((r) => r.id === "claude")!.path;
  const codexRoot = homes.skillRoots.find((r) => r.id === "codex")!.path;
  const geminiRoot = homes.skillRoots.find((r) => r.id === "gemini")!.path;
  const cursorRoot = homes.skillRoots.find((r) => r.id === "cursor")!.path;
  const cursorSysRoot = homes.skillRoots.find((r) => r.id === "cursor-system")!.path;
  const grokRoot = homes.skillRoots.find((r) => r.id === "grok")!.path;

  writeSkill(path.join(claudeRoot, "alpha"), "alpha");
  writeSkill(path.join(claudeRoot, ".trash", "alpha-old"), "alpha");
  writeSkill(path.join(claudeRoot, "synced", "1", ".staging", "alpha-tmp"), "alpha");
  writeSkill(path.join(codexRoot, ".system", "skill-creator"), "skill-creator");
  writeSkill(path.join(geminiRoot, "ak-advise"), "ak:advise");
  writeSkill(path.join(cursorRoot, "cur-link"), "cur-link");
  writeSkill(path.join(cursorSysRoot, "cur-sys"), "cur-sys");
  writeSkill(path.join(grokRoot, "grok-skill"), "grok-skill");
  writeSkill(path.join(root, "temp-root-target"), "linked-target");
  fs.symlinkSync(path.join(root, "temp-root-target"), path.join(claudeRoot, "linked-skill"), process.platform === "win32" ? "junction" : "dir");

  fs.writeFileSync(path.join(homes.claude, "settings.json"), JSON.stringify({ skillOverrides: { alpha: "off", "linked-target": "name-only" } }, null, 2));
  fs.writeFileSync(path.join(homes.grok, "config.toml"), '[skills]\ndisabled = ["grok-skill"]\n');

  const inv = engine.installed();
  assert.equal(inv.some((s) => s.relativePath.includes(".trash") || s.relativePath.includes(".staging")), false);
  const alpha = inv.find((s) => s.packId === "installed:claude" && s.relativePath === "alpha")!;
  assert.equal(alpha.states[0].status, "off-external");

  const linked = inv.find((s) => s.packId === "installed:claude" && s.relativePath === "linked-skill")!;
  assert.equal(linked.isSymlink, true);
  assert.equal(linked.states[0].status, "custom-external");

  const sys = inv.find((s) => s.packId === "installed:codex" && s.relativePath === ".system/skill-creator")!;
  assert.equal(sys.system, true);

  const curSys = inv.find((s) => s.packId === "installed:cursor-system" && s.relativePath === "cur-sys")!;
  assert.equal(curSys.system, true);

  const grokSkill = inv.find((s) => s.packId === "installed:grok" && s.relativePath === "grok-skill")!;
  assert.equal(grokSkill.states[0].status, "off-external");

  const ak = inv.find((s) => s.packId === "installed:gemini" && s.relativePath === "ak-advise")!;
  assert.equal(ak.name, "ak:advise");
  assert.equal(ak.folderName, "ak-advise");

  // Empty root pruning
  fs.rmSync(path.join(cursorRoot, "cur-link"), { recursive: true, force: true });
  engine.scan();
  assert.equal(engine.list().packs.some((p) => p.id === "installed:cursor"), false);
});

test("per-harness toggling isolates harnesses, writes Antigravity folderName, preserves prior overrides, and cleans switches.json", (t) => {
  const { homes, engine } = setup(t);
  const claudeRoot = homes.skillRoots.find((r) => r.id === "claude")!.path;
  const geminiRoot = homes.skillRoots.find((r) => r.id === "gemini")!.path;
  const codexRoot = homes.skillRoots.find((r) => r.id === "codex")!.path;

  writeSkill(path.join(claudeRoot, "shared-skill"), "shared-skill");
  writeSkill(path.join(geminiRoot, "ak-advise"), "ak:advise");
  writeSkill(path.join(codexRoot, "codex-skill"), "codex-skill");

  fs.writeFileSync(path.join(homes.claude, "settings.json"), JSON.stringify({ skillOverrides: { "shared-skill": "name-only" } }, null, 2));

  // Disable in Claude only
  engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "shared-skill", harness: "claude", enabled: false });
  assert.equal(fs.existsSync(path.join(homes.gemini, "skills.json")), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")).skillOverrides["shared-skill"], "off");

  // Re-enable in Claude -> restores name-only and clears switches.json
  engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "shared-skill", harness: "claude", enabled: true });
  assert.equal(JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")).skillOverrides["shared-skill"], "name-only");
  assert.equal(engine.status().switches.length, 0);

  // Antigravity writes folderName (ak-advise), not frontmatter name (ak:advise)
  engine.toggleInstalledSkill({ packId: "installed:gemini", relativePath: "ak-advise", harness: "antigravity", enabled: false });
  const gemSkills = JSON.parse(fs.readFileSync(path.join(homes.gemini, "skills.json"), "utf8")) as { exclude: string[] };
  assert.deepEqual(gemSkills.exclude, ["ak-advise"]);

  // Codex disables and re-enables cleanly without leaving enabled = true
  engine.toggleInstalledSkill({ packId: "installed:codex", relativePath: "codex-skill", harness: "codex", enabled: false });
  assert.match(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8"), /enabled = false/);
  engine.toggleInstalledSkill({ packId: "installed:codex", relativePath: "codex-skill", harness: "codex", enabled: true });
  assert.doesNotMatch(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8"), /\[\[skills\.config\]\]/);
});

test("safe quarantine refuses .system and active symlink targets, and restores folders and links losslessly", (t) => {
  const { homes, engine } = setup(t);
  const agentsRoot = homes.skillRoots.find((r) => r.id === "agents")!.path;
  const cursorRoot = homes.skillRoots.find((r) => r.id === "cursor")!.path;
  const cursorSysRoot = homes.skillRoots.find((r) => r.id === "cursor-system")!.path;

  writeSkill(path.join(agentsRoot, "shared-target"), "shared-target", "original-bytes");
  writeSkill(path.join(cursorSysRoot, "builtin"), "builtin");
  fs.mkdirSync(cursorRoot, { recursive: true });
  fs.symlinkSync(path.join(agentsRoot, "shared-target"), path.join(cursorRoot, "linked-copy"), process.platform === "win32" ? "junction" : "dir");

  // Refuses .system
  assert.throws(() => engine.toggleInstalledSkill({ packId: "installed:cursor-system", relativePath: "builtin", harness: "cursor", enabled: false }), /read-only|system/i);

  // Refuses to quarantine agents/shared-target because cursor/linked-copy links to it
  assert.throws(() => engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "shared-target", harness: "grok", enabled: false }), /Targeted by linked skill|links to it|read-only/i);

  // Quarantining the link itself (cursor/linked-copy) succeeds and restores exact junction
  engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "linked-copy", harness: "cursor", enabled: false });
  assert.equal(fs.existsSync(path.join(cursorRoot, "linked-copy")), false);
  const invOff = engine.installed().find((s) => s.packId === "installed:cursor" && s.relativePath === "linked-copy")!;
  assert.equal(invOff.quarantined, true);

  engine.restore();
  assert.equal(fs.lstatSync(path.join(cursorRoot, "linked-copy")).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(cursorRoot, "linked-copy", "SKILL.md"), "utf8").includes("original-bytes"), true);
});

test("panel requests auto-scan on snapshot and support custom roots", (t) => {
  const { root, homes, engine } = setup(t);
  const customDir = path.join(root, "my-custom-skills");
  writeSkill(path.join(customDir, "custom-one"), "custom-one");
  const requests = createPanelRequests(engine);
  const snap1 = requests["packdeck.snapshot"]();
  assert.equal(snap1.installed.length, 0);

  requests["packdeck.customRoot.add"]({ path: customDir });
  const snap2 = requests["packdeck.snapshot"]();
  assert.equal(snap2.installed.some((s) => s.name === "custom-one" && s.harnesses.includes("custom")), true);
});

// Formal verification: seeded property tests (fixed seed 20261206, 60 cases)
function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

test("formal verification: lossless file/link preservation, harness isolation/restore, and scan convergence (seed 20261206, 60 cases)", (t) => {
  const rng = makeRng(20261206);
  const CASES = 60;
  for (let c = 0; c < CASES; c += 1) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-fv-"));
    try {
      const homes = defaultHomes(root);
      fs.mkdirSync(homes.packdeck, { recursive: true });
      fs.mkdirSync(homes.claude, { recursive: true });
      fs.mkdirSync(homes.codex, { recursive: true });
      fs.mkdirSync(homes.gemini, { recursive: true });
      fs.mkdirSync(homes.grok, { recursive: true });

      const claudeRoot = homes.skillRoots.find((r) => r.id === "claude")!.path;
      const geminiRoot = homes.skillRoots.find((r) => r.id === "gemini")!.path;
      const cursorRoot = homes.skillRoots.find((r) => r.id === "cursor")!.path;
      const expectedBytes = new Map<string, string>();

      const claudePrior = rng() < 0.5 ? "name-only" : undefined;
      fs.writeFileSync(
        path.join(homes.claude, "settings.json"),
        JSON.stringify({ unrelatedKey: c, ...(claudePrior ? { skillOverrides: { s1: claudePrior } } : {}) }, null, 2),
      );
      fs.writeFileSync(path.join(homes.gemini, "skills.json"), JSON.stringify({ exclude: ["kept-external"] }, null, 2));

      const s1Dir = path.join(claudeRoot, "s1");
      writeSkill(s1Dir, "s1", `payload-${c}-1`);
      expectedBytes.set(path.join(s1Dir, "SKILL.md"), fs.readFileSync(path.join(s1Dir, "SKILL.md"), "utf8"));

      const s2Dir = path.join(geminiRoot, "folder-s2");
      writeSkill(s2Dir, "ns:s2", `payload-${c}-2`);
      expectedBytes.set(path.join(s2Dir, "SKILL.md"), fs.readFileSync(path.join(s2Dir, "SKILL.md"), "utf8"));

      const s3Dir = path.join(cursorRoot, "s3");
      writeSkill(s3Dir, "s3", `payload-${c}-3`);
      expectedBytes.set(path.join(s3Dir, "SKILL.md"), fs.readFileSync(path.join(s3Dir, "SKILL.md"), "utf8"));

      const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });

      // Random sequence of 6 toggle/scan operations
      for (let step = 0; step < 6; step += 1) {
        const pick = Math.floor(rng() * 4);
        const enabled = rng() < 0.5;
        if (pick === 0) {
          engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "s1", harness: "claude", enabled });
          // Harness isolation: Gemini skills.json must not gain s1
          const gem = JSON.parse(fs.readFileSync(path.join(homes.gemini, "skills.json"), "utf8")) as { exclude: string[] };
          assert.equal(gem.exclude.includes("s1"), false);
        } else if (pick === 1) {
          engine.toggleInstalledSkill({ packId: "installed:gemini", relativePath: "folder-s2", harness: "antigravity", enabled });
        } else if (pick === 2) {
          engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "s3", harness: "cursor", enabled });
        } else {
          const inv = engine.installed();
          const keys = inv.map((i) => i.key);
          assert.equal(new Set(keys).size, keys.length, "scan convergence: unique keys");
        }
      }

      engine.restore();

      // Rule 1: Lossless file preservation
      for (const [file, content] of expectedBytes) {
        assert.equal(fs.readFileSync(file, "utf8"), content);
      }
      // Rule 2: Exact restore with unrelated edits preserved
      const claudeAfter = JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8"));
      assert.equal(claudeAfter.unrelatedKey, c);
      assert.equal(claudeAfter.skillOverrides?.s1, claudePrior);
      const gemAfter = JSON.parse(fs.readFileSync(path.join(homes.gemini, "skills.json"), "utf8"));
      assert.deepEqual(gemAfter.exclude, ["kept-external"]);
      // Rule 3: Scan convergence after restore
      const finalInv = engine.installed();
      assert.equal(finalInv.length, 3);
      assert.equal(finalInv.every((i) => !i.quarantined), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});
