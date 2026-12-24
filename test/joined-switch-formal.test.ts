// Intent: "A switch that fails part way is undone, or its error names each copy that still holds the change" (VISION.md),
// for the switches that take the agents' own skills and the library's together: Turn off all skills, and a skill by a name
// both hold. Before, a refused library half left the agents' half switched, with an error that named no skill and lost
// the step that reloads the agent.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { CommandStillRunning } from "../src/store.ts";
import type { CommandRunner } from "../src/types.ts";
import { agents } from "./agent-commands.ts";
import { scratchFolder } from "./scratch-folder.ts";

type Engine = ReturnType<typeof openEngine>;
const SHARED = "pr-summary";
const NAMES = ["style-guide", SHARED, "code-review", "release-notes", "sql-review"];
const switches: Record<string, { run: (engine: Engine) => unknown; first?: (engine: Engine) => unknown; bySettings: boolean }> = {
  "every skill off": { run: (engine) => engine.allPacksOff(), bySettings: true },
  "a shared name off": { run: (engine) => engine.skillSwitch(SHARED, false), bySettings: false },
  "a shared name on": { run: (engine) => engine.skillSwitch(SHARED, true), first: (engine) => engine.skillSwitch(SHARED, false), bySettings: true },
};

// Cursor has no setting for a skill, so its folders move. A profile that is on holds the shared skill, so a switch also
// writes its plugin again. With bySettings, Claude Code has skills of its own and Grok Build reads Cursor's, both switched
// in settings; without it only folders move before the library's half, which is how the fault was reported.
function library(t: TestContext, bySettings: boolean) {
  const root = scratchFolder(t, "packdeck-joined-");
  const kept = scratchFolder(t, "packdeck-joined-kept-");
  const homes = defaultHomes(root);
  for (const home of [homes.packdeck, homes.claude, homes.codex, ...(bySettings ? [homes.grok] : [])]) fs.mkdirSync(home, { recursive: true });
  const skill = (folder: string, name: string, description: string) => {
    fs.mkdirSync(path.join(folder, name), { recursive: true });
    fs.writeFileSync(path.join(folder, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nRead the project's instructions first.\n`);
  };
  const cursor = path.join(homes.cursor!, "skills"), source = path.join(root, "work", "team");
  skill(cursor, "style-guide", "Checks the wording of the user guide");
  for (const folder of [cursor, path.join(source, "skills")]) skill(folder, SHARED, "Summarizes a pull request for its reviewer");
  skill(path.join(source, "skills"), "sql-review", "Checks a migration for locks and lost data");
  if (bySettings) for (const name of ["code-review", "release-notes"]) skill(path.join(homes.claude, "skills"), name, `Steps for ${name}`);
  const settings = path.join(homes.claude, "settings.json");
  fs.writeFileSync(settings, JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "npm run lint" }] }] } }));
  const open = (runner: CommandRunner = agents(homes, {}, [])) => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const engine = open();
  engine.scan();
  const pack = engine.add(source);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id, SHARED);
  engine.on("Daily");
  if (bySettings) engine.skillSwitch("release-notes", false, "installed:claude");
  const text = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
  // What decides whether an agent loads each skill and whether Packdeck calls it off, read from the files themselves.
  const loads = () => {
    const claude = (JSON.parse(text(settings)) as { skillOverrides?: Record<string, string> }).skillOverrides ?? {};
    const codex = text(path.join(homes.codex, "config.toml")).split("[[skills.config]]").slice(1).filter((entry) => entry.includes("enabled = false"));
    const grok = /^disabled = (\[.*\])$/m.exec(text(path.join(homes.grok, "config.toml")).split("[skills]")[1] ?? "")?.[1] ?? "[]";
    const saved = JSON.parse(text(path.join(homes.packdeck, "switches.json")) || "[]") as Array<{ packId: string; name: string }>;
    const away = text(path.join(homes.packdeck, "disabled", "manifest.json"));
    return Object.fromEntries(NAMES.map((name) => [name, {
      cursor: fs.existsSync(path.join(cursor, name, "SKILL.md")),
      claude: claude[name], codex: codex.filter((entry) => entry.includes(name)), grok: (JSON.parse(grok) as string[]).includes(name),
      library: saved.filter((item) => item.name === name && item.packId === pack.id), away: away.includes(JSON.stringify(name)),
    }]));
  };
  // Every file below the scratch home with what it holds, or where it leads, but for Packdeck's notes on the profile's
  // plugin: they name inodes, and which agents to ask for its install again, so they change when it is written and put back.
  const notes = /^\.packdeck[\\/](agent-installs\.json|generated[\\/]published[\\/])/;
  const files = () => new Map((fs.readdirSync(root, { recursive: true }) as string[]).map((name) => [name, fs.lstatSync(path.join(root, name))] as const)
    .filter(([name, info]) => !info.isDirectory() && !notes.test(name)).map(([name, info]) => [name, info.isSymbolicLink() ? fs.readlinkSync(path.join(root, name)) : text(path.join(root, name))]));
  const copy = (from: string, to: string) => {
    fs.rmSync(to, { recursive: true, force: true });
    fs.cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  };
  const keep = () => {
    // Packdeck knows the copy it had Codex install by its inode, which a folder put back from a copy cannot have.
    fs.rmSync(path.join(homes.codex, "plugins"), { recursive: true, force: true });
    copy(root, kept);
  };
  return { root, homes, cursor, settings, open, loads, files, keep, back: () => copy(kept, root) };
}

