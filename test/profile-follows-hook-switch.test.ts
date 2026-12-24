// Intent: switching off your own copy of a hook that a profile also holds must give the agent the profile's copy in that
// same step, and must not make Packdeck call its own plugin manifest stray. The report behind this: packdeck parts named
// the profile's .codex-plugin/plugin.json as one that points an agent elsewhere until some other switch wrote the plugin
// again. The same report asks that a Codex manifest which names no hooks file stays named where Codex would fall back to
// Claude Code's.
// A later report: after Codex could not install the profile again, its old copy still ran the hook beside the person's own,
// while packdeck hooks, the app's Hooks page and packdeck dedupe --check judged by the plugin Packdeck wrote and said it ran
// once. All three must judge by the copy Codex runs.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import type { CommandRunner } from "../src/types.ts";
import { installStandIns } from "./agent-env.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

installStandIns("node", "sh");

const toolkit = fileURLToPath(new URL("fixtures/toolkit", import.meta.url));
const FORMATS = "hook on PostToolUse matching Edit|Write";
const OWNERS = ["claude", "codex"] as const;
type Owner = (typeof OWNERS)[number];
type Manifest = Record<string, unknown>;

const read = (file: string): Manifest => JSON.parse(fs.readFileSync(file, "utf8"));
const holds = (file: string) => fs.existsSync(file) && fs.readFileSync(file, "utf8").includes("format.js");

