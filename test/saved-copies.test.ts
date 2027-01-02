// Intent (PACK-749, approved plan "Show which skills the app gets through Claude Code's saved copy of a profile"): the
// Grok Build desktop app is shown a profile's skill while Claude Code's saved copy holds it, a switch that copy does not
// follow names the commands that renew it, and the notice's button moves only what every other agent already has off.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { clashEffect, desktopLeftovers, desktopServer } from "../desktop/src/panel/home-model.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { scopeExecutableSearch, writeExecutableStandIn } from "./executable-stand-in.ts";

const matt = fileURLToPath(new URL("fixtures/matt/", import.meta.url));
const toolkit = fileURLToPath(new URL("fixtures/toolkit/", import.meta.url));
const RENEW = ["claude plugin uninstall pd-daily@packdeck --scope user --keep-data", "claude plugin install pd-daily@packdeck --scope user"];

function library(t: test.TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-saved-copy-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  for (const folder of [".claude", ".codex", ".cursor"]) fs.mkdirSync(path.join(root, folder), { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const generated = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  return {
    root, homes, engine,
    snapshot: () => createPanelRequests(engine)["packdeck.snapshot"](),
    // What `claude plugin install` leaves behind for each profile (Claude Code 2.1.358): a copy of the plugin folder and
    // its record.
    install() {
      const records = fs.readdirSync(generated).map((slug) => {
        const cache = path.join(root, ".claude", "plugins", "cache", "packdeck", slug, "0.0.0");
        fs.rmSync(cache, { recursive: true, force: true });
        fs.cpSync(path.join(generated, slug), cache, { recursive: true });
        return [`${slug}@packdeck`, [{ scope: "user", installPath: cache, version: "0.0.0", installedAt: "2026-12-28T14:58:37.046Z", lastUpdated: "2026-12-28T14:58:37.046Z" }]];
      });
      fs.writeFileSync(path.join(root, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: Object.fromEntries(records) }));
    },
  };
}

test("a profile's skill stays on for the desktop app until Claude Code's saved copy is renewed", (t) => {
  const { engine, snapshot, install } = library(t);
  const pack = engine.add(matt);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id, "tdd");
  engine.addToProfile("Daily", pack.id, "grill-with-docs");
  engine.on("Daily");
  assert.deepEqual(snapshot().savedCopies, [], "nothing is saved before Claude Code installs the plugin");
  install();
  const installed = snapshot();
  assert.deepEqual(installed.savedCopies, [{ profile: "Daily", skills: ["grill-with-docs", "tdd"], behind: [], refresh: [] }]);
  assert.deepEqual(installed.skillsLoaded.cursor, ["grill-with-docs", "tdd"]);

  const off = engine.skillSwitch("tdd", false, pack.id);
  const line = off.effects.find((effect) => effect.startsWith("Grok Build desktop still loads tdd"));
  assert.ok(line, off.effects.join("\n"));
  for (const command of RENEW) assert.ok(line.includes(`\`${command}\``), line);
  const stale = snapshot();
  assert.deepEqual(stale.savedCopies[0].behind, ["tdd"]);
  assert.deepEqual(stale.savedCopies[0].refresh, RENEW);
  assert.ok(stale.skillsLoaded.cursor?.includes("tdd"), "the app still loads the saved copy");
  assert.ok(!stale.skillsLoaded.claude?.includes("tdd"), "Claude Code reads Packdeck's folder, so it has the skill off");

  install();
  const renewed = snapshot();
  assert.deepEqual(renewed.savedCopies[0].skills, ["grill-with-docs"]);
  assert.deepEqual(renewed.savedCopies[0].behind, []);
  assert.deepEqual(renewed.skillsLoaded.cursor, ["grill-with-docs"]);

  engine.off("Daily");
  assert.deepEqual(snapshot().savedCopies, [], "a plugin Claude Code has turned off loads nowhere");
});

// The same intents for a skill that is gone from its folder while a profile holds it: taking it out goes through, and the
// commands name it, not its folder.
test("a skill that is gone can be taken out of a profile the saved copy still holds it for", (t) => {
  const { root, engine, install } = library(t);
  const folder = path.join(root, ".codex", "skills", "notes");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "SKILL.md"), "---\nname: team:notes\ndescription: Team notes.\n---\nNotes.\n");
  engine.scan();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "installed:codex", "team:notes");
  engine.on("Daily");
  install();
  fs.rmSync(folder, { recursive: true });
  engine.scan();

  const { profile, report } = engine.removeFromProfile("Daily", "installed:codex", "team:notes");
  assert.deepEqual(profile.members, []);
  assert.ok(report!.effects.some((effect) => effect.startsWith("Grok Build desktop still loads team:notes from Claude Code's saved copy of Daily.")), report!.effects.join("\n"));
});

