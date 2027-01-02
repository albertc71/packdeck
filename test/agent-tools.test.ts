import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openAccounts } from "../src/accounts.ts";
import { builtinPackFiles, PACKDECK_TOOLS_ID } from "../src/builtin-packs.ts";
import type { DraftRequest } from "../src/draft-requests.ts";
import { engineFromEnv, openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { codexAccess, providerStandIn, replying } from "./provider-stand-in.ts";

// Intent: the captain asked that people can prompt their own AI subscription to build the skills and plugins they
// need, with the tools and prompts built in. The approved plan's agent-tools part sets the rules tested here: a
// built-in packdeck-tools pack with a packdeck-build skill is switched on through a normal profile, so the person's
// own agent stages a build draft, writes its files, checks them and hands the draft over; a draft an agent made
// cannot be saved from a shell without an interactive terminal, only by a person. The captain then chose, on the
// review of this part, that every build draft made through the packdeck command counts as agent-made, and that each
// person picks in the app's Settings whether such a draft saves only by the app's Save (the default) or also by its
// typed name in their own terminal, a setting no packdeck command changes.

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/cli.ts");
const agyStandIn = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "agy-stand-in.mjs");

function workspace(t: import("node:test").TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-agent-tools-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, PACKDECK_HOME: path.join(dir, "library"), PACKDECK_CLAUDE_HOME: path.join(dir, "claude"), PACKDECK_CODEX_HOME: path.join(dir, "codex"), PACKDECK_GEMINI_HOME: path.join(dir, "gemini"), PACKDECK_GROK_HOME: path.join(dir, "grok"), PACKDECK_AGENTS_SKILLS: path.join(dir, "agents"), PACKDECK_GEMINI_SKILLS: path.join(dir, "gemini-skills"), PACKDECK_CURSOR_SKILLS: path.join(dir, "cursor"), PACKDECK_CURSOR_SYSTEM_SKILLS: path.join(dir, "cursor-system"), PACKDECK_PI_SKILLS: path.join(dir, "pi"), PACKDECK_REGISTER_CLI: "0" };
  return { dir, env, home: env.PACKDECK_HOME, engine: engineFromEnv(env) };
}

// The test's child processes get pipes, never a terminal, as an agent's shell does.
function run(env: NodeJS.ProcessEnv, ...args: string[]) {
  return spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", cli, ...args], { encoding: "utf8", env, stdio: ["pipe", "pipe", "pipe"] });
}

const SKILL_MD = "---\nname: release-notes\ndescription: Writes release notes from the git log. Use when preparing a release.\n---\n\n# Release notes\n\nRead the git log since the last tag and group changes by type.\n";

