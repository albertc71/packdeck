import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import type { openEngine } from "../src/engine.ts";
import { scopeExecutableSearch, writeExecutableStandIn } from "./executable-stand-in.ts";

// The settings acquire the matching hooks after publication, so both starts are present in the applied profile.
export function skillHookProfile(t: TestContext, engine: ReturnType<typeof openEngine>, home: string, claude: string, packdeck: string, codex?: string) {
  const bin = path.join(home, "bin");
  writeExecutableStandIn(bin, "echo");
  t.after(scopeExecutableSearch(bin));
  const pack = path.join(home, "release");
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  write(path.join(pack, ".claude-plugin/plugin.json"), JSON.stringify({ name: "release", version: "1.0.0" }));
  const groups = (codex ? ["ship", "review", "audit"] : ["ship"]).map((name) => {
    const group = { matcher: "Bash", hooks: [{ type: "command", command: `echo ${name} complete` }] };
    const text = `---\nname: ${name}\ndescription: Check the release.\nhooks: ${JSON.stringify({ PostToolUse: [group] })}\n---\nCheck the release.\n`;
    write(path.join(pack, "skills", name, "SKILL.md"), text);
    // Codex already has review, so Claude Code gets its own copy of just this skill.
    if (codex && name === "review") write(path.join(codex, "skills/review/SKILL.md"), text);
    return group;
  });
  engine.createProfile("Daily");
  engine.addToProfile("Daily", engine.add(pack).id);
  for (const part of engine.parts("Daily")) if ("hash" in part && part.hash) engine.allowPart(part.id, part.hash);
  engine.on("Daily");
  const settings = path.join(claude, "settings.json");
  write(settings, JSON.stringify({ ...JSON.parse(fs.readFileSync(settings, "utf8")), hooks: { PostToolUse: groups } }));
  return path.join(packdeck, "generated/marketplace/plugins/pd-daily");
}
