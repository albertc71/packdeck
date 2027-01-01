// Intent: "While an installed skills folder that a profile holds whole cannot be opened, Packdeck says it could not open
// the folder instead of calling its skills gone, and does not let the profile give up their names until the folder opens."
// VISION.md: "When a file cannot be read or matched to Packdeck's record, Packdeck leaves it alone and says so."
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { denyEntry, denyList, denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

const skillText = (name: string, extra = "") =>
  `---\nname: ${name}\ndescription: Team steps for ${name}\n---\n\nRead the project's instructions first.${extra}\n`;

function writeSkill(folder: string, name: string, extra = ""): string {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "SKILL.md"), skillText(name, extra));
  return folder;
}

function setup(t: TestContext) {
  const root = scratchFolder(t, "packdeck-closed-whole-");
  const homes = defaultHomes(root);
  for (const dir of [homes.packdeck, homes.claude, homes.codex]) fs.mkdirSync(dir, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const claudeSkills = homes.skillRoots.find((item) => item.id === "claude")!.path;
  const codexSkills = homes.skillRoots.find((item) => item.id === "codex")!.path;
  const heldFile = path.join(homes.packdeck, "held-names.json");
  const readHeld = () => (fs.existsSync(heldFile) ? fs.readFileSync(heldFile, "utf8") : null);
  return { root, homes, engine, claudeSkills, codexSkills, readHeld };
}

function packdeckCli(home: string, ...args: string[]) {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../src/cli.ts", import.meta.url)), ...args],
    { env: fileOnlyEnv(home), encoding: "utf8" },
  );
  return { status, stdout, stderr: stderr.trim() };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Exhaustive bounded check over 52 real-engine states: profile on/off × skill present or deleted beforehand ×
// before/after scan × 8 folder closure modes (.claude 000/400, .claude/skills 000/300/400, skill subfolder 000/400
// when present, sibling subfolder 000 when deleted). Portable import and pack update are checked only while Daily is
// off because turning a profile on causes active-profile guards to refuse before skill clash checks run.
test("bounded check: while a whole installed skills folder cannot be opened, its skills are never called gone or freed across every route", {
  skip: readsEverything || (process.platform === "win32" && "Windows lets a path pass through a folder it may not list"),
}, async (t) => {
  type Closure = {
    label: string;
    onlyWhenDeleted?: boolean;
    close: (homes: ReturnType<typeof defaultHomes>, claudeSkills: string) => { expectedPath: string; reopen: () => void };
  };
  const closures: Closure[] = [
    {
      label: ".claude 000",
      close: (homes) => ({ expectedPath: homes.claude, reopen: denyRead(homes.claude) }),
    },
    {
      label: ".claude 400 (denyEntry)",
      close: (homes) => ({ expectedPath: homes.claude, reopen: denyEntry(homes.claude) }),
    },
    {
      label: ".claude/skills 000",
      close: (_homes, claudeSkills) => ({ expectedPath: claudeSkills, reopen: denyRead(claudeSkills) }),
    },
    {
      label: ".claude/skills 300 (denyList)",
      close: (_homes, claudeSkills) => ({ expectedPath: claudeSkills, reopen: denyList(claudeSkills) }),
    },
    {
      label: ".claude/skills 400 (denyEntry)",
      close: (_homes, claudeSkills) => ({ expectedPath: claudeSkills, reopen: denyEntry(claudeSkills) }),
    },
    {
      label: ".claude/skills/code-review 000",
      onlyWhenDeleted: false,
      close: (_homes, claudeSkills) => {
        const sub = path.join(claudeSkills, "code-review");
        return { expectedPath: sub, reopen: denyRead(sub) };
      },
    },
    {
      label: ".claude/skills/code-review 400 (denyEntry)",
      onlyWhenDeleted: false,
      close: (_homes, claudeSkills) => {
        const sub = path.join(claudeSkills, "code-review");
        return { expectedPath: sub, reopen: denyEntry(sub) };
      },
    },
    {
      label: ".claude/skills/other 000",
      onlyWhenDeleted: true,
      close: (_homes, claudeSkills) => {
        const sub = path.join(claudeSkills, "other");
        fs.mkdirSync(sub, { recursive: true });
        return { expectedPath: sub, reopen: denyRead(sub) };
      },
    },
  ];

  let cases = 0;
  for (const on of [false, true]) {
    for (const deletedBeforeClose of [false, true]) {
      for (const scannedAfterClose of [false, true]) {
        for (const closure of closures) {
          if (closure.onlyWhenDeleted !== undefined && closure.onlyWhenDeleted !== deletedBeforeClose) continue;
          const label = `on=${on} deleted=${deletedBeforeClose} scanned=${scannedAfterClose} closure=${closure.label}`;
          const { root, homes, engine, claudeSkills, readHeld } = setup(t);
          writeSkill(path.join(claudeSkills, "code-review"), "code-review");
          writeSkill(path.join(claudeSkills, "sql-tuning"), "sql-tuning");

          const notes = path.join(root, "notes");
          writeSkill(path.join(notes, "skills", "code-review"), "code-review");
          const handbook = path.join(root, "handbook");
          writeSkill(path.join(handbook, "skills", "api-design"), "api-design");
          const extra = path.join(root, "extra");
          writeSkill(path.join(extra, "skills", "triage"), "triage");

          engine.add(notes);
          engine.add(handbook);
          engine.add(extra);
          engine.setPackUpdates(true);
          engine.scan();

          engine.createProfile("Daily");
          engine.addToProfile("Daily", "installed:claude");
          engine.addToProfile("Daily", "handbook");
          if (on) engine.on("Daily");

          engine.createProfile("Incoming");
          engine.addToProfile("Incoming", "notes");
          const bundle = JSON.parse(engine.exportProfiles({ profiles: ["Incoming"] }).json);
          bundle.profiles[0].name = "Daily";
          engine.deleteProfile("Incoming");

          if (deletedBeforeClose) {
            fs.rmSync(path.join(claudeSkills, "code-review"), { recursive: true });
            engine.scan();
            assert.deepEqual(engine.status().goneNames.map((item) => item.name), ["code-review"], label);
          }

          const { expectedPath, reopen } = closure.close(homes, claudeSkills);
          const mustBeUnopenedNotice = (msg: string, route: string) => {
            assert.ok(msg.includes("Daily already holds a skill named code-review"), `${label} (${route}): ${msg}`);
            assert.ok(!msg.includes("is gone from"), `${label} (${route}): must not call skill gone: ${msg}`);
            assert.ok(!msg.includes("remove code-review from Daily"), `${label} (${route}): must not advise removing: ${msg}`);
            assert.ok(msg.includes(`Packdeck could not open ${expectedPath} (EACCES)`), `${label} (${route}): ${msg}`);
            assert.ok(msg.includes("so Daily keeps that name until the folder opens"), `${label} (${route}): ${msg}`);
          };

          try {
            if (scannedAfterClose) engine.scan();

            const st = engine.status();
            assert.deepEqual(st.goneNames, [], `${label}: goneNames`);
            assert.deepEqual(st.unopenedWholeFolders, [{ profile: "Daily", packId: "installed:claude", path: expectedPath, code: "EACCES" }], `${label}: unopenedWholeFolders`);

            const heldBefore = readHeld();
            for (const attemptName of ["code-review", "Code-Review"]) {
              assert.throws(
                () => engine.removeFromProfile("Daily", "installed:claude", attemptName),
                (error: Error) => {
                  assert.equal(error.message, `Packdeck could not open ${expectedPath} (EACCES), so Daily cannot give up the name ${attemptName} until the folder opens`, `${label}: remove ${attemptName}`);
                  return true;
                },
              );
              assert.equal(readHeld(), heldBefore, `${label}: held-names unchanged after remove ${attemptName}`);
            }

            assert.throws(
              () => engine.addToProfile("Daily", "notes"),
              (error: Error) => { mustBeUnopenedNotice(error.message, "addToProfile"); return true; },
            );
            assert.throws(
              () => engine.addManyToProfile("Daily", [{ packId: "notes" }]),
              (error: Error) => { mustBeUnopenedNotice(error.message, "addManyToProfile"); return true; },
            );

            const set = { operations: [{ op: "add-member" as const, profile: "profile:Daily", pack: "pack:notes" }] };
            const checked = engine.plugins.check(set);
            assert.equal(checked.ok, false, `${label}: plugins.check`);
            mustBeUnopenedNotice(checked.refusals[0].text, "plugins.check");
            assert.throws(
              () => engine.plugins.apply(set),
              (error: Error) => { mustBeUnopenedNotice(error.message, "plugins.apply"); return true; },
            );

            if (!on) {
              const preview = engine.previewProfileImport(bundle, { mode: "merge" });
              assert.equal(preview.canApply, false, `${label}: previewProfileImport`);
              mustBeUnopenedNotice(preview.profiles[0].blockDetail!, "previewProfileImport");
              assert.throws(
                () => engine.importProfiles(bundle, { mode: "merge", digest: preview.digest }),
                (error: Error) => { mustBeUnopenedNotice(error.message, "importProfiles"); return true; },
              );
            }

            const handbookCopy = path.join(homes.packdeck, "library", "handbook");
            const addedConflict = path.join(handbook, "skills", "code-review");
            writeSkill(addedConflict, "code-review");
            if (!on) {
              await assert.rejects(
                () => engine.update("handbook"),
                (error: Error) => { mustBeUnopenedNotice(error.message, "update"); return true; },
              );
              assert.equal(fs.existsSync(path.join(handbookCopy, "files", "skills", "code-review")), false, `${label}: update left library alone`);
            }
            fs.renameSync(handbookCopy, path.join(root, "handbook.bak"));
            assert.throws(
              () => engine.add(handbook),
              (error: Error) => { mustBeUnopenedNotice(error.message, "re-add"); return true; },
            );
            assert.equal(fs.existsSync(handbookCopy), false, `${label}: re-add left library alone`);
            fs.rmSync(addedConflict, { recursive: true });
            fs.renameSync(path.join(root, "handbook.bak"), handbookCopy);

            engine.addToProfile("Daily", "extra");
            assert.ok(engine.status().profiles.find((p) => p.name === "Daily")!.members.some((m) => m.packId === "extra"), `${label}: extra added`);
          } finally {
            reopen();
          }

          engine.scan();
          assert.deepEqual(engine.status().unopenedWholeFolders, [], `${label}: reopened unopenedWholeFolders`);
          if (!deletedBeforeClose) {
            assert.deepEqual(engine.status().goneNames, [], `${label}: reopened goneNames`);
            assert.throws(() => engine.removeFromProfile("Daily", "installed:claude", "code-review"), /does not contain that member/, `${label}: reopened still present`);
            assert.throws(() => engine.addToProfile("Daily", "notes"), /Daily already holds a skill named code-review/, `${label}: reopened blocks duplicate`);
          } else {
            assert.deepEqual(engine.status().goneNames.map((item) => item.name), ["code-review"], `${label}: reopened deleted returns to goneNames`);
            engine.removeFromProfile("Daily", "installed:claude", "code-review");
            assert.deepEqual(engine.status().goneNames, [], `${label}: released after reopen`);
            engine.addToProfile("Daily", "notes");
          }
          cases += 1;
        }
      }
    }
  }
  assert.equal(cases, 52);
});

test("custom roots, added Agent roots, symlink boundaries, staged recovery, plain-file replacement, shared names and CLI all uphold the rule", {
  skip: readsEverything || (process.platform === "win32" && "Windows lets a path pass through a folder it may not list"),
}, (t) => {
  // Custom root and added Agent root closures.
  {
    const { root, engine } = setup(t);
    const customParent = path.join(root, "team");
    const customSkills = path.join(customParent, "skills");
    writeSkill(path.join(customSkills, "on-call"), "on-call");
    engine.addCustomSkillRoot(customSkills);

    const agentHome = path.join(root, ".deepseek");
    const agentSkills = path.join(agentHome, "skills");
    writeSkill(path.join(agentSkills, "deploy-checks"), "deploy-checks");
    engine.plugins.apply({
      operations: [{
        op: "add",
        id: "agent:deepseek",
        manifest: { id: "deepseek", name: "DeepSeek Harness", reload: "open a fresh session", skills: [{ path: "~/.deepseek/skills", switch: "quarantine" }] },
      }],
    });
    const agentPackId = "installed:agent-deepseek-0";

    const clash = path.join(root, "clash");
    writeSkill(path.join(clash, "skills", "on-call"), "on-call");
    const clash2 = path.join(root, "clash2");
    writeSkill(path.join(clash2, "skills", "deploy-checks"), "deploy-checks");
    engine.add(clash);
    engine.add(clash2);
    engine.scan();

    engine.createProfile("Daily");
    engine.addToProfile("Daily", "installed:custom-skills");
    engine.addToProfile("Daily", agentPackId);

    for (const [label, target, packId, skillName, packName] of [
      ["custom parent", customParent, "installed:custom-skills", "on-call", "clash"],
      ["custom skills", customSkills, "installed:custom-skills", "on-call", "clash"],
      ["added agent home", agentHome, agentPackId, "deploy-checks", "clash2"],
      ["added agent skills", agentSkills, agentPackId, "deploy-checks", "clash2"],
    ] as const) {
      const reopen = denyRead(target);
      try {
        engine.scan();
        assert.deepEqual(engine.status().goneNames, [], label);
        assert.deepEqual(engine.status().unopenedWholeFolders, [{ profile: "Daily", packId, path: target, code: "EACCES" }], label);
        assert.throws(() => engine.addToProfile("Daily", packName), new RegExp(`Packdeck could not open ${escapeRegExp(target)} \\(EACCES\\)`), label);
        assert.throws(() => engine.removeFromProfile("Daily", packId, skillName), new RegExp(`Packdeck could not open ${escapeRegExp(target)} \\(EACCES\\)`), label);
      } finally {
        reopen();
      }
      engine.scan();
    }
  }

  // Added Agent denied parent combined with lost library inventory after reopening the engine:
  // agentRegistry drops the Agent's root from scannable skillRoots, yet status, clashes, staged recovery and release still protect it.
  {
    const { root, homes, engine, readHeld } = setup(t);
    const agentHome = path.join(root, ".deepseek");
    const agentSkills = path.join(agentHome, "skills");
    writeSkill(path.join(agentSkills, "deploy-checks"), "deploy-checks");
    engine.plugins.apply({
      operations: [{
        op: "add",
        id: "agent:deepseek",
        manifest: { id: "deepseek", name: "DeepSeek Harness", reload: "open a fresh session", skills: [{ path: "~/.deepseek/skills", switch: "quarantine" }] },
      }],
    });
    const agentPackId = "installed:agent-deepseek-0";

    const clash2 = path.join(root, "clash2");
    writeSkill(path.join(clash2, "skills", "deploy-checks"), "deploy-checks");
    const handbook = path.join(root, "handbook");
    writeSkill(path.join(handbook, "skills", "api-design"), "api-design");
    engine.add(clash2);
    engine.add(handbook);
    engine.scan();

    engine.createProfile("Daily");
    engine.addToProfile("Daily", agentPackId);
    engine.addToProfile("Daily", "handbook");

    engine.createProfile("Incoming");
    engine.addToProfile("Incoming", "clash2");
    const bundle = JSON.parse(engine.exportProfiles({ profiles: ["Incoming"] }).json);
    bundle.profiles[0].name = "Daily";
    engine.deleteProfile("Incoming");

    fs.rmSync(path.join(homes.packdeck, "library"), { recursive: true });
    writeSkill(path.join(handbook, "skills", "deploy-checks"), "deploy-checks");
    const reopenAgent = denyRead(agentHome);
    try {
      const reopened = openEngine({ home: homes.packdeck, homes: defaultHomes(root), allowRoots: [root], registerWithCli: false });
      assert.deepEqual(reopened.status().goneNames, []);
      assert.deepEqual(reopened.status().unopenedWholeFolders, [{ profile: "Daily", packId: agentPackId, path: agentHome, code: "EACCES" }]);

      const heldBefore = readHeld();
      assert.throws(
        () => reopened.removeFromProfile("Daily", agentPackId, "deploy-checks"),
        new RegExp(`Packdeck could not open ${escapeRegExp(agentHome)} \\(EACCES\\), so Daily cannot give up the name deploy-checks until the folder opens`),
      );
      assert.equal(readHeld(), heldBefore);

      assert.throws(
        () => reopened.add(handbook),
        new RegExp(`Packdeck could not open ${escapeRegExp(agentHome)} \\(EACCES\\), so Daily keeps that name until the folder opens`),
      );

      const extra = path.join(root, "extra");
      writeSkill(path.join(extra, "skills", "triage"), "triage");
      reopened.add(clash2);
      reopened.add(extra);
      const clashPattern = new RegExp(`Packdeck could not open ${escapeRegExp(agentHome)} \\(EACCES\\), so Daily keeps that name until the folder opens`);
      assert.throws(() => reopened.addToProfile("Daily", "clash2"), clashPattern);
      assert.throws(() => reopened.addManyToProfile("Daily", [{ packId: "clash2" }]), clashPattern);
      const pluginSet = { operations: [{ op: "add-member" as const, profile: "profile:Daily", pack: "pack:clash2" }] };
      const checked = reopened.plugins.check(pluginSet);
      assert.equal(checked.ok, false);
      assert.match(checked.refusals[0].text, clashPattern);
      assert.throws(() => reopened.plugins.apply(pluginSet), clashPattern);
      // Non-colliding additions still enforce the missing-pack guard.
      assert.throws(() => reopened.addToProfile("Daily", "extra"), /unknown pack /);

      const preview = reopened.previewProfileImport(bundle, { mode: "merge" });
      assert.equal(preview.canApply, false);
      assert.match(preview.profiles[0].blockDetail!, new RegExp(`Packdeck could not open ${escapeRegExp(agentHome)} \\(EACCES\\)`));
      assert.throws(
        () => reopened.importProfiles(bundle, { mode: "merge", digest: preview.digest }),
        new RegExp(`Packdeck could not open ${escapeRegExp(agentHome)} \\(EACCES\\)`),
      );

      const staged = reopened.stageFolder(handbook);
      reopened.validateDraft(staged.id, { selection: staged.choices.map((choice) => choice.code) });
      assert.throws(
        () => reopened.confirmDraft(staged.id),
        new RegExp(`Packdeck could not open ${escapeRegExp(agentHome)} \\(EACCES\\), so Daily keeps that name until the folder opens`),
      );
      reopened.cancelDraft(staged.id);
      assert.equal(readHeld(), heldBefore);
    } finally {
      reopenAgent();
    }
    fs.rmSync(path.join(handbook, "skills", "deploy-checks"), { recursive: true });
    const afterOpen = openEngine({ home: homes.packdeck, homes: defaultHomes(root), allowRoots: [root], registerWithCli: false });
    afterOpen.add(handbook);
    afterOpen.scan();
    assert.deepEqual(afterOpen.status().unopenedWholeFolders, []);
    assert.deepEqual(afterOpen.status().goneNames, []);
    assert.throws(() => afterOpen.addToProfile("Daily", "clash2"), /Daily already holds a skill named deploy-checks/);
  }

  // Replacing an added Agent's root or parent with a symlink must never open or list the link target,
  // and unavailable manifests must not walk unheld or paused Agents during unrelated lookups.
  {
    const { root, homes, engine } = setup(t);
    const agentHome = path.join(root, ".deepseek");
    const agentSkills = path.join(agentHome, "skills");
    writeSkill(path.join(agentSkills, "deploy-checks"), "deploy-checks");
    engine.plugins.apply({
      operations: [{
        op: "add",
        id: "agent:deepseek",
        manifest: { id: "deepseek", name: "DeepSeek Harness", reload: "open a fresh session", skills: [{ path: "~/.deepseek/skills", switch: "quarantine" }] },
      }],
    });
    const agentPackId = "installed:agent-deepseek-0";
    engine.scan();
    engine.createProfile("Daily");
    engine.addToProfile("Daily", agentPackId);

    const outside = scratchFolder(t, "packdeck-outside-link-target-");
    const outsideSkills = path.join(outside, "skills");
    const outsideClosed = path.join(outsideSkills, "secret");
    fs.mkdirSync(outsideClosed, { recursive: true });
    const clash = path.join(root, "clash");
    writeSkill(path.join(clash, "skills", "deploy-checks"), "deploy-checks");
    engine.add(clash);

    const probed: string[] = [];
    const origReaddir = fs.readdirSync;
    const origOpendir = fs.opendirSync;
    const recordProbe = (target: fs.PathLike) => {
      const text = String(target);
      if (text.startsWith(agentHome) || text.startsWith(outside)) probed.push(text);
    };
    const reopenOutside = denyRead(outsideClosed);
    try {
      t.mock.method(fs, "readdirSync", ((target: fs.PathLike, ...rest: unknown[]) => {
        recordProbe(target);
        return (origReaddir as (...args: unknown[]) => unknown)(target, ...rest);
      }) as typeof fs.readdirSync);
      t.mock.method(fs, "opendirSync", ((target: fs.PathLike, ...rest: unknown[]) => {
        recordProbe(target);
        return (origOpendir as (...args: unknown[]) => unknown)(target, ...rest);
      }) as typeof fs.opendirSync);

      fs.rmSync(agentSkills, { recursive: true });
      fs.symlinkSync(outsideSkills, agentSkills, "dir");

      assert.deepEqual(engine.status().unopenedWholeFolders, []);
      assert.throws(() => engine.addToProfile("Daily", "clash"), (error: Error) => {
        assert.ok(!error.message.includes(outside), `must not probe link target: ${error.message}`);
        assert.ok(!error.message.includes("Packdeck could not open"), error.message);
        return true;
      });
      assert.deepEqual(probed, []);

      // Replace the Agent's parent folder with a symlink to outside (which contains skills/secret closed).
      fs.rmSync(agentHome, { recursive: true });
      fs.symlinkSync(outside, agentHome, "dir");
      assert.deepEqual(engine.status().unopenedWholeFolders, []);
      assert.throws(() => engine.addToProfile("Daily", "clash"), (error: Error) => {
        assert.ok(!error.message.includes(outside), `must not probe link target: ${error.message}`);
        assert.ok(!error.message.includes("Packdeck could not open"), error.message);
        return true;
      });
      assert.deepEqual(probed, []);

      // Same parent symlink after losing the library and reopening the engine (unresolved-manifest fallback path).
      fs.rmSync(path.join(homes.packdeck, "library"), { recursive: true });
      const reopened = openEngine({ home: homes.packdeck, homes: defaultHomes(root), allowRoots: [root], registerWithCli: false });
      assert.deepEqual(reopened.status().unopenedWholeFolders, []);
      assert.deepEqual(probed, []);
    } finally {
      t.mock.restoreAll();
      reopenOutside();
    }
  }

  // An unheld or switched-off added Agent whose manifest cannot resolve must not have its skill tree walked.
  {
    const { root, homes, engine } = setup(t);
    const orbitHome = path.join(root, ".orbit");
    const orbitSkills = path.join(orbitHome, "skills");
    const orbitHooks = path.join(orbitHome, "hooks");
    writeSkill(path.join(orbitSkills, "orbit-check"), "orbit-check");
    fs.mkdirSync(orbitHooks, { recursive: true });
    engine.plugins.apply({
      operations: [{
        op: "add",
        id: "agent:orbit",
        manifest: {
          id: "orbit",
          name: "Orbit Harness",
          reload: "open a fresh session",
          skills: [{ path: "~/.orbit/skills", switch: "quarantine" }],
          hooks: [{ path: "~/.orbit/hooks", switch: "quarantine" }],
        },
      }],
    });
    const orbitPackId = "installed:agent-orbit-0";
    engine.scan();

    // Break manifest resolution by removing hooks while skills remains open.
    fs.rmSync(orbitHooks, { recursive: true });
    const probed: string[] = [];
    const origReaddir = fs.readdirSync;
    const origOpendir = fs.opendirSync;
    const recordProbe = (target: fs.PathLike) => {
      const text = String(target);
      if (text.startsWith(orbitHome)) probed.push(text);
    };
    try {
      t.mock.method(fs, "readdirSync", ((target: fs.PathLike, ...rest: unknown[]) => {
        recordProbe(target);
        return (origReaddir as (...args: unknown[]) => unknown)(target, ...rest);
      }) as typeof fs.readdirSync);
      t.mock.method(fs, "opendirSync", ((target: fs.PathLike, ...rest: unknown[]) => {
        recordProbe(target);
        return (origOpendir as (...args: unknown[]) => unknown)(target, ...rest);
      }) as typeof fs.opendirSync);

      engine.status();
      engine.plugins.list();
      assert.deepEqual(probed, []);

      // Switch the Agent Off (paused) and verify even a saved profile hold with missing library and missing hooks
      // never probes the paused Agent's skill tree (docs/plugins.md: Off pauses scans for that reader).
      t.mock.restoreAll();
      fs.mkdirSync(orbitHooks, { recursive: true });
      engine.scan();
      engine.plugins.apply({ operations: [{ op: "switch", id: "agent:orbit", enabled: false }] });
      fs.writeFileSync(
        path.join(homes.packdeck, "profiles.json"),
        JSON.stringify([{ name: "Daily", on: false, members: [{ packId: orbitPackId }] }], null, 2) + "\n",
      );
      fs.writeFileSync(
        path.join(homes.packdeck, "held-names.json"),
        JSON.stringify([{ profile: "Daily", packId: orbitPackId, names: ["orbit-check"] }], null, 2) + "\n",
      );
      fs.rmSync(orbitHooks, { recursive: true });
      fs.rmSync(path.join(homes.packdeck, "library"), { recursive: true });

      t.mock.method(fs, "readdirSync", ((target: fs.PathLike, ...rest: unknown[]) => {
        recordProbe(target);
        return (origReaddir as (...args: unknown[]) => unknown)(target, ...rest);
      }) as typeof fs.readdirSync);
      t.mock.method(fs, "opendirSync", ((target: fs.PathLike, ...rest: unknown[]) => {
        recordProbe(target);
        return (origOpendir as (...args: unknown[]) => unknown)(target, ...rest);
      }) as typeof fs.opendirSync);

      const reopened = openEngine({ home: homes.packdeck, homes: defaultHomes(root), allowRoots: [root], registerWithCli: false });
      assert.deepEqual(reopened.status().unopenedWholeFolders, []);
      assert.deepEqual(probed, []);
    } finally {
      t.mock.restoreAll();
    }
  }

  // Symlinked built-in skills folder behind a closed folder, and symlinked skill inside an open skills folder.
  {
    const { root, engine, claudeSkills } = setup(t);
    const backing = path.join(root, "dotfiles");
    const realSkills = path.join(backing, "claude-skills");
    writeSkill(path.join(realSkills, "code-review"), "code-review");
    fs.symlinkSync(realSkills, claudeSkills, "dir");
    const notes = path.join(root, "notes");
    writeSkill(path.join(notes, "skills", "code-review"), "code-review");
    engine.add(notes);
    engine.scan();
    engine.createProfile("Daily");
    engine.addToProfile("Daily", "installed:claude");

    const reopen = denyRead(backing);
    try {
      engine.scan();
      assert.deepEqual(engine.status().goneNames, []);
      assert.deepEqual(engine.status().unopenedWholeFolders, [{ profile: "Daily", packId: "installed:claude", path: claudeSkills, code: "EACCES" }]);
      assert.throws(() => engine.removeFromProfile("Daily", "installed:claude", "code-review"), new RegExp(`Packdeck could not open ${escapeRegExp(claudeSkills)} \\(EACCES\\)`));
      assert.throws(() => engine.addToProfile("Daily", "notes"), new RegExp(`Packdeck could not open ${escapeRegExp(claudeSkills)} \\(EACCES\\)`));
    } finally {
      reopen();
    }
    fs.unlinkSync(claudeSkills);
    writeSkill(path.join(claudeSkills, "sql-tuning"), "sql-tuning");
    const linkedSkill = path.join(claudeSkills, "code-review");
    fs.symlinkSync(path.join(realSkills, "code-review"), linkedSkill, "dir");
    engine.scan();
    const reopen2 = denyRead(backing);
    try {
      engine.scan();
      assert.deepEqual(engine.status().goneNames, []);
      assert.deepEqual(engine.status().unopenedWholeFolders, [{ profile: "Daily", packId: "installed:claude", path: linkedSkill, code: "EACCES" }]);
      assert.throws(() => engine.removeFromProfile("Daily", "installed:claude", "code-review"), new RegExp(`Packdeck could not open ${escapeRegExp(linkedSkill)} \\(EACCES\\)`));
    } finally {
      reopen2();
    }
  }

  // Two whole folders sharing a link-equivalent name: closing one blocks freeing through either folder,
  // while a deleted skill unique to the open folder stays in goneNames and remains releasable.
  {
    const { root, homes, engine, claudeSkills, codexSkills, readHeld } = setup(t);
    writeSkill(path.join(claudeSkills, "code-review"), "code-review");
    writeSkill(path.join(codexSkills, "deploy-checks"), "deploy-checks");
    const notes = path.join(root, "notes");
    writeSkill(path.join(notes, "skills", "ops-release"), "ops-release");
    engine.add(notes);
    engine.scan();
    engine.createProfile("Daily");
    // Add codex before claude so the open folder appears first in profile.members.
    engine.addToProfile("Daily", "installed:codex");
    engine.addToProfile("Daily", "installed:claude");
    // Add colliding skills after holding both folders, since addToProfile refuses adding an already-colliding folder.
    writeSkill(path.join(claudeSkills, "release"), "ops:release");
    writeSkill(path.join(codexSkills, "release"), "ops-release");
    engine.scan();

    fs.rmSync(path.join(codexSkills, "release"), { recursive: true });
    fs.rmSync(path.join(codexSkills, "deploy-checks"), { recursive: true });
    engine.scan();

    const reopen = denyRead(homes.claude);
    try {
      engine.scan();
      assert.deepEqual(engine.status().goneNames, [{ profile: "Daily", packId: "installed:codex", name: "deploy-checks" }]);
      assert.deepEqual(engine.status().unopenedWholeFolders, [{ profile: "Daily", packId: "installed:claude", path: homes.claude, code: "EACCES" }]);
      const heldBefore = readHeld();
      for (const [packId, name] of [["installed:codex", "ops-release"], ["installed:claude", "ops:release"]] as const) {
        assert.throws(
          () => engine.removeFromProfile("Daily", packId, name),
          new RegExp(`Packdeck could not open ${escapeRegExp(homes.claude)} \\(EACCES\\), so Daily cannot give up the name ${name} until the folder opens`),
        );
      }
      assert.equal(readHeld(), heldBefore);
      assert.throws(() => engine.addToProfile("Daily", "notes"), new RegExp(`Packdeck could not open ${escapeRegExp(homes.claude)} \\(EACCES\\)`));
      engine.removeFromProfile("Daily", "installed:codex", "deploy-checks");
      assert.deepEqual(engine.status().goneNames, []);
    } finally {
      reopen();
    }
  }

  // Staged folder recovery (both lost library and lost pack files) with Claude closed names ~/.claude,
  // unrelated closed folders do not block open gone names, and replacing skills/ with a plain file allows release.
  {
    const { root, homes, engine, claudeSkills, codexSkills, readHeld } = setup(t);
    writeSkill(path.join(claudeSkills, "code-review"), "code-review");
    writeSkill(path.join(claudeSkills, "sql-tuning"), "sql-tuning");
    writeSkill(path.join(codexSkills, "deploy-checks"), "deploy-checks");
    const handbook = path.join(root, "handbook");
    writeSkill(path.join(handbook, "skills", "api-design"), "api-design");
    const sqlPack = path.join(root, "sql-pack");
    writeSkill(path.join(sqlPack, "skills", "sql-tuning"), "sql-tuning");
    const reviewPack = path.join(root, "review-pack");
    writeSkill(path.join(reviewPack, "skills", "code-review"), "code-review");

    engine.add(handbook);
    engine.add(sqlPack);
    engine.add(reviewPack);
    engine.scan();
    engine.createProfile("Daily");
    engine.addToProfile("Daily", "installed:claude");
    engine.addToProfile("Daily", "handbook");

    // Alphabetically earlier closed subfolder beside closed/unsearchable code-review and open sql-tuning:
    // both before scan and after scanning with mode-400 code-review plus an open sql-tuning whose SKILL.md alone is
    // unreadable, code-review must name its own folder (not alpha) while sql-tuning keeps a plain present-skill clash.
    engine.createProfile("IncomingReview");
    engine.addToProfile("IncomingReview", "review-pack");
    const reviewBundle = JSON.parse(engine.exportProfiles({ profiles: ["IncomingReview"] }).json);
    reviewBundle.profiles[0].name = "Daily";
    engine.deleteProfile("IncomingReview");

    engine.createProfile("IncomingSql");
    engine.addToProfile("IncomingSql", "sql-pack");
    const sqlBundle = JSON.parse(engine.exportProfiles({ profiles: ["IncomingSql"] }).json);
    sqlBundle.profiles[0].name = "Daily";
    engine.deleteProfile("IncomingSql");

    const alpha = path.join(claudeSkills, "alpha");
    fs.mkdirSync(alpha, { recursive: true });
    const reopenAlpha = denyRead(alpha);
    const reopenReview = denyRead(path.join(claudeSkills, "code-review"));
    try {
      assert.throws(
        () => engine.addToProfile("Daily", "review-pack"),
        new RegExp(`Packdeck could not open ${escapeRegExp(path.join(claudeSkills, "code-review"))} \\(EACCES\\)`),
      );
      assert.throws(() => engine.addToProfile("Daily", "sql-pack"), (error: Error) => {
        assert.match(error.message, /Daily already holds a skill named sql-tuning/);
        assert.ok(!error.message.includes("Packdeck could not open"), error.message);
        return true;
      });
    } finally {
      reopenReview();
    }
    const codeReviewDir = path.join(claudeSkills, "code-review");
    const sqlSkillFile = path.join(claudeSkills, "sql-tuning", "SKILL.md");
    const reopenReview400 = denyEntry(codeReviewDir);
    fs.chmodSync(sqlSkillFile, 0o000);
    try {
      engine.scan();
      const reviewOwnPattern = new RegExp(`Packdeck could not open ${escapeRegExp(codeReviewDir)} \\(EACCES\\)`);
      for (const run of [
        () => engine.addToProfile("Daily", "review-pack"),
        () => engine.addManyToProfile("Daily", [{ packId: "review-pack" }]),
        () => engine.plugins.apply({ operations: [{ op: "add-member", profile: "profile:Daily", pack: "pack:review-pack" }] }),
      ]) {
        assert.throws(run, (error: Error) => {
          assert.match(error.message, reviewOwnPattern);
          assert.ok(!error.message.includes(alpha), `must blame code-review, not alpha: ${error.message}`);
          return true;
        });
      }
      const reviewPreview = engine.previewProfileImport(reviewBundle, { mode: "merge" });
      assert.equal(reviewPreview.canApply, false);
      assert.match(reviewPreview.profiles[0].blockDetail!, reviewOwnPattern);
      assert.ok(!reviewPreview.profiles[0].blockDetail!.includes(alpha), reviewPreview.profiles[0].blockDetail);

      for (const run of [
        () => engine.addToProfile("Daily", "sql-pack"),
        () => engine.addManyToProfile("Daily", [{ packId: "sql-pack" }]),
        () => engine.plugins.apply({ operations: [{ op: "add-member", profile: "profile:Daily", pack: "pack:sql-pack" }] }),
      ]) {
        assert.throws(run, (error: Error) => {
          assert.match(error.message, /Daily already holds a skill named sql-tuning/);
          assert.ok(!error.message.includes("Packdeck could not open"), error.message);
          return true;
        });
      }
      const sqlPreview = engine.previewProfileImport(sqlBundle, { mode: "merge" });
      assert.equal(sqlPreview.canApply, false);
      assert.match(sqlPreview.profiles[0].blockDetail!, /Daily already holds a skill named sql-tuning/);
      assert.ok(!sqlPreview.profiles[0].blockDetail!.includes("Packdeck could not open"), sqlPreview.profiles[0].blockDetail);
    } finally {
      fs.chmodSync(sqlSkillFile, 0o644);
      reopenReview400();
      reopenAlpha();
      fs.rmSync(alpha, { recursive: true });
      engine.scan();
    }

    // Staged recovery path 1: lost handbook/files while pack.json remains (restoreBinding branch).
    writeSkill(path.join(handbook, "skills", "code-review"), "code-review");
    const handbookCopy = path.join(homes.packdeck, "library", "handbook");
    fs.rmSync(path.join(handbookCopy, "files"), { recursive: true });
    const reopenClaude = denyRead(homes.claude);
    try {
      const heldBefore = readHeld();
      const draft1 = engine.stageFolder(handbook);
      engine.validateDraft(draft1.id, { selection: draft1.choices.map((choice) => choice.code) });
      assert.throws(
        () => engine.confirmDraft(draft1.id),
        new RegExp(`Packdeck could not open ${escapeRegExp(homes.claude)} \\(EACCES\\), so Daily keeps that name until the folder opens`),
      );
      engine.cancelDraft(draft1.id);
      assert.equal(fs.existsSync(path.join(handbookCopy, "files")), false);
      assert.equal(readHeld(), heldBefore);

      // Staged recovery path 2: entire library lost (fresh publish branch).
      fs.rmSync(path.join(homes.packdeck, "library"), { recursive: true });
      assert.deepEqual(engine.status().goneNames, []);
      assert.deepEqual(engine.status().unopenedWholeFolders, [{ profile: "Daily", packId: "installed:claude", path: homes.claude, code: "EACCES" }]);
      assert.throws(
        () => engine.removeFromProfile("Daily", "installed:claude", "code-review"),
        new RegExp(`Packdeck could not open ${escapeRegExp(homes.claude)} \\(EACCES\\)`),
      );
      const draft2 = engine.stageFolder(handbook);
      engine.validateDraft(draft2.id, { selection: draft2.choices.map((choice) => choice.code) });
      assert.throws(
        () => engine.confirmDraft(draft2.id),
        new RegExp(`Packdeck could not open ${escapeRegExp(homes.claude)} \\(EACCES\\), so Daily keeps that name until the folder opens`),
      );
      engine.cancelDraft(draft2.id);
      assert.equal(fs.existsSync(handbookCopy), false);
      assert.equal(readHeld(), heldBefore);

      // Stopping holding the whole folder itself still succeeds while ~/.claude is closed.
      engine.removeFromProfile("Daily", "installed:claude");
      assert.deepEqual(engine.status().profiles.find((p) => p.name === "Daily")!.members.map((m) => m.packId), ["handbook"]);
      assert.deepEqual(engine.status().unopenedWholeFolders, []);
    } finally {
      reopenClaude();
    }

    // Reopen, re-hold claude, verify unrelated closed .codex does not block releasing a genuinely gone skill.
    fs.rmSync(path.join(handbook, "skills", "code-review"), { recursive: true });
    engine.add(handbook);
    engine.scan();
    engine.addToProfile("Daily", "installed:claude");
    fs.rmSync(path.join(claudeSkills, "code-review"), { recursive: true });
    engine.scan();
    const reopenCodex = denyRead(homes.codex);
    try {
      assert.deepEqual(engine.status().goneNames, [{ profile: "Daily", packId: "installed:claude", name: "code-review" }]);
      assert.deepEqual(engine.status().unopenedWholeFolders, []);
      engine.removeFromProfile("Daily", "installed:claude", "code-review");
      assert.deepEqual(engine.status().goneNames, []);
    } finally {
      reopenCodex();
    }

    // Replacing ~/.claude/skills with a plain file (ENOTDIR) agrees between status() and removeFromProfile().
    fs.rmSync(claudeSkills, { recursive: true });
    fs.writeFileSync(claudeSkills, "plain file instead of skills folder\n");
    engine.scan();
    assert.deepEqual(engine.status().unopenedWholeFolders, []);
    assert.deepEqual(engine.status().goneNames, [{ profile: "Daily", packId: "installed:claude", name: "sql-tuning" }]);
    engine.removeFromProfile("Daily", "installed:claude", "sql-tuning");
    assert.deepEqual(engine.status().goneNames, []);
  }

  // Real packdeck CLI subprocess check with fileOnlyEnv.
  {
    const { root, homes, engine, claudeSkills, readHeld } = setup(t);
    writeSkill(path.join(claudeSkills, "code-review"), "code-review");
    const notes = path.join(root, "notes");
    writeSkill(path.join(notes, "skills", "code-review"), "code-review");
    engine.add(notes);
    engine.scan();
    engine.createProfile("Daily");
    engine.addToProfile("Daily", "installed:claude");

    const reopen = denyRead(homes.claude);
    try {
      assert.equal(packdeckCli(root, "scan").status, 0);
      const st = packdeckCli(root, "status");
      assert.equal(st.status, 0, st.stderr);
      const parsed = JSON.parse(st.stdout);
      assert.deepEqual(parsed.goneNames, []);
      assert.deepEqual(parsed.unopenedWholeFolders, [{ profile: "Daily", packId: "installed:claude", path: homes.claude, code: "EACCES" }]);

      const heldBefore = readHeld();
      const addRes = packdeckCli(root, "profile", "add", "Daily", "--pack", "notes");
      assert.notEqual(addRes.status, 0);
      assert.ok(addRes.stderr.includes(`Packdeck could not open ${homes.claude} (EACCES)`), addRes.stderr);
      assert.ok(!addRes.stderr.includes("is gone from"), addRes.stderr);

      const remRes = packdeckCli(root, "profile", "remove", "Daily", "--pack", "installed:claude", "--skill", "code-review");
      assert.notEqual(remRes.status, 0);
      assert.ok(remRes.stderr.includes(`Packdeck could not open ${homes.claude} (EACCES)`), remRes.stderr);
      assert.ok(remRes.stderr.includes("cannot give up the name code-review until the folder opens"), remRes.stderr);
      assert.equal(readHeld(), heldBefore);
    } finally {
      reopen();
    }
    assert.equal(packdeckCli(root, "scan").status, 0);
    const stOpen = JSON.parse(packdeckCli(root, "status").stdout);
    assert.deepEqual(stOpen.goneNames, []);
    assert.deepEqual(stOpen.unopenedWholeFolders, []);
  }
});
