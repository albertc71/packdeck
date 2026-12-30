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

// Bounded check of one rule on the real engine: while an installed skills folder that a profile holds whole cannot be
// opened (via its parent, itself under 000/300/400, or a subfolder inside it), across profile on/off, skill still there
// or deleted beforehand, and before or after a scan:
// 1. status() never lists that skill in goneNames and reports the unopened folder in unopenedWholeFolders.
// 2. addToProfile, addManyToProfile, plugins.check/apply, previewProfileImport/importProfiles, add (re-add lost pack)
//    and update (when off) all refuse a colliding pack naming the unopened folder rather than calling the skill gone,
//    while still allowing a non-colliding pack.
// 3. removeFromProfile refuses to give up the kept name (including letter-case variants) naming the unopened folder and
//    leaves held-names.json unchanged.
// 4. Once the folder opens again, a skill that is still there cannot be freed and blocks duplicates, while a skill that
//    was deleted before closing returns to goneNames and can be freed.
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

          // Export a bundle that merges `notes` into `Daily`.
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
            // When not scanned and not deleted beforehand, pack.json still lists code-review as present; otherwise it must name expectedPath.
            if (scannedAfterClose || deletedBeforeClose) {
              assert.ok(msg.includes(`Packdeck could not open ${expectedPath} (EACCES)`), `${label} (${route}): ${msg}`);
              assert.ok(msg.includes("so Daily keeps that name until the folder opens"), `${label} (${route}): ${msg}`);
            }
          };

          try {
            if (scannedAfterClose) engine.scan();

            // 1. status(): never lists code-review in goneNames, reports expectedPath in unopenedWholeFolders.
            // Without a scan while a skill subfolder closed, pack.json still lists code-review as present so status()
            // checks only the root folder itself until a scan drops the unreadable subfolder.
            const st = engine.status();
            assert.deepEqual(st.goneNames, [], `${label}: goneNames`);
            if (scannedAfterClose || deletedBeforeClose || (!closure.label.includes("/code-review") && !closure.label.includes("/other"))) {
              assert.deepEqual(st.unopenedWholeFolders, [{ profile: "Daily", packId: "installed:claude", path: expectedPath, code: "EACCES" }], `${label}: unopenedWholeFolders`);
            }

            // 2. removeFromProfile refuses giving up the name (exact and letter-case variant) and keeps held-names.json intact.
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

            // 3. addToProfile and addManyToProfile refuse with unopened folder message.
            assert.throws(
              () => engine.addToProfile("Daily", "notes"),
              (error: Error) => { mustBeUnopenedNotice(error.message, "addToProfile"); return true; },
            );
            assert.throws(
              () => engine.addManyToProfile("Daily", [{ packId: "notes" }]),
              (error: Error) => { mustBeUnopenedNotice(error.message, "addManyToProfile"); return true; },
            );

            // 4. Change set check and apply refuse adding notes.
            const set = { operations: [{ op: "add-member" as const, profile: "profile:Daily", pack: "pack:notes" }] };
            const checked = engine.plugins.check(set);
            assert.equal(checked.ok, false, `${label}: plugins.check`);
            mustBeUnopenedNotice(checked.refusals[0].text, "plugins.check");
            assert.throws(
              () => engine.plugins.apply(set),
              (error: Error) => { mustBeUnopenedNotice(error.message, "plugins.apply"); return true; },
            );

            // 5. Portable profile import refuses merging notes (when profile is off; when on, active blocks first).
            if (!on) {
              const preview = engine.previewProfileImport(bundle, { mode: "merge" });
              assert.equal(preview.canApply, false, `${label}: previewProfileImport`);
              mustBeUnopenedNotice(preview.profiles[0].blockDetail!, "previewProfileImport");
              assert.throws(
                () => engine.importProfiles(bundle, { mode: "merge", digest: preview.digest }),
                (error: Error) => { mustBeUnopenedNotice(error.message, "importProfiles"); return true; },
              );
            }

            // 6. Re-adding a lost library pack (`handbook`) that now brings `code-review` refuses.
            const handbookCopy = path.join(homes.packdeck, "library", "handbook");
            const addedConflict = path.join(handbook, "skills", "code-review");
            writeSkill(addedConflict, "code-review");
            if (!on) {
              // 6a. Updating `handbook` while Daily is off refuses and keeps library unchanged.
              await assert.rejects(
                () => engine.update("handbook"),
                (error: Error) => { mustBeUnopenedNotice(error.message, "update"); return true; },
              );
              assert.equal(fs.existsSync(path.join(handbookCopy, "files", "skills", "code-review")), false, `${label}: update left library alone`);
            }
            // 6b. Re-adding lost `handbook` refuses and leaves library slot absent.
            fs.renameSync(handbookCopy, path.join(root, "handbook.bak"));
            assert.throws(
              () => engine.add(handbook),
              (error: Error) => { mustBeUnopenedNotice(error.message, "re-add"); return true; },
            );
            assert.equal(fs.existsSync(handbookCopy), false, `${label}: re-add left library alone`);
            fs.rmSync(addedConflict, { recursive: true });
            fs.renameSync(path.join(root, "handbook.bak"), handbookCopy);

            // 7. Non-colliding pack `extra` can still be added.
            engine.addToProfile("Daily", "extra");
            assert.ok(engine.status().profiles.find((p) => p.name === "Daily")!.members.some((m) => m.packId === "extra"), `${label}: extra added`);
          } finally {
            reopen();
          }

          // 8. After reopening, check recovery behavior.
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
  // 2 (on) * 2 (deleted) * 2 (scanned) * 6 (closures valid per deleted state) = 48 cases.
  assert.equal(cases, 48);
});

