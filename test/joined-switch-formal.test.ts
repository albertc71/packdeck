// Intent: "A switch that fails part way is undone, or its error names each copy that still holds the change" (VISION.md),
// for the switches that take the agents' own skills and the library's together: Turn off all skills, and a skill by a name
// both hold. Before, a refused library half left the agents' half switched, with an error that named no skill and lost
// the step that reloads the agent. A skill or pack that only the library holds is switched the same way: before, an agent
// command that failed after its settings were saved gave an error that named no skill and no step.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { grokCustodyOf } from "../src/apply.ts";
import { CREW_ID, CREW_RELOAD } from "../src/crew-reader-contract.ts";
import { openEngine } from "../src/engine.ts";
import { agentName, HARNESSES, harnessSpec, reloadLine } from "../src/harness-registry.ts";
import { defaultHomes } from "../src/paths.ts";
import { removeTree } from "../src/remove-tree.ts";
import { CommandStillRunning } from "../src/store.ts";
import type { CommandRunner, HarnessId, Homes } from "../src/types.ts";
import { agents } from "./agent-commands.ts";
import { scratchFolder } from "./scratch-folder.ts";

type Engine = ReturnType<typeof openEngine>;
const SHARED = "pr-summary";
const INNER = "diff-notes";
const NAMES = ["style-guide", SHARED, INNER, "code-review", "release-notes", "sql-review"];
// The skills each agent loads after the switch, the library's skills that are off and the folders that are moved away.
type Outcome = { claude: string[]; codex: string[]; grok: string[]; cursor: string[]; libraryOff: string[]; away: string[] };
const NOTHING = { claude: [], codex: [], grok: [], cursor: [] };
// inner: another skill's folder lies two folders down in the shared skill's own. Each outcome is what the switch is
// asked to do, for a library with every skill; one without settings has fewer, and no Grok Build terminal.
// libraryOnly: no folder moves, so it does not matter which disk one is on. cursor is what the folders Grok Build desktop
// reads hold; what it still loads from Claude Code's saved copy of the profile is measured apart, by left().
const switches: Record<string, { run: (engine: Engine) => { effects: string[] }; first?: (engine: Engine) => unknown; bySettings: boolean; inner?: boolean; libraryOnly?: boolean; outcome: Outcome }> = {
  "every skill off": {
    run: (engine) => engine.allPacksOff(), bySettings: true,
    outcome: { ...NOTHING, libraryOff: [SHARED, "sql-review"], away: ["style-guide", SHARED, "code-review", "release-notes"] },
  },
  "a shared name off": {
    run: (engine) => engine.skillSwitch(SHARED, false), bySettings: false,
    outcome: { claude: ["sql-review"], codex: ["sql-review"], grok: [], cursor: ["style-guide"], libraryOff: [SHARED], away: [SHARED] },
  },
  "a shared name on": {
    run: (engine) => engine.skillSwitch(SHARED, true), first: (engine) => engine.skillSwitch(SHARED, false), bySettings: true,
    outcome: {
      claude: [SHARED, "code-review", "sql-review"], codex: [SHARED, "sql-review"], grok: ["style-guide", SHARED, "code-review", "sql-review"],
      cursor: ["style-guide", SHARED, "code-review"], libraryOff: [], away: ["release-notes"],
    },
  },
  "every skill off, the one inside another already off": {
    run: (engine) => engine.allPacksOff(), first: (engine) => engine.skillSwitch(INNER, false), bySettings: false, inner: true,
    outcome: { ...NOTHING, libraryOff: [SHARED, "sql-review"], away: ["style-guide", SHARED, INNER] },
  },
  "a shared name on, around a skill that is on": {
    run: (engine) => engine.skillSwitch(SHARED, true), bySettings: false, inner: true,
    outcome: { claude: [SHARED, "sql-review"], codex: [SHARED, "sql-review"], grok: [], cursor: ["style-guide", SHARED, INNER], libraryOff: [], away: [] },
    first: (engine) => { engine.skillSwitch(INNER, false); engine.skillSwitch(SHARED, false); engine.skillSwitch(INNER, true); },
  },
  "a library skill off": {
    run: (engine) => engine.skillSwitch("sql-review", false), bySettings: true, libraryOnly: true,
    outcome: {
      claude: [SHARED, "code-review"], codex: [SHARED], grok: ["style-guide", SHARED, "code-review"],
      cursor: ["style-guide", SHARED, "code-review"], libraryOff: ["sql-review"], away: ["release-notes"],
    },
  },
  "a library skill on": {
    run: (engine) => engine.skillSwitch("sql-review", true), first: (engine) => engine.skillSwitch("sql-review", false), bySettings: true, libraryOnly: true,
    outcome: {
      claude: [SHARED, "code-review", "sql-review"], codex: [SHARED, "sql-review"], grok: ["style-guide", SHARED, "code-review", "sql-review"],
      cursor: ["style-guide", SHARED, "code-review"], libraryOff: [], away: ["release-notes"],
    },
  },
  "a library pack off": {
    run: (engine) => engine.packSwitch(engine.list().packs.find(({ origin }) => origin !== "installed")!.id, false), bySettings: true, libraryOnly: true,
    // Grok Build terminal's list goes by name, so Packdeck leaves the shared name off it and the person's own copy stays on.
    outcome: {
      claude: ["code-review"], codex: [], grok: ["style-guide", SHARED, "code-review"],
      cursor: ["style-guide", SHARED, "code-review"], libraryOff: [SHARED, "sql-review"], away: ["release-notes"],
    },
  },
};

const reload = (id: HarnessId) => reloadLine(harnessSpec(id)!);

// The stand-in lays a plugin over the copy that Claude Code saved before. Claude Code itself leaves that copy as it is, which
// is why Grok Build desktop goes on loading a skill from it (src/saved-copies.ts).
function commands(homes: Homes): CommandRunner {
  const standIn = agents(homes, {}, []), copy = path.join(homes.claude, "plugins", "cache", "packdeck", "pd-daily");
  return { run: (agent, args) => {
    if (agent !== "claude" || args[1] !== "install" || !fs.existsSync(copy)) return standIn.run(agent, args);
    fs.renameSync(copy, `${copy}.was`);
    const answer = standIn.run(agent, args);
    removeTree(copy, true);
    fs.renameSync(`${copy}.was`, copy);
    return answer;
  } };
}

