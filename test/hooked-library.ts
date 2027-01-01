// The library both damaged-file checks start from: two skills, a hook and a tool server of the agents' own, a pack with
// two skills, two hooks and a tool server, a profile that is on with a yes for one of the hooks, and one that is off.
import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { scratchFolder } from "./scratch-folder.ts";

// JSON has six kinds of value.
const KINDS: Record<string, unknown> = { "an object": {}, "null": null, "true": true, "a number": 3, "text": "release-notes", "a list": [] };
export const except = (...names: string[]) => Object.entries(KINDS).filter(([name]) => !names.includes(name));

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
  // Every file below the scratch home with what it holds, or where it leads.
  const files = (folder = root, found = new Map<string, string>()) => {
    for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, item.name);
      if (item.isDirectory()) files(file, found);
      else found.set(file, item.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file, "base64"));
    }
    return found;
  };
  // As they were before Packdeck first ran.
  const untouched = files();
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
  const saveCopy = (name: string) => {
    const file = at("library", "team", "pack.json");
    fs.writeFileSync(file, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), disabledOnSave: [name] }, null, 2)}\n`);
    engine.skillSwitch(name, true, pack.id);
  };
  return { root, engine, requests: createPanelRequests(engine), pack, homes, part, hook, switches, at, runs, offSkill, saveCopy, files, untouched, claudeSettings, settingsRunStop };
}
