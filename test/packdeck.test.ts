import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { loadProfiles, parseSource, saveProfiles } from "../src/store.ts";
import { tomlStringArrayItems } from "../src/toml-edit.ts";
import type { Homes } from "../src/types.ts";
import { localGitTransport } from "./local-git-transport.ts";
import { scratchFolder } from "./scratch-folder.ts";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

function layout(t: TestContext): { root: string; homes: Homes; allowRoots: string[] } {
  const root = scratchFolder(t, "packdeck-");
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

function engineFor(t: TestContext, extra?: { beforeWrite?: (file: string) => void; calls?: string[] }) {
  const laid = layout(t);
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

function commitRepo(repo: string, message: string): void {
  execFileSync("git", ["add", "."], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["-c", "user.email=packdeck@example.com", "-c", "user.name=Packdeck", "commit", "-m", message], { cwd: repo, stdio: "pipe" });
}

function withGitHub(repo: string, url: string, run: () => void): void {
  const transport = localGitTransport(repo);
  const previous = {
    protocol: process.env.GIT_ALLOW_PROTOCOL,
    count: process.env.GIT_CONFIG_COUNT,
    key: process.env.GIT_CONFIG_KEY_0,
    value: process.env.GIT_CONFIG_VALUE_0,
  };
  process.env.GIT_ALLOW_PROTOCOL = transport.protocol;
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_CONFIG_KEY_0 = `url.${transport.url}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_0 = url;
  try {
    run();
  } finally {
    if (previous.protocol === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
    else process.env.GIT_ALLOW_PROTOCOL = previous.protocol;
    if (previous.count === undefined) delete process.env.GIT_CONFIG_COUNT;
    else process.env.GIT_CONFIG_COUNT = previous.count;
    if (previous.key === undefined) delete process.env.GIT_CONFIG_KEY_0;
    else process.env.GIT_CONFIG_KEY_0 = previous.key;
    if (previous.value === undefined) delete process.env.GIT_CONFIG_VALUE_0;
    else process.env.GIT_CONFIG_VALUE_0 = previous.value;
  }
}

test("add lists each skill with its author and does not copy the pack again", (t) => {
  const { engine, homes } = engineFor(t);
  const first = engine.add(path.join(fixtures, "matt"));
  assert.equal(first.author, "Matt Pocock");
  assert.deepEqual(
    first.skills.map((skill) => skill.name),
    ["grill-with-docs", "tdd"],
  );
  const librarySkill = path.join(homes.packdeck, "library", "matt", "files", "skills", "tdd", "SKILL.md");
  fs.writeFileSync(librarySkill, "SENTINEL\n");
  engine.add(path.join(fixtures, "matt"));
  assert.equal(fs.readFileSync(librarySkill, "utf8"), "SENTINEL\n");
});

test("a profile can mix skills from different authors or hold a whole pack, and refuses a second same name", (t) => {
  const { engine } = engineFor(t);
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
  assert.equal(whole.profile.members.length, 1);
  assert.equal(whole.profile.members[0].skillName, undefined);
  assert.equal(whole.report, null);
  assert.throws(() => engine.addToProfile("Daily mix", "pstack", "tdd"), /already holds a skill named tdd/);
  const saved = engine.status().profiles.find((profile) => profile.name === "Daily mix");
  assert.equal(saved?.members.some((member) => member.skillName === "tdd" && member.packId === "pstack"), false);
});

test("two on profiles write both plugins and leave an off profile and unmanaged plugins alone", (t) => {
  const calls: string[] = [];
  const { engine, homes } = engineFor(t, { calls });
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
  assert.equal(claude.enabledPlugins["pstack@cursor-plugins"], true);
  const codex = fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8");
  assert.match(codex, /# keep this comment/);
  assert.match(codex, /model = "kept"/);
  const codexEol = fs.readFileSync(path.join(fixtures, "settings", "codex-config.toml"), "utf8").includes("\r\n") ? "\r\n" : "\n";
  assert.ok(codex.includes(`[plugins."pd-daily-mix@packdeck"]${codexEol}enabled = true${codexEol}`));
  assert.ok(codex.includes(`[plugins."browser@openai-bundled"]${codexEol}enabled = true${codexEol}`));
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
  assert.deepEqual(tomlStringArrayItems(grok, "plugins", "enabled").map((item) => item.value), ["pd-daily-mix", "pd-matt-pocock"]);
  assert.deepEqual(tomlStringArrayItems(grok, "plugins", "disabled").map((item) => item.value), []);
  assert.ok(fs.existsSync(path.join(homes.grok, "plugins", "pd-daily-mix", ".claude-plugin", "plugin.json")));
  assert.equal(fs.existsSync(path.join(homes.grok, "plugins", "pd-parked")), false);
  assert.match(calls.join("\n"), /claude plugin enable pd-matt-pocock@packdeck/);
  assert.match(calls.join("\n"), /agy plugin enable pd-daily-mix/);
  assert.doesNotMatch(calls.join("\n"), /grok plugin/);
});

test("a whole-pack profile switches the existing plugin on and off", (t) => {
  const calls: string[] = [];
  const { engine, homes } = engineFor(t, { calls });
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
  assert.match(codex, /\[plugins\."pstack@pstack-claude"\]\r?\nenabled = true\r?\n(?![ \t]*enabled[ \t]*=)/);
  const joined = calls.join("\n");
  assert.match(joined, /claude plugin enable pstack@cursor-plugins/);
  assert.match(joined, /claude plugin disable pd-lauren-tan@packdeck/);
  assert.equal(joined.includes("claude plugin enable pd-lauren-tan@packdeck"), false);
  engine.off("Lauren Tan");
  const off = JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")) as {
    enabledPlugins: Record<string, boolean>;
  };
  assert.equal(off.enabledPlugins["pstack@cursor-plugins"], false);
  assert.equal(engine.status().profiles.find((profile) => profile.name === "Lauren Tan")?.on, false);
});

// A profile listing its one pack whole twice still holds just that pack, so its installed plugin is the one switched on.
test("a profile listing its one pack whole twice still switches the existing plugin", (t) => {
  const { engine, homes } = engineFor(t, { calls: [] });
  engine.add(path.join(fixtures, "pstack"));
  engine.createProfile("Lauren Tan");
  engine.addToProfile("Lauren Tan", "pstack");
  const profiles = loadProfiles(homes.packdeck);
  profiles[0].members.push({ packId: "pstack" });
  saveProfiles(homes.packdeck, profiles);
  engine.on("Lauren Tan");
  const claude = JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")) as { enabledPlugins: Record<string, boolean> };
  assert.equal(claude.enabledPlugins["pstack@cursor-plugins"], true);
  assert.equal(claude.enabledPlugins["pd-lauren-tan@packdeck"], false);
});

test("a marketplace pack does not steal the switch from the plugin's own pack", (t) => {
  const { engine, homes } = engineFor(t);
  const marketplace = scratchFolder(t, "packdeck-market-");
  fs.mkdirSync(path.join(marketplace, "pstack"), { recursive: true });
  fs.copyFileSync(path.join(fixtures, "pstack", "plugin.json"), path.join(marketplace, "pstack", "plugin.json"));
  fs.cpSync(path.join(fixtures, "pstack", "skills"), path.join(marketplace, "pstack", "skills"), { recursive: true });
  const market = engine.add(marketplace, ["pstack/skills"]);
  engine.add(path.join(fixtures, "pstack"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", market.id, "blast-radius");
  engine.on("Daily mix");
  const mixed = JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")) as {
    enabledPlugins: Record<string, boolean>;
  };
  assert.equal(mixed.enabledPlugins["pstack@cursor-plugins"], true);
  engine.createProfile("pstack");
  engine.addToProfile("pstack", "pstack");
  engine.on("pstack");
  const on = JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")) as {
    enabledPlugins: Record<string, boolean>;
  };
  assert.equal(on.enabledPlugins["pstack@cursor-plugins"], true);
  assert.equal(on.enabledPlugins["pd-pstack@packdeck"], false);
});

test("turning one profile off leaves the other on and does not fetch the pack again", (t) => {
  const { engine, homes } = engineFor(t);
  engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Matt Pocock");
  engine.addToProfile("Matt Pocock", "matt");
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", "matt", "grill-with-docs");
  engine.on("Matt Pocock");
  engine.on("Daily mix");
  const librarySkill = path.join(homes.packdeck, "library", "matt", "files", "skills", "tdd", "SKILL.md");
  const before = fs.readFileSync(librarySkill, "utf8");
  engine.off("Matt Pocock");
  const claude = JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")) as {
    enabledPlugins: Record<string, boolean>;
  };
  assert.equal(claude.enabledPlugins["pd-matt-pocock@packdeck"], false);
  assert.equal(claude.enabledPlugins["pd-daily-mix@packdeck"], true);
  assert.equal(fs.readFileSync(librarySkill, "utf8"), before);
  engine.on("Matt Pocock");
  assert.equal(fs.readFileSync(librarySkill, "utf8"), before);
  const linked = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-matt-pocock", "skills", "tdd", "SKILL.md");
  assert.equal(fs.readFileSync(linked, "utf8"), before);
});

// README: Claude Code skill toggles update skillOverrides, and Packdeck does not edit skill files you already have.
test("an existing skill can be switched off for Claude Code without changing its files", (t) => {
  const { engine, homes } = engineFor(t);
  const skillDir = path.join(homes.skillRoots[0].path, "notes");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    "---\nname: notes\ndescription: A skill already on this computer.\n---\n\n# Notes\n\nkeep-me\n",
  );
  const before = engine.fingerprint();
  const scanned = engine.scan();
  assert.equal(scanned.some((skill) => skill.name === "notes" && skill.author === "already on this computer"), true);
  // Grok also reads ~/.claude/skills and has no settings switch, so a switch for every agent moves the folder
  // into ~/.packdeck/disabled; only Claude Code's own switch leaves the files where they are.
  engine.skillSwitch("notes", false, undefined, { harness: "claude" });
  const after = engine.fingerprint();
  assert.equal(after.hash, before.hash);
  assert.equal(fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf8").includes("keep-me"), true);
  const claude = JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")) as {
    skillOverrides: Record<string, string>;
  };
  assert.equal(claude.skillOverrides.notes, "off");
  const geminiSkills = JSON.parse(fs.readFileSync(path.join(homes.gemini, "skills.json"), "utf8")) as { exclude: string[] };
  assert.deepEqual(geminiSkills.exclude, ["kept-out"]);
  const grok = fs.readFileSync(path.join(homes.grok, "config.toml"), "utf8");
  assert.doesNotMatch(grok, /disabled = \["notes"\]/);
});

test("restore returns only Packdeck entries and leaves unrelated settings", (t) => {
  const { engine, homes } = engineFor(t);
  const claudeBefore = fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8");
  const codexBefore = fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8");
  const geminiBefore = fs.readFileSync(path.join(homes.gemini, "config.json"), "utf8");
  const grokBefore = fs.readFileSync(path.join(homes.grok, "config.toml"), "utf8");
  engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Matt Pocock");
  engine.addToProfile("Matt Pocock", "matt");
  engine.on("Matt Pocock");
  engine.off("Matt Pocock");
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

test("a settings file changed before the write is left untouched", (t) => {
  const { engine, homes } = engineFor(t, {
    beforeWrite(file) {
      if (file.endsWith(`${path.sep}.claude${path.sep}settings.json`)) fs.appendFileSync(file, "\n");
    },
  });
  engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Matt Pocock");
  engine.addToProfile("Matt Pocock", "matt");
  assert.throws(() => engine.on("Matt Pocock"), /settings.json was not written/);
  const text = fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8");
  assert.equal(text.includes("pd-matt-pocock"), false);
  assert.equal(text.includes('"theme": "dark"'), true);
  assert.equal(engine.status().profiles.find((profile) => profile.name === "Matt Pocock")?.on, false);
});

test("same-name skills in two on profiles are flagged", (t) => {
  const { engine } = engineFor(t);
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

test("read lists a skill's files and shows the text without writing", (t) => {
  const { engine, homes } = engineFor(t);
  engine.add(path.join(fixtures, "ub"));
  const before = fs.readFileSync(path.join(homes.packdeck, "library", "ub", "files", "skills", "ub-mode", "SKILL.md"), "utf8");
  const listed = engine.read("ub", "ub-mode");
  assert.deepEqual(listed.files, ["SKILL.md"]);
  const shown = engine.read("ub", "ub-mode", "SKILL.md");
  assert.equal(shown.text, before);
  assert.equal(fs.readFileSync(path.join(homes.packdeck, "library", "ub", "files", "skills", "ub-mode", "SKILL.md"), "utf8"), before);
  assert.throws(() => engine.read("ub", "ub-mode", "../plugin.json"), /outside the skill/);
});

test("the command line add prints the author", (t) => {
  const root = scratchFolder(t, "packdeck-cli-");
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

test("add accepts a GitHub link and reads only the named skill folder", (t) => {
  const link = parseSource("https://github.com/cursor/plugins/tree/main/pstack");
  assert.equal(link.id, "cursor/plugins/pstack");
  assert.equal(link.subpath, "pstack");
  assert.equal(link.branch, "main");
  assert.equal(parseSource("https://github.com/cursor/plugins/").id, "cursor/plugins");
  assert.equal(parseSource("https://github.com/cursor/plugins?tab=readme-ov-file").id, "cursor/plugins");
  assert.equal(parseSource("https://github.com/cursor/plugins#readme").id, "cursor/plugins");
  assert.equal(parseSource("https://github.com/cursor/plugins/tree/main").branch, "main");
  assert.equal(parseSource("https://github.com/cursor/plugins/tree/main").subpath, null);
  assert.equal(parseSource("git@github.com:mattpocock/skills.git").id, "mattpocock/skills");
  const { engine } = engineFor(t);
  const root = path.join(fixtures, "lauren");
  const wide = engine.add(root);
  assert.ok(wide.installedPluginNames.includes("github"));
  assert.equal(wide.skills.find((skill) => skill.name === "blast-radius")?.author, "Lauren Tan");
  assert.equal(wide.skills.find((skill) => skill.name === "not-this")?.author, "Cursor");
  const pack = engine.add(root, ["pstack/skills"]);
  assert.equal(pack.author, "Lauren Tan");
  assert.deepEqual(pack.installedPluginNames, ["pstack"]);
  assert.deepEqual(pack.skills.map((skill) => skill.name), ["blast-radius"]);
  engine.createProfile("Kept");
  engine.addToProfile("Kept", pack.id, "blast-radius");
  assert.throws(() => engine.add(root, ["elsewhere"]), /holds/);
  assert.throws(() => engine.add(path.join(fixtures, "ub"), ["../outside"]), /outside the pack/);
});

test("a link to a folder reads that folder and not the rest of the repository", (t) => {
  const root = scratchFolder(t, "packdeck-link-");
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, "pstack", "skills", "blast-radius"), { recursive: true });
  fs.mkdirSync(path.join(repo, "other"), { recursive: true });
  fs.writeFileSync(path.join(repo, "plugin.json"), JSON.stringify({ name: "github", author: { name: "Cursor" } }));
  fs.writeFileSync(path.join(repo, "pstack", "plugin.json"), JSON.stringify({ name: "pstack", author: { name: "Lauren Tan" } }));
  fs.writeFileSync(path.join(repo, "pstack", "skills", "blast-radius", "SKILL.md"), "---\nname: blast-radius\ndescription: one\n---\n\n# Blast\n");
  fs.writeFileSync(path.join(repo, "other", "SKILL.md"), "---\nname: other\ndescription: no\n---\n\n# Other\n");
  execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["add", "."], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["-c", "user.email=packdeck@example.com", "-c", "user.name=Packdeck", "commit", "-m", "init"], { cwd: repo, stdio: "pipe" });
  withGitHub(repo, "https://github.com/cursor/plugins.git", () => {
    const { engine } = engineFor(t);
    const pack = engine.add("https://github.com/cursor/plugins/tree/main/pstack");
    assert.equal(pack.author, "Lauren Tan");
    assert.deepEqual(pack.installedPluginNames, ["pstack"]);
    assert.deepEqual(pack.skills.map((skill) => skill.name), ["blast-radius"]);
  });
});

test("a skill file link, a commit, and a slashed branch read that version", (t) => {
  const root = scratchFolder(t, "packdeck-ref-");
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, "skills", "pdf"), { recursive: true });
  fs.mkdirSync(path.join(repo, "skills", "other"), { recursive: true });
  fs.mkdirSync(path.join(repo, "name", "skills", "wrong"), { recursive: true });
  fs.writeFileSync(path.join(repo, "README.md"), "# Read me\n");
  fs.writeFileSync(path.join(repo, "skills", "pdf", "SKILL.md"), "---\nname: pdf\ndescription: first\n---\n\n# First\n");
  fs.writeFileSync(path.join(repo, "skills", "other", "SKILL.md"), "---\nname: other\ndescription: no\n---\n\n# Other\n");
  fs.writeFileSync(path.join(repo, "name", "skills", "wrong", "SKILL.md"), "---\nname: wrong\ndescription: no\n---\n\n# Wrong\n");
  execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["config", "uploadpack.allowReachableSHA1InWant", "true"], { cwd: repo, stdio: "pipe" });
  commitRepo(repo, "first");
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(repo, "skills", "pdf", "SKILL.md"), "---\nname: pdf\ndescription: second\n---\n\n# Second\n");
  commitRepo(repo, "second");
  execFileSync("git", ["checkout", "-b", "feature/name"], { cwd: repo, stdio: "pipe" });
  fs.mkdirSync(path.join(repo, "skills", "right"), { recursive: true });
  fs.writeFileSync(path.join(repo, "skills", "right", "SKILL.md"), "---\nname: right\ndescription: branch\n---\n\n# Right\n");
  commitRepo(repo, "branch");
  execFileSync("git", ["checkout", "main"], { cwd: repo, stdio: "pipe" });
  withGitHub(repo, "https://github.com/acme/pack.git", () => {
    const { engine, homes } = engineFor(t);
    const file = engine.add("https://github.com/acme/pack/blob/main/skills/other/SKILL.md");
    assert.deepEqual(file.skills.map((skill) => skill.name), ["other"]);
    assert.throws(() => engine.add("https://github.com/acme/pack/blob/main/README.md"), /is a file, not a skill/);
    const names = fs.existsSync(path.join(homes.packdeck, "library")) ? fs.readdirSync(path.join(homes.packdeck, "library")) : [];
    assert.equal(names.some((name) => name.includes("README")), false);
    const pinned = engine.add(`https://github.com/acme/pack/tree/${sha}/skills/pdf`);
    assert.match(fs.readFileSync(path.join(pinned.skills[0].directory, "SKILL.md"), "utf8"), /First/);
    const branched = engine.add("https://github.com/acme/pack/tree/feature/name");
    assert.deepEqual(branched.skills.map((skill) => skill.name), ["other", "pdf", "right", "wrong"]);
    assert.throws(() => engine.add("https://github.com/acme/pack/tree/main"), /already added/);
  });
});

