// Intent: "When a built-in skills folder such as ~/.claude/skills links into a closed folder while the agent folder
// itself is open, profile edits and switches do not crash with raw EACCES in isFolder and instead handle or name the
// unopened folder cleanly." VISION.md: "When a file cannot be read or matched to Packdeck's record, Packdeck leaves it
// alone and says so."
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { closedSkillFolders, whileShowing } from "../src/closed-folders.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, homesFromEnv } from "../src/paths.ts";
import { loadQuarantine, PackdeckError } from "../src/store.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { closed, passesThrough } from "./agent-folders.ts";
import { denyEntry, denyList, denyRead, readsEverything } from "./deny-read.ts";
import { scopeExecutableSearch, writeExecutableStandIn } from "./executable-stand-in.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const BIN = fileURLToPath(new URL("../src/bin.js", import.meta.url));
const skip = readsEverything || passesThrough;

const BUILTIN_ROOT_IDS = [
  "claude",
  "agents",
  "grok",
  "codex",
  "gemini",
  "cursor",
  "cursor-system",
  "pi",
  "copilot",
  "kimi",
  "kimi-code",
  "config-agents",
  "opencode",
] as const;

const ROOT_AGENT_ID: Record<(typeof BUILTIN_ROOT_IDS)[number], string | null> = {
  claude: "claude",
  agents: null,
  grok: "grok",
  codex: "codex",
  gemini: "antigravity",
  cursor: "cursor",
  "cursor-system": "cursor",
  pi: "pi",
  copilot: "copilot",
  kimi: "kimi",
  "kimi-code": "kimi",
  "config-agents": "kimi",
  opencode: "opencode",
};

