import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { newCommandRecord } from "../src/command-records.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { CommandStillRunning, loadState } from "../src/store.ts";
import type { CommandResult } from "../src/types.ts";
import { plainFolder } from "./scratch-folder.ts";

const fixtures = fileURLToPath(new URL("fixtures/", import.meta.url));

function withEngine(t: TestContext, codex?: (args: string[]) => CommandResult, parent?: string) {
  const root = plainFolder("packdeck-codex-", parent);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.codex, { recursive: true });
  const config = path.join(homes.codex, "config.toml");
  const baseline = fs.readFileSync(path.join(fixtures, "settings", "codex-config.toml"), "utf8");
  fs.writeFileSync(config, baseline);
  const commands: string[][] = [];
  const engine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [root],
    registerWithCli: true,
    runner: {
      run(command, args) {
        if (command !== "codex") return { code: 0, stdout: "", stderr: "" };
        commands.push(args);
        const result = codex?.(args);
        if (result) return result;
        // Codex copies the plugin Packdeck offers into its cache whole, as Codex 0.173 does, before the install ends,
        // and its removal deletes the plugin's cached folder.
        const slug = args[2].split("@")[0];
        const cached = path.join(homes.codex, "plugins", "cache", "packdeck", slug);
        if (args[1] === "add") fs.cpSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", slug), path.join(cached, "0.0.0"), { recursive: true });
        if (args[1] === "remove") fs.rmSync(cached, { recursive: true, force: true });
        return { code: 0, stdout: "", stderr: "" };
      },
    },
  });
  return { homes, config, baseline, commands, engine };
}

test("Codex profile switching installs active profiles and restores only Packdeck installs", (t) => {
  const { homes, config, baseline, commands, engine } = withEngine(t);
  const pack = engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", pack.id, "tdd");
  engine.createProfile("Matt Pocock");
  engine.addToProfile("Matt Pocock", pack.id);
  engine.on("Daily mix");
  assert.deepEqual(commands.splice(0), [["plugin", "add", "pd-daily-mix@packdeck"]]);
  const marketplace = path.join(homes.packdeck, "generated", "marketplace");
  const { plugins } = JSON.parse(fs.readFileSync(path.join(marketplace, ".agents", "plugins", "marketplace.json"), "utf8"));
  const skill = path.join(marketplace, plugins.find((plugin: { name: string }) => plugin.name === "pd-daily-mix").source.path, "skills", "tdd");
  assert.ok(fs.lstatSync(skill).isDirectory());
  assert.deepEqual(fs.readFileSync(path.join(skill, "SKILL.md")), fs.readFileSync(path.join(fixtures, "matt", "skills", "tdd", "SKILL.md")));

  engine.off("Daily mix");
  assert.deepEqual(commands, []);
  const newline = baseline.includes("\r\n") ? "\r\n" : "\n";
  assert.ok(fs.readFileSync(config, "utf8").includes(`[plugins."pd-daily-mix@packdeck"]${newline}enabled = false${newline}`));
  const version = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-daily-mix", "0.0.0");
  assert.ok(fs.existsSync(path.join(version, "plugin.json")), "Codex's install left its copy");
  engine.restore();
  assert.deepEqual(commands.splice(0), [["plugin", "remove", "pd-daily-mix@packdeck"]]);
  assert.equal(fs.readFileSync(config, "utf8"), baseline);

  engine.on("Daily mix");
  assert.deepEqual(commands, [["plugin", "add", "pd-daily-mix@packdeck"]]);
});

