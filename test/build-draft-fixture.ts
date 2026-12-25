import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { engineFromEnv } from "../src/engine.ts";
import { stripAgentEnv } from "./agent-env.ts";

export function workspace(t: import("node:test").TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-build-rules-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...stripAgentEnv(), HOME: dir, USERPROFILE: dir, PACKDECK_HOME: path.join(dir, "library"), PACKDECK_ACCOUNTS_HOME: path.join(dir, "accounts"), PACKDECK_CLAUDE_HOME: path.join(dir, "claude"), PACKDECK_CODEX_HOME: path.join(dir, "codex"), PACKDECK_GEMINI_HOME: path.join(dir, "gemini"), PACKDECK_GROK_HOME: path.join(dir, "grok"), PACKDECK_AGENTS_SKILLS: path.join(dir, "agents"), PACKDECK_GEMINI_SKILLS: path.join(dir, "gemini-skills"), PACKDECK_CURSOR_SKILLS: path.join(dir, "cursor"), PACKDECK_CURSOR_SYSTEM_SKILLS: path.join(dir, "cursor-system"), PACKDECK_PI_SKILLS: path.join(dir, "pi"), PACKDECK_REGISTER_CLI: "0" };
  return { dir, env, engine: engineFromEnv(env) };
}

export function tree(folder: string, exclude?: string): Map<string, string> {
  const found = new Map<string, string>();
  if (!fs.existsSync(folder)) return found;
  for (const entry of fs.readdirSync(folder, { recursive: true, withFileTypes: true })) {
    const full = path.join(entry.parentPath, entry.name);
    const relative = path.relative(folder, full).replaceAll(path.sep, "/");
    if (exclude && (relative === exclude || relative.startsWith(exclude + "/"))) continue;
    found.set(relative, entry.isDirectory() ? "<folder>" : fs.readFileSync(full, "utf8"));
  }
  return found;
}

export const SKILL = "---\nname: notes\ndescription: Keeps notes.\n---\n\nWrite notes.\n";