test("a plain link and the default branch are the same pack", (t) => {
  const root = scratchFolder(t, "packdeck-same-");
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, "skills", "pdf"), { recursive: true });
  fs.mkdirSync(path.join(repo, "skills", "other"), { recursive: true });
  fs.writeFileSync(path.join(repo, "skills", "pdf", "SKILL.md"), "---\nname: pdf\ndescription: one\n---\n\n# Pdf\n");
  fs.writeFileSync(path.join(repo, "skills", "other", "SKILL.md"), "---\nname: other\ndescription: no\n---\n\n# Other\n");
  execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "pipe" });
  commitRepo(repo, "init");
  withGitHub(repo, "https://github.com/acme/same.git", () => {
    const { engine } = engineFor(t);
    engine.add("https://github.com/acme/same");
    const narrowed = engine.add("https://github.com/acme/same/tree/main", ["skills"]);
    assert.deepEqual(narrowed.skills.map((skill) => skill.name), ["other", "pdf"]);
    delete process.env.GIT_CONFIG_COUNT;
    delete process.env.GIT_CONFIG_KEY_0;
    delete process.env.GIT_CONFIG_VALUE_0;
    const again = engine.add("https://github.com/acme/same");
    assert.equal(again.id, "acme/same");
  });
  withGitHub(repo, "https://github.com/acme/same.git", () => {
    const { engine } = engineFor(t);
    engine.add("https://github.com/acme/same/tree/main");
    const plain = engine.add("https://github.com/acme/same", ["skills"]);
    assert.deepEqual(plain.skills.map((skill) => skill.name), ["other", "pdf"]);
  });
});

