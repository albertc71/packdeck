import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { homesFromEnv } from "../src/paths.ts";
import { tomlStringArrayItems } from "../src/toml-edit.ts";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const fixtures = path.join(root, "test", "fixtures");
const cli = path.join(root, "src", "cli.ts");

function makeSkill(dir: string, name: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: Test skill ${name}\n---\n\n# ${name}\n`,
  );
}

function setupEnv(dir: string) {
  const homes = homesFromEnv(
    {
      PACKDECK_HOME: path.join(dir, "packdeck"),
      PACKDECK_CLAUDE_HOME: path.join(dir, "claude"),
      PACKDECK_CODEX_HOME: path.join(dir, "codex"),
      PACKDECK_GEMINI_HOME: path.join(dir, "gemini"),
      PACKDECK_GROK_HOME: path.join(dir, "grok"),
      PACKDECK_CLAUDE_SKILLS: path.join(dir, "skills", "claude"),
      PACKDECK_AGENTS_SKILLS: path.join(dir, "skills", "agents"),
      PACKDECK_GROK_SKILLS: path.join(dir, "skills", "grok"),
      PACKDECK_CODEX_SKILLS: path.join(dir, "skills", "codex"),
      PACKDECK_GEMINI_SKILLS: path.join(dir, "skills", "gemini"),
      PACKDECK_CURSOR_SKILLS: path.join(dir, "skills", "cursor"),
      PACKDECK_CURSOR_SYSTEM_SKILLS: path.join(dir, "skills", "cursor-system"),
      PACKDECK_PI_SKILLS: path.join(dir, "skills", "pi"),
    },
    dir,
  );
  for (const [home, file, fixture] of [
    [homes.claude, "settings.json", "claude-settings.json"],
    [homes.codex, "config.toml", "codex-config.toml"],
    [homes.gemini, "config.json", "gemini-config.json"],
    [homes.gemini, "skills.json", "gemini-skills.json"],
    [homes.grok, "config.toml", "grok-config.toml"],
  ]) {
    fs.mkdirSync(home, { recursive: true });
    fs.copyFileSync(path.join(fixtures, "settings", fixture), path.join(home, file));
  }
  for (const r of homes.skillRoots) fs.mkdirSync(r.path, { recursive: true });
  return homes;
}

