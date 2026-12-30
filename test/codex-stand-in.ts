import fs from "node:fs";
import path from "node:path";
import type { CommandResult } from "../src/types.ts";

// codex plugin add and codex plugin remove as far as Packdeck can see them: as Codex 0.173 does, the install copies the
// plugin Packdeck offers into Codex's cache whole before it ends, and the removal deletes the plugin's cached folder and
// its settings table. The table is there before the install, since Packdeck writes it.
export function codexStandIn(homes: { codex: string; packdeck: string }, args: string[]): CommandResult {
  const [, action, id] = args;
  const slug = id.split("@")[0];
  const cached = path.join(homes.codex, "plugins", "cache", "packdeck", slug);
  if (action === "add") fs.cpSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", slug), path.join(cached, "0.0.0"), { recursive: true });
  if (action === "remove") {
    fs.rmSync(cached, { recursive: true, force: true });
    const config = path.join(homes.codex, "config.toml");
    const [before, after] = fs.readFileSync(config, "utf8").split(`[plugins."${id}"]`);
    if (after !== undefined) {
      const next = after.search(/^\[/m);
      fs.writeFileSync(config, before + (next < 0 ? "" : after.slice(next)));
    }
  }
  return { code: 0, stdout: "", stderr: "" };
}