function writeFolder(root: string, files: Record<string, string | Buffer>) {
  for (const [relative, text] of Object.entries(files)) {
    const file = path.join(root, ...relative.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return root;
}

function draftJson(home: string, id: string) {
  return JSON.parse(fs.readFileSync(path.join(home, "drafts", id, "draft.json"), "utf8"));
}

function libraryIds(home: string): string[] {
  const root = path.join(home, "library");
  return fs.existsSync(root) ? fs.readdirSync(root).sort() : [];
}

test("the packdeck command adds the built-in packdeck-tools pack from Packdeck's own text, and a profile holding it puts packdeck-build and packdeck-change into the profile plugin", (t) => {
  const { env, home } = workspace(t);
  const files = builtinPackFiles(PACKDECK_TOOLS_ID)!;
  const added = run(env, "add", PACKDECK_TOOLS_ID, "--json");
  assert.equal(added.status, 0, added.stderr);
  const pack = JSON.parse(added.stdout);
  assert.equal(pack.id, PACKDECK_TOOLS_ID);
  assert.equal(pack.author, "Packdeck");
  assert.deepEqual(pack.skills.map((skill: { name: string }) => skill.name).sort(), ["packdeck-build", "packdeck-change"]);
  for (const name of ["packdeck-build", "packdeck-change"]) {
    assert.equal(fs.readFileSync(path.join(home, "library", "builtin--packdeck-tools", "files", name, "SKILL.md"), "utf8"), files[`${name}/SKILL.md`]);
  }
  assert.equal(run(env, "add", PACKDECK_TOOLS_ID, "--skills", "packdeck-build").stderr.trim(), "a built-in pack is added whole; it takes no --skills");
  assert.match(run(env, "add", "builtin:no-such-pack").stderr, /^unknown built-in pack builtin:no-such-pack/);
  for (const step of [["profile", "create", "Agent tools"], ["profile", "add", "Agent tools", "--pack", PACKDECK_TOOLS_ID], ["on", "Agent tools"]]) {
    const result = run(env, ...step, "--json");
    assert.equal(result.status, 0, result.stderr);
  }
  const plugin = path.join(home, "generated", "marketplace", "plugins", "pd-agent-tools");
  assert.deepEqual(fs.readdirSync(path.join(plugin, "skills")).sort(), ["packdeck-build", "packdeck-change"]);
  for (const name of ["packdeck-build", "packdeck-change"]) assert.equal(fs.readFileSync(path.join(plugin, "skills", name, "SKILL.md"), "utf8"), files[`${name}/SKILL.md`]);
});

test("adding the built-in pack again leaves an up-to-date copy alone and replaces an older copy with the shipped text", (t) => {
  const { home, engine } = workspace(t);
  const first = engine.add(PACKDECK_TOOLS_ID) as { version: string; updated?: boolean };
  assert.equal(first.updated, undefined);
  const record = path.join(home, "library", "builtin--packdeck-tools", "pack.json");
  const skillFile = path.join(home, "library", "builtin--packdeck-tools", "files", "packdeck-build", "SKILL.md");
  const saved = fs.readFileSync(record, "utf8");
  assert.equal((engine.add(PACKDECK_TOOLS_ID) as { updated?: boolean }).updated, undefined);
  assert.equal(fs.readFileSync(record, "utf8"), saved);
  // An older Packdeck's copy: another version, other text, and only the packdeck-build skill.
  fs.writeFileSync(record, saved.replace(first.version, "0".repeat(64)));
  fs.writeFileSync(skillFile, "---\nname: packdeck-build\ndescription: An older text.\n---\n");
  fs.rmSync(path.join(home, "library", "builtin--packdeck-tools", "files", "packdeck-change"), { recursive: true });
  const refreshed = engine.add(PACKDECK_TOOLS_ID) as { version: string; updated?: boolean; skills: { name: string }[] };
  assert.equal(refreshed.updated, true);
  assert.equal(refreshed.version, first.version);
  assert.equal(fs.readFileSync(skillFile, "utf8"), builtinPackFiles(PACKDECK_TOOLS_ID)!["packdeck-build/SKILL.md"]);
  assert.deepEqual(refreshed.skills.map((skill) => skill.name).sort(), ["packdeck-build", "packdeck-change"]);
  assert.equal(fs.readFileSync(path.join(home, "library", "builtin--packdeck-tools", "files", "packdeck-change", "SKILL.md"), "utf8"), builtinPackFiles(PACKDECK_TOOLS_ID)!["packdeck-change/SKILL.md"]);
  assert.deepEqual(libraryIds(home), ["builtin--packdeck-tools"]);
  assert.deepEqual(fs.readdirSync(home).filter((name) => name.startsWith(".builtin")), []);
});

test("the shipped packdeck-build and packdeck-change skills pass Packdeck's own built-in checks with no finding", (t) => {
  const { dir, engine } = workspace(t);
  const staged = engine.stageFolder(writeFolder(path.join(dir, "shipped"), builtinPackFiles(PACKDECK_TOOLS_ID)!)) as { id: string; checks: { blocked: boolean; findings: { rule: string; file: string | null }[] } };
  assert.equal(staged.checks.blocked, false);
  assert.deepEqual(staged.checks.findings.map((finding) => `${finding.rule} ${finding.file}`), []);
});

test("validate --folder takes a skill folder an agent wrote as the build reply, and refuses a folder with a link, an oversized or non-UTF-8 file, or more than the skill's folder, keeping the earlier preview", (t) => {
  const { dir, env, home } = workspace(t);
  const staged = run(env, "stage", "build", "--text", "A skill that writes release notes", "--for", "claude", "--json");
  assert.equal(staged.status, 0, staged.stderr);
  const id = JSON.parse(staged.stdout).id as string;
  const good = writeFolder(path.join(dir, "good"), { "release-notes/SKILL.md": SKILL_MD, "release-notes/reference/format.md": "# Format\n\nOne heading per change type.\n" });
  const validated = run(env, "validate", id, "--folder", good, "--json");
  assert.equal(validated.status, 0, validated.stderr);
  const preview = JSON.parse(validated.stdout).preview;
  assert.equal(preview.name, "release-notes");
  assert.equal(preview.description, "Writes release notes from the git log. Use when preparing a release.");
  assert.equal(preview.checks.blocked, false);
  const before = fs.readFileSync(path.join(home, "drafts", id, "draft.json"), "utf8");
  const refused = (folder: string, expectedStatus = 64) => {
    const result = run(env, "validate", id, "--folder", folder);
    assert.equal(result.status, expectedStatus);
    assert.equal(fs.readFileSync(path.join(home, "drafts", id, "draft.json"), "utf8"), before);
    return result.stderr.trim();
  };
  const linked = writeFolder(path.join(dir, "linked"), { "release-notes/SKILL.md": SKILL_MD });
  const outside = writeFolder(path.join(dir, "outside"), { "secret.md": "not for the draft\n" });
  // A junction needs no administrator on Windows and is a plain directory link elsewhere.
  fs.symlinkSync(outside, path.join(linked, "release-notes", "more"), "junction");
  assert.equal(refused(linked, 4), "invalid folder: it holds a link or another entry that is not a plain file or folder; write plain files only");
  const big = writeFolder(path.join(dir, "big"), { "release-notes/SKILL.md": SKILL_MD, "release-notes/big.md": "x".repeat(128 * 1024 + 1) });
  // Sorted by path as text, SKILL.md comes before big.md: uppercase letters sort before lowercase ones.
  assert.equal(refused(big), "invalid folder: files[1] is over 131072 bytes");
  const binary = writeFolder(path.join(dir, "binary"), { "release-notes/SKILL.md": SKILL_MD, "release-notes/notes.md": Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]) });
  assert.equal(refused(binary), "invalid folder: files[1] is not UTF-8 text");
  const two = writeFolder(path.join(dir, "two"), { "release-notes/SKILL.md": SKILL_MD, "README.md": "# Notes\n" });
  assert.equal(refused(two), "invalid folder: a skill folder holds one folder, named for the skill, and nothing beside it");
  const nameless = writeFolder(path.join(dir, "nameless"), { "release-notes/SKILL.md": "# Release notes\n" });
  assert.equal(refused(nameless), "invalid folder: the skill's SKILL.md needs a description in its front matter");
  assert.equal(refused(path.join(dir, "missing"), 3), "invalid folder: this computer cannot open the folder (ENOENT)");
  assert.equal(run(env, "validate", id).stderr.trim(), "validate needs --draft <json-file> or --folder <folder>");
});