// Undo leaves verified native installs for Restore, without making an older plugin set impossible to undo.
test("consecutive plugin Undos leave the verified native installs and their settings backup for Restore", (t) => {
  const { homes, config, baseline, commands, engine } = withEngine(t);
  const pack = engine.add(path.join(fixtures, "matt"));
  for (const [name, skill] of [["Daily mix", "tdd"], ["Matt Pocock", "grill-with-docs"]]) {
    engine.createProfile(name);
    engine.addToProfile(name, pack.id, skill);
  }
  for (const name of ["Daily mix", "Matt Pocock"]) engine.plugins.apply({ operations: [{ op: "switch", id: `profile:${name}`, enabled: true }] });
  engine.plugins.undo();
  engine.plugins.undo();
  assert.equal(engine.plugins.history().sets.length, 0);
  assert.ok(engine.status().profiles.every((profile) => !profile.on));
  assert.equal(fs.readFileSync(config, "utf8"), baseline);
  const journal = path.join(homes.packdeck, "state.json");
  assert.ok(fs.existsSync(journal), "the verified native installs still have an ownership journal");
  const state = JSON.parse(fs.readFileSync(journal, "utf8")) as { files: Record<string, { backup?: string; codexInstalls?: string[] }> };
  const book = Object.values(state.files).find((item) => item.codexInstalls?.includes("pd-daily-mix@packdeck"));
  assert.ok(book?.backup && fs.existsSync(book.backup), "the ownership journal still has its backup");
  assert.equal(fs.readFileSync(book.backup, "utf8"), baseline);
  commands.length = 0;
  engine.restore();
  assert.deepEqual(commands.map((args) => args.join(" ")).sort(), ["plugin remove pd-daily-mix@packdeck", "plugin remove pd-matt-pocock@packdeck"]);
  assert.equal(fs.readFileSync(config, "utf8"), baseline);
});

// A whole-set refusal cannot leave a native install that the reversible transaction cannot recover.
test("a failure saving History leaves native registration unstarted", (t) => {
  const { homes, config, baseline, commands, engine } = withEngine(t);
  const pack = engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", pack.id, "tdd");
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (path.basename(String(to)) === "plugin-history.json") throw new Error("could not commit History");
    return rename(from, to);
  });
  assert.throws(() => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily mix", enabled: true }] }), /could not commit History/);
  assert.deepEqual(commands, []);
  assert.equal(engine.plugins.history().sets.length, 0);
  assert.equal(engine.status().profiles[0].on, false);
  assert.equal(fs.readFileSync(config, "utf8"), baseline);
  assert.ok(!fs.existsSync(path.join(homes.codex, "plugins", "cache", "packdeck", "pd-daily-mix")));
});

// The agent can write settings as it installs. Those bytes are not part of Apply's reversible replacements.
test("a post-commit native install remains owned even when a later command stops and changes settings", (t) => {
  const line = 'model_reasoning_effort = "high"\n';
  const context = withEngine(t, (args) => {
    if (args[1] !== "add" || args[2] !== "pd-matt-pocock@packdeck") return undefined;
    fs.writeFileSync(context.config, line + fs.readFileSync(context.config, "utf8"));
    throw new Error("second registration stopped");
  });
  const { homes, config, commands, engine } = context;
  const pack = engine.add(path.join(fixtures, "matt"));
  for (const [name, skill] of [["Daily mix", "tdd"], ["Matt Pocock", "grill-with-docs"]]) {
    engine.createProfile(name);
    engine.addToProfile(name, pack.id, skill);
  }
  const result = engine.plugins.apply({ operations: [
    { op: "switch", id: "profile:Daily mix", enabled: true },
    { op: "switch", id: "profile:Matt Pocock", enabled: true },
  ] });
  assert.ok(result.effects.some((effect) => /Apply committed.*second registration stopped/.test(effect)), result.effects.join("\n"));
  assert.equal(engine.plugins.history().sets[0].id, result.id);
  assert.ok(engine.status().profiles.every(({ on }) => on));
  const cache = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-daily-mix");
  assert.ok(fs.existsSync(cache));
  const edited = fs.readFileSync(config);
  assert.throws(() => engine.plugins.undo(result.id), /config\.toml changed after this set/);
  assert.deepEqual(fs.readFileSync(config), edited);
  commands.length = 0;
  engine.restore();
  assert.deepEqual(commands, [["plugin", "remove", "pd-daily-mix@packdeck"]]);
  assert.ok(!fs.existsSync(cache));
  assert.ok(fs.readFileSync(config, "utf8").includes(line.trimEnd()));
});