// Grok Build desktop, which keeps its skills in ~/.cursor, has no setting for a skill, so every folder it reads moves. A
// profile that is on holds the library's two skills, so a switch also writes its plugin again. With bySettings, Claude Code has
// skills of its own and Grok Build terminal is found too, so settings are switched as well; without it only folders move
// before the library's half, which is how the fault was reported.
function library(t: TestContext, bySettings: boolean, inner = false) {
  const root = scratchFolder(t, "packdeck-joined-");
  const kept = scratchFolder(t, "packdeck-joined-kept-");
  const homes = defaultHomes(root);
  for (const home of [homes.packdeck, homes.claude, homes.codex, ...(bySettings ? [homes.grok] : [])]) fs.mkdirSync(home, { recursive: true });
  const skill = (folder: string, name: string, description: string) => {
    fs.mkdirSync(path.join(folder, name), { recursive: true });
    fs.writeFileSync(path.join(folder, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nRead the project's instructions first.\n`);
  };
  const cursor = path.join(homes.cursor!, "skills"), own = path.join(homes.claude, "skills"), source = path.join(root, "work", "team");
  skill(cursor, "style-guide", "Checks the wording of the user guide");
  for (const folder of [cursor, path.join(source, "skills")]) skill(folder, SHARED, "Summarizes a pull request for its reviewer");
  if (inner) skill(path.join(cursor, SHARED, "review"), INNER, "Lists what changed in each file");
  skill(path.join(source, "skills"), "sql-review", "Checks a migration for locks and lost data");
  if (bySettings) for (const name of ["code-review", "release-notes"]) skill(own, name, `Steps for ${name}`);
  const settings = path.join(homes.claude, "settings.json");
  fs.writeFileSync(settings, JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "npm run lint" }] }] } }));
  const open = (runner: CommandRunner = commands(homes), beforeWrite?: (file: string) => void, registerWithCli = true) =>
    openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli, runner, beforeWrite });
  const engine = open();
  engine.scan();
  const pack = engine.add(source);
  engine.createProfile("Daily");
  for (const name of [SHARED, "sql-review"]) engine.addToProfile("Daily", pack.id, name);
  engine.on("Daily");
  if (bySettings) engine.skillSwitch("release-notes", false, "installed:claude");
  const text = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
  const place = (name: string) => (name === INNER ? path.join(SHARED, "review", INNER) : name);
  // Claude Code and Codex take the profile's skills from Packdeck's own copy of its plugin, Grok Build terminal from one in
  // its own folder.
  const plugins: Record<string, string> = { claude: path.join(homes.packdeck, "generated", "marketplace", "plugins"), grok: path.join(homes.grok, "plugins") };
  const inPlugin = (agent: HarnessId, name: string) =>
    ["skills", `${agent}-skills`].some((folder) => fs.existsSync(path.join(plugins[agent] ?? plugins.claude, "pd-daily", folder, name, "SKILL.md")));
  // What decides whether an agent loads each skill and whether Packdeck calls it off, read from the files themselves.
  const loads = () => {
    const claude = (JSON.parse(text(settings)) as { skillOverrides?: Record<string, string> }).skillOverrides ?? {};
    const codex = text(path.join(homes.codex, "config.toml")).split("[[skills.config]]").slice(1).filter((entry) => entry.includes("enabled = false"));
    const grok = /^disabled = (\[.*\])$/m.exec(text(path.join(homes.grok, "config.toml")).split("[skills]")[1] ?? "")?.[1] ?? "[]";
    const saved = JSON.parse(text(path.join(homes.packdeck, "switches.json")) || "[]") as Array<{ packId: string; name: string; enabled: boolean }>;
    const away = JSON.parse(text(path.join(homes.packdeck, "disabled", "manifest.json")) || "[]") as Array<{ relativePath: string }>;
    return Object.fromEntries(NAMES.map((name) => [name, {
      cursor: fs.existsSync(path.join(cursor, place(name), "SKILL.md")), own: fs.existsSync(path.join(own, name, "SKILL.md")),
      claude: claude[name], codex: codex.filter((entry) => entry.includes(name)), grok: (JSON.parse(grok) as string[]).includes(name),
      library: saved.filter((item) => item.name === name && item.packId === pack.id), away: away.some((entry) => entry.relativePath === place(name).replaceAll(path.sep, "/")),
      plugin: { claude: inPlugin("claude", name), codex: inPlugin("codex", name), grok: inPlugin("grok", name) },
    }]));
  };
  const outcome = (): Outcome => {
    const now = loads(), those = (test: (one: ReturnType<typeof loads>[string]) => boolean) => NAMES.filter((name) => test(now[name]));
    return {
      claude: those(({ own, claude, plugin }) => (own || plugin.claude) && claude !== "off"), codex: those(({ codex, plugin }) => plugin.codex && codex.length === 0),
      grok: bySettings ? those(({ cursor, own, grok, plugin }) => (cursor || own || plugin.grok) && !grok) : [], cursor: those(({ cursor, own }) => cursor || own),
      libraryOff: those(({ library }) => library.some(({ enabled }) => !enabled)), away: those(({ away }) => away),
    };
  };
  // The library's skills that Claude Code's saved copy of the profile still gives and its plugin no longer does. That copy
  // gives what is in the folders its own manifest lists.
  const left = () => {
    const copy = path.join(homes.claude, "plugins", "cache", "packdeck", "pd-daily", "0.0.0");
    const { skills = "skills" } = JSON.parse(text(path.join(copy, ".claude-plugin", "plugin.json")) || "{}") as { skills?: string | string[] };
    return [SHARED, "sql-review"].filter((name) => !inPlugin("claude", name) && [skills].flat().some((folder) => fs.existsSync(path.join(copy, folder, name, "SKILL.md"))));
  };
  const texts = (folders: string[]) => folders.filter((folder) => fs.existsSync(folder)).flatMap((folder) => (fs.readdirSync(folder, { recursive: true }) as string[])
    .filter((file) => path.basename(file) === "SKILL.md").map((file) => text(path.join(folder, file))));
  const written = texts([cursor]);
  // The skills of ~/.cursor whose text is neither there nor in Packdeck's folder.
  const lost = () => {
    const found = texts([cursor, path.join(homes.packdeck, "disabled")]);
    return written.filter((one) => !found.includes(one));
  };
  // Every file below the scratch home with what it holds, or where it leads. Packdeck's notes on the profile's plugin name
  // inodes, and which agents to ask for its install again, so they change when it is written and put back.
  const notes = /^\.packdeck[\\/](agent-installs\.json|generated[\\/]published[\\/])/;
  const files = ({ withNotes = false } = {}) => new Map((fs.readdirSync(root, { recursive: true }) as string[]).map((name) => [name, fs.lstatSync(path.join(root, name))] as const)
    .filter(([name, info]) => !info.isDirectory() && (withNotes || !notes.test(name))).map(([name, info]) => [name, info.isSymbolicLink() ? fs.readlinkSync(path.join(root, name)) : text(path.join(root, name))]));
  // The agents' own skill folders with all in them, each with what makes it the same folder and its access bits.
  const folders = bySettings ? [cursor, own] : [cursor];
  const dirs = () => new Map(folders.flatMap((folder) => [folder, ...(fs.readdirSync(folder, { recursive: true }) as string[]).map((name) => path.join(folder, name))])
    .map((name) => [name, fs.lstatSync(name)] as const).filter(([, info]) => info.isDirectory()).map(([name, { ino, mode }]) => [name, { ino, mode: mode & 0o777 }]));
  // A person can close a folder to others, which a folder made anew would not be.
  const shut = () => { for (const name of dirs().keys()) fs.chmodSync(name, 0o700); };
  const copy = (from: string, to: string) => {
    removeTree(to, true);
    fs.cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  };
  const keep = () => {
    // Packdeck knows the copy it had Codex install by its inode, which a folder put back from a copy cannot have.
    fs.rmSync(path.join(homes.codex, "plugins"), { recursive: true, force: true });
    shut();
    copy(root, kept);
  };
  const back = () => {
    copy(kept, root);
    shut();
    // It knows its copy in Grok Build terminal's folder the same way, so its record is given the folder just put back.
    const { key, custody } = grokCustodyOf(homes.packdeck, path.join(plugins.grok, "pd-daily")), file = path.join(homes.packdeck, "state.json");
    const state = JSON.parse(text(file)) as { grokPlugins?: Record<string, unknown> };
    if (custody) fs.writeFileSync(file, `${JSON.stringify({ ...state, grokPlugins: { ...state.grokPlugins, [key]: custody } }, null, 2)}\n`);
  };
  // The agents that load a skill in one of these readings and not in the other, by the step that reloads each.
  const reloads = (was: ReturnType<typeof loads>, is: ReturnType<typeof loads>) => {
    const reads = (name: string, { cursor, own, claude, codex, grok, plugin }: ReturnType<typeof loads>[string]): Record<string, boolean | boolean[]> => {
      const library = [SHARED, "sql-review"].includes(name);
      return {
        [reload("claude")]: [(own || library) && claude !== "off", plugin.claude],
        [reload("codex")]: [library && codex.length === 0, plugin.codex],
        // Both Grok Build apps read each other's folder and Claude Code's; only the terminal has the library's skills.
        ...(bySettings ? { [reload("grok")]: [cursor && !grok, (own || library) && !grok, plugin.grok] } : {}),
        [reload("cursor")]: cursor || own,
      };
    };
    return [...new Set(NAMES.flatMap((name) => {
      const [before, after] = [reads(name, was[name]), reads(name, is[name])];
      return Object.keys(before).filter((step) => !isDeepStrictEqual(before[step], after[step]));
    }))].sort();
  };
  return { root, homes, cursor, folders, settings, open, loads, outcome, left, reloads, lost, files, dirs, keep, back };
}