test("a named skill with identical copies is packaged once", (t) => {
  const { engine, homes, root } = engineFor(t);
  const source = path.join(root, "ponytail-pack");
  const fixture = path.join(fixtures, "ponytail", "skills", "ponytail", "SKILL.md");
  for (const folder of ["skills/ponytail", ".claude/skills/ponytail"]) {
    const directory = path.join(source, folder);
    fs.mkdirSync(directory, { recursive: true });
    fs.copyFileSync(fixture, path.join(directory, "SKILL.md"));
  }
  const pack = engine.add(source);
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", pack.id, "ponytail");
  engine.on("Daily mix");
  const skills = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily-mix", "skills");
  assert.deepEqual(fs.readdirSync(skills), ["ponytail"]);
  assert.deepEqual(fs.readFileSync(path.join(skills, "ponytail", "SKILL.md")), fs.readFileSync(fixture));
});

test("a dot-folder manifest names the plugin and the file author wins", (t) => {
  const { engine } = engineFor(t);
  const pack = engine.add(path.join(fixtures, "dotplugin"));
  assert.deepEqual(pack.installedPluginNames, ["pstack"]);
  assert.equal(pack.skills.find((skill) => skill.name === "from-file")?.author, "File Author");
  assert.equal(pack.skills.find((skill) => skill.name === "from-manifest")?.author, "Parent Author");
});

