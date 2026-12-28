import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { computeLoadout } from "../src/loadout.ts";
import { defaultHomes } from "../src/paths.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Loadout follows the profile duplicate rule: a personal or project command must resolve the same home
// before its ~/ or quoted $HOME spelling can count as a repeat of the full path.
test("bounded check: Loadout uses the settings hook's shell and HOME for personal and project commands", { skip: process.platform === "win32" && "POSIX home paths" }, (t) => {
  const home = scratchFolder(t, "packdeck-loadout-home-");
  const homes = defaultHomes(home);
  const workspaceDir = path.join(home, "project");
  const project = path.join(workspaceDir, ".claude");
  const other = path.join(home, "elsewhere");
  for (const dir of [homes.claude, project, other]) fs.mkdirSync(dir, { recursive: true });
  const full = { type: "command", command: `"${home}/check.sh"` };
  const personal = path.join(homes.claude, "settings.json");
  const local = path.join(homes.claude, "settings.local.json");

  for (const source of ["personal hook", "project hook", "settings.json", "settings.local.json"]) {
    for (const HOME of [home, other]) {
      const env = { HOME };
      const pairs = [
        { matcher: "Bash", command: "~/check.sh", shell: "bash" },
        { matcher: "Read", command: "~/check.sh", shell: "powershell" },
        { matcher: "Edit", command: '"$HOME/check.sh"', shell: "bash" },
        { matcher: "Write", command: '"$HOME/check.sh"', shell: "powershell" },
      ];
      const relative = pairs.map(({ matcher, command, shell }) => ({
        matcher, hooks: [{ type: "command", command, shell, env: source === "personal hook" || source === "project hook" ? env : undefined }],
      }));
      const absolute = pairs.map(({ matcher }) => ({ matcher, hooks: [full] }));
      const inProject = source === "project hook";
      fs.writeFileSync(personal, JSON.stringify({ env: source === "settings.json" ? env : undefined, hooks: { PreToolUse: inProject ? absolute : relative } }));
      fs.writeFileSync(local, JSON.stringify({ env: source === "settings.local.json" ? env : undefined }));
      fs.writeFileSync(path.join(project, "settings.json"), JSON.stringify({ hooks: { PreToolUse: inProject ? relative : absolute } }));

      const report = computeLoadout(homes, homes.packdeck, { workspaceDir });
      const claude = report.agents.find((agent) => agent.harness === "claude")!;
      for (const { matcher, shell, command } of pairs) {
        const rows = claude.entries.filter((entry) => entry.kind === "hook" && entry.matcher === matcher);
        const repeat = shell === "bash" && HOME === home;
        assert.deepEqual(rows.map((row) => row.resolution).sort(), ["active", repeat ? "duplicate" : "active"],
          `${source}, ${shell}, ${command}, ${HOME === home ? "same" : "other"} home`);
      }
    }
  }
});
