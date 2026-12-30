// Intent: a finding while single switches were made to go on when a folder closes: when ~/.codex stopped opening during a
// change set, such as the first switch the app previews, Claude Code kept the refused switch and every later write failed, or
// the app showed a switch that had taken effect as refused. The rule: when an agent's folder closes at any moment of a change
// set, every other agent's files end as they were before the set or, once it took effect, as the set leaves them; the app
// shows the same; the next change goes through while the folder is closed; and once it opens, the next change brings that
// folder to the same state too, with no recovery copy left. VISION.md: "A switch that fails part way is undone, or its error
// names each copy that still holds the change." and "A file or folder that someone edited by hand is left as it is and named,
// never overwritten or removed".
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { settingsAclOps } from "../src/settings-access.ts";
import { agentFiles, agentFolders, closed, filesOf, inside, passesThrough } from "./agent-folders.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scopeExecutableSearch, writeExecutableStandIn } from "./executable-stand-in.ts";
import { scratchFolder } from "./scratch-folder.ts";

const skip = readsEverything || passesThrough;
const JOURNAL = ".plugin-write.json";
const WAITING = ".plugin-waiting.json";

const FORMATTER = "prettier@3.4.2";
// Daily is on. With a hook, Daily's pack runs one after each edit through a package runner, and it has its yes.
function prepared(t: TestContext, hook = false) {
  let onWrite = (_file: string) => {};
  const world = agentFolders(t, { beforeWrite: (file) => onWrite(file) });
  const { home, homes, engine, write, skill } = world;
  skill("team/skills/sprint-notes", "Writes the notes of a sprint");
  skill("bugs/skills/triage", "Sorts new bugs by area");
  write(".claude/commands/ship.md", "---\ndescription: Ships a release\n---\n\nRun the release checklist.\n");
  write(".codex/hooks.json", `${JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "npm run types" }] }] } }, null, 2)}\n`);
  write(".gemini/config/mcp_config.json", `${JSON.stringify({ mcpServers: { tickets: { command: "tickets-server" } } }, null, 2)}\n`);
  if (hook) {
    write("team/.claude-plugin/plugin.json", `${JSON.stringify({ name: "team", version: "1.0.0", description: "The team's skills" }, null, 2)}\n`);
    write("team/hooks/hooks.json", `${JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: `npx --yes ${FORMATTER} --check .` }] }] } }, null, 2)}\n`);
    const bin = scratchFolder(t, "packdeck-runner-");
    writeExecutableStandIn(bin, "npx");
    t.after(scopeExecutableSearch([bin, process.env.PATH].join(path.delimiter)));
    engine.setPackageRunners(true);
  }
  const original = agentFiles(home);
  for (const [profile, folder] of [["Daily", "team"], ["Release", "bugs"]]) {
    engine.createProfile(profile);
    engine.addToProfile(profile, engine.add(path.join(home, folder)).id);
  }
  if (hook) {
    const [part] = engine.parts() as Array<{ id: string; hash: string }>;
    engine.allowPart(part.id, part.hash);
  }
  engine.on("Daily");
  return { ...world, original, journal: path.join(homes.packdeck, JOURNAL), beforeWrites: (hook: typeof onWrite) => { onWrite = hook; } };
}
type World = ReturnType<typeof prepared>;
const on = ({ snapshot }: Pick<World, "snapshot">) => snapshot().profiles.filter((profile) => profile.on).map((profile) => profile.name);
// The app's refresh goes first, since it takes the write lock and so finishes what an earlier set left.
const shown = (world: Pick<World, "home" | "snapshot">) => {
  const names = on(world);
  return { on: names, files: filesOf(world.home) };
};

// Writes each agent's settings twice.
const swap = { operations: [{ op: "switch", id: "profile:Release", enabled: true }, { op: "switch", id: "profile:Daily", enabled: false }] };

const moved = (leave: (folder: string) => void) => (folder: string) => {
  fs.renameSync(folder, `${folder}.away`);
  leave(folder);
  return () => {
    fs.rmSync(folder, { recursive: true, force: true });
    fs.renameSync(`${folder}.away`, folder);
  };
};
// A drive that drops out can leave a folder that refuses to open, none at all, or the empty one it was mounted on.
const ways: Record<string, (folder: string) => () => void> = {
  "cannot be opened": denyRead,
  "is gone": moved(() => {}),
  "is empty": moved((folder) => { fs.mkdirSync(folder); }),
};