// Intent: PART-81 Part 1 — atomic packdeck.pack.switch, CLI pack on|off, .system protection, and .grok lossless quarantine.
test("packSwitch toggles installed:grok via lossless quarantine, protects .system skills, and works via CLI and panel-requests", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-pack-switch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const homes = setupEnv(dir);
  makeSkill(path.join(dir, "skills", "grok", "g-one"), "g-one");
  makeSkill(path.join(dir, "skills", "grok", "g-two"), "g-two");
  makeSkill(path.join(dir, "skills", "codex", "c-one"), "c-one");
  makeSkill(path.join(dir, "skills", "codex", ".system", "sys-one"), "sys-one");

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false });
  engine.scan();

  // Grok pack off/on via packSwitch
  engine.packSwitch("installed:grok", false);
  let inv = engine.installed({ harness: "grok" });
  // Grok switches by name in its own config, so the folders stay where they are.
  assert.equal(inv.every((i) => i.states.every((s) => s.status === "off-packdeck" && s.mode === "config")), true);
  assert.equal(fs.existsSync(path.join(dir, "skills", "grok", "g-one")), true);
  const grokConfig = path.join(homes.grok, "config.toml");
  const disabled = tomlStringArrayItems(fs.readFileSync(grokConfig, "utf8"), "skills", "disabled").map((item) => item.value);
  assert.deepEqual(disabled.sort(), ["g-one", "g-two"]);

  engine.packSwitch("installed:grok", true);
  inv = engine.installed({ harness: "grok" });
  assert.equal(inv.every((i) => i.states.every((s) => s.status === "on")), true);
  assert.deepEqual(tomlStringArrayItems(fs.readFileSync(grokConfig, "utf8"), "skills", "disabled"), []);
  engine.restore();
  assert.equal(fs.readFileSync(grokConfig, "utf8"), fs.readFileSync(path.join(fixtures, "settings", "grok-config.toml"), "utf8"));

  // Codex pack off protects .system skill
  engine.packSwitch("installed:codex", false);
  const codexInv = engine.installed({ harness: "codex" });
  const cOne = codexInv.find((i) => i.name === "c-one")!;
  const sysOne = codexInv.find((i) => i.name === "sys-one")!;
  // Kimi reads Codex's folder too, so the folder itself moves aside for both.
  assert.equal(cOne.states[0].status, "quarantined");
  assert.equal(sysOne.states[0].status, "on");

  // panel-requests packdeck.pack.switch
  const requests = createPanelRequests(engine);
  requests["packdeck.pack.switch"]({ pack: "installed:codex", enabled: true });
  assert.equal(engine.installed({ harness: "codex" }).find((i) => i.name === "c-one")!.states[0].status, "on");

  // CLI pack on|off
  const env = {
    ...process.env,
    PACKDECK_HOME: homes.packdeck,
    PACKDECK_CLAUDE_HOME: homes.claude,
    PACKDECK_CODEX_HOME: homes.codex,
    PACKDECK_GEMINI_HOME: homes.gemini,
    PACKDECK_GROK_HOME: homes.grok,
    PACKDECK_CLAUDE_SKILLS: path.join(dir, "skills", "claude"),
    PACKDECK_AGENTS_SKILLS: path.join(dir, "skills", "agents"),
    PACKDECK_GROK_SKILLS: path.join(dir, "skills", "grok"),
    PACKDECK_CODEX_SKILLS: path.join(dir, "skills", "codex"),
    PACKDECK_GEMINI_SKILLS: path.join(dir, "skills", "gemini"),
    PACKDECK_CURSOR_SKILLS: path.join(dir, "skills", "cursor"),
    PACKDECK_CURSOR_SYSTEM_SKILLS: path.join(dir, "skills", "cursor-system"),
    PACKDECK_PI_SKILLS: path.join(dir, "skills", "pi"),
  };
  execFileSync(process.execPath, ["--experimental-strip-types", cli, "pack", "off", "installed:grok", "--json"], { env, encoding: "utf8" });
  assert.equal(fs.existsSync(path.join(dir, "skills", "grok", "g-two")), true);
  assert.ok(tomlStringArrayItems(fs.readFileSync(grokConfig, "utf8"), "skills", "disabled").some((item) => item.value === "g-two"));
  execFileSync(process.execPath, ["--experimental-strip-types", cli, "pack", "on", "installed:grok", "--json"], { env, encoding: "utf8" });
  assert.equal(fs.existsSync(path.join(dir, "skills", "grok", "g-two")), true);
  assert.deepEqual(tomlStringArrayItems(fs.readFileSync(grokConfig, "utf8"), "skills", "disabled"), []);
});