test("a folder link reads the named branch and a skill folder inside that folder", (t) => {
  const root = scratchFolder(t, "packdeck-branch-");
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, "pstack", "skills", "blast-radius"), { recursive: true });
  fs.writeFileSync(path.join(repo, "pstack", "plugin.json"), JSON.stringify({ name: "pstack", author: { name: "Lauren Tan" } }));
  fs.writeFileSync(path.join(repo, "pstack", "skills", "blast-radius", "SKILL.md"), "---\nname: blast-radius\ndescription: main\n---\n\n# Main\n");
  fs.mkdirSync(path.join(repo, "other"), { recursive: true });
  fs.writeFileSync(path.join(repo, "other", "SKILL.md"), "---\nname: other\ndescription: no\n---\n\n# Other\n");
  execFileSync("git", ["init"], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["add", "."], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["-c", "user.email=packdeck@example.com", "-c", "user.name=Packdeck", "commit", "-m", "main"], { cwd: repo, stdio: "pipe" });
  const first = execFileSync("git", ["branch", "--show-current"], { cwd: repo, encoding: "utf8" }).trim();
  execFileSync("git", ["checkout", "-b", "other"], { cwd: repo, stdio: "pipe" });
  fs.writeFileSync(path.join(repo, "pstack", "skills", "blast-radius", "SKILL.md"), "---\nname: blast-radius\ndescription: other\n---\n\n# Other branch\n");
  execFileSync("git", ["add", "."], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["-c", "user.email=packdeck@example.com", "-c", "user.name=Packdeck", "commit", "-m", "other"], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["checkout", first], { cwd: repo, stdio: "pipe" });
  withGitHub(repo, "https://github.com/cursor/plugins.git", () => {
    const { engine } = engineFor(t);
    const pack = engine.add("https://github.com/cursor/plugins/tree/other/pstack", ["skills"]);
    assert.equal(pack.author, "Lauren Tan");
    assert.deepEqual(pack.skills.map((skill) => skill.name), ["blast-radius"]);
    assert.match(fs.readFileSync(path.join(pack.skills[0].directory, "SKILL.md"), "utf8"), /Other branch/);
  });
});