type Saved = { phase: "writing" | "committed"; steps: { file: string; phase: string }[] };

// Runs a set and calls after once each state of its journal is on disk. With refuse, the set's last write fails, so all of it
// is undone.
function watching(t: TestContext, world: World, run: () => { effects: string[] }, after: (record: Saved, number: number) => void, refuse = false) {
  const rename = fs.renameSync;
  let number = 0;
  const { mock } = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    const record = to === world.journal ? JSON.parse(fs.readFileSync(from, "utf8")) as Saved : undefined;
    if (refuse && record?.phase === "committed") throw Object.assign(new Error(`ENOSPC: no space left on device, rename '${to}'`), { code: "ENOSPC" });
    rename(from, to);
    if (record) after(record, number++);
  });
  try {
    return { refused: false, said: run().effects.join("\n") };
  } catch (error) {
    return { refused: true, said: (error as Error).message };
  } finally {
    mock.restore();
    mock.resetCalls();
  }
}

const apply = (world: Pick<World, "engine">) => world.engine.plugins.apply(structuredClone(swap));

// Closes folder at the first moment that at accepts, while run goes on.
function closing(t: TestContext, world: World, folder: string, close: (folder: string) => () => void, at: (record: Saved, number: number) => boolean, run = () => apply(world), refuse = false) {
  let open: (() => void) | undefined;
  const ended = watching(t, world, run, (record, number) => {
    if (!open && at(record, number)) open = close(path.join(world.home, folder));
  }, refuse);
  assert.ok(open, `~/${folder} closed during the set`);
  t.after(() => { try { open!(); } catch { /* the check already opened it */ } });
  return { ...ended, open };
}

const owed = (world: World) => [JOURNAL, WAITING].filter((name) => fs.existsSync(path.join(world.homes.packdeck, name)));
// Recovery copies and half-made ones, which no agent loads.
const COPY = /\.plugin-(?:backup|discard)-|\.packdeck-|\.tmp$/;
const without = (files: Map<string, string>, folder: string) => new Map([...files].filter(([file]) => !inside(file, [folder, `${folder}.away`])));
const last = (record: Saved) => record.steps.at(-1);
const written = (world: World, file: string) => (record: Saved) => record.phase === "writing" && last(record)?.file === path.join(world.home, file) && last(record)?.phase === "applied";
const writtenTwice = (world: World, file: string) => (record: Saved) => written(world, file)(record) && record.steps.filter((step) => step.file === path.join(world.home, file)).length === 2;

// Bounded check of the rule on the real engine. The set switches one profile on and another off. One folder of the four a
// profile is written in closes once: at each state the set's journal takes while its newest step is in that folder, which is
// just before and just after each change there and while each is cleaned up after or undone, and as the set takes effect.
// An empty folder is tried for one agent whose settings alone change and for the one that also has plugins in its folder.
const agents = [".claude", ".codex", ".gemini", ".grok"];
const closes: { name: string; how: keyof typeof ways; refuse?: true; folders?: string[] }[] = [
  { name: "a change set writes or cleans up", how: "cannot be opened" },
  { name: "a change set writes or cleans up", how: "is gone" },
  { name: "a change set writes or cleans up", how: "is empty", folders: [".codex", ".grok"] },
  { name: "a refused change set is undone", how: "cannot be opened", refuse: true },
];
for (const { name, how, refuse, folders = agents } of closes) {
  test(`whenever an agent's folder ${how} from some moment on while ${name}, the other agents' files, the app and the next change are right, and so is that folder once it opens`, { skip }, (t) => {
    const clean = prepared(t);
    const states: Saved[] = [];
    assert.equal(watching(t, clean, () => apply(clean), (record) => states.push(record), refuse).refused, refuse ?? false);
    const switched = shown(clean);
    const undoing = refuse ? states.findLastIndex((record) => last(record)?.phase === "applied" && record.steps.length === Math.max(...states.map(({ steps }) => steps.length))) : 0;
    for (const folder of folders) {
      const place = path.join(clean.home, folder);
      const seen = new Set<string>();
      for (const [number, record] of states.entries()) {
        const step = last(record);
        const effect = record.phase === "committed" && states[number - 1].phase === "writing";
        const state = `${record.phase} ${record.steps.length} ${step?.phase}`;
        if (number < undoing || !step || !(effect || inside(step.file, [place])) || seen.has(state)) continue;
        seen.add(state);
        const world = prepared(t);
        const before = shown(world);
        const { refused, said, open } = closing(t, world, folder, ways[how], (_record, at) => at === number, undefined, refuse);
        const label = `~/${folder} ${how} at ${state} ${path.relative(clean.home, step.file)}: ${said}`;
        const expected = refused ? before : switched;
        assert.deepEqual(without(filesOf(world.home, [folder]), folder), without(expected.files, folder), label);
        assert.deepEqual(on(world), expected.on, label);
        assert.equal(fs.existsSync(world.journal), false, label);
        open();
        for (const [file, text] of filesOf(world.home)) {
          if (!refused || text === before.files.get(file) || COPY.test(file)) continue;
          const copy = /^\.grok\/plugins\/[^/]+/.exec(file)?.[0] ?? file;
          assert.ok(said.includes(path.join(world.home, copy)), `${copy} is named, ${label}`);
        }
        assert.deepEqual(shown(world), expected, `once open, ${label}`);
        assert.deepEqual(owed(world), [], label);
        world.engine.restore();
        assert.deepEqual(agentFiles(world.home), world.original, `after Restore, ${label}`);
      }
      assert.ok(seen.size > 1, `~/${folder} closed at some moment`);
    }
  });
}