// The skills an error says are not as they were, each in the words that say so.
const told = (message: string) => [/could not switch (.+?) back/g, /went through for (.+?), but/g, /([\w-]+) stays switched (?:on|off) at/g]
  .flatMap((words) => [...message.matchAll(words)].flatMap(([, names]) => names.split(/, | and /)));
// The skills a message says an app still loads from Claude Code's saved copy, with both commands that renew it. Those write
// Claude Code's files, so beside a command that may still run the message has to say to wait first.
const renewed = (message: string, { reader = "Grok Build desktop", busy = false } = {}) => message.split(`${reader} still loads `).slice(1).flatMap((line) => {
  const [names, rest] = line.split(" from Claude Code's saved copy of Daily. To take ");
  return rest?.replace(/^(it|them) /, "").startsWith(`out, ${busy ? "wait until that command has stopped, then " : ""}run \`claude plugin uninstall pd-daily@packdeck --scope user --keep-data\` and then \`claude plugin install pd-daily@packdeck --scope user\``) ? names.split(", ") : [`not as expected: ${line}`];
}).sort();
const steps = (message: string) => HARNESSES.map(reloadLine).filter((line) => message.includes(line)).sort();

const WRITES = ["writeFileSync", "renameSync", "rmSync", "mkdirSync", "cpSync", "openSync", "symlinkSync", "unlinkSync", "rmdirSync", "chmodSync", "fchmodSync",
  "copyFileSync", "linkSync", "writeSync", "ftruncateSync", "mkdtempSync", "fsyncSync", "chownSync"] as const;
const fault = () => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });

// Runs a switch in which one write or agent command fails, and says which one it was, or null when it made fewer, and
// whether an agent command was left that may still run.
// onward: all after it fail too. short: a file is written half before that, as on a full disk. apart: the agents'
// folders are on another disk than Packdeck's, so a skill is moved as a copy.
function failing(t: TestContext, lab: ReturnType<typeof library>, run: (engine: Engine) => { effects: string[] }, how: { at: number; onward?: boolean; short?: boolean; apart?: boolean }) {
  let count = 0, place: string | null = null, running = false, inside = false;
  const alone = <T>(go: () => T): T => {
    inside = true;
    try { return go(); } finally { inside = false; }
  };
  const disabled = path.join(lab.homes.packdeck, "disabled");
  const turn = (what: string) => {
    count++;
    if (count === how.at) place = what.replaceAll(lab.root, "~");
    return count === how.at || (how.onward === true && count > how.at);
  };
  const real = commands(lab.homes);
  const engine = lab.open({ run: (command, args) => {
    if (turn(`${command} ${args.slice(1, 3).join(" ")}`)) {
      running = true;
      throw new CommandStillRunning(command, lab.homes[command as "claude" | "codex"]);
    }
    return alone(() => real.run(command, args));
  } });
  const mocks = WRITES.map((name) => {
    const write = fs[name] as (...args: unknown[]) => unknown;
    return t.mock.method(fs, name, ((...args: unknown[]) => {
      const [first, second] = args.map(String);
      if (inside || (name === "openSync" && !/[wa+]/.test(second) && !(Number(args[1]) & (fs.constants.O_WRONLY | fs.constants.O_RDWR)))) return write(...args);
      if (turn(`${name} ${first}${name === "renameSync" || name === "cpSync" ? ` to ${second}` : ""}`)) {
        if (how.short && name === "writeFileSync") alone(() => write(args[0], second.slice(0, second.length >> 1)));
        if (how.short && name === "cpSync") alone(() => fs.mkdirSync(second, { recursive: true }));
        throw fault();
      }
      // The system refuses a rename between two disks this way.
      if (how.apart && name === "renameSync" && first.startsWith(disabled) !== second.startsWith(disabled) && fs.lstatSync(first).isDirectory()) throw Object.assign(new Error("Cross-device rename"), { code: "EXDEV" });
      return alone(() => write(...args));
    }) as never);
  });
  try {
    const { effects } = run(engine);
    return { place, running, error: null, effects };
  } catch (error) {
    return { place, running, error: error as Error, effects: [] };
  } finally {
    for (const mock of mocks) mock.mock.restore();
  }
}