test("a named skill is refused when its copies differ", (t) => {
  const { engine } = engineFor(t);
  const root = scratchFolder(t, "packdeck-differ-");
  fs.mkdirSync(path.join(root, "skills", "ponytail"), { recursive: true });
  fs.mkdirSync(path.join(root, ".openclaw", "skills", "ponytail"), { recursive: true });
  fs.writeFileSync(path.join(root, "skills", "ponytail", "SKILL.md"), "---\nname: ponytail\ndescription: generic\n---\n\n# Generic\n");
  fs.writeFileSync(path.join(root, ".openclaw", "skills", "ponytail", "SKILL.md"), "---\nname: ponytail\ndescription: openclaw\n---\n\n# OpenClaw\n");
  const pack = engine.add(root);
  engine.createProfile("Daily mix");
  assert.throws(() => engine.addToProfile("Daily mix", pack.id, "ponytail"), /skills\/ponytail/);
});

test("a skill name with a colon can be linked on Windows", (t) => {
  const { engine, homes } = engineFor(t);
  const root = scratchFolder(t, "packdeck-colon-");
  fs.mkdirSync(path.join(root, "skills", "ak-advise"), { recursive: true });
  fs.writeFileSync(path.join(root, "skills", "ak-advise", "SKILL.md"), "---\nname: ak:advise\ndescription: colon\n---\n\n# Advise\n");
  const pack = engine.add(root);
  engine.createProfile("Existing");
  engine.addToProfile("Existing", pack.id, "ak:advise");
  engine.on("Existing");
  const link = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-existing", "skills", "ak-advise");
  assert.equal(fs.existsSync(link), true);
  engine.off("Existing");
});