// Intent: Formal verification property test — packSwitch atomically toggles all non-system toggleable skills,
// protects .system skills on bulk off, and rolls back cleanly on failure across seeded cases.
test("property: packSwitch toggles non-system skills atomically and protects .system skills (seed=20261206, 40 cases)", (t) => {
  let state = 20261206;
  const nextRand = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  const randInt = (min: number, max: number) => min + Math.floor(nextRand() * (max - min + 1));

  const kinds = ["installed:codex", "installed:grok", "installed:cursor", "library"] as const;
  for (let c = 0; c < 40; c += 1) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-prop-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const homes = setupEnv(dir);
    const kind = kinds[c % kinds.length];
    const nonSysCount = randInt(1, 4);
    const sysCount = kind === "installed:codex" ? randInt(0, 2) : 0;

    let packId: string = kind;
    if (kind === "library") {
      const packSrc = path.join(dir, "local-pack");
      for (let i = 0; i < nonSysCount; i += 1) makeSkill(path.join(packSrc, "skills", `sk-${i}`), `sk-${i}`);
      const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false });
      packId = engine.add(packSrc, []).id;
      for (let i = 0; i < nonSysCount; i += 1) {
        if (nextRand() < 0.5) engine.skillSwitch(`sk-${i}`, false, packId);
      }
      const targetEnabled = nextRand() < 0.5;
      engine.packSwitch(packId, targetEnabled);
      const switches = engine.status().switches.filter((s) => s.packId === packId);
      if (targetEnabled) {
        assert.equal(switches.length, 0, `case ${c}: all library skills enabled`);
      } else {
        assert.equal(switches.length, nonSysCount, `case ${c}: all library skills disabled`);
        assert.equal(switches.every((s) => !s.enabled), true);
      }
    } else {
      const rootFolder = path.join(dir, "skills", kind.slice("installed:".length));
      for (let i = 0; i < nonSysCount; i += 1) makeSkill(path.join(rootFolder, `sk-${i}`), `sk-${i}`);
      for (let i = 0; i < sysCount; i += 1) makeSkill(path.join(rootFolder, ".system", `sys-${i}`), `sys-${i}`);
      const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false });
      engine.scan();
      for (let i = 0; i < nonSysCount; i += 1) {
        if (nextRand() < 0.5) {
          engine.toggleInstalledSkill({ packId, relativePath: `sk-${i}`, enabled: false });
        }
      }
      const targetEnabled = nextRand() < 0.5;
      engine.packSwitch(packId, targetEnabled);
      const items = engine.installed().filter((item) => item.packId === packId);
      for (const item of items) {
        if (item.system) {
          if (!targetEnabled) {
            // Kimi reads Codex's folder too and cannot move a built-in skill, so its state is read-only, never off.
            assert.equal(item.states.every((s) => s.status === "on" || s.status === "read-only"), true, `case ${c}: .system skill ${item.name} protected`);
          }
        } else {
          const expectedOn = targetEnabled;
          const actualOn = item.states.every((s) => s.status === "on");
          assert.equal(actualOn, expectedOn, `case ${c}: skill ${item.name} expected=${expectedOn}`);
        }
      }
    }
  }
});

test("packSwitch rolls back quarantine and switches atomically when beforeWrite fails", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-rollback-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const homes = setupEnv(dir);
  makeSkill(path.join(dir, "skills", "agents", "shared-one"), "shared-one");
  const packSrc = path.join(dir, "local-pack");
  makeSkill(path.join(packSrc, "skills", "lib-one"), "lib-one");

  const okEngine = openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false });
  okEngine.scan();
  const libId = okEngine.add(packSrc, []).id;

  const failingEngine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [dir],
    registerWithCli: false,
    beforeWrite: (file) => {
      if (file.endsWith("config.toml")) throw new Error("simulated concurrent edit");
    },
  });

  // installed:agents has both quarantine (antigravity/grok) and config (codex); failing on config.toml must roll back quarantine
  assert.throws(() => failingEngine.packSwitch("installed:agents", false), /simulated concurrent edit/);
  assert.equal(fs.existsSync(path.join(dir, "skills", "agents", "shared-one", "SKILL.md")), true);
  assert.equal(okEngine.installed({ harness: "antigravity" }).find((i) => i.name === "shared-one")!.states.find((s) => s.harness === "antigravity")!.status, "on");

  // Library pack switch failure must not save switches when apply fails
  assert.throws(() => failingEngine.packSwitch(libId, false), /simulated concurrent edit/);
  assert.equal(okEngine.status().switches.filter((s) => s.packId === libId).length, 0);
});

test("allProfilesOff turns off all active profiles in one call", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-all-profiles-off-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const homes = setupEnv(dir);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false });
  engine.add(path.join(fixtures, "matt"), []);
  engine.createProfile("A");
  engine.addToProfile("A", "matt", "tdd");
  engine.on("A");
  engine.createProfile("B");
  engine.addToProfile("B", "matt");
  engine.on("B");
  assert.equal(engine.status().profiles.every((p) => p.on), true);
  engine.allProfilesOff();
  assert.equal(engine.status().profiles.every((p) => !p.on), true);
});