test("validate --folder reads a plugin's name and description from its manifest", (t) => {
  const { dir, env } = workspace(t);
  const id = JSON.parse(run(env, "stage", "build", "--text", "Release helpers", "--kind", "plugin", "--json").stdout).id as string;
  const manifest = JSON.stringify({ name: "release-tools", description: "Release helpers.", version: "0.1.0" });
  const folder = writeFolder(path.join(dir, "plugin"), { ".claude-plugin/plugin.json": manifest, "plugin.json": manifest, "skills/release-notes/SKILL.md": SKILL_MD });
  const validated = run(env, "validate", id, "--folder", folder, "--json");
  assert.equal(validated.status, 0, validated.stderr);
  const preview = JSON.parse(validated.stdout).preview;
  assert.equal(preview.name, "release-tools");
  assert.equal(preview.description, "Release helpers.");
});

// Formal verification, bounded check: every combination of the app's agent-draft setting, who staged the draft, who
// validated its reply (a person pasting or pressing Send in the app, or an agent through either validate route of the
// packdeck command or packdeck send) and how confirm was reached, run on the real engine, the app's request table and
// the packdeck command. A Send reaches a local Codex stand-in, which the packdeck command cannot be pointed at, so
// packdeck send is the engine's Send given the mark the command passes.
test("an agent-made build draft is saved only when a person confirms the preview they were shown, by a typed name only when the app's Settings allow it, for every combination of setting, stage, validate and confirm path", async (t) => {
  const { dir, env, home, engine } = workspace(t);
  const requests = createPanelRequests(engine);
  const accountsHome = path.join(dir, "accounts");
  const provider = await providerStandIn({ "POST /backend-api/codex/responses": replying(() => JSON.stringify(reply)) });
  t.after(provider.close);
  const homes = { packdeck: home, claude: env.PACKDECK_CLAUDE_HOME!, codex: env.PACKDECK_CODEX_HOME!, gemini: env.PACKDECK_GEMINI_HOME!, grok: env.PACKDECK_GROK_HOME!, skillRoots: [] };
  const sender = openEngine({ home, homes, allowRoots: [], registerWithCli: false, accountsHome, endpoints: provider.endpoints });
  openAccounts(accountsHome, home).save({ route: "codex", access: codexAccess(), refresh: "rt_codex_1", expires: Date.now() + 3_600_000, accountId: "4f0c2d1e-9a8b-4c7d-8e6f-5a4b3c2d1e0f", label: "person@example.com", connectedAt: Date.now() });
  const shownRequest = (id: string) => (sender.draftRequest(id) as DraftRequest).sha256!;
  const folder = writeFolder(path.join(dir, "reply"), { "release-notes/SKILL.md": SKILL_MD });
  const reply = { name: "release-notes", description: "Writes release notes from the git log.", files: [{ path: "release-notes/SKILL.md", text: SKILL_MD }] };
  const replyFile = path.join(dir, "reply.json");
  fs.writeFileSync(replyFile, JSON.stringify(reply));
  type Path = "engine" | "engine-person" | "engine-person-shown" | "engine-person-stale" | "app" | "typed-name" | "command";
  const paths: Path[] = ["engine", "engine-person", "engine-person-shown", "engine-person-stale", "app", "typed-name", "command"];
  let cases = 0;
  for (const setting of ["app", "typed-name"] as const) {
    requests["packdeck.setting.agentDraftSave"]({ mode: setting });
    for (const stagedByAgent of [false, true]) {
      for (const validator of ["person", "app send", "agent --folder", "agent --draft", "agent send"] as const) {
        const preparation = `saving set to ${setting}, staged by ${stagedByAgent ? "agent" : "person"}, validated by ${validator}`;
        // A person staging in the app, or anyone, an agent included, through the packdeck command.
        const id = stagedByAgent
          ? (JSON.parse(run(env, "stage", "build", "--text", "A skill that writes release notes", "--json").stdout).id as string)
          : (engine.stageBuild("A skill that writes release notes", [], "skill") as { id: string }).id;
        if (validator === "agent --folder") assert.equal(run(env, "validate", id, "--folder", folder).status, 0, preparation);
        else if (validator === "agent --draft") assert.equal(run(env, "validate", id, "--draft", replyFile).status, 0, preparation);
        else if (validator === "app send") await createPanelRequests(sender)["packdeck.send"]({ id, agent: "codex", request: shownRequest(id) });
        else if (validator === "agent send") await sender.send(id, { agent: "codex", sha256: shownRequest(id), made: { agent: true } });
        else engine.validateDraft(id, reply);
        const agentMade = stagedByAgent || validator.startsWith("agent");
        // Each confirmation consumes or cancels its draft. Branch from the same real validated
        // preview, including its settings and thread, instead of staging it seven times.
        const validated = path.join(dir, "validated");
        fs.cpSync(home, validated, { recursive: true });
        for (const confirmPath of paths) {
          cases++;
          const label = `${preparation}, confirmed through ${confirmPath}`;
          if (confirmPath !== paths[0]) {
            fs.rmSync(home, { recursive: true });
            fs.cpSync(validated, home, { recursive: true });
          }
          assert.equal(draftJson(home, id).agentMade === true, agentMade, label);
          const shown = draftJson(home, id).preview.hash as string;
          const attempt = (): { saved: boolean; message: string } => {
            try {
              if (confirmPath === "command") {
                const result = run(env, "confirm", id);
                return { saved: result.status === 0, message: result.stderr.trim() };
              }
              if (confirmPath === "app") requests["packdeck.draft.confirm"]({ id });
              else if (confirmPath === "engine") engine.confirmDraft(id);
              else if (confirmPath === "engine-person") engine.confirmDraft(id, { person: true });
              else if (confirmPath === "engine-person-shown") engine.confirmDraft(id, { person: true, hash: shown });
              // What packdeck confirm passes after a person typed the name in an interactive terminal.
              else if (confirmPath === "typed-name") engine.confirmDraft(id, { person: true, via: "typed-name", hash: shown });
              else engine.confirmDraft(id, { person: true, hash: "f".repeat(64) });
              return { saved: true, message: "" };
            } catch (error) {
              return { saved: false, message: (error as Error).message };
            }
          };
          const outcome = attempt();
          // Worked out from the rule, not from the code: a person-made draft saves on every path that names no other
          // preview; an agent-made one saves only on a person's path, a typed name counting only while the setting
          // allows it; a yes for another preview never saves.
          const personPath = confirmPath === "app" || confirmPath === "engine-person" || confirmPath === "engine-person-shown" || (confirmPath === "typed-name" && setting === "typed-name");
          const expected = confirmPath === "engine-person-stale" ? false : agentMade ? personPath : true;
          assert.equal(outcome.saved, expected, `${label}: ${outcome.message}`);
          assert.equal(libraryIds(home).includes("built--release-notes"), expected, label);
          if (!expected && agentMade && confirmPath !== "engine-person-stale") assert.match(outcome.message, /^an agent made this draft, so a person saves it/, label);
          if (!expected && agentMade && confirmPath === "command") assert.equal(outcome.message.endsWith("; this shell has no terminal"), setting === "typed-name", label);
          if (expected) assert.equal(fs.existsSync(path.join(home, "drafts", id)), false, label);
          else assert.equal(fs.existsSync(path.join(home, "drafts", id, "draft.json")), true, label);
          if (expected) engine.removePack("built:release-notes");
          else engine.cancelDraft(id);
        }
        fs.rmSync(validated, { recursive: true });
      }
    }
  }
  assert.equal(cases, 140);
});

