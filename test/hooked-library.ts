// The library the damaged-file checks start from: two skills, a hook and a tool server of the agents' own, a pack with
// two skills, two hooks and a tool server, a profile that is on with a yes for one of the hooks, and one that is off.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { replacePluginPath, withPluginWrites, writeDigest } from "../src/plugin-writes.ts";
import { stripAgentEnv } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

// JSON has six kinds of value.
const KINDS: Record<string, unknown> = { "an object": {}, "null": null, "true": true, "a number": 3, "text": "release-notes", "a list": [] };
export const except = (...names: string[]) => Object.entries(KINDS).filter(([name]) => !names.includes(name));

// The advice for a file that holds what exists nowhere else.
export const ADVICE = "fix it or put back a working copy in the Packdeck folder";
export type Damage = [what: string, text: string, error: string];
// Damaged as a whole, not in one value inside it.
export const whole = ([what]: Damage) => /^(?:not JSON|the file is)/.test(what);

const kindOf = (value: unknown) => value === null ? "null" : Array.isArray(value) ? "a list" : { object: "an object", boolean: "true", number: "a number", string: "text" }[typeof value as string]!;
type Node = [at: string[], value: unknown];
const nodes = (value: unknown, at: string[] = []): Node[] => [[at, value], ...(typeof value === "object" && value !== null ? Object.entries(value).flatMap(([key, item]) => nodes(item, [...at, key])) : [])];
const changed = (file: unknown, at: string[], change: (parent: Record<string, unknown>, key: string) => void) => {
  const copy = structuredClone(file) as Record<string, unknown>;
  change(at.slice(0, -1).reduce((parent, key) => parent[key] as Record<string, unknown>, copy), at.at(-1)!);
  return JSON.stringify(copy);
};

// Every value in a saved file swapped for each other kind of JSON value, and every field left out, split by whether the
// file still reads; and texts that are no JSON. later tells the fields a file may leave out, records the values whose
// items are no fields, and also tells the kinds a value may also be. The version is not read.
export function damageCases(name: string, file: unknown, what: string, { later, records, also }: { later: (at: string[]) => boolean; records: string[]; also: (at: string[], kind: string) => boolean }): { damaged: Damage[]; readable: Array<[string, string]> } {
  const damaged: Damage[] = ["", "{", JSON.stringify(file).slice(0, -1), `<<<<<<< HEAD\n${JSON.stringify(file)}\n=======\n[]\n>>>>>>> laptop\n`]
    .map((text) => [`not JSON: ${text.slice(0, 20)}`, text, `${name} is not valid JSON; ${ADVICE}`]);
  const readable: Array<[string, string]> = [["as saved", JSON.stringify(file)]];
  const add = (reads: boolean, label: string, text: string) => reads ? readable.push([label, text]) : damaged.push([label, text, `${name} is not ${what}; ${ADVICE}`]);
  for (const [at, value] of nodes(file)) {
    const field = at.at(-1), version = at.join() === "version";
    for (const [kind, other] of except(kindOf(value))) {
      if (field === undefined) add(also(at, kind), `the file is ${kind}`, JSON.stringify(other));
      else add(version || also(at, kind), `${at.join(".")} is ${kind}`, changed(file, at, (parent, key) => { parent[key] = other; }));
    }
    // A list's or a record's own items are no fields: leaving one out is another good file.
    const item = field === undefined || /^\d+$/.test(field) || records.includes(at.at(-2) ?? "");
    if (!item) add(version || later(at), `no ${at.join(".")}`, changed(file, at, (parent, key) => { delete parent[key]; }));
  }
  return { damaged, readable };
}