// The existing stopped-command rule applies to Undo before it reads or writes agent state.
test("Undo waits until a native command is confirmed stopped", (t) => {
  const context = withEngine(t, (args) => {
    if (args[1] !== "add") return undefined;
    const record = newCommandRecord(context.homes.packdeck);
    const claimed = `${record}-claimed`;
    fs.renameSync(record, claimed);
    fs.writeFileSync(path.join(claimed, process.platform === "win32" ? "job" : "group"), "");
    throw new CommandStillRunning("codex", context.homes.codex);
  });
  const { homes, config, baseline, engine } = context;
  engine.createProfile("Daily mix");
  const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily mix", enabled: true }] });
  assert.ok(set.effects.some((line) => line.includes("could not confirm")));
  const bytes = fs.readFileSync(config);
  assert.throws(() => engine.plugins.undo(set.id), /agent command.*may still be running/);
  assert.equal(engine.plugins.history().sets[0].id, set.id);
  assert.deepEqual(fs.readFileSync(config), bytes);
  const records = path.join(homes.packdeck, "commands");
  const claimed = path.join(records, fs.readdirSync(records)[0]);
  fs.unlinkSync(path.join(claimed, process.platform === "win32" ? "job" : "group"));
  engine.plugins.undo(set.id);
  assert.equal(fs.readFileSync(config, "utf8"), baseline);
});

// A temporarily unreadable cache is not evidence that a previously verified install is gone.
test("Undo keeps a verified Codex install and its backup while the cache cannot be read", (t) => {
  const { homes, config, baseline, commands, engine } = withEngine(t);
  const pack = engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", pack.id, "tdd");
  const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily mix", enabled: true }] });
  const id = "pd-daily-mix@packdeck";
  const cache = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-daily-mix");
  const book = () => Object.values(loadState(homes.packdeck).files).find((item) => item.codexInstalls?.includes(id));
  const verified = book();
  assert.ok(verified?.backup && verified.codexCopies?.[id]);
  const list = fs.readdirSync;
  const unavailable = t.mock.method(fs, "readdirSync", (file: fs.PathLike, options: Parameters<typeof fs.readdirSync>[1]) => {
    if (file === cache) throw Object.assign(new Error("the cache is unavailable"), { code: "EACCES" });
    return list(file, options);
  });
  commands.length = 0;
  engine.plugins.undo(set.id);
  const retained = book();
  assert.deepEqual(retained?.codexCopies, verified.codexCopies);
  assert.equal(retained?.backup, verified.backup);
  assert.equal(fs.readFileSync(verified.backup, "utf8"), baseline);
  assert.deepEqual(commands, []);
  unavailable.mock.restore();
  engine.restore();
  assert.deepEqual(commands, [["plugin", "remove", id]]);
  assert.ok(!fs.existsSync(cache));
  assert.equal(fs.readFileSync(config, "utf8"), baseline);
});