test("without the desktop app's folder, no saved copy is read", (t) => {
  const { root, engine, snapshot, install } = library(t);
  const pack = engine.add(matt);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id, "tdd");
  engine.on("Daily");
  install();
  fs.rmSync(path.join(root, ".cursor"), { recursive: true, force: true });
  assert.deepEqual(snapshot().savedCopies, []);
});

test("profiles that cannot be read leave the saved copy's skills shown, and nothing is guessed to be off", (t) => {
  const { root, homes, engine, snapshot, install } = library(t);
  const notes = path.join(root, ".claude", "skills", "meeting-notes");
  fs.mkdirSync(notes, { recursive: true });
  fs.writeFileSync(path.join(notes, "SKILL.md"), "---\nname: meeting-notes\ndescription: Meeting notes.\n---\nNotes.\n");
  const pack = engine.add(matt);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id, "tdd");
  engine.on("Daily");
  engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "meeting-notes", harness: "claude", enabled: false });
  install();
  fs.writeFileSync(path.join(homes.packdeck, "profiles.json"), "{");
  const shown = snapshot();
  assert.ok(shown.profilesError);
  assert.deepEqual(shown.savedCopies.map((copy) => copy.skills), [["tdd"]], "Claude Code's files still say what the app loads");

  // What the profiles give each agent is unknown, so the notice offers to move nothing.
  assert.deepEqual(desktopLeftovers(shown.installed, shown.skillsLoaded, shown.agents), []);
});