const ways = {
  "it alone fails": { short: true },
  "it and all after it fail": { onward: true },
  "it alone fails, with the agents on another disk": { apart: true, short: true },
  "it and all after it fail, with the agents on another disk": { apart: true, onward: true },
};
for (const [what, { run, first, bySettings, inner, libraryOnly, outcome }] of Object.entries(switches)) {
  test(`bounded check: ${what}, whichever write or agent command fails, is undone or names each skill that stays switched`, (t) => {
    const lab = library(t, bySettings, inner);
    first?.(lab.open());
    lab.keep();
    const before = lab.loads(), access = [...lab.dirs()];
    run(lab.open());
    const after = lab.loads();
    assert.deepEqual(lab.outcome(), outcome);
    const seen = { undone: 0, kept: 0, finished: 0, wentThrough: 0 };
    for (const [way, how] of Object.entries(ways)) {
      if (libraryOnly && "apart" in how) continue;
      for (let at = 1; ; at++) {
        lab.back();
        const { place, running, error, effects } = failing(t, lab, run, { at, ...how });
        if (place === null) break;
        const now = lab.loads(), label = `${way}: ${place}: ${error?.message}`;
        const changed = NAMES.filter((name) => !isDeepStrictEqual(now[name], before[name]));
        if (error) {
          assert.deepEqual([...new Set(told(error.message))].sort(), changed.sort(), label);
          assert.deepEqual(steps(error.message), lab.reloads(before, now), label);
          // One failure is always undone, unless the settings already stand or only Packdeck's own leftovers stay. Between
          // disks a folder can also be left half removed, and a finished copy stays when its record cannot be saved.
          if (!("onward" in how) && !("apart" in how) && changed.length > 0) assert.match(error.message, /^The switch went through for | is switched on at .+, but removal of /, label);
          if (changed.length === 0) for (const [folder, { mode }] of access) assert.equal(fs.lstatSync(folder).mode & 0o777, mode, `${folder}: ${label}`);
        } else assert.deepEqual(now, after, `${label}${effects.join(" | ")}`);
        // Agent commands run only once the settings stand, so after one the switch went through whatever the error says.
        if (!error || running || error.message.startsWith("The switch went through")) assert.deepEqual(renewed(error?.message ?? effects.join("\n"), { busy: running }), lab.left(), label);
        assert.deepEqual(lab.lost(), [], label);
        for (const name of lab.folders.flatMap((folder) => fs.readdirSync(folder))) assert.ok(NAMES.includes(name) || error?.message.includes(name), `${name} left behind: ${label}`);
        seen[!error ? "wentThrough" : !changed.length ? "undone" : error.message.startsWith("The switch went through") ? "finished" : "kept"]++;
      }
    }
    t.diagnostic(`${what}: ${JSON.stringify(seen)}`);
    assert.ok(Object.values(seen).every((count) => count > 0), JSON.stringify(seen));
  });
}

// The first is the reported fault; each of them stopped a switch between its two halves. Each returns its repair.
const damage: Record<string, (lab: ReturnType<typeof library>) => () => void> = {
  "Claude Code's settings hold a list": ({ settings }) => {
    const text = fs.readFileSync(settings);
    fs.writeFileSync(settings, "[]\n");
    return () => fs.writeFileSync(settings, text);
  },
  "Claude Code's settings are cut short": ({ settings }) => {
    const text = fs.readFileSync(settings);
    fs.writeFileSync(settings, text.subarray(0, 40));
    return () => fs.writeFileSync(settings, text);
  },
  "Claude Code's settings are a link out of the allowed folders": ({ root, settings }) => {
    const away = path.join(root, "dotfiles.json");
    fs.renameSync(settings, away);
    fs.symlinkSync(away, settings);
    return () => fs.renameSync(away, settings);
  },
  "the record of a running agent command cannot be read": ({ homes }) => {
    const records = path.join(homes.packdeck, "commands");
    fs.writeFileSync(records, "claude");
    return () => fs.rmSync(records);
  },
};
for (const [what, { run, first, inner, libraryOnly, outcome }] of Object.entries(switches)) {
  test(`a refused switch changes no file, and goes through once the reason is gone: ${what}`, (t) => {
    const lab = library(t, false, inner);
    first?.(lab.open());
    lab.keep();
    // This library has no skills in Claude Code's own folder and no Grok Build terminal.
    const own = ["code-review", "release-notes"];
    const expected = { ...Object.fromEntries(Object.entries(outcome).map(([part, names]) => [part, names.filter((name) => !own.includes(name))])), grok: [] };
    for (const [reason, cause] of Object.entries(damage)) {
      lab.back();
      const repair = cause(lab), engine = lab.open(), before = lab.files(), dirs = lab.dirs();
      assert.throws(() => run(engine), (error: Error) => {
        assert.deepEqual(told(error.message), [], reason);
        return true;
      }, reason);
      assert.deepEqual(lab.files(), before, reason);
      assert.deepEqual(lab.dirs(), dirs, reason);
      repair();
      const { effects } = run(engine);
      assert.deepEqual(lab.outcome(), expected, reason);
      for (const step of [reload("claude"), reload("codex"), ...(libraryOnly ? [] : [reload("cursor")])]) assert.ok(effects.includes(step), `${reason}: ${effects.join(" | ")}`);
    }
  });

  // The agent whose command may still run reads the profile's plugin, so nothing may write it, not even as it was.
  test(`an agent command that may still run leaves the profile's plugin alone: ${what}`, (t) => {
    const lab = library(t, false, inner);
    first?.(lab.open());
    lab.keep();
    const records = path.join(lab.homes.packdeck, "commands");
    for (const found of ["before the switch", ...(libraryOnly ? [] : ["once a folder has moved"])]) {
      lab.back();
      const engine = lab.open(), move = fs.renameSync;
      if (found === "before the switch") fs.writeFileSync(records, "claude");
      const before = lab.files({ withNotes: true });
      let moves = 0;
      const mock = t.mock.method(fs, "renameSync", ((from: fs.PathLike, to: fs.PathLike) => {
        move(from, to);
        if (![from, to].some((file) => String(file).startsWith(lab.cursor))) return;
        moves++;
        fs.writeFileSync(records, "claude");
      }) as never);
      try {
        assert.throws(() => run(engine), /could not read the records of agent commands/, found);
      } finally {
        mock.mock.restore();
      }
      assert.equal(moves === 0, found === "before the switch", `${found}: ${moves} folder moves`);
      fs.rmSync(records);
      before.delete(path.join(".packdeck", "commands"));
      assert.deepEqual(lab.files({ withNotes: true }), before, found);
    }
  });
}

