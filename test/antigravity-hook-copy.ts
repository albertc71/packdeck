import fs from "node:fs";
import path from "node:path";

// The old install predates this run: its hook must not depend on what today's publisher can quote.
export function seedAntigravityHookCopy(folder: string, script: string, { id, hash }: { id: string; hash: string }): string {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "plugin.json"), JSON.stringify({ name: path.basename(folder), version: "1.0.0" }));
  fs.writeFileSync(path.join(folder, ".packdeck-parts.json"), JSON.stringify({ parts: [{ id, hash }] }));
  fs.copyFileSync(script, path.join(folder, "guard.mjs"));
  const hooks = path.join(folder, "hooks.json");
  fs.writeFileSync(hooks, JSON.stringify({
    [id]: { PreToolUse: [{ hooks: [{ type: "command", command: "node ./guard.mjs" }] }] },
  }));
  return hooks;
}
