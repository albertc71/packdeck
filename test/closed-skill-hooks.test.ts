// Intent: a reported PostToolUse pair became unique and not loaded when a profile plugin's skills folder closed.
// VISION.md: name the failed read instead of guessing. A confirmed duplicate must not disappear with its neighbour.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadApprovals, saveApprovals } from "../src/approvals.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { agentFolders, closed, passesThrough } from "./agent-folders.ts";
import { denyEntry, denyList, denyRead, readsEverything } from "./deny-read.ts";
import { skillHookProfile } from "./skill-hook-profile.ts";

const skip = readsEverything || passesThrough;

test("bounded check: a closed skill folder leaves only the hidden Claude Code hook pairs unchecked", { skip }, (t) => {
  const { home, homes, engine } = agentFolders(t);
  const plugin = skillHookProfile(t, engine, home, homes.claude, homes.packdeck, homes.codex);
  const settings = path.join(homes.claude, "settings.json");
  const config = JSON.parse(fs.readFileSync(settings, "utf8"));
  config.hooks.PostToolUse.push({ matcher: "Bash", hooks: [{ type: "command", command: "echo build complete" }] });
  fs.writeFileSync(settings, JSON.stringify(config));
  const routes = ["skills/ship", "skills/audit", "claude-skills/review"];
  const folders = ["skills", "claude-skills", ...routes, "grok-skills", "grok-skills/review"];
  const read = (folder?: string, canEnter = false) => {
    const warnings: string[] = [];
    const rows = engine.hooks({ event: "PostToolUse" }, undefined, undefined, (name) => warnings.push(name));
    const affected = routes.filter((route) => route === folder || route.split("/")[0] === folder);
    assert.deepEqual(warnings, affected.length ? [path.join(plugin, folder!)] : [], folder);
    assert.equal(rows.find(({ command }) => command === "echo build complete")?.duplicateStatus.status, "unique", folder);
    for (const route of routes) {
      const pair = rows.filter(({ command }) => command?.endsWith(` ${path.basename(route)} complete`));
      const status = !canEnter && affected.includes(route) ? "check-incomplete" : "active-duplicate";
      assert.deepEqual(pair.map((item) => item.sourceKind).sort(), ["installed", "library"], route);
      for (const row of pair) {
        assert.deepEqual([row.duplicateStatus.status, row.duplicateStatus.harnesses], [status, ["claude"]], `${row.sourceKind} ${route}, ${folder ?? "all open"}`);
      }
    }
  };
  read();
  for (const folder of folders) {
    const dir = path.join(plugin, folder);
    assert.ok(fs.statSync(dir).isDirectory());
    // With only listing denied, Packdeck can still read each recorded skill by name.
    for (const deny of [denyRead, denyEntry, denyList]) closed([dir], () => read(folder, deny === denyList), deny);
  }
  read();
  closed([path.join(plugin, "skills/ship/SKILL.md")], () => {
    const warnings: string[] = [];
    engine.hooks(undefined, undefined, undefined, (name) => warnings.push(name));
    assert.deepEqual(warnings, [], "a file denial is not a folder denial");
  });
});

// A withdrawn approval can leave a hook in the generated copy. The open route still settles what runs there.
test("a closed sibling route does not make a readable skill or unrelated settings uncertain", { skip }, (t) => {
  const { home, homes, engine } = agentFolders(t);
  const plugin = skillHookProfile(t, engine, home, homes.claude, homes.packdeck, homes.codex);
  const approvals = loadApprovals(homes.packdeck);
  const settings = path.join(homes.claude, "settings.json");
  const config = JSON.parse(fs.readFileSync(settings, "utf8"));
  config.hooks.PostToolUse = [{ matcher: "Bash", hooks: [{ type: "command", command: "echo build complete" }] }];
  fs.writeFileSync(settings, JSON.stringify(config));
  for (const [open, shut, name] of [["skills", "claude-skills", "ship"], ["claude-skills", "skills", "review"]]) {
    assert.ok(fs.readFileSync(path.join(plugin, open, name, "SKILL.md"), "utf8").includes(`echo ${name} complete`));
    const part = approvals.find(({ config }) => config === `skills/${name}/SKILL.md`)!;
    saveApprovals(homes.packdeck, approvals.filter(({ id }) => id !== part.id));
    closed([path.join(plugin, shut)], () => {
      const rows = engine.hooks({ harness: "claude" });
      const skill = rows.find(({ id }) => id === part.id)!;
      assert.equal(skill.approvalStatus, "still-active", name);
      assert.equal(skill.duplicateStatus.status, "unique", name);
      assert.equal(rows.find(({ command }) => command === "echo build complete")?.duplicateStatus.status, "unique", name);
    });
  }
});

// After a library edit the generated copy can still run the old command. Only that copy can settle the match.
test("the settings row does not turn unique when a closed skill holds the previous command", { skip }, (t) => {
  const { home, homes, engine } = agentFolders(t);
  const plugin = skillHookProfile(t, engine, home, homes.claude, homes.packdeck);
  const [ship] = engine.hooks({ sourceKind: "library" });
  fs.writeFileSync(ship.sourceFile, fs.readFileSync(ship.sourceFile, "utf8").replace("ship complete", "shipping"));
  const status = () => engine.hooks({ sourceKind: "installed", harness: "claude" }).find(({ command }) => command === "echo ship complete")?.duplicateStatus.status;
  assert.equal(status(), "active-duplicate");
  closed([path.join(plugin, "skills/ship")], () => assert.equal(status(), "check-incomplete"));
  assert.equal(status(), "active-duplicate");
});