// An agent command can answer that it failed, or may still run after its time limit. A reload then shows the switch only in
// an agent that has the plugin: Codex loads the copy it saved, so it needs the new one, and Claude Code loads Packdeck's
// folder in place, so it needs to have installed it once. Grok Build desktop and Infinitary's crew load the copy Claude
// Code saved, which no install renews; with that app off, the crew is the only one that loads it.
const states = { "": {}, ", and Claude Code has no plugin yet": { bare: true }, ", and Grok Build desktop is off": { crewOnly: true } };
for (const [what, { run, first, bySettings, inner, libraryOnly }] of Object.entries(switches)) {
  test(`whichever agent command fails, the skills that stay switched are named, without reading an agent that may still run: ${what}`, (t) => {
    for (const [state, { bare = false, crewOnly = false }] of Object.entries(states) as Array<[string, { bare?: boolean; crewOnly?: boolean }]>) for (const how of ["answers that it failed", "may still run"]) for (const [at, command] of ["codex plugin add", "claude plugin marketplace", "claude plugin install"].entries()) {
      // Without that app, a switch that moves folders has none to move.
      if (crewOnly && !libraryOnly) continue;
      const installed = !bare, label = `${command} ${how}${state}`, lab = library(t, bySettings, inner), sent: string[] = [], reads: string[] = [];
      first?.(lab.open());
      lab.open().plugins.apply({ operations: [{ op: "switch", id: CREW_ID, enabled: true }, ...(crewOnly ? [{ op: "switch" as const, id: "agent:cursor", enabled: false }] : [])] });
      if (!installed) fs.rmSync(path.join(lab.homes.claude, "plugins"), { recursive: true });
      const real = commands(lab.homes), before = lab.loads(), read = fs.readFileSync, opened = fs.openSync;
      const version = (folder: string) => (JSON.parse(read(path.join(folder, ".codex-plugin", "plugin.json"), "utf8")) as { version: string }).version;
      const saved = path.join(lab.homes.codex, "plugins", "cache", "packdeck", "pd-daily");
      const stale = () => fs.readdirSync(saved).join() !== version(path.join(lab.homes.packdeck, "generated", "marketplace", "plugins", "pd-daily"));
      const inClaude = () => fs.existsSync(path.join(lab.homes.claude, "plugins", "installed_plugins.json"));
      assert.deepEqual([stale(), inClaude()], [false, installed], label);
      let running = "";
      const engine = lab.open({ run: (agent, args) => {
        sent.push(`${agent} ${args.slice(0, 2).join(" ")}`);
        if (sent.length !== at + 1) return real.run(agent, args);
        if (how === "answers that it failed") return { code: 1, stdout: "", stderr: "disk full" };
        running = lab.homes[agent as "claude" | "codex"];
        throw new CommandStillRunning(agent, running);
      } });
      const noting = <T extends (...args: never[]) => unknown>(open: T) => ((...args: Parameters<T>) => {
        if (running && String(args[0]).startsWith(running + path.sep)) reads.push(String(args[0]));
        return open(...args);
      }) as never;
      const mocks = [t.mock.method(fs, "readFileSync", noting(read)), t.mock.method(fs, "openSync", noting(opened))];
      let said = "", threw = false;
      try {
        said = run(engine).effects.join("\n");
      } catch (error) {
        threw = true;
        said = (error as Error).message;
      } finally {
        for (const mock of mocks) mock.mock.restore();
      }
      assert.equal(sent[at], command);
      assert.equal(threw, how === "may still run", label);
      assert.deepEqual(reads, [], label);
      const now = lab.loads(), behind = { codex: stale(), claude: !inClaude() };
      assert.match(said, /The switch went through for /, label);
      assert.deepEqual([...new Set(told(said))].sort(), NAMES.filter((name) => !isDeepStrictEqual(now[name], before[name])).sort(), `${label}: ${said}`);
      assert.deepEqual(steps(said), lab.reloads(before, now), `${label}: ${said}`);
      assert.deepEqual(behind, { codex: at === 0, claude: !installed && (at === 2 || how === "may still run") }, label);
      const retry = `${how === "may still run" ? "Once that command has stopped" : "Once the cause is fixed"}, switch any skill or profile again to repeat the install, and then`;
      assert.equal(said.includes(`Codex may still load its earlier copy of pd-daily@packdeck, because Packdeck could not confirm that Codex installed the new one. ${retry} start another session`), behind.codex, `${label}: ${said}`);
      assert.equal(said.includes(`Claude Code may not have pd-daily@packdeck yet, because Packdeck could not confirm the install. ${retry} run /reload-plugins`), behind.claude, `${label}: ${said}`);
      // A new task of the crew reads the copy as it is then, so that step comes after the commands that renew it.
      const copies = (said: string, busy: boolean) => {
        const [reader, other] = crewOnly ? ["Infinitary's crew", "Grok Build desktop"] : ["Grok Build desktop", "Infinitary's crew"];
        assert.deepEqual([renewed(said, { reader, busy }), renewed(said, { reader: other, busy })], [lab.left(), []], `${label}: ${said}`);
        for (const line of [...lab.left().map((name) => `Infinitary's crew still reads ${name} from `), ...(lab.left().length ? [CREW_RELOAD] : [])]) assert.ok(said.indexOf(line) > said.lastIndexOf("To take "), `${label}: ${said}`);
      };
      copies(said, threw);
      // The same switch once more changes nothing but asks for what is missing.
      const asked: string[] = [];
      const again = run(lab.open({ run: (agent, args) => { asked.push(`${agent} ${args.slice(0, 2).join(" ")}`); return real.run(agent, args); } }));
      copies(again.effects.join("\n"), false);
      assert.deepEqual(lab.loads(), now, label);
      assert.deepEqual([stale(), inClaude()], [false, true], `${label}: ${asked.join(", ")}`);
      if (behind.codex) assert.ok(asked.includes("codex plugin add"), label);
      if (behind.claude) assert.ok(asked.includes("claude plugin install"), label);
    }
  });
}