// Grok Build's two lists of plugins stand in the order they were first written.
const sorted = (files: Map<string, string>) => new Map([...files].map(([file, text]) => [file, text.split("\n").sort().join("\n")]));

type Switched = { effects: string[] };
// One item of each kind, with the switch for it alone, the one for several at once and, for a hook, the one for several a
// command names.
function itemsOf({ engine, snapshot }: World) {
  const { commands, hooks, mcpServers, subagents } = snapshot();
  const agent = subagents.find((item) => item.name === "reviewer")!;
  const command = commands.find((item) => item.name === "ship")!;
  const hook = hooks.find((item) => item.command === "npm run types")!;
  const server = mcpServers.find((item) => item.name === "tickets")!;
  const skill = { packId: "installed:claude", relativePath: "code-review" };
  const items: { folder: string; name: string; to(enabled: boolean): Switched; many(enabled: boolean): Switched; named?(enabled: boolean): Switched }[] = [
    { folder: ".claude", name: "code-review", to: (enabled) => engine.toggleInstalledSkill({ ...skill, enabled }), many: (enabled) => engine.toggleInstalledMany({ items: [skill], enabled }) },
    { folder: ".claude", name: "reviewer", to: (enabled) => engine.toggleAgent(agent.id, enabled, "claude"), many: (enabled) => engine.toggleAgentsMany([{ id: agent.id, enabled, harness: "claude" }]) },
    { folder: ".claude", name: "ship", to: (enabled) => engine.toggleCommand(command.id, enabled), many: (enabled) => engine.toggleCommandsMany([{ id: command.id, enabled }]) },
    { folder: ".codex", name: "npm run types", to: (enabled) => engine.toggleHook(hook.id, enabled), many: (enabled) => engine.toggleHooksMany([{ id: hook.id, enabled }]), named: (enabled) => engine.switchNamedHooks([hook.id], enabled) },
    { folder: ".gemini", name: "tickets", to: (enabled) => engine.toggleMcpServer(server.id, enabled), many: (enabled) => engine.toggleMcpServersMany([{ id: server.id, enabled }]) },
  ];
  return items;
}

// Until they are switched on again or restored, only Packdeck's own folder holds these.
function switchOff(world: World) {
  const items = itemsOf(world);
  for (const { to } of items) to(false);
  return items;
}

