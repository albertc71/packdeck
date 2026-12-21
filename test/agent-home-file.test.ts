import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { activeCopies, activeLine, assertGrokSettingsProtected, stillActive } from "../src/apply.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { blockedByPlainFile, defaultHomes, lstatOrAbsent } from "../src/paths.ts";
import { loadApprovals } from "../src/approvals.ts";
import { loadSwitches } from "../src/store.ts";
import { fileOnlyEnv, standInPath, watcherTools } from "./agent-env.ts";
import { canLinkFiles } from "./link-swap.ts";

// Intent (PACK-439): CLI skill and profile switches, multi-blocker homes, panel snapshot/hooks/agents,
// Plugins change sets, and restore succeed when confirmed plain files occupy agent homes, while broken or
// redirected symlinks, symlinked Grok homes, and explicit switches targeting a blocked agent remain refused
// or retain their audit notices, and previously recorded Grok copies under a plain-file home emit no false
// removal advice.

const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));
const matt = fileURLToPath(new URL("fixtures/matt/", import.meta.url));

function runCli(root: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = {
    ...fileOnlyEnv(root),
    XDG_CONFIG_HOME: path.join(root, ".config"),
    PACKDECK_HOME: path.join(root, ".packdeck"),
    PACKDECK_GROK_SYSTEM_DIR: "",
    ...extraEnv,
  };
  const res = spawnSync(process.execPath, [bin, ...args], { cwd: root, env, encoding: "utf8" });
  if (res.error) throw res.error;
  return res;
}

const mkRoot = (prefix: string) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

// Windows maps ERROR_DIRECTORY and ERROR_PATH_NOT_FOUND to ENOENT rather than POSIX ENOTDIR. On POSIX these checks
// exercise the OS error directly; on Windows this injects ENOTDIR only at the exact target read.
function withEnotdirOnWindows(
  t: import("node:test").TestContext,
  targets: string[],
  includeRealpath = false,
): () => void {
  if (process.platform !== "win32") return () => {};
  const expected = new Set(targets.map((target) => path.resolve(target).toLowerCase()));
  const matches = (p: fs.PathLike) => expected.has(path.resolve(String(p)).toLowerCase());
  const enotdir = (p: fs.PathLike) => Object.assign(new Error(`ENOTDIR: not a directory, lstat '${p}'`), { code: "ENOTDIR", syscall: "lstat" });
  const origLstat = fs.lstatSync;
  const lstatMock = t.mock.method(fs, "lstatSync", (p: fs.PathLike, opts?: unknown) => {
    if (matches(p)) throw enotdir(p);
    return origLstat(p, opts as never);
  });
  if (!includeRealpath) return () => lstatMock.mock.restore();
  const origRealpath = fs.realpathSync;
  const realpathMock = t.mock.method(fs, "realpathSync", (p: fs.PathLike, opts?: unknown) => {
    if (matches(p)) throw enotdir(p);
    return origRealpath(p, opts as never);
  });
  fs.realpathSync.native = origRealpath.native;
  return () => {
    realpathMock.mock.restore();
    lstatMock.mock.restore();
  };
}