function writeSkill(dir: string, name: string, description = `Handles ${name} tasks`): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\nFollow the team checklist for ${name}.\n`,
  );
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function prepareOpenHomes(t: TestContext, prefix: string, options?: { beforeWrite?: (file: string) => void }) {
  const root = scratchFolder(t, prefix);
  const homes = defaultHomes(root);
  for (const dir of [
    homes.packdeck,
    homes.claude,
    homes.codex,
    homes.gemini,
    homes.grok,
    homes.pi!,
    homes.copilot!,
    homes.kimi!,
    homes.kimiCode!,
    homes.opencode!,
    homes.cursor!,
    homes.agents!,
    path.join(root, ".config", "agents"),
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const claudeSettings = path.join(homes.claude, "settings.json");
  const codexConfig = path.join(homes.codex, "config.toml");
  fs.writeFileSync(claudeSettings, "{}\n");
  fs.writeFileSync(codexConfig, "# codex\n");
  const engine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [root],
    registerWithCli: false,
    ...(options?.beforeWrite ? { beforeWrite: options.beforeWrite } : {}),
  });
  return { root, homes, engine, claudeSettings, codexConfig };
}

function runCli(home: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  const env = { ...fileOnlyEnv(home), PACKDECK_GROK_SYSTEM_DIR: "", PACKDECK_REGISTER_CLI: "0", ...extraEnv };
  const res = spawnSync(process.execPath, [BIN, ...args], { cwd: home, env, encoding: "utf8", timeout: 30_000 });
  assert.ifError(res.error);
  return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr.trim() };
}

function assertCleanNotice(lines: readonly string[], folder: string, code: "EACCES" | "ELOOP", label: string): void {
  const expected = `Packdeck could not open ${folder} (${code})`;
  assert.ok(lines.some((line) => line.includes(expected)), `${label}: expected "${expected}" in ${JSON.stringify(lines)}`);
  assert.equal(lines.some((line) => /, stat '/.test(line)), false, `${label}: raw stat error leaked in ${JSON.stringify(lines)}`);
}

// Bounded check across all 13 built-in skills roots: when any built-in skills folder links into a closed dotfiles
// directory while its agent home stays open, profile edits, switches, change sets, Undo, dedupe --fix, settings
// changes, Restore, and showing-mode harnesses()/installed() reads never crash with raw EACCES in isFolder, keep
// updating open agent settings, name the unopened skills folder cleanly, refuse direct switches in that folder by
// name, keep bare installed() strict outside a switch, and recover cleanly once reopened.
test("bounded check: all 13 built-in skills roots linked into a closed folder work across profile edits, switches, change sets, Restore, and reads", { skip }, (t) => {
  let checked = 0;
  for (const rootId of BUILTIN_ROOT_IDS) {
    const label = `root=${rootId}`;
    const { root, homes, engine, claudeSettings, codexConfig } = prepareOpenHomes(t, `packdeck-linked-root-${rootId}-`);
    const targetRoot = homes.skillRoots.find((item) => item.id === rootId)!;
    assert.ok(targetRoot, `${label}: root exists in defaultHomes`);

    const dotfiles = path.join(root, "dotfiles");
    const backed = path.join(dotfiles, `${rootId}-skills`);
    writeSkill(path.join(backed, "linked-skill"), "linked-skill");
    fs.mkdirSync(path.dirname(targetRoot.path), { recursive: true });
    fs.symlinkSync(backed, targetRoot.path, "dir");

    // Keep an open installed skill in a different root so open-skill switches can run beside the closed linked root.
    const openRootId = rootId === "codex" ? "claude" : "codex";
    const openRoot = homes.skillRoots.find((item) => item.id === openRootId)!;
    writeSkill(path.join(openRoot.path, "open-skill"), "open-skill");

    const notes = path.join(root, "notes");
    writeSkill(path.join(notes, "skills", "release-notes"), "release-notes");
    const extra = path.join(root, "extra");
    writeSkill(path.join(extra, "skills", "triage"), "triage");
    engine.add(notes);
    engine.add(extra);
    engine.scan();

    engine.createProfile("Daily");
    engine.addToProfile("Daily", "notes");
    engine.createProfile("Work");
    engine.addToProfile("Work", "extra");
    engine.on("Daily");

    const originalClaude = "{}\n";
    const originalCodex = "# codex\n";

    closed([dotfiles], () => {
      const added = engine.addToProfile("Daily", "extra");
      assertCleanNotice(added.report!.effects, targetRoot.path, "EACCES", `${label} addToProfile`);

      const removed = engine.removeFromProfile("Daily", "extra");
      assertCleanNotice(removed.report!.effects, targetRoot.path, "EACCES", `${label} removeFromProfile`);

      const addedMany = engine.addManyToProfile("Daily", [{ packId: "extra" }]);
      assertCleanNotice(addedMany.report!.effects, targetRoot.path, "EACCES", `${label} addManyToProfile`);
      engine.removeFromProfile("Daily", "extra");

      const switchedOff = engine.off("Daily");
      assertCleanNotice(switchedOff.effects, targetRoot.path, "EACCES", `${label} off`);
      assert.equal(JSON.parse(fs.readFileSync(claudeSettings, "utf8")).enabledPlugins?.["pd-daily@packdeck"], false, `${label}: open claude updated on off`);

      const switchedOn = engine.on("Daily");
      assertCleanNotice(switchedOn.effects, targetRoot.path, "EACCES", `${label} on`);
      assert.equal(JSON.parse(fs.readFileSync(claudeSettings, "utf8")).enabledPlugins?.["pd-daily@packdeck"], true, `${label}: open claude updated on`);

      const used = engine.useProfile("Work");
      assertCleanNotice(used.report.effects, targetRoot.path, "EACCES", `${label} useProfile`);

      const allOff = engine.allProfilesOff();
      assertCleanNotice(allOff.effects, targetRoot.path, "EACCES", `${label} allProfilesOff`);

      const set = { operations: [{ op: "switch" as const, id: "profile:Daily", enabled: true }] };
      const checkRes = engine.plugins.check(set);
      assert.equal(checkRes.ok, true, `${label} plugins.check`);
      assert.ok(checkRes.note?.includes(`Packdeck could not open ${targetRoot.path} (EACCES)`), `${label} plugins.check note: ${checkRes.note}`);
      const applyRes = engine.plugins.apply(set, checkRes.digest);
      assertCleanNotice(applyRes.effects, targetRoot.path, "EACCES", `${label} plugins.apply`);
      const undoRes = engine.plugins.undo();
      assertCleanNotice(undoRes.effects, targetRoot.path, "EACCES", `${label} plugins.undo`);

      const fixRes = engine.dedupe({ fix: true });
      assertCleanNotice(fixRes.applied!.effects, targetRoot.path, "EACCES", `${label} dedupe --fix`);
      assert.equal(fixRes.applied!.effects.some((line) => line.startsWith(`Dedupe warning: ${targetRoot.path}`)), false, `${label} dedupe --fix suppresses duplicate warning in effects`);
      assert.equal(fixRes.warnings.some((warn) => warn.path === targetRoot.path), false, `${label} dedupe --fix leaves out closed root in trailing check`);

      const sssOn = engine.setSingleSkillSwitch(true);
      assertCleanNotice(sssOn.effects, targetRoot.path, "EACCES", `${label} setSingleSkillSwitch(true)`);
      const sssOff = engine.setSingleSkillSwitch(false);
      assertCleanNotice(sssOff.effects, targetRoot.path, "EACCES", `${label} setSingleSkillSwitch(false)`);

      const grokMode = engine.setGrokDedupeMode("disable-compat");
      assertCleanNotice(grokMode.effects, targetRoot.path, "EACCES", `${label} setGrokDedupeMode`);
      engine.setGrokDedupeMode("smart-omission");

      const openToggle = engine.toggleInstalledSkill({ packId: `installed:${openRootId}`, relativePath: "open-skill", enabled: false });
      assertCleanNotice(openToggle.effects, targetRoot.path, "EACCES", `${label} open skill toggle`);
      engine.toggleInstalledSkill({ packId: `installed:${openRootId}`, relativePath: "open-skill", enabled: true });

      assert.throws(
        () => engine.toggleInstalledSkill({ packId: `installed:${rootId}`, relativePath: "linked-skill", enabled: false }),
        (error: unknown) =>
          error instanceof PackdeckError &&
          error.message === `Packdeck could not open ${targetRoot.path} (EACCES), so it cannot switch the skills in it`,
        `${label} closed root toggle refuses by name`,
      );

      const reports = whileShowing(() => engine.harnesses());
      const agentId = ROOT_AGENT_ID[rootId];
      if (agentId) {
        const agentReport = reports.find((item) => item.id === agentId)!;
        assert.equal(agentReport.folderFound, true, `${label}: open agent home stays folderFound`);
        assert.equal(agentReport.roots.find((item) => item.id === rootId)!.exists, false, `${label}: closed linked root exists=false`);
      }

      const seenUnopened: string[] = [];
      const installedKeys = engine.installed(undefined, (dir) => seenUnopened.push(dir)).map((item) => item.key);
      assert.ok(seenUnopened.includes(targetRoot.path), `${label}: installed(unopened) reported ${targetRoot.path}`);
      assert.ok(installedKeys.includes(`installed:${openRootId}:open-skill`), `${label}: open skill listed`);
      assert.equal(installedKeys.some((key) => key.startsWith(`installed:${rootId}:`)), false, `${label}: closed linked root skills omitted`);
      assert.throws(() => engine.installed(), /EACCES/, `${label}: bare installed() stays strict outside a switch`);

      const restoreNotices = engine.restore();
      assertCleanNotice(restoreNotices, targetRoot.path, "EACCES", `${label} restore`);
      assert.equal(fs.readFileSync(claudeSettings, "utf8"), originalClaude, `${label}: open claude restored`);
      assert.equal(fs.readFileSync(codexConfig, "utf8"), originalCodex, `${label}: open codex restored`);
    });

    engine.scan();
    const reopenedReports = engine.harnesses();
    const agentId = ROOT_AGENT_ID[rootId];
    if (agentId) {
      assert.equal(reopenedReports.find((item) => item.id === agentId)!.roots.find((item) => item.id === rootId)!.exists, true, `${label}: reopened exists=true`);
    }
    const reopenedOn = engine.on("Daily");
    assert.equal(reopenedOn.effects.some((line) => line.includes(targetRoot.path)), false, `${label}: reopened no notice`);
    engine.restore();
    assert.equal(fs.readFileSync(claudeSettings, "utf8"), originalClaude);
    checked += 1;
  }
  assert.equal(checked, 13);
});

// Bounded check across closure modes (7 closed modes + 3 open/gone controls) × profile on/off on ~/.claude/skills
// while ~/.claude stays open.
test("bounded check: closure modes and controls on ~/.claude/skills across profile on/off states", { skip }, (t) => {
  type Mode = {
    name: string;
    expectedCode: "EACCES" | "ELOOP" | null;
    setup: (root: string, claudeSkills: string) => { close: () => () => void };
  };
  const modes: Mode[] = [
    {
      name: "linked-parent-000",
      expectedCode: "EACCES",
      setup: (root, claudeSkills) => {
        const dotfiles = path.join(root, "dotfiles");
        const real = path.join(dotfiles, "claude-skills");
        writeSkill(path.join(real, "code-review"), "code-review");
        fs.symlinkSync(real, claudeSkills, "dir");
        return { close: () => denyRead(dotfiles) };
      },
    },
    {
      name: "linked-parent-400",
      expectedCode: "EACCES",
      setup: (root, claudeSkills) => {
        const dotfiles = path.join(root, "dotfiles");
        const real = path.join(dotfiles, "claude-skills");
        writeSkill(path.join(real, "code-review"), "code-review");
        fs.symlinkSync(real, claudeSkills, "dir");
        return { close: () => denyEntry(dotfiles) };
      },
    },
    {
      name: "linked-target-000",
      expectedCode: "EACCES",
      setup: (root, claudeSkills) => {
        const real = path.join(root, "dotfiles", "claude-skills");
        writeSkill(path.join(real, "code-review"), "code-review");
        fs.symlinkSync(real, claudeSkills, "dir");
        return { close: () => denyRead(real) };
      },
    },
    {
      name: "linked-target-400",
      expectedCode: "EACCES",
      setup: (root, claudeSkills) => {
        const real = path.join(root, "dotfiles", "claude-skills");
        writeSkill(path.join(real, "code-review"), "code-review");
        fs.symlinkSync(real, claudeSkills, "dir");
        return { close: () => denyEntry(real) };
      },
    },
    {
      name: "plain-000",
      expectedCode: "EACCES",
      setup: (_root, claudeSkills) => {
        writeSkill(path.join(claudeSkills, "code-review"), "code-review");
        return { close: () => denyRead(claudeSkills) };
      },
    },
    {
      name: "plain-400",
      expectedCode: "EACCES",
      setup: (_root, claudeSkills) => {
        writeSkill(path.join(claudeSkills, "code-review"), "code-review");
        return { close: () => denyEntry(claudeSkills) };
      },
    },
    {
      name: "self-loop",
      expectedCode: "ELOOP",
      setup: (_root, claudeSkills) => {
        fs.symlinkSync("skills", claudeSkills, "dir");
        return { close: () => () => {} };
      },
    },
    {
      name: "dangling-control",
      expectedCode: null,
      setup: (root, claudeSkills) => {
        fs.symlinkSync(path.join(root, "does-not-exist"), claudeSkills, "dir");
        return { close: () => () => {} };
      },
    },
    {
      name: "plain-file-target-control",
      expectedCode: null,
      setup: (root, claudeSkills) => {
        const file = path.join(root, "not-a-dir");
        fs.writeFileSync(file, "plain file\n");
        fs.symlinkSync(file, claudeSkills, "file");
        return { close: () => () => {} };
      },
    },
    {
      name: "plain-300-control",
      expectedCode: null,
      setup: (_root, claudeSkills) => {
        writeSkill(path.join(claudeSkills, "code-review"), "code-review");
        return { close: () => denyList(claudeSkills) };
      },
    },
  ];

  let cases = 0;
  for (const on of [false, true]) {
    for (const mode of modes) {
      const label = `on=${on} mode=${mode.name}`;
      const { root, homes, engine } = prepareOpenHomes(t, `packdeck-mode-${mode.name}-`);
      const claudeSkills = homes.skillRoots.find((item) => item.id === "claude")!.path;
      const { close } = mode.setup(root, claudeSkills);

      const notes = path.join(root, "notes");
      writeSkill(path.join(notes, "skills", "release-notes"), "release-notes");
      const extra = path.join(root, "extra");
      writeSkill(path.join(extra, "skills", "triage"), "triage");
      engine.add(notes);
      engine.add(extra);
      engine.scan();
      engine.createProfile("Daily");
      engine.addToProfile("Daily", "notes");
      if (on) engine.on("Daily");

      const reopen = close();
      try {
        const addRes = engine.addToProfile("Daily", "extra");
        const removeRes = engine.removeFromProfile("Daily", "extra");
        const switchRes = on ? engine.off("Daily") : engine.on("Daily");
        const checkRes = engine.plugins.check({ operations: [{ op: "switch", id: "profile:Daily", enabled: on }] });
        assert.equal(checkRes.ok, true, `${label}: plugins.check`);
        const applyRes = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: on }] }, checkRes.digest);
        const claudeHarness = whileShowing(() => engine.harnesses()).find((item) => item.id === "claude")!;
        assert.equal(claudeHarness.folderFound, true, `${label}: open ~/.claude stays folderFound`);
        const seenUnopened: string[] = [];
        engine.installed(undefined, (dir) => seenUnopened.push(dir));
        const restoreRes = engine.restore();

        if (mode.expectedCode) {
          if (on) assertCleanNotice(addRes.report!.effects, claudeSkills, mode.expectedCode, `${label} add`);
          assertCleanNotice(removeRes.report!.effects, claudeSkills, mode.expectedCode, `${label} remove`);
          assertCleanNotice(switchRes.effects, claudeSkills, mode.expectedCode, `${label} switch`);
          assert.ok(checkRes.note?.includes(`Packdeck could not open ${claudeSkills} (${mode.expectedCode})`), `${label} check note`);
          assertCleanNotice(applyRes.effects, claudeSkills, mode.expectedCode, `${label} apply`);
          assertCleanNotice(restoreRes, claudeSkills, mode.expectedCode, `${label} restore`);
          assert.equal(claudeHarness.roots[0].exists, false, `${label}: root exists=false`);
          // Mode 400 still allows listing the skills folder, so discoverSkills reports EACCES on the child skill folder.
          const expectedUnopened = mode.name === "linked-target-400" || mode.name === "plain-400"
            ? path.join(claudeSkills, "code-review")
            : claudeSkills;
          assert.ok(seenUnopened.includes(expectedUnopened), `${label}: installed(unopened) reported ${expectedUnopened} (got ${JSON.stringify(seenUnopened)})`);
          assert.throws(
            () => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", enabled: false }),
            (error: unknown) =>
              error instanceof PackdeckError &&
              error.message === `Packdeck could not open ${claudeSkills} (${mode.expectedCode}), so it cannot switch the skills in it`,
            `${label}: toggleInstalledSkill refuses by name`,
          );
        } else {
          const allLines = [...(addRes.report?.effects ?? []), ...(removeRes.report?.effects ?? []), ...switchRes.effects, ...applyRes.effects, ...restoreRes];
          assert.equal(
            allLines.some((line) => line.startsWith(`Packdeck could not open ${claudeSkills}`)),
            false,
            `${label}: control must not be treated as closed: ${JSON.stringify(allLines)}`,
          );
        }
        cases += 1;
      } finally {
        reopen();
      }
    }
  }
  assert.equal(cases, 20);
});

test("whole held linked skills root, Kimi-only root, relocated root, closed parent dedup, stale change sets, redirected link boundary, quarantine restore, package runners, mid-switch rollback, capture, dedupe offer, and link notices", { skip }, (t) => {
  {
    const { root, homes, engine } = prepareOpenHomes(t, "packdeck-whole-linked-");
    const claudeSkills = homes.skillRoots.find((item) => item.id === "claude")!.path;
    const codexSkills = homes.skillRoots.find((item) => item.id === "codex")!.path;
    const dotfiles = path.join(root, "dotfiles");
    const realSkills = path.join(dotfiles, "claude-skills");
    writeSkill(path.join(realSkills, "code-review"), "code-review");
    fs.symlinkSync(realSkills, claudeSkills, "dir");
    writeSkill(path.join(codexSkills, "deploy-checks"), "deploy-checks");

    const notes = path.join(root, "notes");
    writeSkill(path.join(notes, "skills", "code-review"), "code-review");
    const extra = path.join(root, "extra");
    writeSkill(path.join(extra, "skills", "triage"), "triage");
    engine.add(notes);
    engine.add(extra);
    engine.scan();

    engine.createProfile("Daily");
    engine.addToProfile("Daily", "installed:claude");
    engine.addToProfile("Daily", "installed:codex");
    engine.on("Daily");

    closed([dotfiles], () => {
      assert.throws(
        () => engine.removeFromProfile("Daily", "installed:claude", "code-review"),
        new RegExp(`Packdeck could not open ${escapeRegExp(claudeSkills)} \\(EACCES\\), so Daily cannot give up the name code-review until the folder opens`),
      );
      assert.throws(
        () => engine.addToProfile("Daily", "notes"),
        new RegExp(`Packdeck could not open ${escapeRegExp(claudeSkills)} \\(EACCES\\)`),
      );
      const addExtra = engine.addToProfile("Daily", "extra");
      assertCleanNotice(addExtra.report!.effects, claudeSkills, "EACCES", "whole linked add extra");
      const removeOpen = engine.removeFromProfile("Daily", "installed:codex");
      assertCleanNotice(removeOpen.report!.effects, claudeSkills, "EACCES", "whole linked remove open codex");
      const removeWhole = engine.removeFromProfile("Daily", "installed:claude");
      assertCleanNotice(removeWhole.report!.effects, claudeSkills, "EACCES", "whole linked remove whole claude");
    });
  }

  {
    const root = scratchFolder(t, "packdeck-kimi-only-");
    const homes = defaultHomes(root);
    fs.mkdirSync(homes.packdeck, { recursive: true });
    fs.mkdirSync(path.join(root, ".config", "agents"), { recursive: true });
    fs.mkdirSync(homes.agents!, { recursive: true });
    writeSkill(path.join(homes.agents!, "skills", "house-style"), "house-style");
    const dotfiles = path.join(root, "dotfiles");
    const real = path.join(dotfiles, "config-agents-skills");
    writeSkill(path.join(real, "onboarding"), "onboarding");
    const configAgentsSkills = homes.skillRoots.find((item) => item.id === "config-agents")!.path;
    fs.symlinkSync(real, configAgentsSkills, "dir");

    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    engine.scan();

    closed([dotfiles], () => {
      const showingKimi = whileShowing(() => engine.harnesses()).find((item) => item.id === "kimi")!;
      assert.equal(showingKimi.folderFound, false);
      assert.equal(showingKimi.folderClosed, true);

      const snapKimi = createPanelRequests(engine)["packdeck.snapshot"]().agents.find((item) => item.id === "kimi")!;
      assert.equal(snapKimi.folderFound, false);
      assert.equal(snapKimi.folderClosed, true);

      assert.throws(
        () => engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "house-style", harness: "kimi", enabled: false }),
        (error: unknown) =>
          error instanceof PackdeckError &&
          error.message === `Packdeck could not open ${configAgentsSkills} (EACCES), so it does not switch skills for Kimi Code CLI`,
      );

      const kimiPlan = engine.restorePlan({ kind: "agent", agent: "kimi" });
      assert.ok(kimiPlan.changes.some((c) => c.group === "kept" && c.file === configAgentsSkills), "Kimi scoped restore plan names ~/.config/agents/skills");
      const kimiRestore = engine.restore(false, { scope: { kind: "agent", agent: "kimi" } });
      assertCleanNotice(kimiRestore, configAgentsSkills, "EACCES", "Kimi scoped restore");
      const codexRestore = engine.restore(false, { scope: { kind: "agent", agent: "codex" } });
      assert.equal(codexRestore.some((line) => line.includes(configAgentsSkills)), false, "unrelated Codex restore omits Kimi's closed skills folder");
    });

    // Replace the link with a plain chmod-000 directory: stat() succeeds on it, so only isOpenFolder() catches it.
    fs.unlinkSync(configAgentsSkills);
    writeSkill(path.join(configAgentsSkills, "onboarding"), "onboarding");
    closed([configAgentsSkills], () => {
      const showingKimi = whileShowing(() => engine.harnesses()).find((item) => item.id === "kimi")!;
      assert.equal(showingKimi.folderFound, false);
      assert.equal(showingKimi.folderClosed, true);
      const snapKimi = createPanelRequests(engine)["packdeck.snapshot"]().agents.find((item) => item.id === "kimi")!;
      assert.equal(snapKimi.folderFound, false);
      assert.equal(snapKimi.folderClosed, true);
    });
  }

  {
    const root = scratchFolder(t, "packdeck-env-relocated-");
    const openParent = path.join(root, "open-roots");
    fs.mkdirSync(openParent, { recursive: true });
    const dotfiles = path.join(root, "dotfiles");
    const real = path.join(dotfiles, "claude-skills");
    writeSkill(path.join(real, "code-review"), "code-review");
    const linked = path.join(openParent, "claude-skills");
    fs.symlinkSync(real, linked, "dir");

    const homes = homesFromEnv({ PACKDECK_CLAUDE_SKILLS: linked }, root);
    fs.mkdirSync(homes.packdeck, { recursive: true });
    fs.mkdirSync(homes.codex, { recursive: true });
    const notes = path.join(root, "notes");
    writeSkill(path.join(notes, "skills", "release-notes"), "release-notes");
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    engine.add(notes);
    engine.createProfile("Daily");
    engine.addToProfile("Daily", "notes");

    closed([dotfiles], () => {
      const claudeReport = whileShowing(() => engine.harnesses()).find((item) => item.id === "claude")!;
      assert.equal(claudeReport.folderFound, false);
      assert.equal(claudeReport.folderClosed, true);
      const onRes = engine.on("Daily");
      assertCleanNotice(onRes.effects, linked, "EACCES", "relocated on");

      const claudePlan = engine.restorePlan({ kind: "agent", agent: "claude" });
      assert.ok(claudePlan.changes.some((c) => c.group === "kept" && c.file === linked), "Claude scoped restore plan names relocated PACKDECK_CLAUDE_SKILLS");
      const claudeRestore = engine.restore(false, { scope: { kind: "agent", agent: "claude" } });
      assertCleanNotice(claudeRestore, linked, "EACCES", "Claude scoped restore");
      const codexRestore = engine.restore(false, { scope: { kind: "agent", agent: "codex" } });
      assert.equal(codexRestore.some((line) => line.includes(linked)), false, "unrelated Codex restore omits relocated PACKDECK_CLAUDE_SKILLS");
    });
  }

  {
    const { root, homes, engine } = prepareOpenHomes(t, "packdeck-parent-dedup-");
    const claudeSkills = homes.skillRoots.find((item) => item.id === "claude")!.path;
    const dotfiles = path.join(root, "dotfiles");
    const real = path.join(dotfiles, "claude-skills");
    writeSkill(path.join(real, "code-review"), "code-review");
    fs.symlinkSync(real, claudeSkills, "dir");
    const notes = path.join(root, "notes");
    writeSkill(path.join(notes, "skills", "release-notes"), "release-notes");
    engine.add(notes);
    engine.createProfile("Daily");
    engine.addToProfile("Daily", "notes");

    closed([homes.claude, dotfiles], () => {
      const effects = engine.on("Daily").effects;
      assertCleanNotice(effects, homes.claude, "EACCES", "closed home names ~/.claude");
      assert.equal(effects.filter((line) => line.includes(homes.claude)).length, 1, `must name ${homes.claude} once: ${JSON.stringify(effects)}`);
      assert.equal(effects.some((line) => line.includes(claudeSkills)), false, `must not also name ${claudeSkills}: ${JSON.stringify(effects)}`);
    });
  }

  {
    const { root, homes, engine } = prepareOpenHomes(t, "packdeck-stale-set-");
    const claudeSkills = homes.skillRoots.find((item) => item.id === "claude")!.path;
    const dotfiles = path.join(root, "dotfiles");
    const real = path.join(dotfiles, "claude-skills");
    writeSkill(path.join(real, "code-review"), "code-review");
    fs.symlinkSync(real, claudeSkills, "dir");
    engine.scan();
    engine.createProfile("Focus");
    engine.addToProfile("Focus", "installed:claude", "code-review");

    const set = { operations: [{ op: "switch" as const, id: "profile:Focus", enabled: true }] };
    const shown = engine.plugins.check(set).digest;

    closed([dotfiles], () => {
      engine.scan();
      assert.throws(
        () => engine.plugins.apply(set, shown),
        (error: unknown) => {
          assert.ok(error instanceof PackdeckError);
          assert.ok(error.message.includes(`Packdeck could not open ${claudeSkills} (EACCES)`), error.message);
          assert.doesNotMatch(error.message, /is no longer in|can no longer be read/, error.message);
          return true;
        },
      );
      const fresh = engine.plugins.check(set);
      assert.equal(fresh.ok, true);
      assert.ok(fresh.note?.includes(`Packdeck could not open ${claudeSkills} (EACCES)`));
      const applied = engine.plugins.apply(set, fresh.digest);
      assertCleanNotice(applied.effects, claudeSkills, "EACCES", "fresh apply after close");
    });
  }

  // Exact-path leavingOut keeps a redirected skills link from hiding an error in another agent's config.
  {
    const { root, homes, engine, codexConfig } = prepareOpenHomes(t, "packdeck-redirect-guard-");
    if (canLinkFiles(t, root)) {
      const notes = path.join(root, "notes");
      writeSkill(path.join(notes, "skills", "release-notes"), "release-notes");
      engine.add(notes);
      engine.createProfile("Daily");
      engine.addToProfile("Daily", "notes");
      engine.on("Daily");

      const claudeSkills = homes.skillRoots.find((item) => item.id === "claude")!.path;
      fs.unlinkSync(codexConfig);
      fs.symlinkSync("config.toml", codexConfig, "file");
      fs.symlinkSync(codexConfig, claudeSkills, "file");

      const restoreNotices = engine.restore();
      assertCleanNotice(restoreNotices, claudeSkills, "ELOOP", "redirected skills root named");
      assert.ok(
        restoreNotices.some((line) => line.includes(codexConfig)),
        `Restore must still report Codex's broken config.toml: ${JSON.stringify(restoreNotices)}`,
      );
    }
  }

  {
    const { root, homes, engine } = prepareOpenHomes(t, "packdeck-quarantine-linked-");
    const cursorSkills = homes.skillRoots.find((item) => item.id === "cursor")!.path;
    writeSkill(path.join(cursorSkills, "refactor"), "refactor");
    engine.scan();
    engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "refactor", enabled: false });
    assert.equal(loadQuarantine(homes.packdeck).length, 1);

    const dotfiles = path.join(root, "dotfiles");
    const real = path.join(dotfiles, "cursor-skills");
    fs.mkdirSync(real, { recursive: true });
    fs.rmSync(cursorSkills, { recursive: true, force: true });
    fs.symlinkSync(real, cursorSkills, "dir");

    closed([dotfiles], () => {
      const restoreNotices = engine.restore();
      assertCleanNotice(restoreNotices, cursorSkills, "EACCES", "quarantine restore names closed cursor skills");
      assert.ok(
        restoreNotices.includes(`Packdeck did not put back refactor, which stays switched off: Packdeck could not open ${cursorSkills} (EACCES)`),
        `expected quarantined skill waiting notice in ${JSON.stringify(restoreNotices)}`,
      );
      assert.equal(loadQuarantine(homes.packdeck).length, 1, "quarantine record kept while closed");
    });

    fs.unlinkSync(cursorSkills);
    fs.mkdirSync(cursorSkills, { recursive: true });
    engine.restore();
    assert.equal(loadQuarantine(homes.packdeck).length, 0);
    assert.equal(fs.existsSync(path.join(cursorSkills, "refactor", "SKILL.md")), true);
  }

  {
    const { root, homes, engine, claudeSettings } = prepareOpenHomes(t, "packdeck-pkg-runners-");
    const bin = path.join(root, "bin");
    for (const name of ["node", "npx"]) writeExecutableStandIn(bin, name);
    const restorePath = scopeExecutableSearch(bin);
    try {
      const claudeSkills = homes.skillRoots.find((item) => item.id === "claude")!.path;
      const dotfiles = path.join(root, "dotfiles");
      const real = path.join(dotfiles, "claude-skills");
      writeSkill(path.join(real, "code-review"), "code-review");
      fs.symlinkSync(real, claudeSkills, "dir");

      const packDir = path.join(root, "runner-pack");
      writeSkill(path.join(packDir, "skills", "runner-skill"), "runner-skill");
      fs.mkdirSync(path.join(packDir, ".claude-plugin"), { recursive: true });
      fs.writeFileSync(path.join(packDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "runner-pack", version: "1.0.0" }) + "\n");
      fs.writeFileSync(
        path.join(packDir, ".mcp.json"),
        JSON.stringify({ mcpServers: { demo: { command: "npx", args: ["-y", "demo-mcp@1.0.0"] } } }) + "\n",
      );
      engine.setPackageRunners(true);
      const added = engine.add(packDir);
      engine.createProfile("Tools");
      engine.addToProfile("Tools", added.id);
      const serverPart = engine.parts().find(
        (part): part is Extract<typeof part, { id: string; hash: string }> => "hash" in part && part.packId === added.id && part.label === "tool server demo",
      );
      assert.ok(serverPart, "tool server demo part discovered");
      engine.allowPart(serverPart.id, serverPart.hash);
      engine.on("Tools");

      closed([dotfiles], () => {
        const turnedOff = engine.setPackageRunners(false);
        assert.equal(turnedOff.packageRunners, "off");
        assertCleanNotice(turnedOff.effects, claudeSkills, "EACCES", "setPackageRunners(false)");
        assert.equal(JSON.parse(fs.readFileSync(claudeSettings, "utf8")).enabledPlugins?.["pd-tools@packdeck"], true);
      });
    } finally {
      restorePath();
    }
  }

  {
    let onWrite = (_file: string) => {};
    const { root, homes, engine, claudeSettings } = prepareOpenHomes(t, "packdeck-mid-switch-", {
      beforeWrite: (file) => onWrite(file),
    });
    const claudeSkills = homes.skillRoots.find((item) => item.id === "claude")!.path;
    const codexSkills = homes.skillRoots.find((item) => item.id === "codex")!.path;
    const dotfiles = path.join(root, "dotfiles");
    const real = path.join(dotfiles, "claude-skills");
    writeSkill(path.join(real, "code-review"), "code-review");
    fs.symlinkSync(real, claudeSkills, "dir");
    // A Codex-only profile skill matching a Codex-disabled installed skill forces apply() rollback's dedupe read to
    // keep the skill only when closedSkillFolders is left out there too.
    writeSkill(path.join(codexSkills, "open-skill"), "open-skill");

    const notes = path.join(root, "notes");
    writeSkill(path.join(notes, "skills", "open-skill"), "open-skill");
    const extra = path.join(root, "extra");
    writeSkill(path.join(extra, "skills", "triage"), "triage");
    engine.add(notes);
    engine.add(extra);
    engine.scan();
    engine.toggleInstalledSkill({ packId: "installed:codex", relativePath: "open-skill", harness: "codex", enabled: false });
    for (const harness of ["claude", "antigravity", "grok"] as const) {
      engine.skillSwitch("open-skill", false, "notes", { harness });
    }
    engine.createProfile("Daily");
    engine.addToProfile("Daily", "notes");
    engine.on("Daily");

    const pdDaily = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
    assert.equal(fs.existsSync(path.join(pdDaily, "codex-skills", "open-skill", "SKILL.md")), true, "open-skill emitted under codex-skills before failed edit");
    const beforeDailyFiles = fs.readdirSync(pdDaily, { recursive: true, encoding: "utf8" }).sort();
    const beforeClaude = fs.readFileSync(claudeSettings, "utf8");
    let reopen: (() => void) | undefined;
    onWrite = (file) => {
      if (!reopen && file.includes(".claude")) reopen = denyRead(dotfiles);
    };
    try {
      assert.throws(
        () => engine.addToProfile("Daily", "extra"),
        (error: unknown) => error instanceof Error && !(error instanceof AggregateError) && error.message.includes(claudeSkills),
      );
      assert.ok(reopen, "dotfiles closed mid-switch");
      assert.equal(fs.readFileSync(claudeSettings, "utf8"), beforeClaude, "Claude settings rolled back");
      assert.deepEqual(
        fs.readdirSync(pdDaily, { recursive: true, encoding: "utf8" }).sort(),
        beforeDailyFiles,
        "pd-daily plugin layout rolled back intact without dropping Codex disabled state",
      );
      assert.equal(engine.status().profiles.find((p) => p.name === "Daily")!.members.length, 1, "Daily members rolled back");
    } finally {
      onWrite = () => {};
      reopen?.();
    }
  }

  {
    const { root, homes, engine } = prepareOpenHomes(t, "packdeck-capture-dedupe-");
    const claudeSkills = homes.skillRoots.find((item) => item.id === "claude")!.path;
    const codexSkills = homes.skillRoots.find((item) => item.id === "codex")!.path;
    const cursorSkills = homes.skillRoots.find((item) => item.id === "cursor")!.path;
    const dotfiles = path.join(root, "dotfiles");
    const real = path.join(dotfiles, "claude-skills");
    writeSkill(path.join(real, "code-review"), "code-review");
    fs.symlinkSync(real, claudeSkills, "dir");
    writeSkill(path.join(cursorSkills, "refactor"), "refactor");

    const packDir = path.join(root, "dup-pack");
    writeSkill(path.join(packDir, "skills", "deploy-checks"), "deploy-checks");
    engine.add(packDir);
    engine.scan();
    engine.createProfile("Daily");
    engine.addToProfile("Daily", "dup-pack");
    engine.on("Daily");
    // Write the competing Codex root copy after Daily is already published so dedupe --fix can omit it from pd-daily.
    writeSkill(path.join(codexSkills, "deploy-checks"), "deploy-checks");
    engine.scan();

    closed([dotfiles], () => {
      const preview = engine.previewCurrentStateProfile();
      assert.ok(preview.members.length > 0);
      const saved = engine.saveCurrentStateProfile("Captured", preview.digest);
      assert.equal(saved.profile.name, "Captured");

      const snap = createPanelRequests(engine)["packdeck.snapshot"]();
      assert.deepEqual(snap.unopenedFolders, [{ path: claudeSkills, code: "EACCES" }]);
      assert.ok(snap.dedupe.activeDuplicates.some((d) => d.harness === "codex" && d.name === "deploy-checks" && d.removable));

      assert.throws(
        () => engine.skillSwitch("nonexistent-skill", false),
        (error: unknown) =>
          error instanceof PackdeckError &&
          error.message.includes(`Packdeck could not open ${claudeSkills} (EACCES)`),
      );

      const moved = engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "refactor", enabled: false });
      assert.ok(
        moved.effects.includes(`Packdeck moved refactor out of its folder and could not check ${claudeSkills} for a link to it; such a link leads nowhere until you switch it back on`),
        `expected quarantine link notice naming ${claudeSkills} in ${JSON.stringify(moved.effects)}`,
      );

      assert.throws(
        () => engine.previewTerminalLaunch({ target: { kind: "skill", packId: "installed:claude", name: "code-review" }, harness: "claude", cwd: root }),
        (error: unknown) =>
          error instanceof PackdeckError &&
          error.message === `no skill found: code-review in installed:claude; Packdeck could not open ${claudeSkills} (EACCES)`,
      );

      const openLaunch = engine.previewTerminalLaunch({ target: { kind: "skill", packId: "installed:codex", name: "deploy-checks" }, harness: "codex", cwd: root });
      assert.equal(openLaunch.target.name, "deploy-checks");

      const profileLaunch = engine.previewTerminalLaunch({ target: { kind: "profile", name: "Daily" }, harness: "claude", cwd: root });
      assert.equal(profileLaunch.profile?.name, "Daily");
      assert.equal(profileLaunch.profile?.blocked, null);
      assertCleanNotice(profileLaunch.profile!.notices, claudeSkills, "EACCES", "profile window preview notices");
    });
  }

  // Manifest-added roots must stay plain folders: closedSkillFolders must reject a replacement symlink without following it.
  {
    const root = scratchFolder(t, "packdeck-manifest-link-");
    const homes = defaultHomes(root);
    const agentHome = path.join(root, ".myagent");
    const linkedSkills = path.join(agentHome, "skills");
    const dotfiles = path.join(root, "dotfiles");
    const real = path.join(dotfiles, "myagent-skills");
    fs.mkdirSync(agentHome, { recursive: true });
    writeSkill(path.join(real, "secret-skill"), "secret-skill");
    fs.symlinkSync(real, linkedSkills, "dir");

    const withManifestRoot = {
      ...homes,
      skillRoots: [
        ...homes.skillRoots,
        { id: "agent-myagent-0", path: linkedSkills, harnesses: ["myagent" as const], configHarnesses: [], manifest: true, manifestHome: agentHome },
      ],
    };
    closed([dotfiles], () => {
      assert.deepEqual(
        closedSkillFolders(withManifestRoot).filter((folder) => folder.path === linkedSkills),
        [],
        "symlinked manifest root must be rejected without following into closed dotfiles",
      );
    });
  }
});