for (const [how, close] of Object.entries(ways)) test(`change sets, single switches and Restore go on for the other agents while the folder that stopped a set ${how}`, { skip }, (t) => {
  const clean = prepared(t);
  switchOff(clean);
  apply(clean);
  const switched = shown(clean);
  clean.engine.restore();
  const restored = agentFiles(clean.home);
  assert.deepEqual([...restored.keys()].sort(), [...clean.original.keys()].sort());
  for (const [folder, file] of [[".claude", ".claude/settings.json"], [".codex", ".codex/config.toml"], [".gemini", ".gemini/config/config.json"], [".grok", ".grok/plugins/pd-release"]]) {
    for (const restores of [false, true]) {
      const world = prepared(t);
      const itsOwn = switchOff(world).filter((item) => item.folder === folder);
      const place = path.join(world.home, folder);
      const { refused, open } = closing(t, world, folder, close, written(world, file));
      assert.ok(refused, folder);
      // Antigravity made its list of tool servers anew in the empty folder, but not the settings that wait for Packdeck.
      if (how === "is empty" && folder === ".gemini") world.write(".gemini/config/mcp_config.json", '{ "mcpServers": {} }\n');
      const others = () => sorted(without(filesOf(world.home, [folder]), folder));
      // What the folder in the place of the lost one holds, if there is one: Packdeck adds and changes nothing there.
      const standIn = () => how !== "cannot be opened" && fs.existsSync(place) && fs.readdirSync(place, { recursive: true, encoding: "utf8" }).map((name) => [name, fs.statSync(path.join(place, name)).mtimeMs]);
      const stood = standIn();
      const { effects } = apply(world);
      assert.ok(effects.some((line) => line.includes(place)), `${folder} is named: ${effects.join("\n")}`);
      assert.deepEqual([others(), on(world)], [sorted(without(switched.files, folder)), ["Release"]], folder);
      if (restores) {
        const said = world.engine.restore();
        assert.deepEqual(without(agentFiles(world.home, [folder]), folder), without(restored, folder), folder);
        assert.deepEqual(standIn(), stood, `${folder} after Restore`);
        for (const { name } of itsOwn) assert.ok(said.some((line) => line.includes(name) && line.includes(place)), `Restore names ${name}: ${said.join("\n")}`);
        open();
      } else {
        world.engine.off("Release");
        assert.deepEqual(on(world), [], folder);
        world.engine.on("Release");
        for (const { name, to, named = to } of itsOwn) for (const change of [to, named]) assert.throws(() => change(true), (error: Error) => error.message.includes(place), name);
        assert.deepEqual([others(), on(world)], [sorted(without(switched.files, folder)), ["Release"]], folder);
        assert.deepEqual(standIn(), stood, folder);
        open();
        world.engine.on("Release");
        assert.deepEqual(sorted(filesOf(world.home)), sorted(switched.files), `${folder} once open`);
      }
      world.engine.restore();
      assert.deepEqual([agentFiles(world.home), owed(world)], [restored, []], folder);
    }
  }
});

// Findings of the review of this change: a hook of a pack that was switched off, or whose yes was taken back, read as gone
// everywhere, although Grok Build's own copy of the plugin still had it. Where another folder stood in, Packdeck wrote a new
// copy there and lost track of its own, so the hook stayed once the folder was back.
const beside = (t: TestContext, world: World, how: string) => {
  const { open } = closing(t, world, ".grok", ways[how], written(world, ".grok/plugins/pd-release"));
  const saysSo = ({ effects }: Switched, what: string) => {
    const left = effects.filter((line) => line.includes(path.join(world.home, ".grok")) && line.includes("it changed nothing there"));
    assert.deepEqual(left.map((line) => line.includes(WAITING)), [true], `${what}: ${effects.join("\n")}`);
  };
  return { open, saysSo };
};
for (const how of ["is gone", "is empty"]) test(`switching another agent's item goes through beside a folder that ${how}, and says that folder was left out`, { skip }, (t) => {
  const world = prepared(t);
  const items = itemsOf(world);
  const { saysSo } = beside(t, world, how);
  for (const { name, to, many, named } of items) {
    for (const [at, change] of [to, many, ...(named ? [named] : [])].entries()) {
      for (const enabled of [false, true]) {
        const before = filesOf(world.home);
        saysSo(change(enabled), `${name} ${enabled ? "on" : "off"}${at ? " with others" : ""}`);
        assert.notDeepEqual(filesOf(world.home), before, name);
      }
    }
  }
});

