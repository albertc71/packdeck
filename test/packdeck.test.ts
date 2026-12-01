import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import type { Homes } from "../src/types.ts";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

function layout(): { root: string; homes: Homes; allowRoots: string[] } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-"));
  const homes: Homes = {
    packdeck: path.join(root, ".packdeck"),
    claude: path.join(root, ".claude"),
    codex: path.join(root, ".codex"),
    gemini: path.join(root, ".gemini"),
    grok: path.join(root, ".grok"),
    skillRoots: [
      { id: "claude", path: path.join(root, ".claude", "skills") },
      { id: "agents", path: path.join(root, ".agents", "skills") },
      { id: "grok", path: path.join(root, ".grok", "skills") },
      { id: "codex", path: path.join(root, ".codex", "skills") },
      { id: "gemini", path: path.join(root, ".gemini", "skills") },
    ],
  };
  fs.mkdirSync(homes.claude, { recursive: true });
  fs.mkdirSync(homes.codex, { recursive: true });
  fs.mkdirSync(homes.gemini, { recursive: true });
  fs.mkdirSync(homes.grok, { recursive: true });
  fs.copyFileSync(path.join(fixtures, "settings", "claude-settings.json"), path.join(homes.claude, "settings.json"));
  fs.copyFileSync(path.join(fixtures, "settings", "codex-config.toml"), path.join(homes.codex, "config.toml"));
  fs.copyFileSync(path.join(fixtures, "settings", "gemini-config.json"), path.join(homes.gemini, "config.json"));
  fs.copyFileSync(path.join(fixtures, "settings", "gemini-skills.json"), path.join(homes.gemini, "skills.json"));
  fs.copyFileSync(path.join(fixtures, "settings", "grok-config.toml"), path.join(homes.grok, "config.toml"));
  return { root, homes, allowRoots: [homes.packdeck, homes.claude, homes.codex, homes.gemini, homes.grok, path.join(root, ".agents")] };
}

function engineFor(extra?: { beforeWrite?: (file: string) => void; calls?: string[] }) {
  const laid = layout();
  const engine = openEngine({
    home: laid.homes.packdeck,
    homes: laid.homes,
    allowRoots: laid.allowRoots,
    beforeWrite: extra?.beforeWrite,
    registerWithCli: Boolean(extra?.calls),
    runner: extra?.calls
      ? {
          run(command, args) {
            extra.calls?.push([command, ...args].join(" "));
            return { code: 0, stdout: "", stderr: "" };
          },
        }
      : undefined,
  });
  return { ...laid, engine };
}

test("add lists each skill with its author and does not copy the pack again", () => {
  const { engine, homes } = engineFor();
  const first = engine.add(path.join(fixtures, "matt"));
  assert.equal(first.author, "Matt Pocock");
  assert.deepEqual(
    first.skills.map((skill) => skill.name),
    ["grill-with-docs", "tdd"],
  );
  const librarySkill = path.join(homes.packdeck, "library", "matt", "files", "skills", "tdd", "SKILL.md");
  fs.writeFileSync(librarySkill, "SENTINEL\n");
  const second = engine.add(path.join(fixtures, "matt"));
  assert.equal(second.fetches, 1);
  assert.equal(fs.readFileSync(librarySkill, "utf8"), "SENTINEL\n");
});