test("CLI skill and profile switches succeed with an empty file at ~/.kimi", (t) => {
  const root = mkRoot("packdeck-cli-agent-file-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const claudeSettings = path.join(root, ".claude", "settings.json");
  const notesFile = path.join(root, ".claude", "skills", "notes", "SKILL.md");
  const notesText = "---\nname: notes\ndescription: Summarize meeting notes.\n---\n# Notes\n";
  fs.mkdirSync(path.dirname(notesFile), { recursive: true });
  fs.writeFileSync(claudeSettings, '{"permissions":{"defaultMode":"default"}}\n');
  fs.writeFileSync(notesFile, notesText);

  for (const args of [
    ["add", matt],
    ["scan"],
    ["profile", "create", "Daily"],
    ["profile", "add", "Daily", "--pack", "matt", "--skill", "tdd"],
  ]) {
    const setup = runCli(root, args);
    assert.equal(setup.status, 0, setup.stderr + setup.stdout);
  }

  const kimi = path.join(root, ".kimi");
  fs.writeFileSync(kimi, "");
  const before = fs.lstatSync(kimi, { bigint: true });

  for (const args of [
    ["skill", "off", "tdd"],
    ["skill", "off", "notes", "--pack", "installed:claude"],
    ["on", "Daily"],
    ["off", "Daily"],
  ]) {
    const res = runCli(root, args);
    assert.equal(res.status, 0, `packdeck ${args.join(" ")}: ${res.stderr}${res.stdout}`);
  }

  const saved = JSON.parse(fs.readFileSync(claudeSettings, "utf8"));
  assert.equal(saved.skillOverrides?.tdd, "off");
  assert.equal(saved.skillOverrides?.notes, "off");
  assert.equal(saved.enabledPlugins?.["pd-daily@packdeck"], false);
  assert.equal(fs.readFileSync(notesFile, "utf8"), notesText);
  const after = fs.lstatSync(kimi, { bigint: true });
  assert.equal(after.isFile(), true);
  assert.equal(after.ino, before.ino);
  assert.equal(fs.readFileSync(kimi, "utf8"), "");
});

test("multiple blocked agent homes leave every plain file intact across switches, snapshot, plugins apply, and restore", (t) => {
  const root = mkRoot("packdeck-multi-agent-file-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  fs.mkdirSync(path.join(homes.claude, "skills", "notes"), { recursive: true });
  fs.writeFileSync(path.join(homes.claude, "skills", "notes", "SKILL.md"), "---\nname: notes\ndescription: Notes.\n---\nNotes.\n");
  fs.mkdirSync(path.join(homes.claude, "agents"), { recursive: true });
  fs.writeFileSync(path.join(homes.claude, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Reviews code.\n---\nReview.\n");
  fs.writeFileSync(
    path.join(homes.claude, "settings.json"),
    JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] } }) + "\n",
  );

  const blockers = [".kimi", ".kimi-code", ".grok", ".codex", ".gemini", ".pi", ".copilot", ".cursor", ".agents", ".config"];
  for (const name of blockers) fs.writeFileSync(path.join(root, name), `keep:${name}\n`);

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const snap = createPanelRequests(engine)["packdeck.snapshot"]();
  assert.deepEqual(snap.hooks[0].harnesses, ["claude"]);
  assert.deepEqual(snap.subagents[0].harnesses, ["claude"]);
  assert.equal(snap.dedupe.warnings.length, 0);

  const pack = engine.add(matt);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id, "tdd");
  engine.setGrokDedupeMode("disable-compat");
  engine.on("Daily");
  engine.skillSwitch("tdd", false, pack.id);
  engine.skillSwitch("notes", false, "installed:claude");

  const changeSet = { operations: [{ op: "switch", id: "profile:Daily", enabled: false }] };
  const checked = engine.plugins.check(changeSet);
  assert.equal(checked.ok, true, JSON.stringify(checked.refusals));
  engine.plugins.apply(changeSet, checked.digest);

  const restored = engine.restore();
  assert.ok(!restored.some((line) => /ENOTDIR|cannot check|could not be checked/i.test(line)), restored.join("\n"));

  assert.throws(() => engine.skillSwitch("tdd", false, pack.id, { harness: "grok" }), /Packdeck found no Grok Build folder/);
  assert.throws(() => engine.skillSwitch("tdd", false, pack.id, { harness: "codex" }), /Packdeck found no Codex folder/);

  for (const name of blockers) {
    const file = path.join(root, name);
    assert.equal(fs.lstatSync(file).isFile(), true, name);
    assert.equal(fs.readFileSync(file, "utf8"), `keep:${name}\n`, name);
  }
});

test("a broken symlink at an agent home is still refused rather than skipped as a plain file", (t) => {
  const root = mkRoot("packdeck-symlink-home-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.claude, { recursive: true });
  fs.writeFileSync(path.join(homes.claude, "settings.json"), "{}\n");
  const missing = path.join(root, "gone");
  fs.mkdirSync(missing);
  fs.symlinkSync(missing, homes.codex, process.platform === "win32" ? "junction" : "dir");
  fs.rmdirSync(missing);

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(matt);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id, "tdd");
  assert.throws(() => engine.on("Daily"), /link/);
});