const yeses: Record<string, (engine: World["engine"], hook: { id: string; approvalHash?: string }) => Switched> = {
  "switched off": (engine, { id }) => engine.toggleHook(id, false),
  "switched off with others": (engine, { id }) => engine.toggleHooksMany([{ id, enabled: false }]),
  "switched off by a command that names several": (engine, { id }) => engine.switchNamedHooks([id], false),
  "whose yes is taken back": (engine, { id }) => engine.denyPart(id),
  "whose yes goes with package runners": (engine) => engine.setPackageRunners(false),
  "given its yes": (engine, { id, approvalHash }) => engine.allowPart(id, approvalHash!),
};
for (const how of ["is gone", "is empty"]) for (const [what, change] of Object.entries(yeses)) test(`a pack's hook ${what} beside a folder that ${how} leaves that folder out, says so, and is right there once it is back`, { skip }, (t) => {
  const world = prepared(t, true);
  const { home, engine } = world;
  const hook = world.snapshot().hooks.find((item) => item.sourceKind === "library")!;
  // The folders with a copy of the hook, but for the pack's own, which agents do not load.
  const copies = () => [...new Set([...filesOf(home, ["team"])].filter(([, text]) => text.includes(FORMATTER)).map(([file]) => file.split("/")[0]))].sort();
  assert.deepEqual(copies(), [".grok", ".packdeck"]);
  const given = what === "given its yes";
  if (given) engine.denyPart(hook.id);
  const { open, saysSo } = beside(t, world, how);
  saysSo(change(engine, hook), what);
  assert.deepEqual([...filesOf(home).keys()].filter((file) => inside(file, [".grok"])), []);
  assert.deepEqual(copies(), given ? [".packdeck"] : [".grok.away"]);
  open();
  // What the line asks for.
  engine.off("Daily");
  engine.on("Daily");
  assert.deepEqual([copies(), owed(world)], [given ? [".grok", ".packdeck"] : [], []]);
});

test("two folders that close during one change set each get their files back once they open, in whichever order", { skip }, (t) => {
  for (const first of [".claude", ".codex"]) {
    const world = prepared(t);
    const before = shown(world);
    let claude: (() => void) | undefined;
    const { refused, said, open } = closing(t, world, ".codex", denyRead, (record) => {
      if (!written(world, ".codex/config.toml")(record)) return false;
      claude = denyRead(path.join(world.home, ".claude"));
      return true;
    });
    t.after(() => { try { claude!(); } catch { /* the check already opened it */ } });
    assert.ok(refused && [".claude/settings.json", ".codex/config.toml"].every((file) => said.includes(path.join(world.home, file))), said);
    const opens = first === ".codex" ? [open, claude!] : [claude!, open];
    opens[0]();
    const other = first === ".codex" ? ".claude" : ".codex";
    assert.deepEqual(on(world), before.on);
    assert.deepEqual(filesOf(world.home, [other]), without(before.files, other), `${first} opened first`);
    opens[1]();
    assert.deepEqual([shown(world), owed(world)], [before, []], `${first} opened first`);
  }
});

// Only the newer of two writes to one file can be undone first.
test("a folder that opens again while Packdeck is still undoing the set gets its files back at the next change", { skip }, (t) => {
  const world = prepared(t);
  const before = shown(world);
  let open: (() => void) | undefined;
  const rename = fs.renameSync;
  const { mock } = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (path.basename(String(to)) !== WAITING) return;
    open?.();
    open = undefined;
  });
  const { refused, said } = closing(t, world, ".codex", (folder) => open = denyRead(folder), writtenTwice(world, ".codex/config.toml"), undefined, true);
  mock.restore();
  assert.ok(refused && !open, said);
  assert.deepEqual([shown(world), owed(world), world.engine.recoveryNotices()], [before, [], []]);
});

test("Undo of a change set that took effect as a folder closed says so, and the folder follows once it opens", { skip }, (t) => {
  const world = prepared(t);
  const before = shown(world);
  apply(world);
  const { refused, said, open } = closing(t, world, ".codex", denyRead, (record) => record.phase === "committed", () => world.engine.plugins.undo());
  assert.equal(refused, false, said);
  assert.ok(said.includes(`could not open ${path.join(world.home, ".codex")} to remove its recovery copies`), said);
  assert.deepEqual([on(world), filesOf(world.home, [".codex"])], [before.on, without(before.files, ".codex")]);
  open();
  assert.deepEqual([shown(world), owed(world)], [before, []]);
});

