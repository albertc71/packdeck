// Claude Code's own copy of a generated plugin, after a yes is taken back. The ask: "when a person takes back their yes
// to a hook, Packdeck refreshes or names the old copy Claude Code keeps, so no withdrawn hook stays there unnoticed".
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { canApproveMcp } from "../desktop/src/panel/hub-shared.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import type { CommandRunner, Homes } from "../src/types.ts";
import { installStandIns } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

installStandIns("sh");

const toolkit = fileURLToPath(new URL("fixtures/toolkit/", import.meta.url));

// Each part's label, what an audited copy calls its declaration, the file of the copy that declares it, and text only that
// declaration holds.
const PARTS = [
  { label: "hook on PostToolUse matching Edit|Write", name: "hook on PostToolUse", file: "hooks/hooks.json", mark: "format.js" },
  { label: "hook on PreToolUse matching Bash", name: "hook on PreToolUse", file: "hooks/hooks.json", mark: "guard.sh" },
  { label: "tool server notes", name: "tool server notes", file: ".mcp.json", mark: "notes.js" },
  { label: "tool server docs", name: "tool server docs", file: ".mcp.json", mark: "docs.example.com" },
  { label: "hook on Stop in skills/review-pr/SKILL.md", name: "hook on Stop", file: "skills/review-pr/SKILL.md", mark: "guard.sh" },
];

type Part = { id: string; label?: string; hash?: string; status?: string; refused?: string; activeIn?: string[]; oldCopies?: string[] };
type Listed = Pick<Part, "status" | "activeIn" | "oldCopies"> & { kind: string };

// Claude Code 2.1.354 as it answered in an offline scratch home: installing a plugin that is on keeps the copy already in
// its cache, and installing one that is missing or off copies the marketplace's folder again.
function claudeCode(homes: Homes): CommandRunner {
  return {
    run(agent, args) {
      const done = { code: 0, stdout: "", stderr: "" };
      if (agent !== "claude" || args[1] !== "install") return done;
      const plugin = path.join(args[args.indexOf("--marketplace") + 1], "plugins", args[2]);
      const { version } = JSON.parse(fs.readFileSync(path.join(plugin, ".claude-plugin", "plugin.json"), "utf8"));
      const copy = path.join(homes.claude, "plugins", "cache", "packdeck", args[2], version);
      const { enabledPlugins } = JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8"));
      if (fs.existsSync(copy) && enabledPlugins[`${args[2]}@packdeck`] === true) return done;
      fs.rmSync(copy, { recursive: true, force: true });
      fs.cpSync(plugin, copy, { recursive: true });
      return done;
    },
  };
}

function setup(t: TestContext, installs = true) {
  const root = scratchFolder(t, "packdeck-claude-copies-");
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.claude, { recursive: true });
  const open = (at: Homes = homes) => openEngine({ home: at.packdeck, homes: at, allowRoots: [root], ...(installs ? { registerWithCli: true, runner: claudeCode(at) } : {}) });
  const engine = open();
  const source = path.join(root, "toolkit");
  fs.cpSync(toolkit, source, { recursive: true });
  const skill = path.join(source, "skills", "review-pr", "SKILL.md");
  fs.writeFileSync(skill, fs.readFileSync(skill, "utf8").replace("\n---\n", `\nhooks: ${JSON.stringify({ Stop: [{ hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh" }] }] })}\n---\n`));
  const pack = engine.add(source);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  const part = (label: string) => (engine.parts() as Part[]).find((item) => item.label === label && !item.refused)!;
  const allow = (label: string) => engine.allowPart(part(label).id, part(label).hash!);
  const cache = path.join(homes.claude, "plugins", "cache", "packdeck");
  const copy = path.join(cache, "pd-work", "0.0.0");
  const holds = ({ file, mark }: (typeof PARTS)[number], folder = copy) => fs.existsSync(path.join(folder, file)) && fs.readFileSync(path.join(folder, file), "utf8").includes(mark);
  return { root, homes, open, engine, pack, part, allow, cache, copy, holds };
}

// The rule, in 60 cases: a yes to each of five parts (two hooks of a hooks file, a local and a remote tool server, and a
// hook a skill declares), taken back while the profile is on, off or removed, by a deny or by Restore, with and without a
// copy in Claude Code's cache. What the copy holds is read from the disk.
for (const state of ["on", "off", "removed"]) test(`a hook or tool server whose yes is taken back is named wherever Claude Code's copy still holds it, profile ${state}`, (t) => {
  let named = 0;
  for (const installs of [true, false]) for (const way of ["deny", "restore"]) for (const taken of PARTS) {
    const which = `${taken.label}, profile ${state}, ${way}, ${installs ? "a copy" : "no copy"}`;
    const { homes, engine, part, allow, cache, copy, holds } = setup(t, installs);
    for (const { label } of PARTS) allow(label);
    engine.on("Work");
    if (state !== "on") engine.off("Work");
    if (state === "removed") engine.deleteProfile("Work");
    const lines = (way === "deny" ? engine.denyPart(part(taken.label).id).effects : engine.restore()).filter((line) => line.includes(cache));
    if (!installs) {
      assert.deepEqual(lines, [], which);
      continue;
    }
    const says = (item: (typeof PARTS)[number]) => lines.some((line) => line.startsWith(`${item.name} without a current yes is still in ${path.join(copy, item.file)}; `));
    assert.ok(holds(taken), `${which}: the case needs a copy that still holds it`);
    assert.ok(says(taken), `${which}:\n${lines.join("\n")}`);
    named += 1;
    // Source: the choice made when this change was reviewed: such a part shows its own status, and the old copy is named
    // apart from it. Only Packdeck's own folder, which a deleted profile leaves behind until a later write, makes it active.
    const listed = part(taken.label);
    const own = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
    const active = holds(taken, own);
    const status = active ? "still-active" : "needs-yes";
    assert.ok(!active || state === "removed", which);
    assert.deepEqual([listed.status, listed.activeIn, listed.oldCopies], [status, active ? [own] : undefined, [copy]], which);
    const record = [...engine.hooks(), ...engine.mcpServers()].find((item) => item.id === listed.id)!;
    assert.deepEqual([record.approvalStatus, record.oldCopies], [status, [copy]], which);
    // Neither list has a row, for a part or for a file no part accounts for, that counts Claude Code's copy as active.
    for (const rows of [engine.parts() as Listed[], engine.mcpSnapshot().partSummaries as Listed[]]) {
      assert.deepEqual(rows.filter((row) => row.activeIn?.some((where) => where.startsWith(cache))), [], which);
      const old = rows.filter((row) => row.kind === "unknown" && row.oldCopies?.some((where) => where.startsWith(copy)));
      assert.ok(old.length > 0 && old.every((row) => (row.status === "still-active") === Boolean(row.activeIn)), which);
    }
    // A part that kept its yes is not named beside it, while its profile still brings it.
    if (way === "deny" && state !== "removed") for (const other of PARTS) if (other !== taken) assert.ok(!says(other), `${which}: ${other.label}`);
  }
  assert.equal(named, 10);
});

