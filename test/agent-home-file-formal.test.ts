import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { HARNESSES, reloadLine } from "../src/harness-registry.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { loadSwitches } from "../src/store.ts";
import type { HarnessId } from "../src/types.ts";

// Intent (PACK-439): When a plain file sits where an agent's home folder belongs, switching a skill or profile on or
// off succeeds for the other agents and leaves that file and agent untouched, even when a settings-backed agent has
// a separate configured skill folder.
// Bounded check: (1) each of the 15 default agent home and shared-root parent places, with both an empty file and a
// non-empty file, across library skill switches (off/on), installed skill switches (off/on), and profile switches
// (on/off with CLI registration enabled on a stand-in runner), plus the desktop panel's snapshot read; (2) every
// settings-backed agent with a relocated own skill root and a plain-file settings home.
//
// Intent (a Windows run left Grok Build told to load a plugin Restore had removed): Restore puts every settings file
// Packdeck changed back exactly, also when it first ran while a plain file sat where that agent's folder belongs.
// Bounded check: (3) every folder on the way to each settings file a profile or skill switch changes, with both an empty
// and a non-empty file in its place, and one or two Restores before the folder is back.

const places: Array<{ rel: string; blocked: HarnessId | null }> = [
  { rel: ".claude", blocked: "claude" },
  { rel: ".codex", blocked: "codex" },
  { rel: ".gemini", blocked: "antigravity" },
  { rel: ".gemini/config", blocked: "antigravity" },
  { rel: ".grok", blocked: "grok" },
  { rel: ".pi", blocked: "pi" },
  { rel: ".pi/agent", blocked: "pi" },
  { rel: ".copilot", blocked: "copilot" },
  { rel: ".kimi", blocked: "kimi" },
  { rel: ".kimi-code", blocked: "kimi" },
  { rel: ".config", blocked: "opencode" },
  { rel: ".config/agents", blocked: "kimi" },
  { rel: ".config/opencode", blocked: "opencode" },
  { rel: ".cursor", blocked: "cursor" },
  { rel: ".agents", blocked: null },
];

const payloads = ["", "user notes kept untouched\n"] as const;
const routes = ["library skill", "installed skill", "profile"] as const;
const library = fileURLToPath(new URL("fixtures/matt/", import.meta.url));
const installed = fileURLToPath(new URL("fixtures/ub/skills/ub-mode/", import.meta.url));
const originalSkill = fs.readFileSync(path.join(installed, "SKILL.md"));

function fileIdentity(file: string) {
  const info = fs.lstatSync(file, { bigint: true });
  return {
    regular: info.isFile(),
    device: info.dev,
    inode: info.ino,
    mode: info.mode,
    modified: info.mtimeNs,
    changed: info.ctimeNs,
  };
}

function assertCleanEffects(label: string, effects: string[], blocked: HarnessId | null) {
  for (const line of effects) {
    assert.doesNotMatch(line, /ENOTDIR|cannot check|could not be checked/i, `${label}: unexpected warning: ${line}`);
  }
  if (!blocked) return;
  const spec = HARNESSES.find((item) => item.id === blocked)!;
  assert.ok(!effects.includes(reloadLine(spec)), `${label}: unexpected reload step for blocked ${blocked}`);
}