// Each way to come to the edited file: at the app's next refresh, beside another agent's closed folder, and as Packdeck undoes
// another set that failed after the folder opened.
const comesBack: Record<string, (t: TestContext, world: World, edit: () => void) => string> = {
  "at the next refresh": (_t, world, edit) => {
    edit();
    world.snapshot();
    return world.engine.recoveryNotices().join("\n");
  },
  "while another agent's folder is closed": (_t, world, edit) => {
    edit();
    const open = denyRead(path.join(world.home, ".gemini"));
    try { world.snapshot(); } finally { open(); }
    return world.engine.recoveryNotices().join("\n");
  },
  "as another change set fails": (t, world, edit) => {
    let edited = false;
    const { refused, said } = watching(t, world, () => apply(world), (record) => {
      if (edited || !written(world, ".claude/settings.json")(record)) return;
      edited = true;
      edit();
    }, true);
    assert.ok(refused && /^ENOSPC/.test(said) && !said.includes("pending"), said);
    return said;
  },
};
for (const [when, settle] of Object.entries(comesBack)) test(`settings edited before Packdeck could put them back, ${when}, keep the edit, are named, and lose only Packdeck's entries on Restore`, { skip }, (t) => {
  const world = prepared(t);
  const settings = path.join(world.home, ".codex/config.toml");
  const { open } = closing(t, world, ".codex", denyRead, written(world, ".codex/config.toml"));
  let edited = "";
  const said = settle(t, world, () => {
    open();
    fs.appendFileSync(settings, '\n[mcp_servers.search]\ncommand = "search-server"\n');
    edited = fs.readFileSync(settings, "utf8");
  });
  assert.equal(fs.readFileSync(settings, "utf8"), edited);
  assert.match(said, new RegExp(`kept ${settings}, which changed before Packdeck could put back`));
  assert.deepEqual([owed(world), [...filesOf(world.home).keys()].filter((file) => COPY.test(file))], [[], []]);
  assert.deepEqual(on(world), ["Daily"]);
  world.engine.restore();
  assert.deepEqual(fs.readFileSync(settings, "utf8").split("\n").filter(Boolean), ["[mcp_servers.docs]", 'command = "docs-server"', "[mcp_servers.search]", 'command = "search-server"']);
});

test("a check of the access rules that times out once the folder opens is made again at the next change, and nothing reads as edited", { skip }, (t) => {
  const world = prepared(t);
  const before = shown(world);
  const { open } = closing(t, world, ".codex", denyRead, written(world, ".codex/config.toml"));
  open();
  const left = filesOf(world.home);
  const { mock } = t.mock.method(settingsAclOps, "readAcl", (file: string) => { throw new Error(`Packdeck timed out reading access rules for ${file}`); });
  assert.deepEqual([on(world), filesOf(world.home), world.engine.recoveryNotices()], [before.on, left, []]);
  mock.restore();
  assert.notEqual(left.get(".codex/config.toml"), before.files.get(".codex/config.toml"));
  assert.deepEqual([shown(world), owed(world), world.engine.recoveryNotices()], [before, [], []]);
});

// A drive mounted again can get another device number, and every identity Packdeck recorded there starts with the old one.
test("a drive that is mounted again under another device number gets its files back, and nothing reads as edited", { skip }, (t) => {
  for (const [folder, file] of [[".codex", ".codex/config.toml"], [".grok", ".grok/plugins/pd-release"]]) {
    const world = prepared(t);
    const before = shown(world);
    const { open } = closing(t, world, folder, ways["is empty"], written(world, file));
    open();
    const mounted = path.join(world.home, folder);
    const opened = new Set<number>();
    const { lstatSync, fstatSync, openSync, closeSync } = fs;
    const changeDevice = (stat: fs.BigIntStats) => Object.defineProperty(stat, "dev", { value: stat.dev + 1n });
    const hooks = [
      t.mock.method(fs, "lstatSync", ((at: string, options?: fs.StatSyncOptions) => {
        const info = lstatSync(at, options);
        return info && options?.bigint && inside(at, [mounted]) ? changeDevice(info as fs.BigIntStats) : info;
      }) as typeof fs.lstatSync),
      t.mock.method(fs, "openSync", (at: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
        const fd = openSync(at, flags, mode);
        if (inside(String(at), [mounted])) opened.add(fd);
        return fd;
      }),
      t.mock.method(fs, "fstatSync", ((fd: number, options?: fs.StatOptions) => {
        const info = fstatSync(fd, options);
        return options?.bigint && opened.has(fd) ? changeDevice(info as fs.BigIntStats) : info;
      }) as typeof fs.fstatSync),
      t.mock.method(fs, "closeSync", (fd: number) => {
        opened.delete(fd);
        closeSync(fd);
      }),
    ];
    let remounted: ReturnType<typeof shown>;
    try { remounted = shown(world); }
    finally { for (const hook of hooks) hook.mock.restore(); }
    assert.deepEqual([remounted, owed(world), world.engine.recoveryNotices()], [before, [], []], folder);
    world.engine.restore();
    assert.deepEqual(agentFiles(world.home), world.original, folder);
  }
});