test("two skills that link to the same folder cannot share a profile", (t) => {
  const { engine } = engineFor(t);
  const root = scratchFolder(t, "packdeck-linkname-");
  for (const name of ["ak:advise", "ak-advise"]) {
    const folder = path.join(root, "skills", name.replace(":", "-") + (name.includes(":") ? "-colon" : ""));
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}\n---\n\n# ${name}\n`);
  }
  const pack = engine.add(root);
  engine.createProfile("Existing");
  assert.throws(() => engine.addToProfile("Existing", pack.id), /ak-advise/);
});

test("restore removes a settings file Packdeck created", (t) => {
  const { engine, homes } = engineFor(t);
  const skills = path.join(homes.gemini, "skills.json");
  fs.rmSync(skills);
  engine.add(path.join(fixtures, "matt"));
  engine.skillSwitch("tdd", false, "matt");
  assert.equal(fs.existsSync(skills), true);
  engine.restore();
  assert.equal(fs.existsSync(skills), false);
});

test("a profile that holds a whole pack beside another member switches the installed plugin", (t) => {
  const { engine, homes } = engineFor(t, { calls: [] });
  engine.add(path.join(fixtures, "pstack"));
  engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Both");
  engine.addToProfile("Both", "pstack");
  engine.addToProfile("Both", "matt", "grill-with-docs");
  engine.on("Both");
  const on = JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")) as {
    enabledPlugins: Record<string, boolean>;
  };
  assert.equal(on.enabledPlugins["pstack@cursor-plugins"], false);
  assert.equal(on.enabledPlugins["pd-both@packdeck"], true);
  engine.off("Both");
  const off = JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")) as {
    enabledPlugins: Record<string, boolean>;
  };
  assert.equal(off.enabledPlugins["pstack@cursor-plugins"], false);
  assert.equal(off.enabledPlugins["pd-both@packdeck"], false);
});

test("single-skill-switch off leaves an installed plugin as it was", (t) => {
  const { engine, homes } = engineFor(t);
  engine.add(path.join(fixtures, "pstack"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", "pstack", "blast-radius");
  engine.on("Daily mix");
  assert.equal(engine.status().singleSkillSwitch, "off");
  const claude = JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")) as {
    enabledPlugins: Record<string, boolean>;
  };
  assert.equal(claude.enabledPlugins["pstack@cursor-plugins"], true);
});

test("single-skill-switch on turns an installed plugin off unless a whole-pack profile is on", (t) => {
  const { engine, homes } = engineFor(t);
  engine.add(path.join(fixtures, "pstack"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", "pstack", "blast-radius");
  engine.on("Daily mix");
  engine.setSingleSkillSwitch(true);
  assert.equal(engine.status().singleSkillSwitch, "on");
  const switched = JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")) as {
    enabledPlugins: Record<string, boolean>;
  };
  assert.equal(switched.enabledPlugins["pstack@cursor-plugins"], false);
  engine.createProfile("pstack");
  engine.addToProfile("pstack", "pstack");
  engine.on("pstack");
  const on = JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")) as {
    enabledPlugins: Record<string, boolean>;
  };
  assert.equal(on.enabledPlugins["pstack@cursor-plugins"], true);
  engine.off("pstack");
  const off = JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")) as {
    enabledPlugins: Record<string, boolean>;
  };
  assert.equal(off.enabledPlugins["pstack@cursor-plugins"], false);
});