// Claude Code's list of marketplaces serves only to word what its command has yet to do, and its folder can be one that
// Packdeck was told to leave alone.
test("a switch reads what Claude Code has installed only when Packdeck sends it commands", (t) => {
  const lab = library(t, false), list = path.join(lab.homes.claude, "plugins", "known_marketplaces.json"), read = fs.readFileSync;
  const reads = (engine: Engine, enabled: boolean) => {
    const opened: string[] = [];
    const mock = t.mock.method(fs, "readFileSync", ((...args: Parameters<typeof read>) => { opened.push(String(args[0])); return read(...args); }) as never);
    try { engine.skillSwitch("sql-review", enabled); } finally { mock.mock.restore(); }
    return opened.includes(list);
  };
  assert.ok(reads(lab.open(), false));
  assert.ok(!reads(lab.open(undefined, undefined, false), true), "agent commands are off");
  lab.open().plugins.apply({ operations: [{ op: "switch", id: "agent:claude", enabled: false }] });
  assert.ok(!reads(lab.open(), false), "Claude Code is off in Plugins");
});

// The switches of the library alone need neither record, so they went through with both damaged before they told what stays
// switched. An agent reads a folder in place of a file as one it cannot read, whoever runs this.
test("a switch of the library alone goes through beside a record and settings it does not need", (t) => {
  const unneeded: Record<string, (lab: ReturnType<typeof library>) => void> = {
    "the record of moved skills is cut short": ({ homes }) => {
      fs.mkdirSync(path.join(homes.packdeck, "disabled"), { recursive: true });
      fs.writeFileSync(path.join(homes.packdeck, "disabled", "manifest.json"), "[{");
    },
    "Pi's settings cannot be read": ({ homes }) => fs.mkdirSync(path.join(homes.pi!, "settings.json"), { recursive: true }),
  };
  for (const [reason, damage] of Object.entries(unneeded)) for (const [what, { run, first }] of Object.entries(switches).filter(([, { libraryOnly }]) => libraryOnly)) {
    const lab = library(t, false), label = `${what}: ${reason}`;
    fs.rmSync(lab.homes.codex, { recursive: true });
    first?.(lab.open());
    const saved = () => lab.files().get(path.join(".packdeck", "switches.json")), before = saved();
    damage(lab);
    const { effects } = run(lab.open());
    assert.notEqual(saved(), before, label);
    assert.ok(effects.includes(reload("claude")), `${label}: ${effects.join(" | ")}`);
  }
});

// What a person or another program does while the switch runs, so that a moved folder cannot go back.
const closing = process.platform === "win32" ? "POSIX access bits to close a folder" : process.getuid?.() === 0 && "root writes to folders whatever their permissions";
const blocked: Array<{ what: string; how: string; stay: string[]; skip?: string | false; block: (lab: ReturnType<typeof library>) => void; undo?: (lab: ReturnType<typeof library>) => void }> = [
  { what: "every skill off", how: "one skill's place is taken", stay: ["style-guide"], block: ({ cursor }) => fs.mkdirSync(path.join(cursor, "style-guide")) },
  { what: "every skill off", how: "~/.cursor/skills is closed", stay: [SHARED, "style-guide"], skip: closing, block: ({ cursor }) => fs.chmodSync(cursor, 0o500), undo: ({ cursor }) => fs.chmodSync(cursor, 0o700) },
  { what: "every skill off", how: "~/.cursor/skills is another folder", stay: [SHARED, "style-guide"], block: ({ cursor }) => { fs.renameSync(cursor, `${cursor}-old`); fs.mkdirSync(cursor); } },
  { what: "a shared name off", how: "the skill's place is taken", stay: [SHARED], block: ({ cursor }) => fs.mkdirSync(path.join(cursor, SHARED)) },
  { what: "a shared name off", how: "~/.cursor/skills is closed", stay: [SHARED], skip: closing, block: ({ cursor }) => fs.chmodSync(cursor, 0o500), undo: ({ cursor }) => fs.chmodSync(cursor, 0o700) },
  { what: "a shared name on", how: "its place in Packdeck's folder is taken", stay: [SHARED], block: ({ homes }) => fs.mkdirSync(path.join(homes.packdeck, "disabled", "cursor", SHARED), { recursive: true }) },
];
for (const { what, how, stay, skip, block, undo } of blocked) {
  test(`a refused switch names only the skills that cannot go back: ${what}, ${how}`, { skip }, (t) => {
    const lab = library(t, false), { run, first } = switches[what];
    first?.(lab.open());
    const before = lab.loads();
    let edited = "";
    // Someone edits the first settings file just as the switch is about to write it, which refuses the switch.
    const engine = lab.open(undefined, (file) => {
      if (edited) return;
      edited = path.basename(file);
      fs.appendFileSync(file, "\n");
      block(lab);
    });
    let refusal = "";
    try { run(engine); } catch (error) { refusal = (error as Error).message; } finally { undo?.(lab); }
    assert.match(refusal, new RegExp(`${edited} changed while Packdeck was reading it`));
    const now = lab.loads();
    assert.deepEqual(NAMES.filter((name) => !isDeepStrictEqual(now[name], before[name])).sort(), stay, refusal);
    assert.deepEqual([...new Set(told(refusal))].sort(), stay, refusal);
    assert.deepEqual(steps(refusal), [reload("cursor")], refusal);
  });
}