// Without the profiles any approved pack hook may run, and opening a closed skill would not settle that. A withdrawn hook
// counts only where a copy still holds it, so there the closed skill is what leaves it open.
test("with a damaged profiles.json a closed skill marks only a withdrawn hook unchecked", { skip }, (t) => {
  const { home, homes, engine } = agentFolders(t);
  const plugin = skillHookProfile(t, engine, home, homes.claude, homes.packdeck, homes.codex);
  saveApprovals(homes.packdeck, loadApprovals(homes.packdeck).filter(({ config }) => config !== "skills/ship/SKILL.md"));
  fs.writeFileSync(path.join(homes.packdeck, "profiles.json"), "{}");
  const read = (shut: string | undefined, ship: string) => {
    const warnings: string[] = [];
    const rows = engine.hooks({ event: "PostToolUse" }, undefined, undefined, (folder) => warnings.push(folder));
    assert.deepEqual(warnings, shut ? [shut] : []);
    for (const [name, status] of [["ship", ship], ["review", "possible-duplicate"], ["audit", "possible-duplicate"]]) {
      const pair = rows.filter(({ command }) => command?.endsWith(` ${name} complete`)).map(({ duplicateStatus }) => duplicateStatus.status);
      assert.deepEqual(pair, [status, status], `${name}, ${shut ?? "all open"}`);
    }
  };
  read(undefined, "possible-duplicate");
  for (const [folder, ship] of [["skills/audit", "possible-duplicate"], ["skills/ship", "check-incomplete"], ["skills", "check-incomplete"]]) {
    const shut = path.join(plugin, folder);
    closed([shut], () => read(shut, ship));
  }
});

// Two gaps can meet: nobody can tell which hooks were approved, and a skill in Claude Code's copy is closed. The written
// plugin still says what runs, so the closed folder alone decides which pairs are unchecked, as it does with the file readable.
test("with a damaged approvals.json only the hooks of a closed skill are marked unchecked", { skip }, (t) => {
  const { home, homes, engine } = agentFolders(t);
  const plugin = skillHookProfile(t, engine, home, homes.claude, homes.packdeck, homes.codex);
  fs.writeFileSync(path.join(homes.packdeck, "approvals.json"), "{}");
  const read = (shut: string | undefined, hidden: string[]) => {
    const warnings: string[] = [];
    const rows = engine.hooks({ event: "PostToolUse" }, undefined, undefined, (folder) => warnings.push(folder));
    assert.deepEqual(warnings, hidden.length ? [shut] : [], shut);
    for (const name of ["ship", "review", "audit"]) {
      const pair = rows.filter(({ command }) => command?.endsWith(` ${name} complete`));
      const status = hidden.includes(name) ? "check-incomplete" : "active-duplicate";
      assert.deepEqual(pair.map((row) => [row.sourceKind, row.duplicateStatus.status, row.duplicateStatus.harnesses]).sort(),
        [["installed", status, ["claude"]], ["library", status, ["claude"]]], `${name}, ${shut ?? "all open"}`);
      assert.equal(pair.find((row) => row.sourceKind === "library")!.approvalStatus, "unread", name);
    }
  };
  read(undefined, []);
  for (const [folder, hidden] of [["skills/ship", ["ship"]], ["skills/audit", ["audit"]], ["skills", ["ship", "audit"]], ["claude-skills/review", ["review"]], ["grok-skills", []]] as const) {
    const shut = path.join(plugin, folder);
    closed([shut], () => read(shut, [...hidden]));
  }
});

test("packdeck hooks warns once beside plain and filtered JSON results without hiding either start", { skip }, (t) => {
  const { home, homes, engine } = agentFolders(t);
  const folder = path.join(skillHookProfile(t, engine, home, homes.claude, homes.packdeck), "skills");
  const hooks = (...args: string[]) => spawnSync(process.execPath, [path.join(import.meta.dirname, "../src/bin.js"), "hooks", ...args, "--harness", "claude"], {
    env: fileOnlyEnv(home), cwd: home, encoding: "utf8",
  });
  closed([folder], () => {
    const plain = hooks("--event", "PostToolUse");
    const json = hooks("list", "--source", "installed", "--event", "PostToolUse", "--json");
    for (const { status, stderr } of [plain, json]) {
      assert.equal(status, 0, stderr);
      assert.equal(stderr.split(folder).length, 2, stderr);
      assert.match(stderr, /EACCES.*could not check.*hooks.*Claude Code.*skills/);
    }
    assert.equal(plain.stdout.match(/check-incomplete$/gm)?.length, 2, plain.stdout);
    assert.deepEqual(JSON.parse(json.stdout).map((row: { duplicateStatus: { status: string } }) => row.duplicateStatus.status), ["check-incomplete"]);
  });
});