test("the notice's press moves aside only the folders of skills every other agent has off", (t) => {
  const { root, engine, snapshot } = library(t);
  const skill = (name: string) => {
    const folder = path.join(root, ".claude", "skills", name);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} notes.\n---\nNotes.\n`);
    return folder;
  };
  const off = skill("meeting-notes"), on = skill("release-notes");
  engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "meeting-notes", harness: "claude", enabled: false });
  const before = snapshot();
  const left = desktopLeftovers(before.installed, before.skillsLoaded, before.agents);
  assert.deepEqual(left.map((item) => item.name), ["meeting-notes"]);
  assert.ok(fs.existsSync(path.join(off, "SKILL.md")), "nothing moves before the press");

  engine.toggleInstalledMany({ items: left.map((item) => ({ packId: item.packId, relativePath: item.relativePath, harness: "cursor" })), enabled: false });
  const after = snapshot();
  assert.equal(fs.existsSync(off), false);
  assert.ok(fs.existsSync(path.join(on, "SKILL.md")));
  assert.deepEqual(desktopLeftovers(after.installed, after.skillsLoaded, after.agents), []);
  assert.ok(!after.skillsLoaded.cursor?.includes("meeting-notes"));
});

// Intent (PACK-749, "keep Packdeck's words about shared tool servers true for this app"): the app, which has Claude Code's
// copy of each profile plugin, starts a program once for each plugin that has it and uses a web address once.
test("a shared tool server's words say how the desktop app uses it", (t) => {
  const { snapshot } = library(t);
  const agents = snapshot().agents;
  const clash = { kind: "mcp" as const, name: "notes", profiles: ["Daily", "Review"] };
  const profiles = ["Daily", "Review", "Spare"].map((name) => ({ name, on: true, members: [] }));
  // Spare is not in the clash, so the server of the same name it holds changes nothing.
  const words = (held: { name: string; command?: string; url?: string }, with_ = agents) =>
    clashEffect(clash, desktopServer(clash, with_, profiles, (profile) => ({ servers: [profile.name === "Spare" ? { name: "notes", command: "uvx" } : held] })));
  const program = words({ name: "notes", command: "npx" });
  assert.match(program, /Grok Build desktop starts it once for each profile that has it\./);
  assert.match(program, /^Claude Code uses each different one\./);
  const address = words({ name: "Notes", url: "https://mcp.invalid/sse" });
  assert.match(address, /^Claude Code and Grok Build desktop use each different one\./);
  assert.doesNotMatch(address, /once for each/);
  for (const gone of ["cursor", "claude"]) {
    const without = agents.filter((agent) => agent.id !== gone);
    assert.doesNotMatch(words({ name: "notes", command: "npx" }, without), /Grok Build desktop/, `without ${gone}`);
  }
});

// Intent (PACK-749, "show the app as On through the named profile while the copy holds the skill" and "name the step that
// refreshes the copy"): a skill taken out of a profile stays in the saved copy as a switched off one does, and a skill is
// named as the person knows it even when no folder can hold that name.
test("taking a skill out of a profile, and switching off one whose folder is not its name, name the commands too", (t) => {
  const { root, engine, snapshot, install } = library(t);
  const source = path.join(root, "kit");
  for (const [folder, name] of [["notes", "team:notes"], ["plain", "plain"]]) {
    fs.mkdirSync(path.join(source, "skills", folder), { recursive: true });
    fs.writeFileSync(path.join(source, "skills", folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} notes.\n---\nNotes.\n`);
  }
  const pack = engine.add(source);
  for (const profile of ["Daily", "Review"]) {
    engine.createProfile(profile);
    engine.addToProfile(profile, pack.id, "team:notes");
    engine.addToProfile(profile, pack.id, "plain");
    engine.on(profile);
  }
  install();
  assert.deepEqual(snapshot().skillsLoaded.cursor, ["plain", "team:notes"]);

  const names = (effects: string[], skill: string, profile: string) =>
    assert.ok(effects.some((effect) => effect.startsWith(`Grok Build desktop still loads ${skill} from Claude Code's saved copy of ${profile}.`)), `${skill} in ${profile}: ${effects.join("\n")}`);
  const removed = engine.removeFromProfile("Daily", pack.id, "plain").report!.effects;
  names(removed, "plain", "Daily");
  assert.ok(removed.some((effect) => effect.includes(`\`${RENEW[0]}\``)), removed.join("\n"));
  assert.ok(snapshot().skillsLoaded.cursor?.includes("plain"), "the app still loads the saved copy");
  // Daily's copy already lags on the same skill.
  names(engine.removeFromProfile("Review", pack.id, "plain").report!.effects, "plain", "Review");
  names(engine.removeFromProfile("Review", pack.id, "team:notes").report!.effects, "team:notes", "Review");

  names(engine.skillSwitch("team:notes", false, pack.id).effects, "team:notes", "Daily");
});