test("a plugin folder someone added to before Packdeck could take it back stays as it is and is named", { skip }, (t) => {
  const world = prepared(t);
  const plugin = path.join(world.home, ".grok/plugins/pd-release");
  const { open } = closing(t, world, ".grok", denyRead, written(world, ".grok/plugins/pd-release"));
  open();
  fs.writeFileSync(path.join(plugin, "NOTES.md"), "Ask Sam before changing this.\n");
  const kept = fs.readdirSync(plugin, { recursive: true });
  world.snapshot();
  assert.deepEqual(fs.readdirSync(plugin, { recursive: true }), kept);
  assert.ok(world.engine.recoveryNotices().some((line) => line.includes(`kept ${plugin}, which changed`)));
  assert.deepEqual(owed(world), []);
});

// Grok Build runs the hooks of a plugin that stands in its folder.
test("a yes taken back while Grok's folder is closed stays taken back when the plugin that held it returns to that folder", { skip }, (t) => {
  const world = prepared(t, true);
  const { home, engine } = world;
  const [part] = engine.parts() as Array<{ id: string }>;
  const plugin = path.join(home, ".grok/plugins/pd-daily");
  const hooks = () => [...filesOf(home).keys()].filter((file) => inside(file, [".grok"]) && file.includes("hooks"));
  assert.ok(hooks().length > 0);
  const { open } = closing(t, world, ".grok", denyRead, written(world, ".grok/plugins/pd-daily"));
  engine.denyPart(part.id);
  open();
  assert.deepEqual(on(world), ["Daily"]);
  assert.ok(fs.existsSync(path.join(plugin, "skills/sprint-notes/SKILL.md")));
  assert.deepEqual(hooks(), []);
  assert.deepEqual(owed(world), []);
});

// Recovery runs before the panel's read-only scan. A nested subagent folder that did not block the set must not block
// the rebuild that keeps a withdrawn hook out of Grok Build when its folder opens again.
test("Restore while Grok Build waits keeps its hook out and leaves refresh and switches working beside a closed subagent folder", { skip }, (t) => {
  const world = prepared(t, true);
  const { home, engine } = world;
  const reviewer = ".claude/agents/reviewer";
  const folder = path.join(home, reviewer);
  fs.mkdirSync(folder);
  fs.renameSync(`${folder}.md`, path.join(folder, "agent.md"));
  const hasHook = () => [...filesOf(home, [reviewer, "team"])].some(([, text]) => text.includes(FORMATTER));
  assert.ok(hasHook());
  closed([folder], () => {
    const { open } = closing(t, world, ".grok", denyRead, written(world, ".grok/plugins/pd-daily"));
    engine.restore();
    assert.deepEqual(owed(world), [WAITING]);
    open();
    assert.deepEqual(on(world), []);
    assert.deepEqual(owed(world), []);
    assert.equal(hasHook(), false);
    engine.on("Release");
    assert.deepEqual(on(world), ["Release"]);
    assert.deepEqual(owed(world), []);
    assert.equal(hasHook(), false);
  });
});