test("skill and profile switches succeed for other agents and leave a blocking plain file untouched across every default agent place", (t) => {
  let cases = 0;
  for (const { rel, blocked } of places) {
    for (const payload of payloads) {
      for (const route of routes) {
        const label = `~/${rel} (${payload ? "non-empty" : "empty"}), ${route}`;
        const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-agent-home-file-")));
        try {
          const homes = defaultHomes(root);
          const healthy = rel === ".claude" ? "codex" : "claude";
          const settings = path.join(homes[healthy], healthy === "claude" ? "settings.json" : "config.toml");
          const installedFolder = path.join(homes[healthy], "skills", "ub-mode");
          fs.mkdirSync(path.dirname(settings), { recursive: true });
          fs.writeFileSync(settings, healthy === "claude" ? '{"theme":"dark"}\n' : 'model = "gpt-5"\n');
          if (route === "installed skill") fs.cpSync(installed, installedFolder, { recursive: true });

          const blocker = path.join(root, rel);
          fs.mkdirSync(path.dirname(blocker), { recursive: true });
          fs.writeFileSync(blocker, payload);
          const original = fileIdentity(blocker);
          const cliCommands: string[] = [];
          const runner = {
            run(command: string) {
              cliCommands.push(command);
              return { code: 0, stdout: "", stderr: "" };
            },
          };
          const engine = openEngine({
            home: homes.packdeck,
            homes,
            allowRoots: [root],
            registerWithCli: route === "profile",
            runner,
          });
          const unchanged = () => {
            assert.deepEqual(fileIdentity(blocker), original, `${label}: blocker metadata changed`);
            assert.equal(fs.readFileSync(blocker, "utf8"), payload, `${label}: blocker bytes changed`);
          };

          const snapshot = createPanelRequests(engine)["packdeck.snapshot"]();
          assert.equal(snapshot.dedupe.warnings.length, 0, `${label}: snapshot dedupe warnings`);
          if (blocked) {
            const report = snapshot.agents.find((agent) => agent.id === blocked);
            assert.equal(report?.folderFound, false, `${label}: blocked agent must not count as found`);
          }

          if (route === "profile") {
            const { id } = engine.add(library);
            engine.createProfile("Daily");
            engine.addToProfile("Daily", id, "tdd");
            for (const enabled of [true, false]) {
              const report = enabled ? engine.on("Daily") : engine.off("Daily");
              assertCleanEffects(`${label} ${enabled ? "on" : "off"}`, report.effects, blocked);
              const text = fs.readFileSync(settings, "utf8");
              if (healthy === "claude") {
                assert.equal(JSON.parse(text).enabledPlugins?.["pd-daily@packdeck"], enabled, `${label}: claude enabledPlugins`);
              } else {
                assert.match(text, new RegExp(`^\\[plugins\\."pd-daily@packdeck"\\]\\r?\\nenabled = ${enabled}$`, "m"), `${label}: codex plugin`);
              }
              assert.equal(JSON.parse(fs.readFileSync(path.join(homes.packdeck, "profiles.json"), "utf8"))[0].on, enabled, `${label}: profiles.json`);
              unchanged();
            }
            if (blocked) {
              const command = HARNESSES.find((item) => item.id === blocked)?.command;
              if (command) assert.ok(!cliCommands.includes(command), `${label}: CLI ran for blocked ${blocked}`);
            }
          } else {
            const skill = route === "library skill" ? "tdd" : "ub-mode";
            const pack = route === "library skill" ? engine.add(library).id : `installed:${healthy}`;
            for (const enabled of [false, true]) {
              if (route === "installed skill") engine.installed();
              const report = engine.skillSwitch(skill, enabled, pack);
              assertCleanEffects(`${label} ${enabled ? "on" : "off"}`, report.effects, blocked);
              const text = fs.readFileSync(settings, "utf8");
              if (healthy === "claude") {
                assert.equal(JSON.parse(text).skillOverrides?.[skill], enabled ? undefined : "off", `${label}: claude skillOverrides`);
              } else if (enabled) {
                assert.doesNotMatch(text, /^\[\[skills\.config\]\]/m, `${label}: codex skill restored`);
              } else {
                assert.match(text, /^\[\[skills\.config\]\]\r?\npath = ['"].*\bSKILL\.md['"]\r?\nenabled = false$/m, `${label}: codex skill off`);
              }
              if (route === "installed skill") {
                assert.deepEqual(fs.readFileSync(path.join(installedFolder, "SKILL.md")), originalSkill, `${label}: installed skill bytes`);
              }
              unchanged();
            }
          }
          cases++;
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      }
    }
  }
  t.diagnostic(`${cases} cases`);
});

test("every settings-backed agent with a relocated skill root stays unswitchable when its settings home is a plain file", (t) => {
  let cases = 0;
  for (const spec of HARNESSES.filter((item) => item.settings)) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-relocated-home-file-")));
    try {
      const base = defaultHomes(root);
      const ownRootId = spec.own[0];
      const relocatedRoot = path.join(root, `relocated-${ownRootId}-skills`);
      const homes = {
        ...base,
        skillRoots: base.skillRoots.map((item) => (item.id === ownRootId ? { ...item, path: relocatedRoot } : item)),
      };
      const healthy = spec.id === "claude" ? "codex" : "claude";
      const settings = path.join(homes[healthy], healthy === "claude" ? "settings.json" : "config.toml");
      fs.mkdirSync(path.dirname(settings), { recursive: true });
      fs.writeFileSync(settings, healthy === "claude" ? '{"theme":"dark"}\n' : 'model = "gpt-5"\n');
      fs.mkdirSync(path.join(relocatedRoot, "own-skill"), { recursive: true });
      fs.writeFileSync(path.join(relocatedRoot, "own-skill", "SKILL.md"), "---\nname: own-skill\ndescription: Own skill.\n---\n# Own\n");

      const blocker = homes[spec.settings!.home]!;
      fs.mkdirSync(path.dirname(blocker), { recursive: true });
      fs.writeFileSync(blocker, `keep ${spec.id}\n`);
      const original = fileIdentity(blocker);

      const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
      const pack = engine.add(library);

      assert.equal(engine.harnesses().find((agent) => agent.id === spec.id)?.folderFound, false, `${spec.id}: folderFound`);
      const entry = engine.installed().find((item) => item.packId === `installed:${ownRootId}` && item.relativePath === "own-skill");
      assert.ok(entry, `${spec.id}: relocated skill discovered`);
      assert.ok(!entry.harnesses.includes(spec.id), `${spec.id}: blocked agent omitted from inventory`);

      if (spec.profile !== "none") {
        assert.throws(() => engine.skillSwitch("tdd", false, pack.id, { harness: spec.id }), /Packdeck found no .* folder/, `${spec.id}: named library switch refused`);
      }
      assert.throws(() => engine.skillSwitch("own-skill", false, `installed:${ownRootId}`, { harness: spec.id }), /Packdeck found no .* folder/, `${spec.id}: named installed switch refused`);
      assert.throws(() => engine.toggleInstalledSkill({ packId: `installed:${ownRootId}`, relativePath: "own-skill", harness: spec.id, enabled: false }), /Packdeck found no .* folder/, `${spec.id}: panel chip refused`);
      assert.deepEqual(loadSwitches(homes.packdeck), [], `${spec.id}: refused switches save nothing`);

      const report = engine.skillSwitch("tdd", false, pack.id);
      assertCleanEffects(`${spec.id} relocated library off`, report.effects, spec.id);
      const text = fs.readFileSync(settings, "utf8");
      if (healthy === "claude") assert.equal(JSON.parse(text).skillOverrides?.tdd, "off", `${spec.id}: claude updated`);
      else assert.match(text, /^\[\[skills\.config\]\]\r?\npath = ['"].*\bSKILL\.md['"]\r?\nenabled = false$/m, `${spec.id}: codex updated`);
      assert.deepEqual(fileIdentity(blocker), original, `${spec.id}: blocker metadata unchanged`);
      assert.equal(fs.readFileSync(blocker, "utf8"), `keep ${spec.id}\n`, `${spec.id}: blocker bytes unchanged`);
      cases++;
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
  t.diagnostic(`${cases} cases`);
});

// What Packdeck's looks below a plain file report on Windows, where the system says the path was not found: ENOENT, or
// nothing at all with throwIfNoEntry false. Pull requests are checked on Linux, whose own answer is ENOTDIR.
function answerAsWindows(t: TestContext): () => void {
  const translated = (look: (target: fs.PathLike, options?: unknown) => unknown) => (target: fs.PathLike, options?: { throwIfNoEntry?: boolean }) => {
    try {
      return look(target, options);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
      if (options?.throwIfNoEntry === false) return undefined;
      throw Object.assign(new Error(`ENOENT: no such file or directory, '${target}'`), { code: "ENOENT" });
    }
  };
  const native = translated(fs.realpathSync.native as never);
  const mocks = [
    t.mock.method(fs, "lstatSync", translated(fs.lstatSync as never) as never),
    t.mock.method(fs, "statSync", translated(fs.statSync as never) as never),
    t.mock.method(fs, "realpathSync", Object.assign(translated(fs.realpathSync as never), { native }) as never),
  ];
  return () => mocks.forEach((item) => item.mock.restore());
}

test("a settings file Restore could not reach behind a plain file is named, and goes back exactly once its folder is back", (t) => {
  const before: Record<string, string | null> = {
    ".claude/settings.json": '{"theme":"dark"}\n',
    ".codex/config.toml": 'model = "gpt-5"\n',
    ".gemini/config/config.json": null,
    ".gemini/config/skills.json": '{"entries":[]}\n',
    ".grok/config.toml": "[cli]\ninstaller = 'internal'\n",
    ".pi/agent/settings.json": '{"theme":"light"}\n',
  };
  const files = Object.keys(before);
  const blockers = [".claude", ".codex", ".gemini", ".gemini/config", ".grok", ".pi", ".pi/agent"];
  const answers = process.platform === "win32" ? ["this system's"] : ["this system's", "Windows'"];
  let cases = 0;
  for (const answer of answers) for (const rel of blockers) for (const payload of payloads) for (const restores of [1, 2]) {
    const label = `~/${rel} (${payload ? "non-empty" : "empty"}), ${restores} Restore(s) while blocked, ${answer} answers`;
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-restore-blocked-")));
    const ownAnswers = answer === "Windows'" ? answerAsWindows(t) : () => {};
    try {
      const homes = defaultHomes(root);
      const at = (file: string) => path.join(root, ...file.split("/"));
      for (const file of files) {
        fs.mkdirSync(path.dirname(at(file)), { recursive: true });
        if (before[file] !== null) fs.writeFileSync(at(file), before[file]);
      }
      for (const home of [homes.gemini, homes.pi!]) fs.cpSync(installed, path.join(home, "skills", "ub-mode"), { recursive: true });
      const contents = () => files.map((file) => [file, fs.existsSync(at(file)) ? fs.readFileSync(at(file), "utf8") : null]);
      const original = contents();
      const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
      const pack = engine.add(library);
      engine.createProfile("Daily");
      engine.addToProfile("Daily", pack.id, "tdd");
      engine.on("Daily");
      engine.installed();
      for (const rootId of ["gemini", "pi"]) engine.skillSwitch("ub-mode", false, `installed:${rootId}`);
      const changed = contents();
      for (const [i, file] of files.entries()) assert.notDeepEqual(changed[i], original[i], `${label}: ${file} was never changed`);

      const blocker = at(rel);
      const aside = path.join(root, "aside");
      fs.renameSync(blocker, aside);
      fs.writeFileSync(blocker, payload);
      const identity = fileIdentity(blocker);
      const behind = files.filter((file) => file.startsWith(`${rel}/`));
      for (let i = 0; i < restores; i++) {
        const notices = engine.restore();
        for (const file of behind) {
          assert.ok(notices.some((line) => line.startsWith(`${at(file)} is no longer where Packdeck wrote it`)), `${label}: ${file} is not named: ${notices.join("; ")}`);
        }
      }
      assert.deepEqual(fileIdentity(blocker), identity, `${label}: blocker metadata changed`);
      assert.equal(fs.readFileSync(blocker, "utf8"), payload, `${label}: blocker bytes changed`);
      const reachable = (list: typeof original) => list.filter(([file]) => !behind.includes(file!));
      assert.deepEqual(reachable(contents()), reachable(original), `${label}: another agent's settings are not back`);

      fs.unlinkSync(blocker);
      fs.renameSync(aside, blocker);
      engine.restore();
      assert.deepEqual(contents(), original, `${label}: settings are not back`);
      cases++;
    } finally {
      ownAnswers();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
  t.diagnostic(`${cases} cases`);
});