// Claude Code's settings and Codex's hooks file each run the person's own copy of the toolkit pack's format hook, whose
// yes is given, and the profile Work, which is off, holds that pack. Grok Build reads Claude Code's settings too. An
// install puts the plugin Packdeck offers in Codex's cache, in place of the copy there, as codex plugin add does.
function setup(t: TestContext) {
  const root = scratchFolder(t, "packdeck-hook-switch-");
  const homes = defaultHomes(root);
  for (const home of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(home, { recursive: true });
  const script = path.join(homes.claude, "hooks", "format.js");
  fs.mkdirSync(path.dirname(script));
  fs.copyFileSync(path.join(toolkit, "hooks", "format.js"), script);
  const own = JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: `node "${script}"` }] }] } }, null, 2);
  const settings: Record<Owner, string> = { claude: path.join(homes.claude, "settings.json"), codex: path.join(homes.codex, "hooks.json") };
  for (const file of Object.values(settings)) fs.writeFileSync(file, own);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const cache = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work");
  const codex = { copy: path.join(cache, "installed"), fails: false };
  const runner: CommandRunner = {
    run(command, args) {
      if (command !== "codex" || args[1] !== "add") return { code: 0, stdout: "", stderr: "" };
      if (codex.fails) return { code: 1, stdout: "", stderr: "Error: failed to install plugin" };
      const [slug] = args[2].split("@");
      const kept = path.join(cache, "..", slug);
      fs.rmSync(kept, { recursive: true, force: true });
      fs.cpSync(path.join(plugin, "..", slug), path.join(kept, "installed"), { recursive: true });
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const pack = engine.add(toolkit);
  const part = engine.parts().find((item) => "label" in item && item.label === FORMATS) as { id: string; hash: string };
  engine.allowPart(part.id, part.hash);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  const ids = Object.fromEntries(OWNERS.map((owner) => [owner, engine.hooks({ sourceKind: "installed", harness: owner }).find((hook) => hook.sourceFile === settings[owner])!.id])) as Record<Owner, string>;
  // The agents a plugin folder gives the hook to. Codex reads the file its manifest names.
  const given = (folder: string): Owner[] => [
    ...(holds(path.join(folder, "hooks", "hooks.json")) ? ["claude" as const] : []),
    ...(read(path.join(folder, ".codex-plugin", "plugin.json")).hooks === "./hooks/codex-hooks.json" && holds(path.join(folder, "hooks", "codex-hooks.json")) ? ["codex" as const] : []),
  ];
  // What packdeck parts says of the copies beyond the parts of the pack itself, by what it is.
  const named = () => Object.fromEntries(engine.parts().flatMap((item) => (item.kind === "unknown" && "activeIn" in item && item.activeIn ? [[item.id, [...item.activeIn].sort()]] : [])));
  // What packdeck hooks and the Hooks page say of the person's own Codex hook, unless it is off, and of the pack's, unless
  // the pack was removed, then the duplicates packdeck dedupe --check lists for Codex, a skill by its name.
  const reported = () => {
    const hooks = engine.hooks();
    const { activeDuplicates } = engine.dedupe();
    return {
      own: hooks.find((hook) => hook.sourceFile === settings.codex && !hook.stashed)?.duplicateStatus.status ?? "off",
      pack: hooks.find((hook) => hook.id === part.id)?.duplicateStatus.status ?? "gone",
      dedupe: activeDuplicates.filter(({ harness }) => harness === "codex").map(({ kind, name }) => (kind === "hook" ? kind : name)),
    };
  };
  return { homes, engine, pack, settings, ids, plugin, cache, codex, given, named, reported };
}

const TWICE = { own: "active-duplicate", pack: "active-duplicate", dedupe: ["hook"] };
const ONCE = { own: "unique", pack: "inactive-duplicate", dedupe: [] };

const STRAY = "a plugin manifest that points an agent elsewhere than Packdeck writes";
// Each way the person's own two copies can be on.
const LAYOUTS: Owner[][] = [["claude", "codex"], ["claude"], ["codex"], []];
const without = (owners: Owner[]) => OWNERS.filter((owner) => !owners.includes(owner));

// Bounded check of one rule on the real engine: from every combination of the person's two own copies and the profile
// being on or off, each switch leaves the profile giving the hook to exactly the agents whose own copy is off, Codex's
// copy included while the profile is on. Packdeck names nothing of its own in the plugin or in any agent's copy, and while
// the profile is off Codex may hold any copy Packdeck ever offered it.
test("whichever own hooks and profile are on, each switch gives the hook to the agents whose own copy is off, and names nothing Packdeck wrote", (t) => {
  const { homes, engine, ids, plugin, cache, codex, given, named } = setup(t);
  type Part = Owner | "profile";
  let now: Record<Part, boolean> = { claude: true, codex: true, profile: true };
  const actions: Record<string, { parts: Part[]; run: () => { effects: string[] } }> = {
    "Claude Code's own": { parts: ["claude"], run: () => engine.toggleHook(ids.claude, !now.claude) },
    "Codex's own": { parts: ["codex"], run: () => engine.toggleHook(ids.codex, !now.codex) },
    "both own in one step": { parts: ["claude", "codex"], run: () => engine.toggleHooksMany(OWNERS.map((owner) => ({ id: ids[owner], enabled: !now[owner] }))) },
    "the profile": { parts: ["profile"], run: () => (now.profile ? engine.off("Work") : engine.on("Work")) },
  };
  const layouts = path.join(homes.codex, "..", "layouts");
  const act = (action: string) => {
    const { parts, run } = actions[action];
    const label = `${action} from ${JSON.stringify(now)}`;
    for (const index of LAYOUTS.keys()) fs.rmSync(path.join(cache, `v${index}`), { recursive: true, force: true });
    const { effects } = run();
    now = { ...now, ...Object.fromEntries(parts.map((part) => [part, !now[part]])) };
    const off = OWNERS.filter((owner) => !now[owner]);
    assert.deepEqual(given(plugin), off, `the plugin after ${label}`);
    if (now.profile) {
      assert.deepEqual(given(codex.copy), off, `Codex's copy after ${label}`);
      assert.equal(holds(path.join(homes.grok, "plugins", "pd-work", "hooks", "hooks.json")), !now.claude, `Grok Build's copy after ${label}`);
    } else fs.cpSync(layouts, cache, { recursive: true });
    assert.deepEqual(named(), {}, `packdeck parts after ${label}`);
    assert.deepEqual(effects.filter((line) => line.includes("still in")), [], label);
  };
  engine.on("Work");
  for (const [index, owners] of LAYOUTS.entries()) {
    engine.toggleHooksMany(OWNERS.map((owner) => ({ id: ids[owner], enabled: owners.includes(owner) })));
    fs.cpSync(plugin, path.join(layouts, `v${index}`), { recursive: true });
    assert.deepEqual(given(path.join(layouts, `v${index}`)), without(owners));
  }
  engine.toggleHooksMany(OWNERS.map((owner) => ({ id: ids[owner], enabled: true })));

  const states = [true, false].flatMap((claude) => [true, false].flatMap((codex) => [true, false].map((profile) => ({ claude, codex, profile }))));
  const left = new Set(states.flatMap((from) => Object.keys(actions).map((action) => JSON.stringify([from, action]))));
  assert.equal(left.size, 32);
  // Each case starts where the last one ended when it can, and otherwise one switch nearer to a state with a case left.
  while (left.size > 0) {
    const open = Object.keys(actions).find((action) => left.has(JSON.stringify([now, action])));
    if (open !== undefined) {
      left.delete(JSON.stringify([now, open]));
      act(open);
      continue;
    }
    const away = [...left].map((item) => JSON.parse(item)[0]).map((from) => (Object.keys(now) as Part[]).filter((part) => from[part] !== now[part])).sort((one, other) => one.length - other.length)[0];
    act(Object.keys(actions).find((action) => actions[action].parts.join() === away[0])!);
  }
});

// Bounded check of the other side of the rule: a copy Codex keeps is named exactly when its manifest sends Codex to hooks
// in another file than Codex's own, or names no hooks file while the copy holds one, whatever own copies are on now and
// were on when Packdeck wrote it. The profile stays off, since Packdeck installs nothing beside copies it did not make.
test("a copy's Codex manifest is named for each hooks route that does not lead Codex to its own hooks, and for no other", (t) => {
  const { engine, ids, plugin, cache, named } = setup(t);
  engine.on("Work");
  engine.off("Work");
  const switchTo = (owners: Owner[]) => engine.toggleHooksMany(OWNERS.map((owner) => ({ id: ids[owner], enabled: owners.includes(owner) })));
  const elsewhere = ["./hooks/hooks.json", "./elsewhere/codex-hooks.json", "hooks/codex-hooks.json", "./hooks/", ["./hooks/codex-hooks.json", "./hooks/hooks.json"], [], {}];
  const stray: string[] = [];
  let copies = 0;
  for (const written of LAYOUTS) {
    switchTo(written);
    const layout = path.join(cache, "..", "layout");
    fs.rmSync(layout, { recursive: true, force: true });
    fs.cpSync(plugin, layout, { recursive: true });
    for (const route of ["./hooks/codex-hooks.json", undefined, ...elsewhere]) {
      const copy = path.join(cache, `v${(copies += 1)}`);
      const manifest = path.join(copy, ".codex-plugin", "plugin.json");
      fs.cpSync(layout, copy, { recursive: true });
      fs.writeFileSync(manifest, JSON.stringify({ ...read(manifest), hooks: route }));
      const noHooksWritten = written.length === 2;
      if (route !== "./hooks/codex-hooks.json" && !(route === undefined && noHooksWritten)) stray.push(manifest);
    }
    fs.rmSync(layout, { recursive: true });
  }
  assert.deepEqual([copies, stray.length], [36, 31]);
  for (const owners of LAYOUTS) {
    switchTo(owners);
    assert.deepEqual(named()[STRAY], stray.sort(), `with ${owners.join(" and ") || "no"} own copy on`);
  }
});

// Codex's copy then still runs the hook beside the person's own, so staying silent would hide a real problem.
test("when Codex cannot install the profile again, switching your own hook on reports the failure and names the hook that runs twice", (t) => {
  const { engine, ids, codex, given, named } = setup(t);
  engine.on("Work");
  engine.toggleHook(ids.codex, false);
  codex.fails = true;
  const { commands } = engine.toggleHook(ids.codex, true);
  assert.deepEqual(commands?.filter(({ code }) => code !== 0).map(({ command, stderr }) => [command, stderr]), [["codex plugin add pd-work@packdeck", "Error: failed to install plugin"]]);
  assert.deepEqual(given(codex.copy), ["codex"]);
  assert.deepEqual(named(), { "hook on PostToolUse beyond what Packdeck writes there": [path.join(codex.copy, "hooks", "codex-hooks.json")] });

  codex.fails = false;
  engine.on("Work");
  assert.deepEqual([given(codex.copy), named()], [[], {}]);
});

// Bounded check of one rule on the real engine: the hooks list and the duplicate check say that Codex runs the hook twice
// exactly when the person's own copy is on, the profile is on, and the copy Codex holds has the hook, or Packdeck's own
// plugin does where Codex holds no copy. Every combination of the two switches, that plugin and Codex's copy is tried with
// the hook's pack in the library, and again with the pack removed, when Packdeck's own plugin no longer has the hook.
test("Codex is said to run a hook twice exactly when your own copy, the profile and the copy Codex holds all give it one", (t) => {
  const { homes, engine, pack, settings, ids, plugin, codex, given, reported } = setup(t);
  engine.on("Work");
  engine.toggleHook(ids.claude, false);
  const own = fs.readFileSync(settings.codex);
  const kept = { without: path.join(homes.codex, "..", "without"), with: path.join(homes.codex, "..", "with") };
  fs.cpSync(plugin, kept.without, { recursive: true });
  engine.toggleHook(ids.codex, false);
  fs.cpSync(plugin, kept.with, { recursive: true });
  const off = fs.readFileSync(settings.codex);
  assert.deepEqual([given(kept.without), given(kept.with)], [["claude"], ["claude", "codex"]]);

  let states = 0;
  for (const removed of [false, true]) {
    if (removed) {
      engine.removeFromProfile("Work", pack.id);
      engine.removePack(pack.id);
    }
    for (const profile of [true, false]) {
      if (profile) engine.on("Work");
      else engine.off("Work");
      for (const offered of removed ? (["without"] as const) : (["without", "with"] as const)) for (const copy of ["without", "with", "none"] as const) for (const on of [true, false]) {
        for (const [folder, held] of [[plugin, offered], [path.dirname(codex.copy), "none"], [codex.copy, copy]] as const) {
          fs.rmSync(folder, { recursive: true, force: true });
          if (held !== "none") fs.cpSync(kept[held], folder, { recursive: true });
        }
        fs.writeFileSync(settings.codex, on ? own : off);
        const said = profile && (copy === "none" ? offered : copy) === "with" ? TWICE : ONCE;
        const expected = on ? said : { own: "off", pack: "unique", dedupe: [] };
        assert.deepEqual(reported(), removed ? { ...expected, pack: "gone" } : expected, JSON.stringify({ removed, profile, offered, copy, on }));
        states += 1;
      }
    }
  }
  assert.equal(states, 36);
});

test("a hook Codex's old copy runs twice stays reported until Codex installs the profile again", (t) => {
  const { engine, ids, codex, reported } = setup(t);
  engine.on("Work");
  engine.toggleHook(ids.codex, false);
  codex.fails = true;
  engine.toggleHook(ids.codex, true);
  assert.deepEqual(reported(), TWICE);
  const { activeDuplicates, zeroActiveDuplicates } = engine.dedupe();
  assert.equal(zeroActiveDuplicates, false);
  assert.match(activeDuplicates[0].detail!, /^The copy of pd-work installed in Codex still carries hook .* while Codex also loads it from codex; run packdeck dedupe --fix to install the plugin again$/);

  engine.dedupe({ fix: true });
  assert.deepEqual(reported(), TWICE, "while the install still fails");
  codex.fails = false;
  engine.dedupe({ fix: true });
  assert.deepEqual(reported(), ONCE, "once Codex has the new copy");
});

// The hooks list has no row for the pack's hook then, so the person's own must say by itself what else runs it. README.md:
// "On macOS and Linux, a hook that names its program or its script as ~/… or "$HOME/…" counts as the same hook as one that
// gives the full path".
test("a hook left in Codex's old copy after its pack was deleted is named by that copy on your own hook, however that names its script", (t) => {
  const { engine, pack, settings, ids, codex, given, reported } = setup(t);
  engine.on("Work");
  engine.toggleHook(ids.codex, false);
  codex.fails = true;
  engine.removeFromProfile("Work", pack.id);
  engine.removePack(pack.id);
  engine.toggleHook(ids.codex, true);
  assert.deepEqual(given(codex.copy), ["codex"]);
  const own = () => engine.hooks().find((hook) => hook.sourceFile === settings.codex)!.duplicateStatus;
  const full = read(settings.codex);
  for (const named of [null, ...(process.platform === "win32" ? [] : ["node ~/.claude/hooks/format.js", 'node "$HOME/.claude/hooks/format.js"'])]) {
    if (named) fs.writeFileSync(settings.codex, JSON.stringify(full, (key, value) => (key === "command" ? named : value)));
    assert.deepEqual([own().status, own().harnesses, own().detail], ["active-duplicate", ["codex"], "Also active from Codex's copy of pd-work in codex"], named ?? "the full path");
    assert.deepEqual(reported().dedupe, ["hook"], named ?? "the full path");
  }
  codex.fails = false;
  engine.dedupe({ fix: true });
  assert.equal(own().status, "unique", "once Codex has the new copy");
});

// The later report left the same case for a skill unchecked.
test("a skill in the old copy Codex still runs is listed as a duplicate once you have the same skill yourself", (t) => {
  const { homes, engine, plugin, codex, reported } = setup(t);
  engine.on("Work");
  codex.fails = true;
  const [skill] = fs.readdirSync(path.join(plugin, "skills")).sort();
  fs.cpSync(path.join(plugin, "skills", skill), path.join(homes.codex, "skills", skill), { recursive: true });
  engine.on("Work");
  assert.equal(fs.existsSync(path.join(plugin, "skills", skill)), false, "Packdeck's plugin leaves the skill out");
  assert.deepEqual(reported().dedupe, [skill]);
});

// Codex 0.179 and 0.180 pick these copies: its own list of the hooks it loads gave each answer below.
test("of several copies Codex keeps, the one it runs decides", (t) => {
  const { engine, ids, plugin, cache, reported } = setup(t);
  engine.on("Work");
  const without = path.join(cache, "..", "without"), withHook = path.join(cache, "..", "with");
  fs.cpSync(plugin, without, { recursive: true });
  engine.toggleHook(ids.codex, false);
  fs.cpSync(plugin, withHook, { recursive: true });
  engine.toggleHook(ids.codex, true);
  const cases: [copies: Record<string, string>, runs: "with" | "without"][] = [
    [{ "0.0.0-h0a": without, "0.0.0-h9f": withHook }, "with"],
    [{ "0.0.0-h0a": withHook, "0.0.0-h9f": without }, "without"],
    [{ "0.0.0-h9f": without, "0.0.0-ha0": withHook }, "with"],
    [{ local: withHook, zz: without }, "with"],
    [{ "0.0.0-h0a": without, "not a version": withHook }, "without"],
  ];
  for (const [copies, runs] of cases) {
    fs.rmSync(cache, { recursive: true, force: true });
    for (const [name, from] of Object.entries(copies)) fs.cpSync(from, path.join(cache, name), { recursive: true });
    fs.symlinkSync(runs === "with" ? without : withHook, path.join(cache, "zzz-link"), process.platform === "win32" ? "junction" : "dir");
    fs.writeFileSync(path.join(cache, "zzz-file"), "");
    assert.deepEqual(reported(), runs === "with" ? TWICE : ONCE, Object.keys(copies).join(", "));
  }
});

// VISION.md: "When a file cannot be read or matched to Packdeck's record, Packdeck leaves it alone and says so." The app's
// window asks for the duplicate check each time it opens.
test("a folder Packdeck cannot open in Codex's cache is named, and neither the hooks list nor the duplicate check stops at it", { skip: readsEverything }, (t) => {
  const { homes, engine, cache, codex } = setup(t);
  engine.on("Work");
  const unread = (closed: string) => {
    const open = denyRead(closed);
    try {
      const { hooks, dedupe } = createPanelRequests(engine)["packdeck.snapshot"]();
      assert.ok(hooks.length > 0);
      return dedupe.warnings.filter(({ code }) => code === "unreadable-path").map((warning) => warning.path);
    } finally {
      open();
    }
  };
  assert.deepEqual(unread(cache), [cache]);
  // Windows lets a path pass through a folder it may not list.
  if (process.platform !== "win32") assert.deepEqual(unread(codex.copy), [codex.copy]);
  assert.deepEqual(unread(homes.codex).filter((folder) => folder.startsWith(cache)), [], "with all of Codex's folder closed, its cache is not named beside it");
});

// VISION.md: a switch that fails part way is undone, or its error names each copy that still holds the change.
test("when a later hook in a batch is refused, the error says what the hooks switched before it left to do", (t) => {
  const { engine, ids, codex } = setup(t);
  engine.on("Work");
  engine.toggleHook(ids.codex, false);
  codex.fails = true;
  assert.throws(() => engine.toggleHooksMany([{ id: ids.codex, enabled: true }, { id: "claude:gone", enabled: false }]), ({ message }: Error) => {
    const said = message.split("; ");
    assert.equal(said[0], "no hook found with id claude:gone");
    for (const line of ["Codex: start a new session", "codex plugin add pd-work@packdeck failed: Error: failed to install plugin", `hook on PostToolUse beyond what Packdeck writes there is still in ${path.join(codex.copy, "hooks", "codex-hooks.json")}`]) assert.ok(said.includes(line), `${line}: ${message}`);
    return true;
  });
});

// packdeck hooks prints every field a switch returns, so one hook and several must return the same fields for a person to
// read the same report either way.
test("switching one hook or two reports the profiles' agent commands, and nothing about skills two profiles both hold", (t) => {
  const { engine, ids } = setup(t);
  engine.duplicateProfile("Work", "Review");
  engine.on("Work");
  assert.ok(engine.on("Review").clashes.length > 0, "the two profiles hold the same skills");
  const switches = [engine.toggleHook(ids.codex, false), engine.toggleHooksMany([{ id: ids.claude, enabled: false }, { id: ids.codex, enabled: true }])];
  for (const result of switches) {
    assert.deepEqual(result.commands?.filter(({ command }) => command.startsWith("codex")).map(({ command }) => command), ["codex plugin add pd-work@packdeck", "codex plugin add pd-review@packdeck"]);
    assert.equal("clashes" in result, false);
  }
});

// A person's switch must not be lost, or silently leave the profile behind, because of something else on the computer.
test("an own hook stays switched and the message says so when a profile cannot be written, also when a later hook in the batch is refused", (t) => {
  const { homes, engine, settings, ids, plugin, given } = setup(t);
  engine.on("Work");
  const broken = path.join(homes.gemini, "config.json");
  const whole = fs.readFileSync(broken);
  fs.writeFileSync(broken, `${whole.toString("utf8").trimEnd().slice(0, -1)},`);
  const unwritten = /The switch went through, but Packdeck could not write the saved profiles again: .*config\.json/;
  const { changed, effects } = engine.toggleHook(ids.codex, false);
  assert.deepEqual([changed, holds(settings.codex), effects.filter((line) => unwritten.test(line)).length], [true, false, 1]);
  assert.throws(() => engine.toggleHooksMany([{ id: ids.claude, enabled: false }, { id: "claude:gone", enabled: false }]), (error: Error) => error.message.includes("no hook found with id claude:gone") && unwritten.test(error.message));
  assert.equal(holds(settings.claude), false);

  fs.writeFileSync(broken, whole);
  assert.throws(() => engine.toggleHooksMany([{ id: ids.claude, enabled: true }, { id: "claude:gone", enabled: false }]), (error: Error) => error.message.startsWith("no hook found with id claude:gone") && !unwritten.test(error.message));
  assert.deepEqual([holds(settings.claude), given(plugin)], [true, ["codex"]]);
});

// Someone who only made a profile has not asked Packdeck to touch their agents' settings.
test("with a profile that was never on, switching your own hooks off and on changes only their own entries", (t) => {
  const { homes, engine, settings, ids } = setup(t);
  const files = () => Object.fromEntries([homes.claude, homes.codex, homes.gemini, homes.grok].flatMap((home) => (fs.readdirSync(home, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name))).map((file) => [file, fs.readFileSync(file, "utf8")]));
  const before = files();
  engine.toggleHooksMany(OWNERS.map((owner) => ({ id: ids[owner], enabled: false })));
  const off = files();
  assert.deepEqual(Object.keys({ ...before, ...off }).filter((file) => before[file] !== off[file]).sort(), Object.values(settings).sort());
  engine.toggleHooksMany(OWNERS.map((owner) => ({ id: ids[owner], enabled: true })));
  assert.deepEqual(files(), before);
});