test("real packdeck CLI profile edits, switches, harnesses, installed, dedupe --fix, and restore handle linked closed skills cleanly", { skip }, (t) => {
  const { root, homes, engine, claudeSettings, codexConfig } = prepareOpenHomes(t, "packdeck-cli-linked-");
  const claudeSkills = homes.skillRoots.find((item) => item.id === "claude")!.path;
  const codexSkills = homes.skillRoots.find((item) => item.id === "codex")!.path;
  const dotfiles = path.join(root, "dotfiles");
  const real = path.join(dotfiles, "claude-skills");
  writeSkill(path.join(real, "code-review"), "code-review");
  fs.symlinkSync(real, claudeSkills, "dir");
  writeSkill(path.join(codexSkills, "deploy-checks"), "deploy-checks");

  const notes = path.join(root, "notes");
  writeSkill(path.join(notes, "skills", "release-notes"), "release-notes");
  const extra = path.join(root, "extra");
  writeSkill(path.join(extra, "skills", "triage"), "triage");
  engine.add(notes);
  engine.add(extra);
  engine.scan();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "notes");
  engine.on("Daily");

  closed([dotfiles], () => {
    const addRes = runCli(root, ["profile", "add", "Daily", "--pack", "extra"]);
    assert.equal(addRes.status, 0, addRes.stderr);
    assert.ok(addRes.stderr.includes(`Packdeck could not open ${claudeSkills} (EACCES)`), addRes.stderr);
    assert.doesNotMatch(addRes.stderr, /, stat '/);

    const removeRes = runCli(root, ["profile", "remove", "Daily", "--pack", "extra"]);
    assert.equal(removeRes.status, 0, removeRes.stderr);
    assert.ok(removeRes.stderr.includes(`Packdeck could not open ${claudeSkills} (EACCES)`), removeRes.stderr);
    assert.doesNotMatch(removeRes.stderr, /, stat '/);

    const offRes = runCli(root, ["off", "Daily"]);
    assert.equal(offRes.status, 0, offRes.stderr);
    assert.ok(offRes.stderr.includes(`Packdeck could not open ${claudeSkills} (EACCES)`), offRes.stderr);

    const onRes = runCli(root, ["on", "Daily"]);
    assert.equal(onRes.status, 0, onRes.stderr);
    assert.ok(onRes.stderr.includes(`Packdeck could not open ${claudeSkills} (EACCES)`), onRes.stderr);
    assert.equal(JSON.parse(fs.readFileSync(claudeSettings, "utf8")).enabledPlugins?.["pd-daily@packdeck"], true);

    const skillOffRes = runCli(root, ["skill", "off", "code-review"]);
    assert.equal(skillOffRes.status, 1);
    assert.ok(skillOffRes.stderr.includes(`Packdeck could not open ${claudeSkills} (EACCES)`), skillOffRes.stderr);
    assert.doesNotMatch(skillOffRes.stderr, /, stat '/);

    const harnessesJson = runCli(root, ["harnesses", "--json"]);
    assert.equal(harnessesJson.status, 0, harnessesJson.stderr);
    const parsedHarnesses = JSON.parse(harnessesJson.stdout) as Array<{ id: string; folderFound?: boolean; roots?: Array<{ id: string; exists: boolean }> }>;
    const claude = parsedHarnesses.find((item) => item.id === "claude")!;
    assert.equal(claude.folderFound, true);
    assert.equal(claude.roots?.find((r) => r.id === "claude")?.exists, false);
    assert.ok(harnessesJson.stderr.includes(`Packdeck could not open ${claudeSkills} (EACCES)`), harnessesJson.stderr);

    const installedJson = runCli(root, ["installed", "--json"]);
    assert.equal(installedJson.status, 0, installedJson.stderr);
    const parsedInstalled = JSON.parse(installedJson.stdout) as Array<{ key: string }>;
    assert.ok(parsedInstalled.some((item) => item.key === "installed:codex:deploy-checks"));
    assert.ok(installedJson.stderr.includes(`Packdeck could not open ${claudeSkills} (EACCES)`), installedJson.stderr);

    const dedupeFix = runCli(root, ["dedupe", "--fix"]);
    assert.equal(dedupeFix.status, 0, dedupeFix.stderr);
    assert.ok(dedupeFix.stderr.includes(`Packdeck could not open ${claudeSkills} (EACCES)`), dedupeFix.stderr);

    const launchClosedSkill = runCli(root, ["launch-cmd", "--skill", "code-review", "--harness", "claude", "--cwd", root]);
    assert.equal(launchClosedSkill.status, 1);
    assert.ok(launchClosedSkill.stderr.includes(`no skill found: code-review; Packdeck could not open ${claudeSkills} (EACCES)`), launchClosedSkill.stderr);
    assert.doesNotMatch(launchClosedSkill.stderr, /, stat '/);

    const launchClosedPos = runCli(root, ["launch-cmd", "code-review", "--harness", "claude", "--cwd", root]);
    assert.equal(launchClosedPos.status, 1);
    assert.ok(launchClosedPos.stderr.includes(`no skill or agent found: code-review; Packdeck could not open ${claudeSkills} (EACCES)`), launchClosedPos.stderr);
    assert.doesNotMatch(launchClosedPos.stderr, /, stat '/);

    const launchOpenSkill = runCli(root, ["launch-cmd", "--skill", "deploy-checks", "--harness", "codex", "--cwd", root, "--json"]);
    assert.equal(launchOpenSkill.status, 0, launchOpenSkill.stderr);
    assert.equal(JSON.parse(launchOpenSkill.stdout).target.name, "deploy-checks");

    const launchProfile = runCli(root, ["launch-cmd", "--profile", "Daily", "--harness", "claude", "--cwd", root, "--json"]);
    assert.equal(launchProfile.status, 0, launchProfile.stderr);
    const parsedProfileLaunch = JSON.parse(launchProfile.stdout) as { profile: { name: string; notices: string[] } };
    assert.equal(parsedProfileLaunch.profile.name, "Daily");
    assertCleanNotice(parsedProfileLaunch.profile.notices, claudeSkills, "EACCES", "CLI launch-cmd --profile notices");

    const restoreClaudeDry = runCli(root, ["restore", "--agent", "claude", "--dry-run"]);
    assert.equal(restoreClaudeDry.status, 0, restoreClaudeDry.stderr);
    assert.ok(restoreClaudeDry.stdout.includes(claudeSkills), restoreClaudeDry.stdout);

    const restoreRes = runCli(root, ["restore"]);
    assert.equal(restoreRes.status, 0, restoreRes.stderr);
    assert.ok(restoreRes.stderr.includes(`Packdeck could not open ${claudeSkills} (EACCES)`), restoreRes.stderr);
    assert.equal(fs.readFileSync(claudeSettings, "utf8"), "{}\n");
    assert.equal(fs.readFileSync(codexConfig, "utf8"), "# codex\n");
  });
});
