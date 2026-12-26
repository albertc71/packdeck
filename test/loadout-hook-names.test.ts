// Intent, from the report that a hook running "my hooks/guard.sh" was listed as "my": where a hook gives its program and
// the arguments apart, Loadout shows the program's own name, spaces included, and neither its folder nor an argument.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { formatLoadoutText } from "../src/loadout.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { scratchFolder } from "./scratch-folder.ts";

const PROGRAMS: Array<[program: string, shown: string]> = [
  ["node", "node"],
  ["/usr/bin/node", "node"],
  ["/opt/team tools/guard.sh", "guard.sh"],
  ["/opt/team tools/on each stop/format file.sh", "format file.sh"],
  ["/opt/it's team tools/guard - strict.sh", "guard - strict.sh"],
  ["./team tools/format file.sh", "format file.sh"],
  ["team tools/guard.sh", "guard.sh"],
  ["${CLAUDE_PROJECT_DIR}/team tools/guard.sh", "guard.sh"],
  ["C:\\team tools\\nodejs\\node.exe", "node.exe"],
  ["/opt/node team tools/guard.sh", "guard.sh"],
  // An agent that does not know the argument list runs each of these as a command line, whose later words can be secret.
  ["node /opt/checks/guard.js s3cret", "node"],
  ["/usr/bin/node ./checks/guard.js --token s3cret", "node"],
  ["bash checks/guard.sh s3cret", "bash"],
  ["/usr/bin/python3 run.py s3cret", "python3"],
  ["/opt/team tools/node run.js s3cret", "node"],
  ["echo s3cret", "echo"],
  ["/usr/bin/curl https://hooks.example.com/T0/s3cret", "curl"],
  ["/usr/bin/env TOKEN=s3cret node guard.js", "env"],
  ["TOKEN=dev/s3cret node guard.js", "node"],
  ["/usr/bin/echo 's3cret'", "echo"],
  ["'/opt/team tools/guard.sh'", "guard.sh"],
];
const ARGUMENTS = [[], ["--strict"], ["--rules", "company rules.txt"], ["--token=s3cret"]];
const HIDDEN = /team tools|on each stop|checks|--strict|--rules|company|--token|s3cret/;

type Hook = { matcher: string; command: string; args: string[]; shown: string };
const hooksWith = (lists: string[][]): Hook[] => PROGRAMS.flatMap(([command, shown], program) => lists.map((args, list) => ({ matcher: `Tool${program}-${list}`, command, args, shown })));
const grouped = (hooks: Hook[]) => ({ PreToolUse: hooks.map(({ matcher, command, args }) => ({ matcher, hooks: [{ type: "command", command, args }] })) });
const flat = (hooks: Hook[]) => ({ PreToolUse: hooks.map(({ matcher, command, args }) => ({ matcher, command, args })) });
const json = (hooks: Hook[]) => JSON.stringify({ hooks: grouped(hooks) });
const toml = (hooks: Hook[]) => hooks.map(({ matcher, command, args }) => `[[hooks]]\nevent = "PreToolUse"\nmatcher = "${matcher}"\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\n`).join("\n");

const PERSONAL: Array<[agent: string, file: string, write: (hooks: Hook[]) => string]> = [
  ["claude", ".claude/settings.json", json],
  ["codex", ".codex/hooks.json", json],
  ["antigravity", ".gemini/config/hooks.json", (hooks) => JSON.stringify({ guard: grouped(hooks) })],
  ["grok", ".grok/config.toml", toml],
  ["kimi", ".kimi/config.toml", toml],
];
const PROJECT: typeof PERSONAL = [
  ["claude", ".claude/settings.json", json],
  ["claude", ".claude/settings.local.json", json],
  ["cursor", ".cursor/hooks.json", (hooks) => JSON.stringify({ hooks: flat(hooks) })],
];
// Packdeck keeps the words of a hook it switched off in its own record, whatever they are, so one list stands for all.
const PLACES = [
  ...PERSONAL.map((place) => ({ place, state: "on", lists: ARGUMENTS })),
  ...PERSONAL.map((place) => ({ place, state: "off", lists: [["--rules", "company rules.txt"]] })),
  ...PROJECT.map((place) => ({ place, state: "in a project", lists: ARGUMENTS })),
];

test("bounded check: Loadout names a hook given with separate arguments by its program's own name, never by its folder or arguments (21 programs with 4 argument lists in 5 personal settings files and 3 project ones, and with one list switched off)", (t) => {
  let tried = 0;
  for (const { place: [agent, file, write], state, lists } of PLACES) {
    const home = scratchFolder(t, "packdeck-hook-names-");
    const homes = defaultHomes(home);
    const workspaceDir = path.join(home, "project");
    const at = path.join(state === "in a project" ? workspaceDir : home, file);
    for (const folder of [homes.packdeck, workspaceDir, path.dirname(at)]) fs.mkdirSync(folder, { recursive: true });
    const hooks = hooksWith(lists);
    fs.writeFileSync(at, write(hooks));
    const requests = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false }));
    if (state === "off") for (const { id } of requests["packdeck.hooks.list"]()) requests["packdeck.hooks.toggle"]({ id, enabled: false });

    const report = requests["packdeck.loadout"]({ workspaceDir });
    const listed = report.agents.find(({ harness }) => harness === agent)!.entries.filter(({ kind }) => kind === "hook");
    const label = `${file}, ${state}`;
    assert.deepEqual(
      listed.map(({ name, commandSummary, resolution }) => [name, commandSummary, resolution]).sort(),
      hooks.map(({ matcher, shown }) => [`PreToolUse (${matcher}) · ${shown}`, `PreToolUse [${matcher}] ${shown}`, state === "off" ? "disabled" : "active"]).sort(),
      label,
    );
    assert.doesNotMatch(JSON.stringify(report), HIDDEN, label);
    assert.doesNotMatch(formatLoadoutText(report), HIDDEN, label);
    tried += listed.length;
  }
  assert.equal(tried, 21 * (4 * 5 + 5 + 4 * 3));
});
