import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { openEngine, type EngineOptions } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { denyRead } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Closes the given folders while check runs. The innermost is closed first and the outermost opened first, because a
// folder inside a closed one cannot be reached to change it.
export function closed(folders: string[], check: () => void, deny = denyRead): void {
  const inner = [...folders].sort((a, b) => b.length - a.length);
  const reopen: Array<() => void> = [];
  try {
    for (const folder of inner) reopen.unshift(deny(folder));
    check();
  } finally {
    for (const open of reopen) open();
  }
}

// Leaves each folder empty while check runs, as a drive that drops out does, in the same order. Putting the files back
// fails if anything was written there meanwhile.
export function emptied(folders: string[], check: () => void): void {
  const drives = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-drives-"));
  const putBack: Array<() => void> = [];
  try {
    for (const [index, folder] of [...folders].sort((a, b) => b.length - a.length).entries()) {
      const drive = path.join(drives, String(index));
      fs.renameSync(folder, drive);
      fs.mkdirSync(folder);
      putBack.unshift(() => {
        fs.rmdirSync(folder);
        fs.renameSync(drive, folder);
      });
    }
    check();
  } finally {
    for (const back of putBack) back();
    fs.rmdirSync(drives);
  }
}

// Leaves the empty folder a drive was mounted on, and returns how to put the files back, which fails if anything was
// written there meanwhile.
export function dropOut(folder: string): () => void {
  const away = `${folder}.away`;
  fs.renameSync(folder, away);
  fs.mkdirSync(folder);
  return () => {
    fs.rmdirSync(folder);
    fs.renameSync(away, folder);
  };
}

// Every agent folder in a home folder, each with something of its own inside. A closed folder also closes those in it.
export function agentFolders(t: TestContext, options?: Pick<EngineOptions, "beforeWrite" | "registerWithCli" | "runner">) {
  const home = scratchFolder(t, "packdeck-agent-folders-");
  const homes = defaultHomes(home);
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
    fs.writeFileSync(path.join(home, file), text);
  };
  const skill = (folder: string, description: string) => write(`${folder}/SKILL.md`, `---\nname: ${path.basename(folder)}\ndescription: ${description}\n---\n\nRead the project's instructions first.\n`);
  skill(".claude/skills/code-review", "Reviews a pull request for regressions");
  write(".claude/settings.json", JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "npm run lint" }] }] } }));
  write(".claude/agents/reviewer.md", "---\nname: reviewer\ndescription: Reviews a change before it is merged\n---\n\nReport each problem with its line.\n");
  write(".claude.json", JSON.stringify({ mcpServers: { tracker: { command: "tracker-server" } } }));
  skill(".agents/skills/house-style", "Applies the team's writing style");
  write(".agents/hooks.json", JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "npm run check-command" }] }] } }));
  write(".agents/hooks/notify.sh", "#!/bin/sh\nprintf 'done\\n'\n");
  write(".agents/agents/researcher.md", "---\nname: researcher\ndescription: Finds where a feature is built\n---\n\nName each file you read.\n");
  skill(".codex/skills/deploy-checks", "Runs the checks a deploy needs");
  write(".codex/config.toml", '[mcp_servers.docs]\ncommand = "docs-server"\n');
  skill(".grok/skills/release-notes", "Drafts release notes from merged pull requests");
  write(".gemini/settings.json", "{}\n");
  skill(".gemini/config/skills/screenshots", "Compares screenshots before and after a change");
  skill(".cursor/skills/refactor", "Splits a large module into smaller ones");
  write(".cursor/hooks.json", JSON.stringify({ version: 1, hooks: { afterFileEdit: [{ command: "npm run format" }] } }));
  write(".cursor/agents/planner.md", "---\nname: planner\ndescription: Plans a change before it is written\n---\n\nList the files the change touches.\n");
  skill(".pi/agent/skills/changelog", "Keeps the changelog in order");
  skill(".copilot/skills/issue-triage", "Labels new issues");
  skill(".kimi/skills/translate", "Translates the interface texts");
  skill(".kimi-code/skills/benchmarks", "Runs the benchmarks and compares them with the last release");
  skill(".config/agents/skills/onboarding", "Explains the project to a new teammate");
  skill(".config/opencode/skills/migrations", "Writes database migrations");
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false, ...options });
  return { home, homes, engine, write, skill, snapshot: () => createPanelRequests(engine)["packdeck.snapshot"]() };
}

export const inside = (folder: string, shut: string[]) => shut.some((other) => folder === other || folder.startsWith(`${other}/`));

// Every file and link outside the closed folders: in the home folder, but for Packdeck's own, and in the plugins Packdeck
// generates there for agents to load.
export function filesOf(home: string, shut: string[] = []): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (at: string) => {
    for (const entry of fs.readdirSync(path.join(home, at), { withFileTypes: true })) {
      const name = path.posix.join(at, entry.name);
      if (name === ".packdeck" || inside(name, shut)) continue;
      if (entry.isDirectory()) walk(name);
      else files.set(name, (entry.isSymbolicLink() ? `link to ${fs.readlinkSync(path.join(home, name))}` : fs.readFileSync(path.join(home, name), "utf8")).replaceAll(home, "~"));
    }
  };
  walk("");
  if (fs.existsSync(path.join(home, ".packdeck/generated/marketplace"))) walk(".packdeck/generated/marketplace");
  return files;
}
// Restore leaves the plugins Packdeck generated in its own folder, where no agent is told to load them any more.
export const agentFiles = (home: string, shut?: string[]) => new Map([...filesOf(home, shut)].filter(([name]) => !name.startsWith(".packdeck/")));

export const passesThrough = process.platform === "win32" && "Windows lets a path pass through a folder it may not list";