// The switch would write on top of what the stopped set left in the settings.
test("a switch that starts just before the folder opens is refused there, and goes through once Packdeck has put the folder back", { skip }, (t) => {
  const world = prepared(t);
  const before = shown(world);
  const { open } = closing(t, world, ".codex", denyRead, written(world, ".codex/config.toml"));
  const access = fs.accessSync;
  const { mock } = t.mock.method(fs, "accessSync", (file: fs.PathLike, mode?: number) => {
    try {
      access(file, mode);
    } catch (error) {
      if (file === path.join(world.home, ".codex")) open();
      throw error;
    }
  });
  assert.throws(() => world.engine.on("Release"), /config\.toml still waits for Packdeck to put back what a stopped change wrote there/);
  mock.restore();
  assert.deepEqual([shown(world), owed(world)], [before, []]);
  world.engine.on("Release");
  assert.deepEqual(on(world), ["Daily", "Release"]);
});

// Stops Packdeck as a power cut would: once stop accepts a change of a recovery record, nothing more reaches the disk. The
// write lock names this process, which a new one would find ended, so its files may still go.
function stopping(t: TestContext, world: World, run: () => unknown, stop: (number: number) => boolean): boolean {
  let [number, stopped] = [0, false];
  const names = ["renameSync", "unlinkSync", "rmSync", "rmdirSync", "mkdirSync", "writeFileSync", "copyFileSync", "openSync", "chmodSync"] as const;
  const mocks = names.map((name) => {
    const original = fs[name] as (...args: unknown[]) => unknown;
    return t.mock.method(fs, name, (...args: unknown[]) => {
      const place = String(args[name === "renameSync" || name === "copyFileSync" ? 1 : 0]);
      if (stopped && !/[\\/]\.(?:write-lock|retired-lock|lock-)/.test(`${args[0]} ${place}`)) throw new Error("Packdeck was stopped");
      const result = original(...args);
      if ((name === "renameSync" || name === "unlinkSync" || name === "rmSync") && [JOURNAL, WAITING].includes(path.basename(place)) && stop(number++)) stopped = true;
      return result;
    });
  });
  try { run(); } catch (error) { if (!stopped) throw error; }
  finally {
    for (const { mock } of mocks) {
      mock.restore();
      mock.resetCalls();
    }
  }
  return stopped;
}

const restarted = ({ home, homes }: World) => {
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
  return { home, engine, snapshot: () => createPanelRequests(engine)["packdeck.snapshot"]() };
};

// Bounded check of the same rule over a stop: Codex's folder closes after the second change of its settings, in a set that is
// then refused, or as the set takes effect. Packdeck stops at each change of a recovery record from then on, with the folder
// closed or as it finishes there once open.
for (const [name, at] of [
  ["undoes a change set", (world: World) => writtenTwice(world, ".codex/config.toml")],
  ["cleans up after a change set", () => (record: Saved) => record.phase === "committed"],
] as const) test(`a stop at any moment while Packdeck ${name} beside a closed folder leaves the same files once it runs again`, { skip }, (t) => {
  const clean = prepared(t);
  const before = shown(clean);
  apply(clean);
  const undone = name === "undoes a change set";
  const expected = undone ? before : shown(clean);
  for (const during of ["closed", "open"]) {
    let stops = 0;
    for (let stopped = true; stopped; stops += 1) {
      const world = prepared(t);
      let from = Infinity;
      let open = () => {};
      const end = () => {
        const ended = closing(t, world, ".codex", (folder) => {
          if (during === "closed") from = 0;
          return denyRead(folder);
        }, at(world), undefined, undone);
        open = ended.open;
      };
      let count = 0;
      const stop = () => from === 0 && count++ === stops;
      if (during === "closed") stopped = stopping(t, world, end, stop);
      else {
        end();
        open();
        from = 0;
        stopped = stopping(t, world, () => world.snapshot(), stop);
      }
      const again = restarted(world);
      const label = `${stopped ? `stopped at change ${stops}` : "not stopped"} with the folder ${during}`;
      if (during === "closed") {
        assert.deepEqual(on(again), expected.on, label);
        assert.deepEqual(filesOf(world.home, [".codex"]), without(expected.files, ".codex"), label);
        assert.equal(fs.existsSync(world.journal), false, label);
        open();
      }
      assert.deepEqual([shown(again), owed(world), again.engine.recoveryNotices()], [expected, [], []], label);
    }
    t.diagnostic(`${stops - 1} stops with the folder ${during}`);
    assert.ok(stops > 1, `some stop fell while the folder was ${during}`);
  }
});