// Turning a profile back on after editing it while off, removing a pack whose skill a saved copy still holds, or
// rebuilding an active profile after a gone installed skill names the renew commands using real skill names, without
// repeating unrelated already-stale profiles or firing when the app is absent.
test("turning an edited profile back on, rebuilding after a gone skill, and removing a pack name renew commands", (t) => {
  const { root, homes, engine, snapshot, install } = library(t);
  const source = path.join(root, "kit");
  for (const [folder, name] of [["notes", "team:notes"], ["plain", "plain"]]) {
    fs.mkdirSync(path.join(source, "skills", folder), { recursive: true });
    fs.writeFileSync(path.join(source, "skills", folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} notes.\n---\nNotes.\n`);
  }
  const pack = engine.add(source);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id, "team:notes");
  engine.addToProfile("Daily", pack.id, "plain");
  engine.on("Daily");
  install();

  engine.off("Daily");
  engine.removeFromProfile("Daily", pack.id, "team:notes");
  const turnedOn = engine.on("Daily").effects;
  const expectRenew = (effects: string[], skill: string, profile: string) => {
    const found = effects.find((effect) => effect.startsWith(`Grok Build desktop still loads ${skill} from Claude Code's saved copy of ${profile}.`));
    assert.ok(found, `${skill} in ${profile}: ${effects.join("\n")}`);
    assert.ok(found.includes(`\`claude plugin uninstall pd-${profile.toLowerCase()}@packdeck --scope user --keep-data\``), found);
    assert.ok(found.includes(`\`claude plugin install pd-${profile.toLowerCase()}@packdeck --scope user\``), found);
  };
  expectRenew(turnedOn, "team:notes", "Daily");

  engine.createProfile("Extra");
  engine.addToProfile("Extra", pack.id, "plain");
  const extraOn = engine.on("Extra").effects;
  assert.ok(!extraOn.some((effect) => effect.includes("Daily")), extraOn.join("\n"));

  engine.off("Daily");
  const used = engine.useProfile("Daily", { exclusive: false }).report.effects;
  expectRenew(used, "team:notes", "Daily");

  engine.off("Extra");
  engine.removeFromProfile("Extra", pack.id, "plain");
  engine.removeFromProfile("Daily", pack.id, "plain");
  const removedNotices = engine.removePack(pack.id);
  expectRenew(removedNotices, "plain, team:notes", "Daily");
  const snap = snapshot();
  assert.deepEqual(snap.skillsLoaded.cursor, ["plain", "team:notes"]);
  assert.equal(snap.savedCopies[0].names?.["team-notes"], "team:notes");

  const installedDir = path.join(root, ".codex", "skills", "audit");
  fs.mkdirSync(installedDir, { recursive: true });
  fs.writeFileSync(path.join(installedDir, "SKILL.md"), "---\nname: team:audit\ndescription: Audit.\n---\nAudit.\n");
  const keepSrc = path.join(root, "keep");
  fs.mkdirSync(path.join(keepSrc, "skills", "helper"), { recursive: true });
  fs.writeFileSync(path.join(keepSrc, "skills", "helper", "SKILL.md"), "---\nname: helper\ndescription: Helper.\n---\nHelper.\n");
  const keepPack = engine.add(keepSrc);
  engine.scan();
  engine.addToProfile("Daily", "installed:codex", "team:audit");
  install();
  fs.rmSync(installedDir, { recursive: true, force: true });
  engine.scan();
  const rebuilt = engine.addToProfile("Daily", keepPack.id, "helper").report!.effects;
  expectRenew(rebuilt, "team:audit", "Daily");

  const secondDir = path.join(root, ".codex", "skills", "lint");
  fs.mkdirSync(secondDir, { recursive: true });
  fs.writeFileSync(path.join(secondDir, "SKILL.md"), "---\nname: team:lint\ndescription: Lint.\n---\nLint.\n");
  engine.scan();
  engine.addToProfile("Daily", "installed:codex", "team:lint");
  install();
  fs.rmSync(secondDir, { recursive: true, force: true });
  engine.scan();
  const deduped = engine.dedupe({ fix: true }).applied!.effects;
  expectRenew(deduped, "team:lint", "Daily");

  engine.off("Daily");
  engine.plugins.apply({ title: "Pause Grok Build desktop", operations: [{ op: "switch", id: "agent:cursor", enabled: false }] });
  assert.ok(!engine.on("Daily").effects.some((effect) => effect.includes("Grok Build desktop")), "paused cursor emits no renew notice");
  engine.off("Daily");
  engine.plugins.apply({ title: "Resume Grok Build desktop", operations: [{ op: "switch", id: "agent:cursor", enabled: true }] });
  fs.rmSync(path.join(root, ".cursor"), { recursive: true, force: true });
  assert.ok(!engine.on("Daily").effects.some((effect) => effect.includes("Grok Build desktop")), "absent ~/.cursor emits no renew notice");
});

test("setting Grok dedupe mode or single skill switch rolls back settings.json when profiles.json is unreadable", (t) => {
  const { root, homes, engine, install } = library(t);
  const pack = engine.add(matt);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id, "tdd");
  engine.on("Daily");
  install();

  const settingsFile = path.join(homes.packdeck, "settings.json");
  const readSettings = () => fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, "utf8")) as Record<string, unknown> : {};
  const profilesFile = path.join(homes.packdeck, "profiles.json");
  const savedProfiles = fs.readFileSync(profilesFile, "utf8");
  fs.writeFileSync(profilesFile, "{");

  assert.throws(() => engine.setGrokDedupeMode("disable-compat"), /profiles\.json|JSON/i);
  assert.notEqual(readSettings().grokDedupeMode, "disable-compat", "grokDedupeMode must be rolled back on unreadable profiles.json");

  assert.throws(() => engine.setSingleSkillSwitch(true), /profiles\.json|JSON/i);
  assert.notEqual(readSettings().singleSkillSwitch, "on", "singleSkillSwitch must be rolled back on unreadable profiles.json");

  fs.writeFileSync(profilesFile, savedProfiles);
  const goneA = path.join(root, ".codex", "skills", "gone-a");
  fs.mkdirSync(goneA, { recursive: true });
  fs.writeFileSync(path.join(goneA, "SKILL.md"), "---\nname: team:gone-a\ndescription: Gone A.\n---\nGone A.\n");
  engine.scan();
  engine.addToProfile("Daily", "installed:codex", "team:gone-a");
  install();
  fs.rmSync(goneA, { recursive: true, force: true });
  engine.scan();
  const modeEffects = engine.setGrokDedupeMode("disable-compat").effects;
  assert.ok(modeEffects.some((effect) => effect.startsWith("Grok Build desktop still loads team:gone-a from Claude Code's saved copy of Daily.")), modeEffects.join("\n"));

  const goneB = path.join(root, ".codex", "skills", "gone-b");
  fs.mkdirSync(goneB, { recursive: true });
  fs.writeFileSync(path.join(goneB, "SKILL.md"), "---\nname: team:gone-b\ndescription: Gone B.\n---\nGone B.\n");
  engine.scan();
  engine.addToProfile("Daily", "installed:codex", "team:gone-b");
  install();
  fs.rmSync(goneB, { recursive: true, force: true });
  engine.scan();
  const switchEffects = engine.setSingleSkillSwitch(true).effects;
  assert.ok(switchEffects.some((effect) => effect.startsWith("Grok Build desktop still loads team:gone-b from Claude Code's saved copy of Daily.")), switchEffects.join("\n"));
});