test("no packdeck command turns on saving agent drafts from a terminal, and other setting changes keep the app's choice", (t) => {
  const { env, home, engine } = workspace(t);
  const requests = createPanelRequests(engine);
  assert.notEqual(run(env, "setting", "agent-draft-save", "typed-name").status, 0);
  assert.equal(run(env, "setting", "single-skill-switch", "on").status, 0);
  assert.equal(engine.agentDraftSave(), "app");
  requests["packdeck.setting.agentDraftSave"]({ mode: "typed-name" });
  assert.equal(run(env, "setting", "single-skill-switch", "off").status, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, "settings.json"), "utf8")).agentDraftSave, "typed-name");
});

// packdeck send looks for the installed agy in its install folders before the search path; on macOS and Linux the
// first is ~/.local/bin, so a script named agy there under a scratch HOME runs the Antigravity stand-in before any
// installed program. Windows looks only for agy.exe, which a script cannot stand in for.
test("packdeck send to Antigravity from a script is refused without changing the staged draft", { skip: process.platform === "win32" ? "Windows finds only agy.exe, which a script cannot stand in for" : false }, (t) => {
  const { dir, env, home, engine } = workspace(t);
  const scratchHome = path.join(dir, "home");
  const bin = path.join(scratchHome, ".local", "bin");
  fs.mkdirSync(bin, { recursive: true });
  const scenario = path.join(dir, "agy-scenario.json");
  const reply = JSON.stringify({ name: "release-notes", description: "Writes release notes from the git log.", files: [{ path: "release-notes/SKILL.md", text: SKILL_MD }] });
  fs.writeFileSync(scenario, JSON.stringify({ chunks: [reply.slice(0, 40), reply.slice(40)], log: path.join(dir, "agy.log") }));
  fs.writeFileSync(path.join(bin, "agy"), `#!/bin/sh\nexec "${process.execPath}" "${agyStandIn}" "${scenario}" "$@"\n`, { mode: 0o755 });
  const build = engine.stageBuild("A skill that writes release notes", ["claude"], "skill") as { id: string };
  assert.equal(draftJson(home, build.id).agentMade, undefined);
  const shown = engine.draftRequest(build.id) as DraftRequest;
  const sent = run({ ...env, HOME: scratchHome, PACKDECK_ACCOUNTS_HOME: path.join(dir, "accounts") }, "send", build.id, "--agent", "antigravity", "--request", shown.sha256!);
  assert.notEqual(sent.status, 0);
  assert.match(sent.stderr, /an Antigravity Send asks you about its permissions; run it yourself in a terminal/);
  assert.equal(draftJson(home, build.id).rounds, 0);
  assert.equal(draftJson(home, build.id).agentMade, undefined);
  assert.equal(fs.existsSync(path.join(dir, "agy.log")), false);
  assert.equal(libraryIds(home).includes("built--release-notes"), false);
});

test("a saved agent-made build records that an agent made it", (t) => {
  const { dir, env, engine } = workspace(t);
  const id = JSON.parse(run(env, "stage", "build", "--text", "A skill that writes release notes", "--json").stdout).id as string;
  assert.equal(run(env, "validate", id, "--folder", writeFolder(path.join(dir, "reply"), { "release-notes/SKILL.md": SKILL_MD })).status, 0);
  const saved = engine.confirmDraft(id, { person: true }) as { builtWithAi: { agentMade?: boolean } };
  assert.equal(saved.builtWithAi.agentMade, true);
});

test("confirming an agent-made build draft with nothing validated tells everyone to validate first", (t) => {
  const { env, engine } = workspace(t);
  const id = JSON.parse(run(env, "stage", "build", "--text", "A skill that writes release notes", "--json").stdout).id as string;
  assert.throws(() => engine.confirmDraft(id, { person: true }), /^PackdeckError: validate a reply first$/);
  assert.throws(() => engine.confirmDraft(id), /^PackdeckError: validate a reply first$/);
  assert.equal(run(env, "confirm", id).stderr.trim(), "validate a reply first");
});