// The mixed-set decision does not permit Undo to re-enable a native copy left stale by a failed refresh.
test("mixed Undo restores the profile but leaves a stale cached Codex plugin disabled", (t) => {
  let refresh = true;
  const { homes, config, engine } = withEngine(t, (args) => args[1] === "add" && !refresh ? { code: 1, stdout: "", stderr: "could not refresh the cached plugin" } : undefined);
  const pack = engine.add(path.join(fixtures, "toolkit"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", pack.id);
  engine.on("Daily mix");
  const hook = engine.parts().find((part) => "hash" in part && part.label === "hook on PostToolUse matching Edit|Write");
  assert.ok(hook && "hash" in hook);
  engine.allowPart(hook.id, hook.hash);
  const cachedHook = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-daily-mix", "0.0.0", "hooks", "codex-hooks.json");
  const stale = fs.readFileSync(cachedHook);
  refresh = false;
  engine.denyPart(hook.id);
  engine.plugins.apply({ operations: [
    { op: "switch", id: "profile:Daily mix", enabled: false },
    { op: "remove-member", profile: "profile:Daily mix", pack: `pack:${pack.id}` },
    { op: "remove", id: `pack:${pack.id}` },
  ] });
  const result = engine.plugins.undo();
  assert.deepEqual(engine.status().profiles.map(({ on, members }) => [on, members[0]?.packId]), [[true, pack.id]]);
  assert.match(fs.readFileSync(config, "utf8"), /\[plugins\."pd-daily-mix@packdeck"\]\r?\nenabled = false/);
  assert.deepEqual(fs.readFileSync(cachedHook), stale);
  assert.ok(!fs.existsSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily-mix", "hooks", "codex-hooks.json")));
  assert.ok(result.effects.some((notice) => /Codex: left pd-daily-mix off/.test(notice)));
});

// A codex command that may still be running can write config.toml at any moment, so a failed restore must not
// read or roll back that file; other agents' settings files are still rolled back.
test("a Codex removal that may still be running keeps restore's rollback away from Codex settings", (t) => {
  let removals = 0;
  let removed = "";
  const context = withEngine(t, (args) => {
    if (args[1] !== "remove") return undefined;
    removals += 1;
    if (removals === 2) throw new CommandStillRunning("codex", context.homes.codex);
    // Codex's uninstall drops the plugin's whole table.
    removed = fs.readFileSync(context.config, "utf8").replace(/\[plugins\."pd-daily-mix@packdeck"\]\r?\nenabled = (true|false)\r?\n/, "");
    fs.writeFileSync(context.config, removed);
    return undefined;
  });
  const { homes, config, engine } = context;
  fs.mkdirSync(homes.claude, { recursive: true });
  const pack = engine.add(path.join(fixtures, "matt"));
  for (const name of ["Daily mix", "Matt Pocock"]) {
    engine.createProfile(name);
    engine.addToProfile(name, pack.id, name === "Daily mix" ? "tdd" : undefined);
    engine.on(name);
  }
  const claude = path.join(homes.claude, "settings.json");
  const claudeBefore = fs.readFileSync(claude, "utf8");

  assert.throws(() => engine.restore(), (error) => error instanceof CommandStillRunning && error.message.includes(`did not roll back ${config}`));
  assert.equal(removals, 2);
  assert.notEqual(removed, "", "the first removal changed config.toml");
  assert.equal(fs.readFileSync(config, "utf8"), removed, "config.toml stays as the first removal left it");
  assert.equal(fs.readFileSync(claude, "utf8"), claudeBefore, "Claude Code's settings were rolled back");
});

// A restore that removed one of Packdeck's plugins and then failed rolls back settings, but that plugin stays no
// longer Packdeck's, as does one whose own removal deleted it before failing, even when the rollback cannot save
// Packdeck's state, or when a copy with the same name was put back before the removal failed. One installed by hand before the next restore is someone else's, and that restore leaves it.
// Packdeck gives the plugin up before Codex removes it, so a Packdeck stopped during the removal has given it up too.
const failures = {
  later: "a later removal failed",
  own: "its own removal failed after deleting it",
  unsaved: "its own removal failed after deleting it and the rollback could not save Packdeck's state",
  replaced: "its own removal failed after deleting it and a copy with the same name was put back",
};
for (const failure of ["later", "own", "unsaved", "replaced"] as const) test(`a Codex plugin a failed restore already removed is not Packdeck's to remove again when ${failures[failure]}`, (t) => {
  let fails = true;
  const ownedAtRemoval: string[][] = [];
  const state = () => path.join(context.homes.packdeck, "state.json");
  const owned = () => Object.values((JSON.parse(fs.readFileSync(state(), "utf8")) as { files: Record<string, { codexInstalls?: string[] }> }).files).flatMap((book) => book.codexInstalls ?? []);
  const context = withEngine(t, (args) => {
    const slug = args[2].split("@")[0];
    const cache = path.join(context.homes.codex, "plugins", "cache", "packdeck", slug);
    if (args[1] === "add") {
      fs.cpSync(path.join(context.homes.packdeck, "generated", "marketplace", "plugins", slug), path.join(cache, "0.0.0"), { recursive: true });
      return undefined;
    }
    ownedAtRemoval.push(owned());
    if (slug === "pd-matt-pocock" && fails) return { code: 1, stdout: "", stderr: "could not remove" };
    fs.rmSync(cache, { recursive: true });
    if (failure === "replaced" && fails) {
      fs.cpSync(path.join(context.homes.packdeck, "generated", "marketplace", "plugins", slug), path.join(cache, "0.0.0"), { recursive: true });
    }
    if (failure === "unsaved" && fails) {
      const rename = fs.renameSync;
      t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
        if (path.basename(String(to)) === "state.json") throw new Error("no space left to save state.json");
        rename(from, to);
      });
    }
    return failure !== "later" && fails ? { code: 1, stdout: "", stderr: "could not finish removing" } : undefined;
  });
  const { homes, commands, engine } = context;
  const pack = engine.add(path.join(fixtures, "matt"));
  for (const name of ["Daily mix", "Matt Pocock"]) {
    engine.createProfile(name);
    engine.addToProfile(name, pack.id, name === "Daily mix" ? "tdd" : undefined);
    engine.on(name);
  }
  commands.length = 0;
  if (failure === "unsaved") {
    assert.throws(() => engine.restore(), /no space left to save state\.json/);
    t.mock.restoreAll();
    assert.deepEqual(commands.splice(0), [["plugin", "remove", "pd-daily-mix@packdeck"]]);
    assert.deepEqual(owned(), ["pd-matt-pocock@packdeck"], "the state Packdeck last saved is readable and no longer holds the removed plugin");
  } else if (failure === "own" || failure === "replaced") {
    assert.throws(() => engine.restore(), /Codex could not remove pd-daily-mix@packdeck/);
    assert.deepEqual(commands.splice(0), [["plugin", "remove", "pd-daily-mix@packdeck"]]);
    assert.deepEqual(owned(), ["pd-matt-pocock@packdeck"], "a copy found after the removal deleted Packdeck's is not given back to Packdeck");
  } else {
    assert.throws(() => engine.restore(), /Codex could not remove pd-matt-pocock@packdeck/);
    assert.deepEqual(commands.splice(0), [["plugin", "remove", "pd-daily-mix@packdeck"], ["plugin", "remove", "pd-matt-pocock@packdeck"]]);
  }

  assert.equal(ownedAtRemoval[0].includes("pd-daily-mix@packdeck"), false, "Packdeck had given the plugin up before Codex removed it");
  const handInstalled = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-daily-mix", "0.0.0");
  fs.cpSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily-mix"), handInstalled, { recursive: true });
  fails = false;
  engine.restore();
  assert.deepEqual(commands, [["plugin", "remove", "pd-matt-pocock@packdeck"]], "the retry removed only the plugin still Packdeck's");
  assert.ok(fs.existsSync(path.join(handInstalled, "plugin.json")), "the plugin installed by hand stays");
});

// Codex copies the plugin Packdeck offers into its cache whole, as Codex 0.173 does, before the install ends.
function codexCopiesPlugin({ homes }: ReturnType<typeof withEngine>): string {
  const offered = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily-mix");
  const version = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-daily-mix", "0.0.0");
  fs.cpSync(offered, version, { recursive: true });
  return version;
}

// An install whose outcome Packdeck did not see may already have put the plugin in Codex's cache, but so may an
// install by hand from the same marketplace, and the copy cannot tell them apart. Such a plugin is left alone: restore
// does not uninstall it, and switching the profile on refuses it as a copy Packdeck cannot verify. The runner's
// error stands in for an install Packdeck could not confirm stopped, and for Packdeck itself being stopped, as
// Ctrl+C does; a failed result stands in for an install that failed or timed out. The same holds for an install that
// follows one of Packdeck's whose plugin was since removed by hand: that earlier install no longer makes it Packdeck's.
const reinstalls = { first: "install", again: "reinstall, after Packdeck's earlier install was removed by hand," };
for (const install of ["first", "again"] as const) for (const [way, stop] of [
  ["could not be confirmed stopped", (home: string) => new CommandStillRunning("codex", home)],
  ["was running when Packdeck stopped", () => new Error("Packdeck stopped")],
  ["failed", undefined],
] as const) test(`a Codex ${reinstalls[install]} that ${way} after Codex copied the plugin is left alone by restore`, (t) => {
  let succeeds = install === "again";
  const context = withEngine(t, (args) => {
    if (args[1] !== "add") return undefined;
    codexCopiesPlugin(context);
    if (succeeds) return undefined;
    if (!stop) return { code: 1, stdout: "", stderr: "timed out" };
    throw stop(context.homes.codex);
  });
  const { commands, engine } = context;
  const pack = engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", pack.id, "tdd");
  if (succeeds) {
    engine.on("Daily mix");
    // codex plugin remove deletes the plugin's whole cache folder.
    fs.rmSync(path.join(context.homes.codex, "plugins", "cache", "packdeck", "pd-daily-mix"), { recursive: true });
    succeeds = false;
  }
  if (stop) assert.throws(() => engine.on("Daily mix"), { message: stop(context.homes.codex).message });
  else engine.on("Daily mix");

  commands.length = 0;
  engine.restore();
  assert.deepEqual(commands, [], "restore uninstalled nothing");
  const version = path.join(context.homes.codex, "plugins", "cache", "packdeck", "pd-daily-mix", "0.0.0");
  assert.ok(fs.existsSync(path.join(version, "plugin.json")), "the plugin stays installed");
  assert.throws(() => engine.on("Daily mix"), /this Packdeck library cannot verify it installed that copy/);
});

// Packdeck stopped before its install started. A plugin installed by hand from Packdeck's marketplace before
// Packdeck runs again is not Packdeck's: the very next restore leaves it alone, and switching the profile on refuses
// it as a copy Packdeck cannot verify.
test("a Codex install stopped before it started does not make a later install by hand Packdeck's", (t) => {
  const context = withEngine(t, (args) => {
    if (args[1] === "add") throw new Error("Packdeck stopped");
    return undefined;
  });
  const { commands, engine } = context;
  const pack = engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", pack.id, "tdd");
  assert.throws(() => engine.on("Daily mix"), { message: "Packdeck stopped" });
  const version = codexCopiesPlugin(context);
  commands.length = 0;
  engine.restore();
  assert.deepEqual(commands, [], "restore leaves the install by hand alone");
  assert.ok(fs.existsSync(path.join(version, "plugin.json")));
  assert.throws(() => engine.on("Daily mix"), /this Packdeck library cannot verify it installed that copy/);
});

// A Codex install that failed and put nothing in Codex's cache is not Packdeck's, so a same-named plugin installed
// later from elsewhere is left alone.
test("a Codex install that failed without installing is not left for restore", (t) => {
  const context = withEngine(t, (args) => (args[1] === "add" ? { code: 1, stdout: "", stderr: "no such plugin" } : undefined));
  const { commands, engine } = context;
  const pack = engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", pack.id, "tdd");
  engine.on("Daily mix");
  const version = path.join(context.homes.codex, "plugins", "cache", "packdeck", "pd-daily-mix", "0.0.0");
  fs.mkdirSync(version, { recursive: true });
  fs.copyFileSync(path.join(fixtures, "matt", "plugin.json"), path.join(version, "plugin.json"));
  commands.length = 0;
  engine.restore();
  assert.deepEqual(commands, [], "restore leaves an install it did not make to its owner");
});

test("Codex restore skips uninstall when the recorded plugin version was removed elsewhere", (t) => {
  const { homes, config, baseline, commands, engine } = withEngine(t);
  const pack = engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", pack.id, "tdd");
  engine.on("Daily mix");
  assert.deepEqual(commands.splice(0), [["plugin", "add", "pd-daily-mix@packdeck"]]);

  // Codex may leave the plugin's folder after its version folder is removed.
  fs.rmSync(path.join(homes.codex, "plugins", "cache", "packdeck", "pd-daily-mix", "0.0.0"), { recursive: true });
  engine.restore();
  assert.deepEqual(commands, []);
  assert.equal(fs.readFileSync(config, "utf8"), baseline);
});

// codex plugin remove and codex plugin add, run by hand: the removal deletes the plugin's cached folder and its
// settings table, and the install copies the plugin from Packdeck's marketplace and writes the table switched on.
function codexReinstallsByHand(context: ReturnType<typeof withEngine>): string {
  const { homes, config } = context;
  fs.rmSync(path.join(homes.codex, "plugins", "cache", "packdeck", "pd-daily-mix"), { recursive: true });
  const text = fs.readFileSync(config, "utf8");
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const table = `[plugins."pd-daily-mix@packdeck"]${newline}enabled = true${newline}`;
  assert.ok(text.includes(table), "Packdeck's install switched the plugin on");
  fs.writeFileSync(config, text.replace(table, "") + `${newline}${table}`);
  return codexCopiesPlugin(context);
}

// A plugin Packdeck installed, then removed and installed again by hand from the same marketplace before Packdeck runs
// again, is a different copy under the same name. It is not Packdeck's: the first restore leaves it installed, with
// the settings table and marketplace registration Codex needs to find it, while restoring Packdeck's other settings;
// switching the profile on then refuses it as a copy Packdeck cannot verify.
test("a Codex plugin removed and installed again by hand between Packdeck runs is left alone by the first restore", (t) => {
  const context = withEngine(t);
  const { config, baseline, commands, engine } = context;
  const pack = engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", pack.id, "tdd");
  engine.on("Daily mix");
  engine.skillSwitch("tdd", false, pack.id);
  assert.ok(fs.readFileSync(config, "utf8").includes("[[skills.config]]"), "the skill switch wrote Codex settings");
  const version = codexReinstallsByHand(context);
  commands.length = 0;

  engine.restore();
  assert.deepEqual(commands, [], "restore uninstalled nothing");
  assert.ok(fs.existsSync(path.join(version, "plugin.json")), "the copy installed by hand stays");
  const restored = fs.readFileSync(config, "utf8");
  const newline = restored.includes("\r\n") ? "\r\n" : "\n";
  assert.ok(restored.includes(`[plugins."pd-daily-mix@packdeck"]${newline}enabled = true${newline}`), "the plugin stays switched on");
  assert.ok(restored.includes("[marketplaces.packdeck]"), "Codex still finds the marketplace the plugin came from");
  assert.ok(!restored.includes("[[skills.config]]"), "the skill switch was restored");
  assert.ok(restored.startsWith(baseline.trimEnd()), "the settings Packdeck did not write stay as they were");
  assert.throws(() => engine.on("Daily mix"), /this Packdeck library cannot verify it installed that copy/);
});

// The same hand reinstall met first by a switch rather than a restore: the switch refuses the copy before running any
// Codex command or changing settings.
test("a Codex plugin removed and installed again by hand between Packdeck runs is refused by the first switch", (t) => {
  const context = withEngine(t);
  const { config, commands, engine } = context;
  installDailyMix(context);
  const version = codexReinstallsByHand(context);
  const before = fs.readFileSync(config, "utf8");

  assert.throws(() => engine.on("Daily mix"), /this Packdeck library cannot verify it installed that copy/);
  assert.deepEqual(commands, [], "no Codex command ran");
  assert.equal(fs.readFileSync(config, "utf8"), before);
  assert.ok(fs.existsSync(path.join(version, "plugin.json")), "the copy installed by hand stays");
});

// A file system that reports no folder creation time, such as a Windows drive mounted in WSL, cannot tell the copy
// Packdeck's install left from one put back by hand in its place, so no copy there is Packdeck's: restore leaves it
// installed. Runs where PACKDECK_TEST_NO_BIRTH_TIME_DIR names a folder on such a file system.
const noBirthTime = process.env.PACKDECK_TEST_NO_BIRTH_TIME_DIR;
test(
  "a Codex install on a file system without folder creation times is left alone by restore",
  { skip: noBirthTime ? false : "set PACKDECK_TEST_NO_BIRTH_TIME_DIR to a folder on a file system without creation times" },
  (t) => {
    const context = withEngine(t, undefined, noBirthTime);
    const { homes, commands, engine } = context;
    assert.equal(fs.statSync(homes.codex, { bigint: true }).birthtimeNs, 0n, "the file system reports no creation time");
    const pack = engine.add(path.join(fixtures, "matt"));
    engine.createProfile("Daily mix");
    engine.addToProfile("Daily mix", pack.id, "tdd");
    const report = engine.on("Daily mix");
    assert.ok(
      report.effects.some(
        (effect) =>
          effect.includes("Codex: installed pd-daily-mix@packdeck") &&
          effect.includes("Packdeck does not manage it") &&
          effect.includes("packdeck restore puts back Packdeck's other changes and leaves the copy installed") &&
          effect.includes(`CODEX_HOME set to ${path.resolve(homes.codex)}`),
      ),
      "the switch tells the person Packdeck cannot manage the plugin it installed, offering restore and naming its Codex home",
    );
    commands.length = 0;
    const version = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-daily-mix", "0.0.0");

    engine.restore();
    assert.deepEqual(commands, [], "restore uninstalled nothing");
    assert.ok(fs.existsSync(path.join(version, "plugin.json")), "the plugin stays installed");
    assert.throws(() => engine.on("Daily mix"), /this Packdeck library cannot verify it installed that copy/);
  },
);

// Codex can report an install succeeded while leaving nothing in its cache. Packdeck then names what it saw, not a
// file system limit, and a later switch, which a missing copy does not block, installs the plugin again.
test("a Codex install that succeeds without a cached copy is reported as missing, not as untrackable", (t) => {
  const { homes, commands, engine } = withEngine(t, (args) => (args[1] === "add" ? { code: 0, stdout: "", stderr: "" } : undefined));
  const pack = engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", pack.id, "tdd");
  const report = engine.on("Daily mix");
  assert.ok(
    report.effects.some((effect) => effect.includes(`Packdeck found no copy of it in the Codex home ${path.resolve(homes.codex)}`)),
    "the switch says Codex left no copy",
  );
  assert.ok(!report.effects.some((effect) => effect.includes("this file system")), "no file system limit is claimed");
  commands.length = 0;
  engine.on("Daily mix");
  assert.deepEqual(commands, [["plugin", "add", "pd-daily-mix@packdeck"]]);
});

function installDailyMix({ engine, commands }: ReturnType<typeof withEngine>): void {
  const pack = engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", pack.id, "tdd");
  engine.on("Daily mix");
  commands.length = 0;
}

for (const [kind, settings] of [
  ["table", '  [ plugins . "pd-daily-mix@packdeck" . mcp_servers . review ] # My settings\ncommand = "node"\n'],
  ["array of tables", '  [[ plugins . "pd-daily-mix@packdeck" . hooks ]] # My settings\nevent = "PostToolUse"\n'],
]) {
  test(`Codex restore protects an installed plugin's settings under a spaced ${kind} header`, (t) => {
    const context = withEngine(t);
    const { config, commands, engine } = context;
    installDailyMix(context);
    const current = fs.readFileSync(config, "utf8") + `\n${settings}`;
    fs.writeFileSync(config, current);

    assert.throws(() => engine.restore(), /restore would remove other Codex settings/);
    assert.deepEqual(commands, []);
    assert.equal(fs.readFileSync(config, "utf8"), current);
  });
}

test("Codex restore does not treat a plugin sub-table example in instructions as settings", (t) => {
  const context = withEngine(t);
  const { config, baseline, commands, engine } = context;
  const instructions = 'developer_instructions = """\nShow an example with:\n[plugins."pd-daily-mix@packdeck".mcp_servers]\n"""\n\n';
  fs.writeFileSync(config, instructions + baseline);
  installDailyMix(context);

  engine.restore();
  assert.deepEqual(commands, [["plugin", "remove", "pd-daily-mix@packdeck"]]);
  assert.equal(fs.readFileSync(config, "utf8"), instructions + baseline);
});

test("Codex profile switching refuses a same-name install not owned by this Packdeck library", (t) => {
  const { homes, config, baseline, commands, engine } = withEngine(t);
  const cache = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-daily-mix", "0.0.0");
  fs.mkdirSync(cache, { recursive: true });
  fs.copyFileSync(path.join(fixtures, "matt", "plugin.json"), path.join(cache, "plugin.json"));
  engine.createProfile("Daily mix");
  const set = { operations: [{ op: "add", id: "profile:Earlier" }, { op: "switch", id: "profile:Daily mix", enabled: true }] };
  const check = engine.plugins.check(set);
  assert.deepEqual(check.refusals.map(({ n }) => n), [2]);
  assert.match(check.refusals[0].text, /this Packdeck library cannot verify it installed that copy/);
  assert.throws(() => engine.plugins.apply(set), /the set is refused and nothing changed.*cannot verify/);
  assert.deepEqual(engine.status().profiles.map(({ name }) => name), ["Daily mix"]);
  assert.throws(
    () => engine.on("Daily mix"),
    (error: Error) =>
      error.message.includes("this Packdeck library cannot verify it installed that copy") &&
      error.message.includes("packdeck restore puts back Packdeck's other changes and leaves the copy installed") &&
      error.message.includes(`codex plugin remove pd-daily-mix@packdeck run with CODEX_HOME set to ${path.resolve(homes.codex)}`),
    "the refusal offers restore, which keeps the copy, and names the Codex home its removal advice applies to",
  );
  assert.deepEqual(commands, []);
  assert.equal(fs.readFileSync(config, "utf8"), baseline);
  assert.ok(fs.existsSync(path.join(cache, "plugin.json")));
});
