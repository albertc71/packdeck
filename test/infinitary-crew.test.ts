import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { crewScanner, crewState, readCrewSkills } from "../src/infinitary-crew.ts";
import { stripAgentEnv } from "./agent-env.ts";
import { plainFolder } from "./scratch-folder.ts";

const skillText = "---\nname: release-notes\ndescription: Write release notes from reviewed changes.\n---\nGroup changes by what readers notice.\n";
const cli = path.resolve(import.meta.dirname, "../src/cli.ts");
function homeOf(t: TestContext) {
  const home = plainFolder("packdeck-crew-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}
function put(home: string, file: string, text: string, mode?: number) {
  const full = path.join(home, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text, { mode });
  return full;
}
function skill(home: string, folder: string, text = skillText) {
  return path.dirname(put(home, `${folder}/SKILL.md`, text));
}
function plugin(home: string, folder: string, manifest: object) {
  return path.dirname(path.dirname(put(home, `${folder}/.claude-plugin/plugin.json`, JSON.stringify(manifest))));
}

// PACK-312: check every layout of one shared name across two personal roots and two ordered user plugins.
// Each expected winner is an explicit table entry for absent, readable and oversized copies.
test("crew name precedence is consistent across all 81 four-copy layouts", (t) => {
  const home = homeOf(t);
  const agents = ".agents/skills/release-notes", claude = ".claude/skills/release-notes";
  const first = "plugins/toolkit/skills/release-notes", second = "plugins/writers/skills/release-notes";
  const choices = [agents, claude, first, second];
  put(home, ".claude/plugins/installed_plugins.json", JSON.stringify({ version: 2, plugins: {
    "writers@marketplace": [{ scope: "user", installPath: path.join(home, "plugins/writers") }],
    "toolkit@marketplace": [{ scope: "user", installPath: path.join(home, "plugins/toolkit") }],
  } }));
  const tooLarge = skillText.padEnd(129 * 1024);
  for (const a of [0, 1, 2]) for (const b of [0, 1, 2]) for (const c of [0, 1, 2]) for (const d of [0, 1, 2]) {
    [a, b, c, d].forEach((state, index) => {
      fs.rmSync(path.join(home, choices[index]), { recursive: true, force: true });
      if (state) skill(home, choices[index], state === 1 ? skillText : tooLarge);
    });
    const expected = a === 1 ? agents : a === 0 && b === 1 ? claude : c === 1 ? first : d === 1 ? second : undefined;
    assert.deepEqual([...readCrewSkills(home)].map(([name, copy]) => [name, copy.dir]), expected ? [["release-notes", path.join(home, expected)]] : [], JSON.stringify([a, b, c, d]));
  }
  t.diagnostic("81 layouts: first personal folder claims the name before its file is read; readable plugins only fill free names in plugin id order.");
});

// Intent: PACK-611 - crew badges read each skill folder once per refresh, and say the same as before.
// Rule (bounded check): what the crew is said to read without some folders is what it reads once they are gone.
// Every layout of one shared name over two personal roots, a marketplace plugin and a plugin in Claude's skills folder,
// each with every set of the seven folders that can go, one of them holding a whole plugin. The winner is worked out from the layout, never by the scanner.
test("bounded check: without any set of folders, the crew reads what the remaining copies give, from one reading of the disk", (t) => {
  const home = homeOf(t);
  const agents = ".agents/skills/release-notes", claude = ".claude/skills/release-notes";
  const toolkit = "plugins/toolkit", writers = ".claude/skills/writers";
  const copies = [agents, claude, `${toolkit}/skills/release-notes`, `${writers}/skills/release-notes`];
  const folders = [...copies, toolkit, writers, "plugins"];
  plugin(home, toolkit, { name: "toolkit" });
  plugin(home, writers, { name: "writers" });
  put(home, ".claude/plugins/installed_plugins.json", JSON.stringify({ version: 2, plugins: {
    "toolkit@marketplace": [{ scope: "user", installPath: path.join(home, toolkit) }],
  } }));
  // A folder whose name starts like one that goes.
  skill(home, ".agents/skills/release-notes-archive");
  const opened = new Map<string, number>();
  const count = (file: unknown) => opened.set(String(file), (opened.get(String(file)) ?? 0) + 1);
  const { readdirSync, openSync, readFileSync } = fs;
  t.mock.method(fs, "readdirSync", ((dir: never, ...rest: never[]) => { count(dir); return readdirSync(dir, ...rest); }) as typeof fs.readdirSync);
  t.mock.method(fs, "openSync", ((file: never, ...rest: [never]) => { count(file); return openSync(file, ...rest); }) as typeof fs.openSync);
  t.mock.method(fs, "readFileSync", ((file: never, ...rest: never[]) => { if (typeof file === "string") count(file); return readFileSync(file, ...rest); }) as typeof fs.readFileSync);
  const tooLarge = skillText.padEnd(129 * 1024);
  let cases = 0;
  for (let layout = 0; layout < 81; layout++) {
    const states = [27, 9, 3, 1].map((unit) => Math.floor(layout / unit) % 3);
    states.forEach((state, index) => {
      fs.rmSync(path.join(home, copies[index]), { recursive: true, force: true });
      if (state) skill(home, copies[index], state === 1 ? skillText : tooLarge);
    });
    opened.clear();
    const scan = crewScanner(home);
    for (let set = 0; set < 128; set++) {
      const gone = folders.filter((_, index) => set & (1 << index));
      const [a, b, c, d] = states.map((state, index) => gone.some((folder) => `${copies[index]}/`.startsWith(`${folder}/`)) ? 0 : state);
      const expected = a === 1 ? agents : a === 0 && b === 1 ? claude : c === 1 ? copies[2] : d === 1 ? copies[3] : undefined;
      const read = scan(new Set(gone.map((folder) => path.join(home, folder))));
      assert.equal(read.get("release-notes")?.dir, expected && path.join(home, expected), JSON.stringify({ states, gone }));
      assert.ok(read.has("release-notes-archive"));
      cases++;
    }
    assert.ok(opened.size > 4);
    assert.deepEqual([...opened].filter(([, times]) => times > 1), [], "each folder and file is read once for all the questions");
  }
  assert.equal(cases, 10368);
});

// PACK-312: reserved, hidden and nested folders cannot take a slot. Unreadable-size slots still count toward 256.
test("crew reads direct names, follows links, and applies the folder cutoff before reading files", (t) => {
  const home = homeOf(t);
  skill(home, ".agents/skills/.hidden");
  skill(home, ".agents/skills/infinitary-axi");
  skill(home, ".agents/skills/campaigns/nested-release-notes");
  const target = skill(home, "checkout/release-review");
  const linked = path.join(home, ".agents/skills/a-release-review");
  fs.symlinkSync(target, linked, "junction");
  const boundary = skill(home, ".agents/skills/b-boundary", skillText.padEnd(128 * 1024));
  skill(home, ".agents/skills/c-oversize", skillText.padEnd(129 * 1024));
  skill(home, ".claude/skills/c-oversize");
  const numbered = Array.from({ length: 254 }, (_, i) => `check-release-${String(i).padStart(3, "0")}`);
  for (const name of numbered) skill(home, `.agents/skills/${name}`);
  skill(home, ".claude/skills/a-priority-is-root-first");
  const read = readCrewSkills(home);
  assert.equal(read.get("a-release-review")?.dir, linked);
  assert.equal(read.get("b-boundary")?.dir, boundary);
  assert.deepEqual([...read.keys()], ["a-release-review", "b-boundary", ...numbered.slice(0, 253)]);
  t.diagnostic("255 readable skills: the oversized file took one of 256 direct names; the last shared name and the Claude fallback stayed out.");
});

// PACK-312: only user-scope Claude plugins are considered; the individual agent skill overrides are not crew switches.
test("packdeck harnesses reports crew plugin defaults, named skill paths and folder counts without writing agent settings", (t) => {
  const home = homeOf(t);
  skill(home, ".agents/skills/release-notes");
  skill(home, ".claude/skills/release-notes");
  const on = plugin(home, "cache/quality", { name: "quality", defaultEnabled: false, skills: ["./checks/review"] });
  skill(home, "cache/quality/checks/review");
  skill(home, "cache/quality/skills/release-notes");
  const defaultOn = plugin(home, "cache/writing", { name: "writing" });
  skill(home, "cache/writing");
  const defaultOff = plugin(home, "cache/preflight", { name: "preflight", defaultEnabled: false });
  skill(home, "cache/preflight/skills/validate");
  const off = plugin(home, "cache/style", { name: "style" });
  skill(home, "cache/style/skills/format");
  const project = plugin(home, "cache/project", { name: "project" });
  skill(home, "cache/project/skills/plan");
  plugin(home, ".claude/skills/checklist", { name: "checklist", defaultEnabled: false });
  skill(home, ".claude/skills/checklist/skills/check-steps");
  fs.symlinkSync(skill(home, "external/audit"), path.join(on, "skills", "external"), "junction");
  const installed = put(home, ".claude/plugins/installed_plugins.json", JSON.stringify({ version: 2, plugins: {
    "quality@work": [{ scope: "user", installPath: on }], "writing@work": [{ scope: "user", installPath: defaultOn }],
    "preflight@work": [{ scope: "user", installPath: defaultOff }], "style@work": [{ scope: "user", installPath: off }],
    "project@work": [{ scope: "project", installPath: project }],
  } }));
  const settings = put(home, ".claude/settings.json", JSON.stringify({ enabledPlugins: { "quality@work": true, "style@work": false }, skillOverrides: { "release-notes": "off" } }));
  const codex = put(home, ".codex/config.toml", `[[skills.config]]\npath = ${JSON.stringify(path.join(home, ".agents/skills/release-notes/SKILL.md"))}\nenabled = false\n`);
  const pi = put(home, ".pi/agent/settings.json", JSON.stringify({ skills: ["-release-notes"] }));
  const grok = put(home, ".grok/config.toml", '[skills]\ndisabled = ["release-notes"]\n');
  const roots = [settings, installed, codex, pi, grok];
  const before = roots.map((file) => fs.readFileSync(file));
  const run = (...args: string[]) => {
    const env = { ...stripAgentEnv(), HOME: home, USERPROFILE: home, PACKDECK_HOME: path.join(home, ".packdeck"), PACKDECK_REGISTER_CLI: "0", XDG_CONFIG_HOME: path.join(home, ".config"), APPDATA: path.join(home, "AppData", "Roaming") };
    const result = spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.deepEqual([...readCrewSkills(home)].map(([name, copy]) => [name, copy.plugin?.id ?? copy.folder]), [
    ["release-notes", "~/.agents/skills"], ["check-steps", "checklist@skills-dir"], ["review", "quality@work"], ["writing", "writing@work"],
  ]);
  assert.match(run("harnesses"), /Infinitary crew .*badges off in Packdeck/);
  run("plugins", "on", "agent:infinitary-crew");
  const line = run("harnesses").split("\n").find((line) => line.startsWith("Infinitary crew"));
  assert.equal(line, "Infinitary crew (shows only)  ~/.agents/skills, ~/.claude/skills  ·  3 Claude Code plugins; 4 skills read");
  assert.deepEqual(roots.map((file) => fs.readFileSync(file)), before);
  t.diagnostic(line);
});

// PACK-312's two source choices: only Ask may run the local command; absence, refusal and timeout never imply On.
test("crew source invokes only the exact Infinitary settings read and reports unavailable answers", { skip: process.platform === "win32" && "the 0.8.18 personal command has no native Windows launcher" }, (t) => {
  const home = homeOf(t);
  const bin = path.join(home, "bin");
  const log = path.join(home, "requests");
  const channel = "inf:settings:personal-resources:get";
  put(home, "bin/infinitary-axi", `#!/bin/sh\nprintf '%s\\n' "$*" >> "$HOME/requests"\ncase "$REPLY" in\n  deny) printf 'error: Refused\\ncode: REFUSED\\n'; exit 1;;\n  timeout) exec /bin/sleep 10;;\n  *) printf '%s\\n' "$REPLY";;\nesac\n`, 0o755);
  const env = { PATH: bin, HOME: home, REPLY: JSON.stringify({ channel, value: true }) };
  const ask = { enabled: true, settings: { source: "ask-infinitary" } };
  assert.equal(crewState({ ...ask, enabled: false }, home, env), "hidden");
  assert.equal(crewState({ enabled: true, settings: {} }, home, env), "on");
  assert.equal(fs.existsSync(log), false);
  assert.equal(crewState(ask, home, env), "on");
  assert.equal(crewState(ask, home, { ...env, REPLY: JSON.stringify({ channel, value: false }) }), "off");
  assert.equal(crewState(ask, home, { ...env, REPLY: "deny" }), "unknown");
  assert.equal(crewState(ask, home, { ...env, REPLY: "timeout" }), "unknown");
  assert.equal(crewState(ask, home, { ...env, PATH: path.join(home, "missing") }), "unknown");
  const requests = fs.readFileSync(log, "utf8").trimEnd().split("\n");
  assert.deepEqual(requests, Array(4).fill(`api ${channel} --json`));
  t.diagnostic(`Only Ask invoked the command: ${requests[0]}. False stayed off; refusal, timeout and missing command stayed unknown.`);
});