test("turning single-skill-switch off restores the installed plugin's original state", (t) => {
  const calls: string[] = [];
  const { engine, homes } = engineFor(t, { calls });
  const geminiPath = path.join(homes.gemini, "config.json");
  const geminiBefore = JSON.parse(fs.readFileSync(geminiPath, "utf8"));
  geminiBefore.plugins.pstack = { enabled: true, note: "kept" };
  fs.writeFileSync(geminiPath, JSON.stringify(geminiBefore));
  engine.add(path.join(fixtures, "pstack"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", "pstack", "blast-radius");
  engine.on("Daily mix");
  engine.setSingleSkillSwitch(true);
  const disabled = JSON.parse(fs.readFileSync(geminiPath, "utf8"));
  assert.equal(disabled.plugins.pstack.enabled, false);
  calls.length = 0;
  engine.setSingleSkillSwitch(false);
  const claude = JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")) as { enabledPlugins: Record<string, boolean> };
  assert.equal(claude.enabledPlugins["pstack@cursor-plugins"], true);
  const codex = fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8");
  assert.match(codex, /\[plugins\."pstack@pstack-claude"\]\r?\nenabled = true\r?\n(?![ \t]*enabled[ \t]*=)/);
  assert.deepEqual(JSON.parse(fs.readFileSync(geminiPath, "utf8")).plugins.pstack, { enabled: true, note: "kept" });
  assert.match(calls.join("\n"), /claude plugin enable pstack@cursor-plugins/);
  assert.match(calls.join("\n"), /agy plugin enable pstack/);
});

// An installed Antigravity plugin has its own folder; a profile that takes it over still switches its setting, and
// restore puts that setting back, since only a profile's generated copy is guarded as Packdeck's.
test("an installed Antigravity plugin with its folder present is switched and restored", (t) => {
  const calls: string[] = [];
  const { engine, homes } = engineFor(t, { calls });
  const geminiPath = path.join(homes.gemini, "config.json");
  const geminiBefore = JSON.parse(fs.readFileSync(geminiPath, "utf8"));
  geminiBefore.plugins.pstack = { enabled: true, note: "kept" };
  fs.writeFileSync(geminiPath, JSON.stringify(geminiBefore));
  fs.mkdirSync(path.join(homes.gemini, "plugins", "pstack"), { recursive: true });
  fs.copyFileSync(path.join(fixtures, "pstack", "plugin.json"), path.join(homes.gemini, "plugins", "pstack", "plugin.json"));
  engine.add(path.join(fixtures, "pstack"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", "pstack", "blast-radius");
  engine.on("Daily mix");
  engine.setSingleSkillSwitch(true);
  assert.equal(JSON.parse(fs.readFileSync(geminiPath, "utf8")).plugins.pstack.enabled, false);
  assert.match(calls.join("\n"), /agy plugin disable pstack/);
  engine.restore();
  assert.deepEqual(JSON.parse(fs.readFileSync(geminiPath, "utf8")).plugins.pstack, { enabled: true, note: "kept" });
});

test("restore keeps a blank line at the end of a settings file", (t) => {
  const { engine, homes } = engineFor(t);
  const file = path.join(homes.codex, "config.toml");
  const before = fs.readFileSync(file, "utf8") + "\n";
  fs.writeFileSync(file, before);
  engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Matt Pocock");
  engine.addToProfile("Matt Pocock", "matt");
  engine.on("Matt Pocock");
  engine.off("Matt Pocock");
  engine.restore();
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("Claude settings use a directory marketplace and do not rewrite the plugin registry", (t) => {
  const { engine, homes } = engineFor(t);
  engine.add(path.join(fixtures, "ub"));
  engine.createProfile("Uncle Bob");
  engine.addToProfile("Uncle Bob", "ub");
  engine.on("Uncle Bob");
  const settings = JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")) as {
    extraKnownMarketplaces: { packdeck: { source: { source: string; path: string } } };
  };
  assert.equal(settings.extraKnownMarketplaces.packdeck.source.source, "directory");
  assert.equal(fs.existsSync(path.join(homes.claude, "plugins", "installed_plugins.json")), false);
  assert.equal(fs.existsSync(path.join(homes.claude, "plugins", "known_marketplaces.json")), false);
  const state = JSON.parse(fs.readFileSync(path.join(homes.packdeck, "state.json"), "utf8"));
  const codexBackup = state.files[path.join(homes.codex, "config.toml")].backup;
  assert.equal(fs.readFileSync(codexBackup, "utf8"), fs.readFileSync(path.join(fixtures, "settings", "codex-config.toml"), "utf8"));
  const grokBackup = state.files[path.join(homes.grok, "config.toml")].backup;
  assert.equal(fs.readFileSync(grokBackup, "utf8"), fs.readFileSync(path.join(fixtures, "settings", "grok-config.toml"), "utf8"));
});

test("restore keeps a later entry in a section Packdeck created and a plugin note that was already there", (t) => {
  const { engine, homes } = engineFor(t);
  const codexPath = path.join(homes.codex, "config.toml");
  fs.writeFileSync(codexPath, "# keep this comment\nmodel = \"kept\"\n\n[plugins.\"pstack@pstack-claude\"]\nnote = \"kept\"\n");
  engine.add(path.join(fixtures, "pstack"));
  engine.createProfile("Lauren Tan");
  engine.addToProfile("Lauren Tan", "pstack");
  engine.on("Lauren Tan");
  const settingsPath = path.join(homes.claude, "settings.json");
  const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
    extraKnownMarketplaces: Record<string, unknown>;
  };
  settings.extraKnownMarketplaces.kept = { source: { source: "github", repo: "kept/kept" } };
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
  fs.writeFileSync(codexPath, fs.readFileSync(codexPath, "utf8").replace('note = "kept"\n', 'note = "kept"\nowner = "user"\n'));
  engine.restore();
  const restored = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
    extraKnownMarketplaces?: Record<string, unknown>;
    theme: string;
  };
  assert.equal(restored.theme, "dark");
  assert.equal(restored.extraKnownMarketplaces?.packdeck, undefined);
  assert.deepEqual(restored.extraKnownMarketplaces?.kept, { source: { source: "github", repo: "kept/kept" } });
  const codex = fs.readFileSync(codexPath, "utf8");
  assert.match(codex, /note = "kept"/);
  assert.match(codex, /owner = "user"/);
  assert.equal(codex.includes("[marketplaces.packdeck]"), false);
});

test("scan and fingerprint follow a linked skill folder", (t) => {
  const { engine, homes, root } = engineFor(t);
  const real = path.join(root, "real-notes");
  fs.mkdirSync(path.join(homes.skillRoots[0].path), { recursive: true });
  fs.mkdirSync(real, { recursive: true });
  fs.writeFileSync(path.join(real, "SKILL.md"), "---\nname: linked-notes\ndescription: A linked skill.\n---\n\nkeep\n");
  fs.symlinkSync(real, path.join(homes.skillRoots[0].path, "linked-notes"), "junction");
  assert.equal(engine.scan().some((skill) => skill.name === "linked-notes"), true);
  assert.equal(engine.fingerprint().files, 1);
});

test("skill off can name the pack, and identical copies each get a Codex entry", (t) => {
  const { engine, homes } = engineFor(t);
  engine.add(path.join(fixtures, "matt"));
  engine.add(path.join(fixtures, "pstack"));
  assert.throws(() => engine.skillSwitch("tdd", false), /--pack/);
  engine.skillSwitch("tdd", false, "pstack");
  const codex = fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8");
  assert.match(codex, /library\\pstack\\files\\skills\\tdd\\SKILL.md|library\/pstack\/files\/skills\/tdd\/SKILL.md/);
  assert.equal(codex.includes("library\\matt\\") || codex.includes("library/matt/"), false);
  const same = "---\nname: notes\ndescription: same\n---\n\nkeep\n";
  for (const root of [homes.skillRoots[0], homes.skillRoots[1]]) {
    fs.mkdirSync(path.join(root.path, "notes"), { recursive: true });
    fs.writeFileSync(path.join(root.path, "notes", "SKILL.md"), same);
  }
  engine.scan();
  engine.skillSwitch("notes", false);
  const after = fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8");
  assert.match(after, /skills\\notes\\SKILL.md|skills\/notes\/SKILL.md/);
  assert.equal(after.split("[[skills.config]]").length - 1, 2);
});

test("two profile names that share a plugin slug are refused", (t) => {
  const { engine } = engineFor(t);
  engine.createProfile("Daily mix");
  assert.throws(() => engine.createProfile("daily-mix"), /same plugin as Daily mix/);
});

test("adding a skill to a profile that is on writes that skill into the plugin", (t) => {
  const { engine, homes } = engineFor(t);
  engine.add(path.join(fixtures, "matt"));
  engine.add(path.join(fixtures, "ponytail"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", "matt", "tdd");
  engine.on("Daily mix");
  const added = engine.addToProfile("Daily mix", "ponytail", "ponytail");
  assert.equal(added.report?.effects.includes("Claude Code: run /reload-plugins"), true);
  const linked = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily-mix", "skills", "ponytail", "SKILL.md");
  assert.equal(fs.readFileSync(linked, "utf8").includes("Keep the change small"), true);
});