// The settings go back before the plugin does, so here only Grok Build terminal's own copy of it says that the skill is gone.
test("a refused switch names the skill that only Grok Build terminal's copy of a plugin lost", (t) => {
  const lab = library(t, true), state = path.join(lab.homes.packdeck, "state.json"), move = fs.renameSync;
  const before = lab.loads(), held = () => lab.loads()["sql-review"].plugin.grok;
  assert.ok(held());
  let refused = false;
  const mock = t.mock.method(fs, "renameSync", ((from: fs.PathLike, to: fs.PathLike) => {
    if (to !== state || held()) return move(from, to);
    if (!refused) {
      refused = true;
      throw fault();
    }
    // Someone edits the new copy just after the settings went back, so the earlier copy cannot take its place again.
    mock.mock.restore();
    fs.writeFileSync(path.join(lab.homes.grok, "plugins", "pd-daily", "notes.md"), "Ask support first.\n");
    move(from, to);
  }) as never);
  let refusal = "";
  try { lab.open().allPacksOff(); } catch (error) { refusal = (error as Error).message; }
  assert.match(refusal, /no longer the plugin this switch published/);
  const now = lab.loads();
  assert.deepEqual(NAMES.filter((name) => !isDeepStrictEqual(now[name], before[name])), ["sql-review"], refusal);
  assert.deepEqual([...new Set(told(refusal))], ["sql-review"], refusal);
  assert.deepEqual(steps(refusal), [reload("grok")], refusal);
});

// The plugin is written whole, before the settings refuse the switch and again after, so it then holds all its skills.
test("a refused switch names the skill that the profile's plugin did not hold before", (t) => {
  const lab = library(t, false), plugin = path.join(lab.homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
  for (const folder of ["skills", "claude-skills", "codex-skills"]) fs.rmSync(path.join(plugin, folder, "sql-review"), { recursive: true, force: true });
  fs.writeFileSync(lab.settings, "[]\n");
  const before = lab.loads();
  assert.deepEqual(before["sql-review"].plugin, { claude: false, codex: false, grok: false });
  let refusal = "";
  try { lab.open().skillSwitch(SHARED, false); } catch (error) { refusal = (error as Error).message; }
  const now = lab.loads();
  assert.deepEqual(NAMES.filter((name) => !isDeepStrictEqual(now[name], before[name])), ["sql-review"], refusal);
  assert.deepEqual([...new Set(told(refusal))], ["sql-review"], refusal);
  assert.deepEqual(steps(refusal), [reload("claude"), reload("codex")].sort(), refusal);
});

// A switch writes what Packdeck saved of every other skill too, here of one that Claude Code's settings no longer had off.
for (const [other, from] of [["sql-review", "the library"], ["code-review", "Claude Code's own folder"]]) test(`a refused switch names the other skill whose setting it wrote and could not put back, one in ${from}`, (t) => {
  const own = other === "code-review", lab = library(t, own), state = path.join(lab.homes.packdeck, "state.json"), move = fs.renameSync;
  lab.open().skillSwitch(other, false, ...(own ? ["installed:claude", { harness: "claude" as const }] as const : []));
  const { skillOverrides: { [other]: was, ...others }, ...rest } = JSON.parse(fs.readFileSync(lab.settings, "utf8"));
  assert.equal(was, "off");
  fs.writeFileSync(lab.settings, `${JSON.stringify({ ...rest, skillOverrides: others })}\n`);
  const before = lab.loads();
  const mock = t.mock.method(fs, "renameSync", ((from: fs.PathLike, to: fs.PathLike) => {
    if (to !== state || lab.loads()[SHARED].claude !== "off") return move(from, to);
    // Someone saves the settings just as the record of them cannot be saved, so they stay as the switch wrote them.
    mock.mock.restore();
    fs.appendFileSync(lab.settings, "\n");
    throw fault();
  }) as never);
  let refusal = "";
  try { lab.open().skillSwitch(SHARED, false); } catch (error) { refusal = (error as Error).message; }
  assert.match(refusal, /settings\.json changed before rollback/);
  const now = lab.loads();
  assert.deepEqual(NAMES.filter((name) => !isDeepStrictEqual(now[name], before[name])), [SHARED, other], refusal);
  assert.deepEqual([...new Set(told(refusal))].sort(), [SHARED, other].sort(), refusal);
  assert.deepEqual(steps(refusal), [reload("claude")], refusal);
});

// A plugin has one folder for lint:sql and lint-sql, as Windows allows no colon in a name, and the first that is on gets it.
// A profile refuses a second such skill, and a second of one name, but takes one that turns up in a folder it holds whole.
// Once the first goes off the second takes its place: the folder stays, and only the skill in it is another one. A plugin
// keeps an agent's own skill while that is off, so the second gets the place when every skill goes off too.
const places: Record<string, { first: string; second: string | null; same?: boolean; runs?: boolean }> = {
  "two names": { first: "lint:sql", second: "lint-sql" },
  "two names, one only from its folder": { first: "lint:sql", second: null },
  "one name": { first: "lint-sql", second: "lint-sql" },
  "one name and one text": { first: "lint-sql", second: "lint-sql", same: true },
  "one name and one text, and only the second's helper can run": { first: "lint-sql", second: "lint-sql", same: true, runs: true },
};
for (const [names, { first, second, same, runs }] of Object.entries(places)) test(`a refused switch names the skills that changed places in one folder of a plugin: ${names}`, { skip: runs && process.platform === "win32" && "Windows keeps no such permission" }, (t) => {
  const lab = library(t, true), state = path.join(lab.homes.packdeck, "state.json"), { mkdirSync, readFileSync, renameSync } = fs;
  // With two names the first is in an agent's folder too. Grok Build terminal reads that one itself, so its plugin has none.
  // With one, Claude Code would have neither, which names the skill by itself, so here this computer is without it.
  const shared = first === "lint:sql";
  if (!shared) fs.rmSync(lab.homes.claude, { recursive: true });
  const engine = lab.open(), source = path.join(lab.root, "work", "lint"), added = path.join(lab.root, ".deepseek", "skills");
  const write = (folder: string, name: string | null, order: string, description = `Checks a query, ${order} first`) => {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), `---\n${name ? `name: ${name}\n` : ""}description: ${description}\n---\n\nFollow order.md.\n`);
    fs.writeFileSync(path.join(folder, "order.md"), runs ? "any" : order, { mode: runs && order === "locks" ? 0o755 : 0o644 });
  };
  for (const folder of [path.join(source, "skills"), ...(shared ? [lab.cursor] : [])]) write(path.join(folder, "sql"), first, "schema");
  write(path.join(added, "explain"), "explain-sql", "plan");
  engine.plugins.apply({ operations: [{ op: "add", id: "agent:deepseek", manifest: { id: "deepseek", name: "DeepSeek Harness", reload: "open a fresh session", skills: [{ path: "~/.deepseek/skills", switch: "quarantine" }] } }] });
  const { id } = engine.add(source);
  engine.scan();
  for (const pack of [id, "installed:agent-deepseek-0"]) engine.addToProfile("Daily", pack);
  write(path.join(added, "lint-sql"), second, "locks", same ? "Checks a query, schema first" : undefined);
  engine.scan();
  const own = path.join(lab.homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
  const order = (plugin: string, agent: HarnessId) => ["skills", `${agent}-skills`].map((root) => path.join(plugin, root, "lint-sql", "order.md")).filter((file) => fs.existsSync(file))
    .map((file) => runs ? (fs.statSync(file).mode & 0o100 ? "locks" : "schema") : fs.readFileSync(file, "utf8")).join();
  const orders = () => ({ codex: order(own, "codex"), grok: order(path.join(lab.homes.grok, "plugins", "pd-daily"), "grok") });
  const before = { codex: "schema", grok: shared ? "" : "schema" };
  assert.deepEqual(orders(), before);
  // The record cannot be saved, and then Packdeck's own copy of the plugin cannot be written again.
  let refused = false, moving = false, compared = false;
  t.mock.method(fs, "readFileSync", ((file: fs.PathLike, options?: BufferEncoding) => {
    compared ||= !moving && /pd-daily.+order\.md$/.test(String(file));
    return readFileSync(file, options);
  }) as never);
  t.mock.method(fs, "renameSync", ((from: fs.PathLike, to: fs.PathLike) => {
    moving ||= String(from).startsWith(lab.cursor);
    if (refused || to !== state || orders().codex !== "locks") return renameSync(from, to);
    refused = true;
    throw fault();
  }) as never);
  t.mock.method(fs, "mkdirSync", ((folder: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
    if (refused && path.basename(String(folder)) === "pd-daily.next") throw fault();
    return mkdirSync(folder, options);
  }) as never);
  let refusal = "";
  try { shared ? lab.open().skillSwitch(first, false) : lab.open().allPacksOff(); } catch (error) { refusal = (error as Error).message; }
  t.mock.restoreAll();
  // All the files of a skill in a plugin are read only when its text does not tell which of two it is.
  assert.equal(compared, !shared);
  assert.deepEqual(orders(), { ...before, codex: "locks" }, refusal);
  assert.deepEqual([...new Set(told(refusal))].sort(), [...new Set([first, "lint-sql", ...(shared ? [] : [SHARED, "sql-review"])])].sort(), refusal);
  assert.deepEqual(steps(refusal), [...(shared ? [reload("claude")] : []), reload("codex")].sort(), refusal);
});