// Source: a review of this change found that the app refused a new yes while an agent's old copy stayed.
for (const agent of ["Claude Code", "Codex"]) test(`the app takes a new yes for a tool server while ${agent}'s copy still holds it`, (t) => {
  const { homes, engine, part, allow, copy } = setup(t, agent === "Claude Code");
  const notes = PARTS[2];
  allow(notes.label);
  engine.on("Work");
  if (agent === "Codex") fs.cpSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work"), path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work", "0.0.0"), { recursive: true });
  engine.denyPart(part(notes.label).id);
  const left = part(notes.label);
  assert.deepEqual([left.status, left.oldCopies], agent === "Codex" ? ["still-active", undefined] : ["needs-yes", [copy]]);
  const server = () => engine.mcpServers().find((item) => item.sourceKind === "library" && item.name === "notes")!;
  assert.equal(canApproveMcp(server(), false), true);
  engine.allowPart(part(notes.label).id, server().approvalHash!);
  assert.equal(server().approvalStatus, "allowed");
});

test("the lines about Claude Code's copy go once that copy is removed, or made again by a switch with the profile off", (t) => {
  for (const state of ["on", "off"] as const) {
    const { engine, part, allow, cache, copy, holds } = setup(t);
    const [format] = PARTS;
    allow(format.label);
    engine.on("Work");
    if (state === "off") engine.off("Work");
    const denied = engine.denyPart(part(format.label).id).effects.filter((line) => line.includes(cache));
    assert.ok(holds(format) && denied.length > 0, `profile ${state}: a copy that still holds it is named first`);
    if (state === "on") fs.rmSync(copy, { recursive: true });
    assert.deepEqual(engine[state]("Work").effects.filter((line) => line.includes(cache)), [], `profile ${state}`);
    assert.ok(fs.existsSync(path.join(copy, ".claude-plugin", "plugin.json")) && !holds(format), `profile ${state}: a clean copy`);
  }
});

// Claude Code keeps its first copy while the plugin is on, so that copy falls behind on every later change. Only a hook,
// tool server or part file in it that has no yes is worth a person's attention.
test("Claude Code's older copy is not named for a change of skills, and a part with a new yes stays allowed", (t) => {
  const { homes, engine, pack, part, allow, cache, copy } = setup(t);
  const notes = PARTS[2];
  allow(notes.label);
  engine.on("Work");
  const manifest = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work", ".claude-plugin", "plugin.json");
  const kept = path.join(copy, ".claude-plugin", "plugin.json");
  fs.writeFileSync(kept, JSON.stringify({ ...JSON.parse(fs.readFileSync(kept, "utf8")), skills: ["./skills/", "./claude-skills/"] }));
  assert.notEqual(fs.readFileSync(manifest, "utf8"), fs.readFileSync(kept, "utf8"));
  assert.deepEqual(engine.on("Work").effects.filter((line) => line.includes(cache)), []);

  const script = path.join(homes.packdeck, "library", pack.id, "files", "servers", "notes.js");
  assert.ok(fs.existsSync(script), script);
  fs.appendFileSync(script, "// changed\n");
  allow(notes.label);
  assert.equal(part(notes.label).status, "allowed");
  const old = fs.readdirSync(path.join(copy, "parts"), { recursive: true, encoding: "utf8" }).find((file) => path.basename(file) === "notes.js")!;
  assert.deepEqual(engine.on("Work").effects.filter((line) => line.includes(cache)), [
    `a file no part with a current yes brings is still in ${path.join(copy, "parts", old)}; remove that copy, or uninstall the plugin in Claude Code and install it again, to take it out`,
  ]);
});

// The library can be opened with another Claude Code home later, and the copy stays behind in the first one, also when
// Undo put back the record Packdeck had before it wrote to that home.
test("a copy left in an earlier Claude Code home is still named, after Undo too", (t) => {
  for (const undone of [false, true]) {
    const { root, homes, open, engine, part, allow, copy } = setup(t);
    const [format] = PARTS;
    allow(format.label);
    engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: true }] });
    if (undone) engine.plugins.undo();
    const later = { ...homes, claude: path.join(root, "later-claude") };
    fs.mkdirSync(later.claude);
    const { effects } = open(later).denyPart(part(format.label).id);
    assert.ok(effects.some((line) => line.startsWith(`${format.name} without a current yes is still in ${path.join(copy, format.file)}; `)), `undone ${undone}:\n${effects.join("\n")}`);
  }
});