test("custom roots, added Agent roots, symlinked folders, shared names across two whole folders, unrelated closed folders, whole-folder removal, lost library and CLI all uphold the rule", {
  skip: readsEverything || (process.platform === "win32" && "Windows lets a path pass through a folder it may not list"),
}, (t) => {
  // 1. Custom skill root and added Agent skill root (both closed directly and via parent).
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
        assert.throws(() => engine.addToProfile("Daily", packName), new RegExp(`Packdeck could not open ${target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(EACCES\\)`), label);
        assert.throws(() => engine.removeFromProfile("Daily", packId, skillName), new RegExp(`Packdeck could not open ${target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(EACCES\\)`), label);
      } finally {
        reopen();
      }
      engine.scan();
    }
  }

  // 2. Symlinked skills folder behind a closed folder, and symlinked skill inside an open skills folder behind a closed folder.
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
      assert.throws(() => engine.removeFromProfile("Daily", "installed:claude", "code-review"), new RegExp(`Packdeck could not open ${claudeSkills.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(EACCES\\)`));
      assert.throws(() => engine.addToProfile("Daily", "notes"), new RegExp(`Packdeck could not open ${claudeSkills.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(EACCES\\)`));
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
      assert.throws(() => engine.removeFromProfile("Daily", "installed:claude", "code-review"), new RegExp(`Packdeck could not open ${linkedSkill.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(EACCES\\)`));
    } finally {
      reopen2();
    }
  }

  // 3. Two whole folders sharing a link-equivalent name: closing one blocks freeing through EITHER folder,
  //    while a deleted skill unique to the open folder stays in goneNames and remains releasable.
  {
    const { root, homes, engine, claudeSkills, codexSkills, readHeld } = setup(t);
    writeSkill(path.join(claudeSkills, "code-review"), "code-review");
    writeSkill(path.join(codexSkills, "deploy-checks"), "deploy-checks");
    const notes = path.join(root, "notes");
    writeSkill(path.join(notes, "skills", "ops-release"), "ops-release");
    engine.add(notes);
    engine.scan();
    engine.createProfile("Daily");
    // Add codex BEFORE claude so open folder appears first in profile.members.
    engine.addToProfile("Daily", "installed:codex");
    engine.addToProfile("Daily", "installed:claude");
    // Put link-equivalent skills into both held folders afterwards, as in real use.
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
          new RegExp(`Packdeck could not open ${homes.claude.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(EACCES\\), so Daily cannot give up the name ${name} until the folder opens`),
        );
      }
      assert.equal(readHeld(), heldBefore);
      assert.throws(() => engine.addToProfile("Daily", "notes"), new RegExp(`Packdeck could not open ${homes.claude.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(EACCES\\)`));
      // Unrelated deleted skill in open codex folder IS still releasable.
      engine.removeFromProfile("Daily", "installed:codex", "deploy-checks");
      assert.deepEqual(engine.status().goneNames, []);
    } finally {
      reopen();
    }
  }

  // 4. Unrelated closed folder (.codex) does NOT block releasing a truly gone skill in open .claude;
  //    removing the WHOLE closed folder itself still succeeds; lost library still detects closed folder via skillRoots.
  {
    const { root, homes, engine, claudeSkills, codexSkills } = setup(t);
    writeSkill(path.join(claudeSkills, "code-review"), "code-review");
    writeSkill(path.join(codexSkills, "deploy-checks"), "deploy-checks");
    const notes = path.join(root, "notes");
    writeSkill(path.join(notes, "skills", "code-review"), "code-review");
    engine.add(notes);
    engine.scan();
    engine.createProfile("Daily");
    engine.addToProfile("Daily", "installed:claude");

    // Lost library + closed .claude still blocks and names .claude.
    fs.rmSync(path.join(homes.packdeck, "library"), { recursive: true });
    const reopenClaude = denyRead(homes.claude);
    try {
      assert.deepEqual(engine.status().goneNames, []);
      assert.deepEqual(engine.status().unopenedWholeFolders, [{ profile: "Daily", packId: "installed:claude", path: homes.claude, code: "EACCES" }]);
      assert.throws(
        () => engine.removeFromProfile("Daily", "installed:claude", "code-review"),
        new RegExp(`Packdeck could not open ${homes.claude.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(EACCES\\)`),
      );
      // Stopping holding the WHOLE folder itself still succeeds while .claude is closed.
      engine.removeFromProfile("Daily", "installed:claude");
      assert.deepEqual(engine.status().profiles.find((p) => p.name === "Daily")!.members, []);
      assert.deepEqual(engine.status().unopenedWholeFolders, []);
    } finally {
      reopenClaude();
    }

    // Re-add, delete code-review genuinely, close unrelated .codex -> release succeeds.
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
  }

  // 5. Real packdeck CLI subprocess check with fileOnlyEnv.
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