// Without the record of what is off nothing can go back or be looked at, so each skill that the switch moved is named.
test("a refused switch names the skills it could not look at again, one inside another too", (t) => {
  const lab = library(t, false, true), { run, first } = switches["a shared name on, around a skill that is on"];
  first?.(lab.open());
  let damaged = false;
  const engine = lab.open(undefined, (file) => {
    if (damaged) return;
    damaged = true;
    fs.appendFileSync(file, "\n");
    fs.writeFileSync(path.join(lab.homes.packdeck, "disabled", "manifest.json"), "{");
  });
  assert.throws(() => run(engine), (error: Error) => {
    assert.deepEqual(/could not check whether it switched (.+?) back/.exec(error.message)?.[1].split(" and ").sort(), [INNER, SHARED], error.message);
    return true;
  });
});

// Intent: the maintainer's ruling that a skill whose folder links to another is locked, and may be switched off after a
// warning. A switch by name leaves such a folder on, names it and still switches the library's copy off.
test("a shared name whose folder links to another skill goes off in the library with the folder named, and both are off once switched off anyway", (t) => {
  const lab = library(t, false), windows = process.platform === "win32";
  fs.symlinkSync(windows ? path.join(lab.cursor, "style-guide") : path.join("..", "style-guide"), path.join(lab.cursor, SHARED, "related"), windows ? "junction" : "dir");
  lab.open().scan();
  const halves = () => {
    const { cursor, library: saved } = lab.loads()[SHARED];
    return { cursor, saved: saved.map(({ enabled }) => enabled) };
  };
  const { effects } = lab.open().skillSwitch(SHARED, false);
  assert.deepEqual(halves(), { cursor: true, saved: [false] });
  assert.ok(effects.some((line) => line.startsWith(`${SHARED} was not switched for ${agentName("cursor")}: ${SHARED} links to another skill `)), effects.join(" | "));
  lab.open().skillSwitch(SHARED, false, undefined, { anyway: true });
  assert.deepEqual(halves(), { cursor: false, saved: [false] });
});

test("a shared folder that stays switched back on names only the agents that load it now", (t) => {
  const lab = library(t, false), shared = path.join(lab.root, ".agents", "skills", SHARED);
  fs.mkdirSync(path.join(lab.root, ".config", "opencode"), { recursive: true });
  fs.mkdirSync(path.dirname(shared), { recursive: true });
  fs.renameSync(path.join(lab.cursor, SHARED), shared);
  lab.open().scan();
  // Codex has its own switch for the folder, and keeps it off; OpenCode has none, so the folder moves.
  lab.open().skillSwitch(SHARED, false, "installed:agents", { harness: "codex" });
  lab.open().skillSwitch(SHARED, false, "installed:agents", { harness: "opencode" });
  assert.equal(fs.existsSync(shared), false);
  let edited = false;
  const engine = lab.open(undefined, (file) => {
    if (edited) return;
    edited = true;
    fs.appendFileSync(file, "\n");
    fs.mkdirSync(path.join(lab.homes.packdeck, "disabled", "agents", SHARED), { recursive: true });
  });
  assert.throws(() => engine.skillSwitch(SHARED, true), (error: Error) => {
    assert.match(error.message, /changed while Packdeck was reading it/);
    assert.deepEqual([...new Set(told(error.message))], [SHARED], error.message);
    assert.ok(fs.existsSync(path.join(shared, "SKILL.md")));
    assert.deepEqual(steps(error.message), [reload("cursor"), reload("opencode")].sort(), error.message);
    return true;
  });
});