// The skills an error says are not as they were, each in the words that say so.
const told = (message: string) => [/could not switch (.+?) back/g, /went through for (.+?), but/g, /([\w-]+) stays switched (?:on|off) at/g]
  .flatMap((words) => [...message.matchAll(words)].flatMap(([, names]) => names.split(/, | and /)));

const WRITES = ["writeFileSync", "renameSync", "rmSync", "mkdirSync", "cpSync", "openSync", "symlinkSync", "unlinkSync", "rmdirSync", "chmodSync", "fchmodSync",
  "copyFileSync", "linkSync", "writeSync", "ftruncateSync", "mkdtempSync"] as const;
const fault = () => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });

// Runs a switch in which one write or agent command fails, and says which one it was, or null when it made fewer.
// onward: all after it fail too. short: a file is written half before that, as on a full disk. apart: Cursor's folder is on
// another disk than Packdeck's, where only the writes that move a skill differ, so only those are counted.
function failing(t: TestContext, lab: ReturnType<typeof library>, run: (engine: Engine) => unknown, how: { at: number; onward?: boolean; short?: boolean; apart?: boolean }) {
  let count = 0, place: string | null = null, inside = false;
  const alone = <T>(go: () => T): T => {
    inside = true;
    try { return go(); } finally { inside = false; }
  };
  const disabled = path.join(lab.homes.packdeck, "disabled");
  const turn = (what: string, moves: boolean) => {
    if (how.apart && !moves) return false;
    count++;
    if (count === how.at) place = what.replaceAll(lab.root, "~");
    return count === how.at || (how.onward === true && count > how.at);
  };
  const real = agents(lab.homes, {}, []);
  const engine = lab.open({ run: (command, args) => {
    if (turn(`${command} ${args.slice(1, 3).join(" ")}`, false)) throw new CommandStillRunning(command, lab.homes[command as "claude" | "codex"]);
    return alone(() => real.run(command, args));
  } });
  const mocks = WRITES.map((name) => {
    const write = fs[name] as (...args: unknown[]) => unknown;
    return t.mock.method(fs, name, ((...args: unknown[]) => {
      const [first, second] = args.map(String);
      if (inside || (name === "openSync" && !/[wa+]/.test(second) && !(Number(args[1]) & (fs.constants.O_WRONLY | fs.constants.O_RDWR)))) return write(...args);
      if (turn(`${name} ${first}${name === "renameSync" || name === "cpSync" ? ` to ${second}` : ""}`, [first, second].some((file) => file?.startsWith(disabled) || file?.startsWith(lab.cursor)))) {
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
    run(engine);
    return { place, error: null };
  } catch (error) {
    return { place, error: error as Error };
  } finally {
    for (const mock of mocks) mock.mock.restore();
  }
}

const ways = {
  "it alone fails": { short: true },
  "it and all after it fail": { onward: true },
  "it alone fails, with Cursor on another disk": { apart: true, short: true },
  "it and all after it fail, with Cursor on another disk": { apart: true, onward: true },
};
for (const [what, { run, first, bySettings }] of Object.entries(switches)) {
  test(`bounded check: ${what}, whichever write or agent command fails, is undone or names each skill that stays switched`, (t) => {
    const lab = library(t, bySettings);
    first?.(lab.open());
    lab.keep();
    const before = lab.loads();
    run(lab.open());
    const after = lab.loads();
    const seen = { undone: 0, kept: 0, finished: 0, wentThrough: 0 };
    for (const [way, how] of Object.entries(ways)) {
      for (let at = 1; ; at++) {
        lab.back();
        const { place, error } = failing(t, lab, run, { at, ...how });
        if (place === null) break;
        const now = lab.loads(), label = `${way}: ${place}: ${error?.message}`;
        const changed = NAMES.filter((name) => !isDeepStrictEqual(now[name], before[name]));
        if (error) {
          assert.deepEqual([...new Set(told(error.message))].sort(), changed.sort(), label);
          if (changed.some((name) => now[name].cursor !== before[name].cursor)) assert.match(error.message, /\bCursor: start a new session/, label);
          // One failure is always undone, unless the settings already stand. Between disks a folder can also be left half removed.
          if (!("onward" in how) && !("apart" in how) && changed.length > 0) assert.match(error.message, /^The switch went through for /, label);
        } else assert.deepEqual(now, after, label);
        seen[!error ? "wentThrough" : !changed.length ? "undone" : error.message.startsWith("The switch went through") ? "finished" : "kept"]++;
      }
    }
    t.diagnostic(`${what}: ${JSON.stringify(seen)}`);
    assert.ok(Object.values(seen).every((count) => count > 0), JSON.stringify(seen));
  });
}

// The first is the reported fault; each of them stopped a switch between its two halves.
const damage: Record<string, (lab: ReturnType<typeof library>) => void> = {
  "Claude Code's settings hold a list": ({ settings }) => fs.writeFileSync(settings, "[]\n"),
  "Claude Code's settings are cut short": ({ settings }) => fs.writeFileSync(settings, fs.readFileSync(settings, "utf8").slice(0, 40)),
  "Claude Code's settings are a link out of the allowed folders": ({ root, settings }) => {
    fs.renameSync(settings, path.join(root, "dotfiles.json"));
    fs.symlinkSync(path.join(root, "dotfiles.json"), settings);
  },
  "the record of a running agent command cannot be read": ({ homes }) => fs.writeFileSync(path.join(homes.packdeck, "commands"), "claude"),
};
for (const [what, { run, first }] of Object.entries(switches)) {
  test(`a refused switch changes no file, and goes through once the reason is gone: ${what}`, (t) => {
    const lab = library(t, false);
    first?.(lab.open());
    lab.keep();
    run(lab.open());
    const after = lab.loads();
    for (const [reason, cause] of Object.entries(damage)) {
      lab.back();
      cause(lab);
      const engine = lab.open(), before = lab.files();
      assert.throws(() => run(engine), (error: Error) => {
        assert.deepEqual(told(error.message), [], reason);
        return true;
      }, reason);
      assert.deepEqual(lab.files(), before, reason);
    }
    lab.back();
    run(lab.open());
    assert.deepEqual(lab.loads(), after);
  });
}
