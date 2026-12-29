// Intent: a person agrees to a hook from what packdeck parts and packdeck parts allow show for each agent, so that is what
// Packdeck writes for the agent, and nothing is shown that the agent is not given (docs/plugin-parts.md).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { saveApprovals } from "../src/approvals.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { DECLARATION_FILES } from "../src/plugin-parts.ts";
import { scopeExecutableSearch, writeExecutableStandIn } from "./executable-stand-in.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Formal verification, bounded check. Rule: for each agent, packdeck parts shows a pack's hook with exactly the matcher,
// or lack of one, and the fields it has in that agent's file of the generated plugin, and shows a hook as left out
// exactly when that file does not hold it. The equality alone would still hold if a matcher vanished from both, so where
// each agent has one is checked apart. Not covered: hooks in front matter, commands with words that need quoting, and a
// hook written to ask for its script's program first, a question the preview leaves out.
test("bounded check: packdeck parts shows each agent a pack's hook as that agent's file of the plugin holds it (3 agents, 8 events, no matcher, *, a session source and every one or two of 10 tools)", (t) => {
  const root = scratchFolder(t, "packdeck-parts-preview-");
  const bin = path.join(root, "bin");
  writeExecutableStandIn(bin, "echo");
  t.after(scopeExecutableSearch(bin));
  // Antigravity has the first six events. Codex has all but PreInvocation, PostInvocation and Notification.
  const events = ["PreToolUse", "PostToolUse", "SessionStart", "Stop", "PreInvocation", "PostInvocation", "UserPromptSubmit", "Notification"];
  // Packdeck knows no Antigravity name for the last tool or for the session source.
  const tools = ["Bash", "Edit", "MultiEdit", "Write", "Read", "Grep", "Glob", "WebFetch", "Task", "NotebookEdit"];
  const matchers = [undefined, "*", "startup", ...tools, ...tools.flatMap((first, index) => tools.slice(index + 1).map((second) => `${first}|${second}`))];
  const hooks = events.flatMap((event) => matchers.map((matcher, index) => ({ event, matcher, command: `echo ${event}${index}` })));
  const pack = path.join(root, "guard");
  for (const folder of [".claude-plugin", "hooks"]) fs.mkdirSync(path.join(pack, folder), { recursive: true });
  fs.writeFileSync(path.join(pack, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }));
  fs.writeFileSync(path.join(pack, "hooks", "hooks.json"), JSON.stringify({ hooks: Object.fromEntries(events.map((event) => [event, hooks.filter((hook) => hook.event === event).map(({ matcher, command }) => ({ matcher, hooks: [{ type: "command", command, timeout: 5 }] }))])) }));

  const homes = defaultHomes(path.join(root, "home"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const { id: packId } = engine.add(pack);
  const parts = engine.parts().flatMap((part) => ("hash" in part ? [part] : []));
  saveApprovals(homes.packdeck, parts.map(({ id, hash, config, command }) => ({ id, packId, kind: "hook", config, key: "", command: command!, at: "", hash })));
  engine.createProfile("Work");
  engine.addToProfile("Work", packId);
  engine.on("Work");

  type Group = { matcher?: string; hooks: Record<string, unknown>[] };
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const lastWord = (entry: Record<string, unknown>) => String(entry.command).split(" ").at(-1)!;
  const written: Record<string, number> = {};
  for (const { file, form } of DECLARATION_FILES.filter(({ kind }) => kind === "hook")) {
    const declared = JSON.parse(fs.readFileSync(path.join(plugin, file), "utf8"));
    // Antigravity's file holds a map of events for each hook, and an entry there sits in a group or on its own.
    const maps: Record<string, (Group | Record<string, unknown>)[]>[] = form === "antigravity" ? Object.values(declared) : [declared.hooks];
    const held = maps.flatMap((map) => Object.entries(map)).flatMap(([event, entries]) => entries.map((entry) => {
      const { hooks: [own], ...group } = "hooks" in entry ? (entry as Group) : { hooks: [entry] };
      return [`${event} ${lastWord(own)}`, { ...group, ...own }] as const;
    }));
    const inFile = new Map<string, Record<string, unknown>>(held);
    assert.equal(inFile.size, held.length, `${file} holds each hook once`);
    for (const { event, matcher, command } of hooks) {
      const where = `${form}: ${event} matching ${matcher}`;
      const { leftOut, ...shown } = parts.find((part) => part.command === command)!.writes![form];
      assert.deepEqual(leftOut === undefined ? shown : undefined, inFile.get(`${event} ${lastWord({ command })}`), where);
      if (leftOut !== undefined) continue;
      if (form === "antigravity") assert.equal("matcher" in shown, event.endsWith("ToolUse") && matcher !== undefined, where);
      else assert.equal(shown.matcher, matcher, where);
    }
    written[form] = inFile.size;
  }
  // Of the 58 matchers, 11 name something Packdeck has no Antigravity name for.
  assert.deepEqual(written, { claude: 8 * 58, codex: 5 * 58, antigravity: 6 * (58 - 11) });
});