test("a separate skill root does not make a settings-backed agent with a plain-file home switchable", (t) => {
  const root = mkRoot("packdeck-separate-root-blocked-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = defaultHomes(root);
  const separateCodexSkills = path.join(root, "codex-skills");
  const homes = {
    ...base,
    skillRoots: base.skillRoots.map((item) => (item.id === "codex" ? { ...item, path: separateCodexSkills } : item)),
  };
  fs.mkdirSync(homes.claude, { recursive: true });
  fs.writeFileSync(path.join(homes.claude, "settings.json"), '{"theme":"dark"}\n');
  fs.mkdirSync(homes.grok, { recursive: true });
  fs.writeFileSync(path.join(homes.grok, "config.toml"), "[cli]\ninstaller = 'internal'\n");
  fs.mkdirSync(path.join(separateCodexSkills, "codex-only"), { recursive: true });
  fs.writeFileSync(path.join(separateCodexSkills, "codex-only", "SKILL.md"), "---\nname: codex-only\ndescription: Codex only skill.\n---\n# Codex only\n");
  const sharedAgents = homes.skillRoots.find((item) => item.id === "agents")!.path;
  fs.mkdirSync(path.join(sharedAgents, "shared-note"), { recursive: true });
  fs.writeFileSync(path.join(sharedAgents, "shared-note", "SKILL.md"), "---\nname: shared-note\ndescription: Shared skill.\n---\n# Shared\n");
  fs.writeFileSync(homes.codex, "keep codex blocker\n");

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(matt);

  assert.equal(engine.harnesses().find((agent) => agent.id === "codex")?.folderFound, false);
  const installed = engine.installed();
  const codexOnly = installed.find((item) => item.packId === "installed:codex" && item.relativePath === "codex-only");
  assert.ok(codexOnly);
  assert.deepEqual(codexOnly.harnesses, []);
  assert.deepEqual(codexOnly.states, []);
  const shared = installed.find((item) => item.packId === "installed:agents" && item.relativePath === "shared-note");
  assert.ok(shared);
  assert.deepEqual(shared.harnesses, ["grok"]);

  assert.throws(() => engine.skillSwitch("tdd", false, pack.id, { harness: "codex" }), /Packdeck found no Codex folder/);
  assert.throws(() => engine.skillSwitch("codex-only", false, "installed:codex", { harness: "codex" }), /Packdeck found no Codex folder/);
  assert.throws(() => engine.toggleInstalledSkill({ packId: "installed:codex", relativePath: "codex-only", harness: "codex", enabled: false }), /Packdeck found no Codex folder/);
  assert.throws(() => engine.toggleInstalledMany({ names: ["codex-only"], pack: "installed:codex", harness: "codex", enabled: false }), /Packdeck found no Codex folder/);
  assert.throws(() => engine.skillSwitch("codex-only", false, "installed:codex"), /no agent Packdeck found on this computer reads codex-only/);
  assert.deepEqual(loadSwitches(homes.packdeck), []);

  const libReport = engine.skillSwitch("tdd", false, pack.id);
  assert.equal(JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")).skillOverrides?.tdd, "off");
  assert.match(fs.readFileSync(path.join(homes.grok, "config.toml"), "utf8"), /"tdd"/);
  assert.ok(!libReport.effects.some((line) => line.includes("Codex:")));

  const sharedReport = engine.skillSwitch("shared-note", false, "installed:agents");
  assert.match(fs.readFileSync(path.join(homes.grok, "config.toml"), "utf8"), /"shared-note"/);
  assert.ok(!sharedReport.effects.some((line) => line.includes("Codex:")));
  assert.equal(fs.readFileSync(homes.codex, "utf8"), "keep codex blocker\n");
});

test("redirected saved homes with plain files keep audit warnings and a symlinked Grok home to a plain file is not treated as absent", (t) => {
  const root = mkRoot("packdeck-linked-plain-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const direct = path.join(root, "direct-plain");
  fs.writeFileSync(direct, "plain\n");
  assert.equal(blockedByPlainFile(direct), true);

  for (const kind of ["codex", "gemini", "grok"] as const) {
    const sub = path.join(root, `case-${kind}`);
    fs.mkdirSync(sub, { recursive: true });
    const homes = defaultHomes(sub);
    const parent = path.join(sub, "saved-parent");
    const savedHome = path.join(parent, kind);
    fs.mkdirSync(savedHome, { recursive: true });
    fs.mkdirSync(homes.claude, { recursive: true });
    fs.writeFileSync(path.join(homes.claude, "settings.json"), "{}\n");
    const firstHomes = { ...homes, [kind]: savedHome };
    const first = openEngine({ home: homes.packdeck, homes: firstHomes, allowRoots: [sub], registerWithCli: false });
    const pack = first.add(matt);
    first.createProfile("Work");
    first.addToProfile("Work", pack.id, "tdd");
    first.on("Work");

    const moved = path.join(sub, "moved-parent");
    const redirected = path.join(sub, "redirected-parent");
    fs.mkdirSync(redirected, { recursive: true });
    fs.writeFileSync(path.join(redirected, kind), "plain file behind link\n");
    fs.renameSync(parent, moved);
    fs.symlinkSync(redirected, parent, process.platform === "win32" ? "junction" : "dir");
    assert.equal(blockedByPlainFile(savedHome), false, `${kind}: redirected parent must not count as confirmed plain blocker`);

    const items = activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck));
    const notice = "copies Packdeck cannot check, since a folder on the way to this agent home Packdeck wrote to is now a link or cannot be read";
    assert.ok(items.some((item) => item.id === notice && item.where === savedHome), `${kind}: expected saved-home link warning, got ${JSON.stringify(items)}`);
  }

  if (canLinkFiles(t, root)) {
    const grokSub = path.join(root, "grok-link-to-file");
    fs.mkdirSync(grokSub, { recursive: true });
    const grokHomes = defaultHomes(grokSub);
    fs.mkdirSync(grokHomes.claude, { recursive: true });
    fs.writeFileSync(path.join(grokHomes.claude, "settings.json"), "{}\n");
    const targetFile = path.join(grokSub, "regular-file");
    fs.writeFileSync(targetFile, "not a directory\n");
    fs.symlinkSync(targetFile, grokHomes.grok, "file");
    assert.equal(blockedByPlainFile(grokHomes.grok), false);

    const grokEngine = openEngine({ home: grokHomes.packdeck, homes: grokHomes, allowRoots: [grokSub], registerWithCli: false });
    const pack = grokEngine.add(matt);
    grokEngine.createProfile("Daily");
    grokEngine.addToProfile("Daily", pack.id, "tdd");

    // Strict ENOTDIR checks: native OS ENOTDIR on POSIX, targeted ENOTDIR injection on Windows.
    const restoreGrokLink = withEnotdirOnWindows(t, [path.join(grokHomes.grok, "config.toml")], true);
    try {
      assert.throws(() => assertGrokSettingsProtected({ homes: grokHomes, allowRoots: [grokSub] }, [path.join(grokHomes.claude, "settings.json")]), { code: "ENOTDIR" });
      assert.throws(() => grokEngine.on("Daily"), { code: "ENOTDIR" });
      assert.throws(() => grokEngine.dedupe(), { code: "ENOTDIR" });
    } finally {
      restoreGrokLink();
    }

    // When the OS reports ENOENT rather than ENOTDIR beneath a file symlink (native on Windows), apply still refuses
    // to publish to the linked Grok home (either at the plugins folder check or publish) and leaves link and target intact.
    const grokRefusal = /Packdeck (?:left Grok Build's plugin folders as they are|did not publish pd-daily for Grok Build)/;
    const mapChildEnotdirToEnoent = () => {
      if (process.platform === "win32") return () => {};
      const prefixes = [path.resolve(grokHomes.grok) + path.sep, path.resolve(targetFile) + path.sep];
      const under = (p: fs.PathLike) => prefixes.some((prefix) => path.resolve(String(p)).startsWith(prefix));
      const wrap = <F extends (...args: never[]) => unknown>(fn: F) => ((p: fs.PathLike, ...rest: unknown[]) => {
        try {
          return (fn as (...a: unknown[]) => unknown)(p, ...rest);
        } catch (error) {
          if (under(p) && (error as NodeJS.ErrnoException).code === "ENOTDIR") {
            throw Object.assign(new Error(`ENOENT: no such file or directory, '${p}'`), { code: "ENOENT" });
          }
          throw error;
        }
      }) as unknown as F;
      const origLstat = fs.lstatSync;
      const origStat = fs.statSync;
      const origRealpath = fs.realpathSync;
      const m1 = t.mock.method(fs, "lstatSync", wrap(origLstat));
      const m2 = t.mock.method(fs, "statSync", wrap(origStat));
      const m3 = t.mock.method(fs, "realpathSync", wrap(origRealpath));
      fs.realpathSync.native = origRealpath.native;
      return () => {
        m3.mock.restore();
        m2.mock.restore();
        m1.mock.restore();
      };
    };
    const restoreEnoentMap = mapChildEnotdirToEnoent();
    try {
      const refusalReport = grokEngine.on("Daily");
      assert.ok(refusalReport.effects.some((line) => grokRefusal.test(line)), refusalReport.effects.join("\n"));
      assert.equal(fs.lstatSync(grokHomes.grok).isSymbolicLink(), true);
      assert.equal(fs.readFileSync(targetFile, "utf8"), "not a directory\n");
    } finally {
      restoreEnoentMap();
    }
  }
});

test("a plain file below an aliased home directory is skipped while links below that home stay refused", (t) => {
  const outer = mkRoot("packdeck-home-alias-");
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  const realHome = path.join(outer, "real-home");
  const aliasHome = path.join(outer, "home-alias");
  fs.mkdirSync(realHome, { recursive: true });
  fs.symlinkSync(realHome, aliasHome, process.platform === "win32" ? "junction" : "dir");

  const homes = defaultHomes(aliasHome);
  const claudeSettings = path.join(homes.claude, "settings.json");
  const notesFile = path.join(homes.claude, "skills", "notes", "SKILL.md");
  fs.mkdirSync(path.dirname(notesFile), { recursive: true });
  fs.writeFileSync(claudeSettings, '{"theme":"dark"}\n');
  fs.writeFileSync(notesFile, "---\nname: notes\ndescription: Notes.\n---\n# Notes\n");
  fs.writeFileSync(homes.kimi!, "");
  fs.writeFileSync(homes.codex, "keep codex\n");
  fs.writeFileSync(homes.grok, "keep grok\n");

  const redirectTarget = path.join(outer, "redirect-target");
  fs.mkdirSync(redirectTarget, { recursive: true });
  fs.writeFileSync(path.join(redirectTarget, ".codex"), "behind link\n");
  const redirectParent = path.join(aliasHome, "redirected");
  fs.symlinkSync(redirectTarget, redirectParent, process.platform === "win32" ? "junction" : "dir");
  assert.equal(blockedByPlainFile(path.join(redirectParent, ".codex"), homes.userHome), false);

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [aliasHome], registerWithCli: false });
  const snap = createPanelRequests(engine)["packdeck.snapshot"]();
  assert.equal(snap.dedupe.warnings.length, 0);
  assert.equal(snap.agents.find((agent) => agent.id === "kimi")?.folderFound, false);
  assert.equal(snap.agents.find((agent) => agent.id === "codex")?.folderFound, false);
  assert.equal(snap.agents.find((agent) => agent.id === "grok")?.folderFound, false);

  const pack = engine.add(matt);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id, "tdd");
  assert.equal(engine.skillSwitch("tdd", false, pack.id).effects.some((line) => line.includes("Codex:")), false);
  assert.equal(engine.skillSwitch("notes", false, "installed:claude").effects.some((line) => line.includes("Codex:")), false);
  const onReport = engine.on("Daily");
  const offReport = engine.off("Daily");
  assert.ok(!onReport.effects.some((line) => line.includes("Codex:") || line.includes("Grok Build:") || /ENOTDIR/.test(line)));
  assert.ok(!offReport.effects.some((line) => line.includes("Codex:") || line.includes("Grok Build:") || /ENOTDIR/.test(line)));
  const saved = JSON.parse(fs.readFileSync(claudeSettings, "utf8"));
  assert.equal(saved.skillOverrides?.tdd, "off");
  assert.equal(saved.skillOverrides?.notes, "off");
  assert.equal(saved.enabledPlugins?.["pd-daily@packdeck"], false);
  const restored = engine.restore();
  assert.ok(!restored.some((line) => /ENOTDIR|cannot check|could not be checked/i.test(line)), restored.join("\n"));
  assert.equal(fs.readFileSync(homes.kimi!, "utf8"), "");
  assert.equal(fs.readFileSync(homes.codex, "utf8"), "keep codex\n");
  assert.equal(fs.readFileSync(homes.grok, "utf8"), "keep grok\n");

  // Explicitly configured Grok home below a stable macOS /var -> /private/var alias outside a normal login home.
  if (process.platform !== "win32") {
    const loginHome = path.join(outer, "login-home");
    const privateVar = path.join(outer, "private-var");
    const varFolders = path.join(privateVar, "folders");
    const realGrokFile = path.join(varFolders, "grok-home");
    const realRedirect = path.join(varFolders, "redirect");
    const realElsewhere = path.join(varFolders, "elsewhere");
    fs.mkdirSync(path.join(loginHome, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(loginHome, ".claude", "settings.json"), '{"theme":"dark"}\n');
    fs.mkdirSync(realElsewhere, { recursive: true });
    fs.writeFileSync(realGrokFile, "keep var grok\n");
    fs.writeFileSync(path.join(realElsewhere, "grok-home"), "behind link\n");
    fs.symlinkSync(realElsewhere, realRedirect, "dir");

    const origPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    const origLstat = fs.lstatSync;
    const origStat = fs.statSync;
    const origExists = fs.existsSync;
    const origRealNative = fs.realpathSync.native;
    const fakeVarLink = path.join(outer, "var-link");
    fs.symlinkSync(privateVar, fakeVarLink, "dir");
    const mapVar = (value: fs.PathLike) => {
      const s = String(value);
      if (s === "/var") return fakeVarLink;
      if (s.startsWith("/var/")) return path.join(privateVar, s.slice("/var/".length));
      return value;
    };
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    t.mock.method(fs, "lstatSync", (p: fs.PathLike, opts?: unknown) => origLstat(mapVar(p), opts as never));
    t.mock.method(fs, "statSync", (p: fs.PathLike, opts?: unknown) => origStat(mapVar(p), opts as never));
    t.mock.method(fs, "existsSync", (p: fs.PathLike) => origExists(mapVar(p)));
    t.mock.method(fs.realpathSync, "native", (p: fs.PathLike, opts?: unknown) => (String(p) === "/var" ? "/private/var" : origRealNative(mapVar(p), opts as never)));
    try {
      const configuredGrok = "/var/folders/grok-home";
      assert.equal(blockedByPlainFile(configuredGrok, loginHome), true);
      assert.equal(lstatOrAbsent(`${configuredGrok}/config.toml`, loginHome), undefined);
      assert.equal(blockedByPlainFile("/var/folders/redirect/grok-home", loginHome), false);
      assert.equal(blockedByPlainFile(configuredGrok), false);

      const varHomes = { ...defaultHomes(loginHome), grok: configuredGrok };
      assert.doesNotThrow(() => assertGrokSettingsProtected({ homes: varHomes, allowRoots: [loginHome, "/var/folders"] }, [path.join(varHomes.claude, "settings.json")]));
      const varEngine = openEngine({ home: varHomes.packdeck, homes: varHomes, allowRoots: [loginHome, "/var/folders"], registerWithCli: false });
      const varPack = varEngine.add(matt);
      varEngine.createProfile("VarDaily");
      varEngine.addToProfile("VarDaily", varPack.id, "tdd");
      assert.equal(varEngine.dedupe().warnings.length, 0);
      const varOn = varEngine.on("VarDaily");
      const varOff = varEngine.off("VarDaily");
      assert.ok(!varOn.effects.some((line) => line.includes("Grok Build:") || /ENOTDIR/.test(line)));
      assert.ok(!varOff.effects.some((line) => line.includes("Grok Build:") || /ENOTDIR/.test(line)));
      assert.equal(fs.readFileSync(realGrokFile, "utf8"), "keep var grok\n");
    } finally {
      if (origPlatform) Object.defineProperty(process, "platform", origPlatform);
    }
  }
});