test("a profile can mix skills from different authors or hold a whole pack, and refuses a second same name", () => {
  const { engine } = engineFor();
  engine.add(path.join(fixtures, "matt"));
  engine.add(path.join(fixtures, "pstack"));
  engine.add(path.join(fixtures, "ponytail"));
  engine.add(path.join(fixtures, "ub"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", "matt", "tdd");
  engine.addToProfile("Daily mix", "pstack", "blast-radius");
  engine.addToProfile("Daily mix", "ponytail", "ponytail");
  engine.createProfile("Uncle Bob");
  const whole = engine.addToProfile("Uncle Bob", "ub");
  assert.equal(whole.members.length, 1);
  assert.equal(whole.members[0].skillName, undefined);
  assert.throws(() => engine.addToProfile("Daily mix", "pstack", "tdd"), /already holds a skill named tdd/);
  const saved = engine.status().profiles.find((profile) => profile.name === "Daily mix");
  assert.equal(saved?.members.some((member) => member.skillName === "tdd" && member.packId === "pstack"), false);
});

test("two on profiles write both plugins and leave an off profile and unmanaged plugins alone", () => {
  const calls: string[] = [];
  const { engine, homes } = engineFor({ calls });
  engine.add(path.join(fixtures, "matt"));
  engine.add(path.join(fixtures, "pstack"));
  engine.add(path.join(fixtures, "ponytail"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", "matt", "grill-with-docs");
  engine.addToProfile("Daily mix", "pstack", "blast-radius");
  engine.addToProfile("Daily mix", "ponytail", "ponytail");
  engine.createProfile("Matt Pocock");
  engine.addToProfile("Matt Pocock", "matt");
  engine.createProfile("Parked");
  engine.addToProfile("Parked", "ponytail");
  engine.on("Daily mix");
  engine.on("Matt Pocock");
  const claude = JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")) as {
    theme: string;
    enabledPlugins: Record<string, boolean>;
  };
  assert.equal(claude.theme, "dark");
  assert.equal(claude.enabledPlugins["pd-daily-mix@packdeck"], true);
  assert.equal(claude.enabledPlugins["pd-matt-pocock@packdeck"], true);
  assert.equal(claude.enabledPlugins["pd-parked@packdeck"], false);
  assert.equal(claude.enabledPlugins["typesafe@typesafe-ai"], true);
  assert.equal(claude.enabledPlugins["pstack@cursor-plugins"], false);
  const codex = fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8");
  assert.match(codex, /# keep this comment/);
  assert.match(codex, /model = "kept"/);
  assert.match(codex, /\[plugins\."pd-daily-mix@packdeck"\][\s\S]*enabled = true/);
  assert.match(codex, /\[plugins\."browser@openai-bundled"\]\nenabled = true/);
  const gemini = JSON.parse(fs.readFileSync(path.join(homes.gemini, "config.json"), "utf8")) as {
    plugins: Record<string, { enabled: boolean }>;
    userSettings: { permissionPreset: string };
  };
  assert.equal(gemini.userSettings.permissionPreset, "ask");
  assert.equal(gemini.plugins.swarm.enabled, true);
  assert.equal(gemini.plugins["pd-daily-mix"].enabled, true);
  assert.equal(gemini.plugins["pd-matt-pocock"].enabled, true);
  assert.equal(gemini.plugins["pd-parked"].enabled, false);
  const grok = fs.readFileSync(path.join(homes.grok, "config.toml"), "utf8");
  assert.match(grok, /# grok comment stays/);
  assert.match(grok, /installer = "internal"/);
  assert.match(grok, /enabled = \[[^\]]*pd-daily-mix/);
  assert.match(grok, /enabled = \[[^\]]*pd-matt-pocock/);
  assert.match(calls.join("\n"), /claude plugin enable pd-matt-pocock@packdeck/);
  assert.match(calls.join("\n"), /agy plugin enable pd-daily-mix/);
  assert.match(calls.join("\n"), /grok plugin enable pd-daily-mix/);
});

test("a whole-pack profile switches the existing plugin on", () => {
  const { engine, homes } = engineFor();
  engine.add(path.join(fixtures, "pstack"));
  engine.createProfile("Lauren Tan");
  engine.addToProfile("Lauren Tan", "pstack");
  engine.on("Lauren Tan");
  const claude = JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")) as {
    enabledPlugins: Record<string, boolean>;
  };
  assert.equal(claude.enabledPlugins["pstack@cursor-plugins"], true);
  assert.equal(claude.enabledPlugins["pd-lauren-tan@packdeck"], false);
  const codex = fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8");
  assert.match(codex, /\[plugins\."pstack@pstack-claude"\]\nenabled = true/);
});

test("turning one profile off leaves the other on and does not fetch the pack again", () => {
  const { engine, homes } = engineFor();
  const added = engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Matt Pocock");
  engine.addToProfile("Matt Pocock", "matt");
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", "matt", "grill-with-docs");
  engine.on("Matt Pocock");
  engine.on("Daily mix");
  engine.off("Matt Pocock");
  const claude = JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")) as {
    enabledPlugins: Record<string, boolean>;
  };
  assert.equal(claude.enabledPlugins["pd-matt-pocock@packdeck"], false);
  assert.equal(claude.enabledPlugins["pd-daily-mix@packdeck"], true);
  assert.equal(fs.existsSync(path.join(homes.packdeck, "library", "matt", "files")), true);
  engine.on("Matt Pocock");
  assert.equal(added.fetches, 1);
  assert.equal(engine.list().packs.find((pack) => pack.id === "matt")?.fetches, 1);
});

test("an existing skill can be switched off without changing its files", () => {
  const { engine, homes } = engineFor();
  const skillDir = path.join(homes.skillRoots[0].path, "notes");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    "---\nname: notes\ndescription: A skill already on this computer.\n---\n\n# Notes\n\nkeep-me\n",
  );
  const before = engine.fingerprint();
  const scanned = engine.scan();
  assert.equal(scanned.some((skill) => skill.name === "notes" && skill.author === "already on this computer"), true);
  engine.skillSwitch("notes", false);
  const after = engine.fingerprint();
  assert.equal(after.hash, before.hash);
  assert.equal(fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf8").includes("keep-me"), true);
  const claude = JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")) as {
    skillOverrides: Record<string, string>;
  };
  assert.equal(claude.skillOverrides.notes, "off");
  const geminiSkills = JSON.parse(fs.readFileSync(path.join(homes.gemini, "skills.json"), "utf8")) as { exclude: string[] };
  assert.deepEqual(geminiSkills.exclude, ["kept-out", "notes"]);
  const grok = fs.readFileSync(path.join(homes.grok, "config.toml"), "utf8");
  assert.match(grok, /disabled = \["notes"\]/);
});

test("restore returns only Packdeck entries and leaves unrelated settings", () => {
  const { engine, homes } = engineFor();
  const claudeBefore = fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8");
  const codexBefore = fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8");
  const geminiBefore = fs.readFileSync(path.join(homes.gemini, "config.json"), "utf8");
  const grokBefore = fs.readFileSync(path.join(homes.grok, "config.toml"), "utf8");
  engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Matt Pocock");
  engine.addToProfile("Matt Pocock", "matt");
  engine.on("Matt Pocock");
  engine.scan();
  const notes = path.join(homes.skillRoots[0].path, "notes");
  fs.mkdirSync(notes, { recursive: true });
  fs.writeFileSync(path.join(notes, "SKILL.md"), "---\nname: notes\ndescription: notes\n---\n\nkeep-me\n");
  engine.scan();
  engine.skillSwitch("notes", false);
  engine.restore();
  assert.equal(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8"), claudeBefore);
  assert.equal(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8"), codexBefore);
  assert.equal(fs.readFileSync(path.join(homes.gemini, "config.json"), "utf8"), geminiBefore);
  assert.equal(fs.readFileSync(path.join(homes.grok, "config.toml"), "utf8"), grokBefore);
  const gemini = JSON.parse(fs.readFileSync(path.join(homes.gemini, "config.json"), "utf8")) as {
    plugins: { swarm: { enabled: boolean } };
  };
  assert.equal(gemini.plugins.swarm.enabled, true);
  const skills = JSON.parse(fs.readFileSync(path.join(homes.gemini, "skills.json"), "utf8")) as { exclude: string[] };
  assert.deepEqual(skills.exclude, ["kept-out"]);
});

test("a settings file changed before the write is left untouched", () => {
  const { engine, homes } = engineFor({
    beforeWrite(file) {
      if (file.endsWith(`${path.sep}.claude${path.sep}settings.json`)) fs.appendFileSync(file, "\n");
    },
  });
  engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Matt Pocock");
  engine.addToProfile("Matt Pocock", "matt");
  assert.throws(() => engine.on("Matt Pocock"), /nothing written/);
  const text = fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8");
  assert.equal(text.includes("pd-matt-pocock"), false);
  assert.equal(text.includes('"theme": "dark"'), true);
});

test("same-name skills in two on profiles are flagged", () => {
  const { engine } = engineFor();
  engine.add(path.join(fixtures, "matt"));
  engine.add(path.join(fixtures, "pstack"));
  engine.createProfile("Matt Pocock");
  engine.addToProfile("Matt Pocock", "matt", "tdd");
  engine.createProfile("Lauren Tan");
  engine.addToProfile("Lauren Tan", "pstack", "tdd");
  engine.on("Matt Pocock");
  const report = engine.on("Lauren Tan");
  assert.deepEqual(report.clashes, [{ name: "tdd", profiles: ["Matt Pocock", "Lauren Tan"] }]);
});

test("read lists a skill's files and shows the text without writing", () => {
  const { engine, homes } = engineFor();
  engine.add(path.join(fixtures, "ub"));
  const before = fs.readFileSync(path.join(homes.packdeck, "library", "ub", "files", "skills", "ub-mode", "SKILL.md"), "utf8");
  const listed = engine.read("ub", "ub-mode");
  assert.deepEqual(listed.files, ["SKILL.md"]);
  const shown = engine.read("ub", "ub-mode", "SKILL.md");
  assert.equal(shown.text, before);
  assert.equal(fs.readFileSync(path.join(homes.packdeck, "library", "ub", "files", "skills", "ub-mode", "SKILL.md"), "utf8"), before);
  assert.throws(() => engine.read("ub", "ub-mode", "../plugin.json"), /outside the skill/);
});

test("the command line add prints the author", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-cli-"));
  const home = path.join(root, ".packdeck");
  const output = execFileSync(process.execPath, ["--experimental-strip-types", "src/cli.ts", "add", path.join(fixtures, "ub"), "--json"], {
    cwd: path.join(fixtures, "..", ".."),
    env: {
      ...process.env,
      PACKDECK_HOME: home,
      PACKDECK_CLAUDE_HOME: path.join(root, ".claude"),
      PACKDECK_CODEX_HOME: path.join(root, ".codex"),
      PACKDECK_GEMINI_HOME: path.join(root, ".gemini"),
      PACKDECK_GROK_HOME: path.join(root, ".grok"),
      PACKDECK_CLAUDE_SKILLS: path.join(root, "skills"),
      PACKDECK_AGENTS_SKILLS: path.join(root, "agents"),
      PACKDECK_GROK_SKILLS: path.join(root, "grok-skills"),
      PACKDECK_CODEX_SKILLS: path.join(root, "codex-skills"),
      PACKDECK_GEMINI_SKILLS: path.join(root, "gemini-skills"),
    },
    encoding: "utf8",
  });
  const parsed = JSON.parse(output) as { author: string; skills: { name: string }[] };
  assert.equal(parsed.author, "Robert C. Martin");
  assert.deepEqual(parsed.skills.map((skill) => skill.name), ["ub-mode"]);
});