test("rebuilds through skillSwitch and applyAfterMove report newly behind saved copies without duplicates", (t) => {
  const { root, engine, install } = library(t);
  const source = path.join(root, "kit");
  for (const [folder, name] of [["plain", "plain"], ["extra", "extra"]]) {
    fs.mkdirSync(path.join(source, "skills", folder), { recursive: true });
    fs.writeFileSync(path.join(source, "skills", folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}.\n---\nNotes.\n`);
  }
  const auditDir = path.join(root, ".codex", "skills", "audit");
  fs.mkdirSync(auditDir, { recursive: true });
  fs.writeFileSync(path.join(auditDir, "SKILL.md"), "---\nname: team:audit\ndescription: Audit.\n---\nAudit.\n");
  const movedDir = path.join(root, ".codex", "skills", "moved");
  fs.mkdirSync(movedDir, { recursive: true });
  fs.writeFileSync(path.join(movedDir, "SKILL.md"), "---\nname: team:moved\ndescription: Moved.\n---\nMoved.\n");
  const otherDir = path.join(root, ".claude", "skills", "other-skill");
  fs.mkdirSync(otherDir, { recursive: true });
  fs.writeFileSync(path.join(otherDir, "SKILL.md"), "---\nname: other-skill\ndescription: Other.\n---\nOther.\n");

  const pack = engine.add(source);
  engine.scan();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id, "plain");
  engine.addToProfile("Daily", pack.id, "extra");
  engine.addToProfile("Daily", "installed:codex", "team:audit");
  engine.addToProfile("Daily", "installed:codex", "team:moved");
  engine.on("Daily");
  install();

  // applySwitches rebuild drops both the switched-off skill and the gone installed skill, naming each once.
  fs.rmSync(auditDir, { recursive: true, force: true });
  engine.scan();
  const switched = engine.skillSwitch("plain", false, pack.id).effects;
  const renewLines = switched.filter((effect) => effect.startsWith("Grok Build desktop still loads") && effect.includes("saved copy of Daily"));
  assert.equal(renewLines.length, 1, switched.join("\n"));
  assert.ok(renewLines[0].startsWith("Grok Build desktop still loads plain, team:audit from Claude Code's saved copy of Daily."), renewLines[0]);

  // applyAfterMove rebuild triggered by moving an unrelated installed skill folder drops team:moved and reports renew commands.
  fs.rmSync(movedDir, { recursive: true, force: true });
  engine.scan();
  const afterMove = engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "other-skill", harness: "claude", enabled: false }).effects;
  const movedLines = afterMove.filter((effect) => effect.startsWith("Grok Build desktop still loads") && effect.includes("saved copy of Daily"));
  assert.equal(movedLines.length, 1, afterMove.join("\n"));
  assert.ok(movedLines[0].startsWith("Grok Build desktop still loads team:moved from Claude Code's saved copy of Daily."), movedLines[0]);
});

test("withdrawing a package-runner part or hook still removes it from the generated plugin when ~/.agents cannot be opened", { skip: process.platform === "win32" ? "POSIX folder permissions and symlink loops" : false }, (t) => {
  const cases: Array<{ name: string; lock: (agentsDir: string) => () => void }> = [
    ...(process.getuid?.() !== 0 ? [{
      name: "closed ~/.agents (0o000)",
      lock(agentsDir: string) {
        fs.mkdirSync(agentsDir, { recursive: true });
        fs.chmodSync(agentsDir, 0o000);
        return () => fs.chmodSync(agentsDir, 0o755);
      },
    }] : []),
    {
      name: "symlink loop at ~/.agents (ELOOP)",
      lock(agentsDir: string) {
        fs.symlinkSync(path.basename(agentsDir), agentsDir);
        return () => {};
      },
    },
  ];

  for (const scenario of cases) {
    const { root, homes, engine } = library(t);
    const bin = path.join(root, "bin");
    for (const name of ["node", "npx"]) writeExecutableStandIn(bin, name);
    const restorePath = scopeExecutableSearch(bin);
    let unlock = () => {};
    try {
      const source = path.join(root, "toolkit");
      fs.cpSync(toolkit, source, { recursive: true });
      const servers = path.join(source, ".mcp.json");
      fs.writeFileSync(servers, fs.readFileSync(servers, "utf8").replace('server-github"', 'server-github@2025.4.8"'));
      const pack = engine.add(source);
      engine.setPackageRunners(true);
      const findPart = (label: string) => engine.parts().find((item) => "hash" in item && item.label === label) as { id: string; hash: string };
      const runner = findPart("tool server github");
      const hook = findPart("hook on PostToolUse matching Edit|Write");
      engine.allowPart(runner.id, runner.hash);
      engine.allowPart(hook.id, hook.hash);
      engine.createProfile("Daily");
      engine.addToProfile("Daily", pack.id);
      engine.on("Daily");

      const pluginDir = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
      assert.ok(fs.readFileSync(path.join(pluginDir, ".mcp.json"), "utf8").includes("server-github@2025.4.8"), scenario.name);
      assert.ok(fs.readFileSync(path.join(pluginDir, "hooks", "hooks.json"), "utf8").includes("format.js"), scenario.name);

      unlock = scenario.lock(path.join(root, ".agents"));

      engine.setPackageRunners(false);
      const mcpAfter = fs.existsSync(path.join(pluginDir, ".mcp.json")) ? fs.readFileSync(path.join(pluginDir, ".mcp.json"), "utf8") : "";
      assert.ok(!mcpAfter.includes("server-github@2025.4.8"), `${scenario.name}: withdrawn package-runner server must leave generated plugin`);

      engine.denyPart(hook.id);
      const hooksAfter = fs.existsSync(path.join(pluginDir, "hooks", "hooks.json")) ? fs.readFileSync(path.join(pluginDir, "hooks", "hooks.json"), "utf8") : "";
      assert.ok(!hooksAfter.includes("format.js"), `${scenario.name}: denied hook must leave generated plugin`);
    } finally {
      unlock();
      restorePath();
    }
  }
});

// One switch then covers the library's skill and the agents' own folders.
test("switching off a name that is also in an agent's folder, or every skill, names a library skill an older copy still holds", (t) => {
  const { root, engine, install } = library(t);
  const source = path.join(root, "kit");
  const write = (folder: string, name: string) => {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}.\n---\nNotes.\n`);
  };
  for (const name of ["plain", "extra"]) write(path.join(source, "skills", name), name);
  write(path.join(root, ".codex", "skills", "plain"), "plain");
  const pack = engine.add(source);
  engine.scan();
  engine.createProfile("Daily");
  for (const name of ["plain", "extra"]) engine.addToProfile("Daily", pack.id, name);
  engine.on("Daily");
  install();
  const named = (effects: string[]) => effects.flatMap((effect) => /^Grok Build desktop still loads (.+) from Claude Code's saved copy of Daily\./.exec(effect)?.[1].split(", ") ?? []).sort();
  assert.deepEqual(named(engine.skillSwitch("plain", false, pack.id).effects), ["plain"]);
  assert.deepEqual(named(engine.skillSwitch("plain", false).effects), ["plain"]);
  assert.deepEqual(named(engine.allPacksOff().effects), ["extra", "plain"]);
});