test("malformed published plugin or Grok plugins file stays strict rather than being hidden as absent", (t) => {
  const root = mkRoot("packdeck-malformed-plugin-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // File replacing Codex's .codex-plugin directory inside a reachable published plugin must still fail with ENOTDIR.
  const codexSub = path.join(root, "codex-manifest");
  fs.mkdirSync(codexSub, { recursive: true });
  const codexHomes = defaultHomes(codexSub);
  fs.mkdirSync(codexHomes.claude, { recursive: true });
  fs.writeFileSync(path.join(codexHomes.claude, "settings.json"), "{}\n");
  fs.mkdirSync(codexHomes.codex, { recursive: true });
  fs.writeFileSync(path.join(codexHomes.codex, "config.toml"), 'model = "gpt-5"\n');
  const codexEngine = openEngine({ home: codexHomes.packdeck, homes: codexHomes, allowRoots: [codexSub], registerWithCli: false });
  const pack = codexEngine.add(matt);
  codexEngine.createProfile("Daily");
  codexEngine.addToProfile("Daily", pack.id, "tdd");
  codexEngine.on("Daily");
  const codexManifestDir = path.join(codexHomes.packdeck, "generated", "marketplace", "plugins", "pd-daily", ".codex-plugin");
  fs.rmSync(codexManifestDir, { recursive: true, force: true });
  fs.writeFileSync(codexManifestDir, "not a directory\n");
  const restoreCodex = withEnotdirOnWindows(t, [path.join(codexManifestDir, "plugin.json")]);
  try {
    assert.throws(() => codexEngine.dedupe(), { code: "ENOTDIR" });
  } finally {
    restoreCodex();
  }

  // File replacing ~/.grok/plugins inside a healthy Grok home directory must still fail with ENOTDIR in fallback checks.
  const grokSub = path.join(root, "grok-plugins-file");
  fs.mkdirSync(grokSub, { recursive: true });
  const grokHomes = defaultHomes(grokSub);
  fs.mkdirSync(grokHomes.claude, { recursive: true });
  fs.writeFileSync(path.join(grokHomes.claude, "settings.json"), "{}\n");
  fs.mkdirSync(grokHomes.grok, { recursive: true });
  fs.writeFileSync(path.join(grokHomes.grok, "config.toml"), "[cli]\ninstaller = 'internal'\n");
  const grokEngine = openEngine({ home: grokHomes.packdeck, homes: grokHomes, allowRoots: [grokSub], registerWithCli: false });
  const grokPack = grokEngine.add(matt);
  grokEngine.createProfile("Daily");
  grokEngine.addToProfile("Daily", grokPack.id, "tdd");
  fs.writeFileSync(path.join(grokHomes.grok, "plugins"), "not a directory\n");
  const restoreGrok = withEnotdirOnWindows(t, [path.join(grokHomes.grok, "plugins", "pd-daily")]);
  try {
    assert.throws(() => grokEngine.dedupe(), { code: "ENOTDIR" });
  } finally {
    restoreGrok();
  }
});

test("a recorded Grok copy under a plain-file home gives no false removal advice, survives restore for retry, and keeps warnings for linked or unreadable homes", (t) => {
  const root = mkRoot("packdeck-recorded-grok-plain-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const makePublished = (name: string, customGrok?: string) => {
    const sub = path.join(root, name);
    fs.mkdirSync(sub, { recursive: true });
    const base = defaultHomes(sub);
    const homes = customGrok ? { ...base, grok: path.join(sub, customGrok) } : base;
    fs.mkdirSync(homes.claude, { recursive: true });
    fs.writeFileSync(path.join(homes.claude, "settings.json"), "{}\n");
    fs.mkdirSync(homes.grok, { recursive: true });
    fs.writeFileSync(path.join(homes.grok, "config.toml"), "[cli]\ninstaller = 'internal'\n");
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [sub], registerWithCli: false });
    const pack = engine.add(matt);
    engine.createProfile("Daily");
    engine.addToProfile("Daily", pack.id, "tdd");
    engine.on("Daily");
    const copy = path.join(homes.grok, "plugins", "pd-daily");
    assert.ok(fs.existsSync(copy));
    return { sub, base, homes, engine, copy };
  };

  // Current ~/.grok temporarily moved aside and replaced by a plain file: no false removal advice, and a later Restore
  // after putting the original folder back still removes the plugin copy and its config.toml activation.
  const plain = makePublished("plain");
  const movedAside = path.join(plain.sub, "grok-aside");
  fs.renameSync(plain.homes.grok, movedAside);
  fs.writeFileSync(plain.homes.grok, "keep plain grok\n");
  const offReport = plain.engine.off("Daily");
  assert.equal(JSON.parse(fs.readFileSync(path.join(plain.homes.claude, "settings.json"), "utf8")).enabledPlugins?.["pd-daily@packdeck"], false);
  assert.deepEqual(activeCopies(plain.homes.packdeck, plain.homes, loadApprovals(plain.homes.packdeck)), []);
  assert.ok(!offReport.effects.some((line) => line.includes("pd-daily") || line.includes("cannot verify")), offReport.effects.join("\n"));
  const restored = plain.engine.restore();
  assert.ok(!restored.some((line) => line.includes("pd-daily") || line.includes("Grok Build:")), restored.join("\n"));
  assert.equal(fs.readFileSync(plain.homes.grok, "utf8"), "keep plain grok\n");

  fs.unlinkSync(plain.homes.grok);
  fs.renameSync(movedAside, plain.homes.grok);
  const retried = plain.engine.restore();
  assert.ok(!retried.some((line) => line.includes("not one Packdeck published") || line.includes("did not publish")), retried.join("\n"));
  assert.equal(fs.existsSync(plain.copy), false, "second restore removes the unchanged Grok plugin copy");
  assert.doesNotMatch(fs.readFileSync(path.join(plain.homes.grok, "config.toml"), "utf8"), /pd-daily/);

  // Earlier recorded Grok home replaced by a plain file while current home is healthy: skipped cleanly.
  const earlierPlain = makePublished("earlier-plain", "old-grok");
  fs.rmSync(earlierPlain.homes.grok, { recursive: true, force: true });
  fs.writeFileSync(earlierPlain.homes.grok, "plain\n");
  assert.deepEqual(activeCopies(earlierPlain.homes.packdeck, earlierPlain.base, loadApprovals(earlierPlain.homes.packdeck)), []);

  const savedHomeNotice = "copies Packdeck cannot check, since a folder on the way to this agent home Packdeck wrote to is now a link or cannot be read";

  // Earlier recorded Grok home reached through a redirected parent junction holding a plain file: saved-home warning
  // stays natively on every OS, and recorded-copy ENOTDIR fallback warning stays when lstat reports ENOTDIR.
  const redirected = makePublished("redirected", path.join("saved-parent", "grok"));
  const savedParent = path.dirname(redirected.homes.grok);
  const elsewhere = path.join(redirected.sub, "elsewhere");
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.writeFileSync(path.join(elsewhere, "grok"), "plain behind link\n");
  fs.renameSync(savedParent, path.join(redirected.sub, "moved-parent"));
  fs.symlinkSync(elsewhere, savedParent, process.platform === "win32" ? "junction" : "dir");
  const redirectedItems = activeCopies(redirected.homes.packdeck, redirected.base, loadApprovals(redirected.homes.packdeck));
  assert.ok(redirectedItems.some((item) => item.where === redirected.homes.grok && item.id === savedHomeNotice), JSON.stringify(redirectedItems));
  const restoreRedirected = withEnotdirOnWindows(t, [redirected.copy]);
  try {
    const items = process.platform === "win32"
      ? activeCopies(redirected.homes.packdeck, redirected.base, loadApprovals(redirected.homes.packdeck))
      : redirectedItems;
    assert.ok(items.some((item) => item.where === redirected.copy && item.id.includes("cannot verify")), JSON.stringify(items));
  } finally {
    restoreRedirected();
  }

  // Earlier recorded Grok home replaced by a file symlink to a regular file: saved-home warning stays natively and
  // ENOTDIR fallback/stillActive warnings stay when lstat reports ENOTDIR.
  if (canLinkFiles(t, root)) {
    const linked = makePublished("linked", "old-grok");
    fs.rmSync(linked.homes.grok, { recursive: true, force: true });
    const target = path.join(linked.sub, "plain-target");
    fs.writeFileSync(target, "target\n");
    fs.symlinkSync(target, linked.homes.grok, "file");
    const linkedItems = activeCopies(linked.homes.packdeck, linked.base, loadApprovals(linked.homes.packdeck));
    assert.ok(linkedItems.some((item) => item.where === linked.homes.grok && item.id === savedHomeNotice), JSON.stringify(linkedItems));
    const restoreLinked = withEnotdirOnWindows(t, [linked.copy]);
    try {
      const items = process.platform === "win32"
        ? activeCopies(linked.homes.packdeck, linked.base, loadApprovals(linked.homes.packdeck))
        : linkedItems;
      assert.ok(items.some((item) => item.where === linked.copy && item.id.includes("cannot verify")), JSON.stringify(items));
    } finally {
      restoreLinked();
    }
    if (process.platform === "win32") {
      const nativeCurrent = stillActive(linked.homes.packdeck, linked.homes, loadApprovals(linked.homes.packdeck));
      assert.ok(nativeCurrent.some((line) => line.includes(savedHomeNotice) && line.includes(linked.homes.grok)), nativeCurrent.join("\n"));
    }
    const restoreCurrentLinked = withEnotdirOnWindows(t, [path.join(linked.homes.grok, "config.toml")]);
    try {
      const currentLinkedLines = stillActive(linked.homes.packdeck, linked.homes, loadApprovals(linked.homes.packdeck));
      assert.ok(currentLinkedLines.some((line) => line.includes("could not be checked")), currentLinkedLines.join("\n"));
    } finally {
      restoreCurrentLinked();
    }
  }

  // Earlier recorded Grok home inside an unreadable parent: recorded-copy fallback keeps its warning (POSIX non-root).
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const unreadable = makePublished("unreadable", path.join("locked-parent", "grok"));
    const lockedParent = path.dirname(unreadable.homes.grok);
    fs.chmodSync(lockedParent, 0o000);
    try {
      const unreadableItems = activeCopies(unreadable.homes.packdeck, unreadable.base, loadApprovals(unreadable.homes.packdeck));
      const unreadableLines = unreadableItems.map(activeLine);
      assert.ok(unreadableItems.some((item) => item.where === unreadable.copy && item.id.includes("cannot verify")), unreadableLines.join("\n"));
    } finally {
      fs.chmodSync(lockedParent, 0o700);
    }
  }
});