export function hookedLibrary(t: TestContext) {
  const root = scratchFolder(t, "packdeck-damaged-");
  const homes = defaultHomes(root);
  for (const home of [homes.packdeck, homes.claude, homes.codex, homes.grok]) fs.mkdirSync(home, { recursive: true });
  const skill = (folder: string, name: string, description: string) => {
    fs.mkdirSync(path.join(folder, name), { recursive: true });
    fs.writeFileSync(path.join(folder, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nRead the project's instructions first.\n`);
  };
  const claudeSkills = path.join(homes.claude, "skills");
  skill(claudeSkills, "code-review", "Reviews a pull request for regressions");
  skill(claudeSkills, "release-notes", "Drafts release notes from merged pull requests");
  const claudeSettings = path.join(homes.claude, "settings.json");
  fs.writeFileSync(claudeSettings, JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "npm run lint" }] }] } }));
  fs.writeFileSync(path.join(homes.codex, "config.toml"), '[mcp_servers.docs]\ncommand = "docs-server"\n');
  const source = path.join(root, "work", "team");
  skill(path.join(source, "skills"), "test-first", "Writes a failing test before the change");
  skill(path.join(source, "skills"), "sql-review", "Checks a migration for locks and lost data");
  fs.mkdirSync(path.join(source, ".claude-plugin"));
  fs.writeFileSync(path.join(source, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "team" }));
  fs.mkdirSync(path.join(source, "hooks"));
  fs.writeFileSync(path.join(source, "hooks", "check.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const command = "${CLAUDE_PLUGIN_ROOT}/hooks/check.sh";
  fs.writeFileSync(path.join(source, "hooks", "hooks.json"), JSON.stringify({ hooks: {
    Stop: [{ hooks: [{ type: "command", command }] }],
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `${command} --strict` }] }],
  } }));
  fs.writeFileSync(path.join(source, "tickets.sh"), "#!/bin/sh\nexec cat\n", { mode: 0o755 });
  fs.writeFileSync(path.join(source, ".mcp.json"), JSON.stringify({ mcpServers: { tickets: { command: "${CLAUDE_PLUGIN_ROOT}/tickets.sh", args: ["--read-only"] } } }));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.scan();
  const pack = engine.add(source);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id);
  engine.createProfile("Review");
  engine.addToProfile("Review", pack.id, "test-first");
  engine.on("Daily");
  const hook = (event: string) => engine.hooks().find((item) => item.packId === pack.id && item.event === event)!;
  const part = (event: string) => engine.parts().find((item) => item.id === hook(event).id) as { id: string; hash: string };
  engine.allowPart(part("Stop").id, part("Stop").hash);
  engine.skillSwitch("release-notes", false, "installed:claude");
  engine.skillSwitch("sql-review", false, pack.id);
  // Claude Code's own settings, which Grok Build reads too, run the script the pack's hook on Stop runs.
  const settingsRunStop = () => {
    const own = path.join(homes.claude, "hooks", "check.sh");
    fs.mkdirSync(path.dirname(own));
    fs.copyFileSync(path.join(source, "hooks", "check.sh"), own);
    const settings = JSON.parse(fs.readFileSync(claudeSettings, "utf8")) as { hooks: object };
    fs.writeFileSync(claudeSettings, JSON.stringify({ ...settings, hooks: { ...settings.hooks, Stop: [{ hooks: [{ type: "command", command: own }] }] } }));
  };
  const switches = path.join(homes.packdeck, "switches.json");
  const at = (...names: string[]) => path.join(homes.packdeck, ...names);
  // The events the generated plugin an agent loads for this profile runs a hook on.
  const runs = (slug: string) => {
    const file = at("generated", "marketplace", "plugins", slug, "hooks", "hooks.json");
    return fs.existsSync(file) ? Object.keys((JSON.parse(fs.readFileSync(file, "utf8")) as { hooks: object }).hooks) : [];
  };
  // Whether that plugin still holds sql-review, which is switched off above, in the place any agent reads.
  const offSkill = (slug: string) => ["skills", "claude-skills", "codex-skills", "antigravity-skills", "grok-skills"].some((folder) => fs.existsSync(at("generated", "marketplace", "plugins", slug, folder, "sql-review")));
  // As a save of an improved skill leaves it: off for every agent until one is switched on.
  const saveCopy = (name: string, id = pack.id) => {
    const file = at("library", id, "pack.json");
    fs.writeFileSync(file, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), disabledOnSave: [name] }, null, 2)}\n`);
    engine.skillSwitch(name, true, id);
  };
  // Of the agents' own skills only two of the Grok Build desktop app's are left on, and with Grok Build terminal gone nothing
  // but their folders moves. One is copied from the pack, so one switch by name takes both. Returns the skills in the app's
  // folder.
  const onlyCursorSkills = () => {
    fs.rmSync(homes.grok, { recursive: true });
    const cursorSkills = path.join(homes.cursor, "skills");
    skill(cursorSkills, "incident-report", "Writes up an incident from its timeline");
    fs.cpSync(pack.skills.find((item) => item.name === "test-first")!.directory, path.join(cursorSkills, "test-first"), { recursive: true });
    engine.scan();
    // Disable installed:claude after homes.cursor exists, since Grok Build desktop also reads ~/.claude/skills.
    engine.packSwitch("installed:claude", false);
    return () => fs.readdirSync(cursorSkills).sort();
  };
  // Leaves a write of Daily's plugin and approvals.json that stopped halfway (before putting approvals.json back) or with only
  // its cleanup left (committed, recovery copy still on disk), optionally with the yes for the hook on Stop taken back since:
  // the next write owes a rebuild without that yes. What blocked the file is gone again.
  const interruptWithdrawal = (deny = true, halfway = true) => {
    const plugin = at("generated", "marketplace", "plugins", "pd-daily"), ledger = at("approvals.json"), pending = at(".plugin-write.json");
    const rename = fs.renameSync, rm = fs.rmSync;
    const blocked = halfway
      ? t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
          if (String(to) === ledger && path.basename(String(from)).startsWith(".plugin-backup-")) throw new Error("could not put back approvals.json");
          return rename(from, to);
        })
      : t.mock.method(fs, "rmSync", (target: fs.PathLike, options?: fs.RmOptions) => {
          if (path.basename(String(target)).startsWith(".plugin-backup-")) throw new Error("could not clean up approvals.json backup");
          return rm(target, options);
        });
    const write = () => withPluginWrites(homes.packdeck, () => {
      const next = at("next-plugin"), nextLedger = at("next-ledger.json");
      if (halfway) {
        fs.cpSync(plugin, next, { recursive: true });
        replacePluginPath(plugin, next, { expected: writeDigest(plugin) });
      }
      // Halfway tests rollback (live ledger emptied, backup holds Stop); committed keeps pd-daily's published custody record
      // intact while committing PreToolUse alongside Stop so recovery rebuilds pd-daily without Stop.
      const saved = JSON.parse(fs.readFileSync(ledger, "utf8")) as { version: number; approvals: Record<string, unknown>[] };
      const pre = part("PreToolUse");
      const approvals = halfway ? [] : [...saved.approvals, { ...saved.approvals[0], id: pre.id, key: "PreToolUse:0:0", hash: pre.hash }];
      fs.writeFileSync(nextLedger, JSON.stringify({ version: 1, approvals }));
      replacePluginPath(ledger, nextLedger, { expected: writeDigest(ledger) });
      if (halfway) throw new Error("a later step failed");
    });
    if (halfway) assert.throws(write, /could not put back approvals\.json/);
    else write();
    const unblock = () => blocked.mock.restore();
    t.after(unblock);
    if (deny) {
      engine.denyPart(part("Stop").id);
      unblock();
    }
    assert.equal(JSON.parse(fs.readFileSync(pending, "utf8")).phase, halfway ? "writing" : "committed");
    return { plugin, pending, unblock };
  };
  // Every file below the scratch home with what it holds, or where it leads.
  const files = (folder = root, found = new Map<string, string>()) => {
    for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, item.name);
      if (item.isDirectory()) files(file, found);
      else found.set(file, item.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file, "base64"));
    }
    return found;
  };
  // What the packdeck command needs to work on this library and nothing else.
  const env: NodeJS.ProcessEnv = { ...stripAgentEnv(), HOME: root, USERPROFILE: root, PACKDECK_HOME: homes.packdeck, PACKDECK_CLAUDE_HOME: homes.claude, PACKDECK_CODEX_HOME: homes.codex, PACKDECK_GEMINI_HOME: homes.gemini, PACKDECK_GROK_HOME: homes.grok, PACKDECK_AGENTS_SKILLS: at("..", "agents"), PACKDECK_GEMINI_SKILLS: at("..", "gemini-skills"), PACKDECK_REGISTER_CLI: "0" };
  return { root, engine, requests: createPanelRequests(engine), pack, homes, env, part, hook, switches, at, runs, offSkill, saveCopy, onlyCursorSkills, interruptWithdrawal, files, claudeSettings, settingsRunStop };
}