test("CLI profile round trip with registration enabled skips a plain-file Codex home while updating Claude Code", { skip: process.platform === "win32" && "POSIX executable search" }, (t) => {
  const root = mkRoot("packdeck-cli-codex-file-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const claudeSettings = path.join(root, ".claude", "settings.json");
  fs.mkdirSync(path.dirname(claudeSettings), { recursive: true });
  fs.writeFileSync(claudeSettings, '{"permissions":{"defaultMode":"default"}}\n');
  const tools = path.join(root, "tools");
  const logFile = path.join(root, "cli.log");
  fs.mkdirSync(tools, { recursive: true });
  for (const name of ["claude", "codex"]) {
    const script = path.join(tools, name);
    fs.writeFileSync(script, `#!/bin/sh\nprintf '%s %s\\n' "${name}" "$*" >> "${logFile}"\nexit 0\n`, { mode: 0o755 });
  }
  const env: NodeJS.ProcessEnv = {
    PATH: standInPath(tools, ...watcherTools),
    PACKDECK_REGISTER_CLI: "1",
  };
  for (const args of [
    ["add", matt],
    ["profile", "create", "Daily"],
    ["profile", "add", "Daily", "--pack", "matt", "--skill", "tdd"],
  ]) {
    const setup = runCli(root, args);
    assert.equal(setup.status, 0, setup.stderr + setup.stdout);
  }

  const codex = path.join(root, ".codex");
  fs.writeFileSync(codex, "keep codex file\n");
  const before = fs.lstatSync(codex, { bigint: true });

  for (const [cmd, want] of [["on", true], ["off", false]] as const) {
    const res = runCli(root, [cmd, "Daily"], env);
    assert.equal(res.status, 0, `packdeck ${cmd} Daily: ${res.stderr}${res.stdout}`);
    assert.doesNotMatch(res.stdout + res.stderr, /Codex: start a new session|ENOTDIR/);
    assert.equal(JSON.parse(fs.readFileSync(claudeSettings, "utf8")).enabledPlugins?.["pd-daily@packdeck"], want);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, ".packdeck", "profiles.json"), "utf8"))[0].on, want);
    const after = fs.lstatSync(codex, { bigint: true });
    assert.equal(after.isFile(), true);
    assert.equal(after.ino, before.ino);
    assert.equal(fs.readFileSync(codex, "utf8"), "keep codex file\n");
  }

  const calls = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean) : [];
  assert.ok(calls.some((line) => line.startsWith("claude ")), `expected claude registration call, got: ${calls.join("; ")}`);
  assert.ok(!calls.some((line) => line.startsWith("codex ")), `unexpected codex call: ${calls.join("; ")}`);
});
