// Intent: the report that Restore stopped on "Unexpected end of JSON input", naming no file, when the record of
// switched-off files was damaged. VISION.md: "When a file cannot be read or matched to Packdeck's record, Packdeck leaves
// it alone and says so."
// Rule (bounded check): whatever disabled/entities.json holds, Restore goes through and puts back the agents' settings and
//   each switched-off file the record still tells how to put back. When that is not every one, it names the record and
//   what is wrong with it, and leaves the rest of the record and the moved files as they were, so that Restore puts them
//   back once the record is right. The list Restore shows first says the same, as README.md promises: it names "what it
//   leaves as it is, with the reason", and a Restore held to that list goes through. Restore for one agent, and for the
//   switched-off items alone, does so for what it covers, and leaves the entries of files that others use too.
// Bound: a record of a subagent, a slash command and a linked subagent as Packdeck saves it, with each value of an entry
//   swapped for every other kind of JSON value and each field left out, in the entry's place and beside the whole one; an
//   entry that is no object, at every place; entries Restore can use whose places or moved copies meet, in both orders; the
//   whole file swapped the same way; null for a text Restore needs, in every entry; texts that are no JSON; a file that
//   cannot be read; a link that leads nowhere in place of the file or its folder; and a file in place of its folder. Each
//   for all agents, for Claude Code alone, whose slash command no other agent uses, and for the switched-off items alone.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { agentReaders, agentReadersAt, type AgentSwitch } from "../src/agents.ts";
import { commandReaders } from "../src/commands.ts";
import { checkedMove, restoreAllQuarantinedEntities } from "../src/quarantine.ts";
import { RestoreRun, type RestoreChange, type RestoreScope } from "../src/restore-plan.ts";
import type { EntityQuarantineEntry } from "../src/types.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { except, hookedLibrary } from "./hooked-library.ts";

const RECORD = "disabled/entities.json", ADVICE = "fix it or put back a working copy in the Packdeck folder";
const LISTED = "switched-off hook, subagent and command files";
const CLAUDE: RestoreScope = { kind: "agent", agent: "claude" };
const keptIn = (changes: RestoreChange[]) => changes.filter((change) => change.group === "kept" && change.name === LISTED);
const oneWrong = (entry: string) => `${RECORD} has an entry Packdeck cannot use (${entry}); fix it in the Packdeck folder`;
const nowhere = (file: string) => `${file} is reached through a link that leads nowhere`;
// Gives what puts the file or folder back.
const leadNowhere = (place: string) => {
  fs.renameSync(place, `${place}.away`);
  // Windows lets every account make this kind of link, and any link opens as no file when nothing is at its end.
  fs.symlinkSync(path.join(path.dirname(place), "gone"), place, "junction");
  return () => { assert.ok(fs.lstatSync(place).isSymbolicLink()); fs.rmSync(place); fs.renameSync(`${place}.away`, place); };
};

function library(t: TestContext) {
  const { root, homes, engine, at, files, untouched, claudeSettings } = hookedLibrary(t);
  const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
  const agent = (name: string) => `---\nname: ${name}\ndescription: Reviews a change before it is merged\n---\n\nRead the whole diff first.\n`;
  const own: Record<string, string> = {
    reviewer: write(path.join(homes.claude, "agents", "reviewer.md"), agent("reviewer")),
    ship: write(path.join(homes.claude, "commands", "ship.md"), "---\ndescription: Prepares a release\n---\n\nRun the checks, then tag the release.\n"),
  };
  // Windows lets only some accounts make a link to a file.
  if (process.platform !== "win32") {
    own.planner = path.join(homes.claude, "agents", "planner.md");
    fs.symlinkSync(write(path.join(root, "work", "planner.md"), agent("planner")), own.planner);
  }
  const hook = engine.hooks().find((item) => item.event === "PostToolUse")!.id, server = engine.mcpServers().find((item) => item.name === "docs")!.id;
  const command = engine.commands().find((item) => item.name === "ship")!.id, subagents = engine.agents().filter((item) => item.name in own).map((item) => item.id);
  const record = at("disabled", "entities.json");
  const switchFiles = () => {
    engine.toggleCommand(command, false);
    for (const id of subagents) engine.toggleAgent(id, false);
    return fs.readFileSync(record, "utf8");
  };
  const switchSettings = () => {
    engine.on("Daily");
    engine.toggleHook(hook, false);
    engine.toggleMcpServer(server, false);
  };
  // Restore may lay out Claude Code's settings anew, so for that file only what it says counts.
  const agentsOwn = (found: Map<string, string>) => new Map([...found].filter(([file]) => !file.startsWith(homes.packdeck + path.sep))
    .map(([file, bytes]): [string, string] => [file, file === claudeSettings ? JSON.stringify(JSON.parse(Buffer.from(bytes, "base64").toString())) : bytes]));
  const agents = () => agentsOwn(files());
  const readers = (entry: EntityQuarantineEntry) => entry.entityKind === "agent"
    ? agentReadersAt(agentReaders(homes), entry.originalPath, entry.isDirectory) : commandReaders(homes)(entry.originalPath);
  const moved = () => new Map([...files()].filter(([file]) => file.startsWith(at("disabled") + path.sep) && file !== record));
  // The agents' files as they were before Packdeck first ran, which every Restore is held against, and the three written here.
  const settings = agentsOwn(untouched), now = files();
  const whole = new Map([...settings, ...[path.join(root, "work", "planner.md"), ...Object.values(own)].filter((file) => now.has(file)).map((file): [string, string] => [file, now.get(file)!])]);
  for (const file of Object.values(own)) assert.ok(whole.has(file) && !settings.has(file));
  switchSettings();
  switchFiles();
  engine.restore(true);
  assert.deepEqual([agents(), moved(), fs.existsSync(record)], [whole, new Map(), false]);
  return { root, homes, engine, at, own, record, switchFiles, switchSettings, agents, readers, whole, moved };
}

test("bounded check: Restore puts the agents' settings back beside a record of switched-off files it cannot read, names that record and why, and puts the files back once it is right", (t) => {
  const { engine, at, own, record, switchFiles, switchSettings, agents, whole, moved } = library(t);
  const butOwn = (found: Map<string, string>) => new Map([...found].filter(([file]) => !Object.values(own).includes(file)));
  const settings = butOwn(whole);
  // What each narrower Restore puts back when no such file is switched off. The second starts from what the first left.
  const narrower: RestoreScope[] = [{ kind: "switched-off" }, CLAUDE];
  switchSettings();
  const scopes: Array<[scope: RestoreScope | undefined, back: Map<string, string>]> = narrower.map((scope) => {
    const before = agents();
    engine.restore(true, { scope });
    assert.notDeepEqual(agents(), before);
    return [scope, butOwn(agents())];
  });
  scopes.push([undefined, settings]);
  engine.restore(true);
  assert.deepEqual(agents(), whole);
  const saved = switchFiles(), files = moved();
  const said = (lines: string[]) => lines.filter((line) => line.includes("switched-off"));
  const notJson = `${RECORD} is not valid JSON; ${ADVICE}`, notList = `${RECORD} is not a list of switched-off files; ${ADVICE}`;
  const check = (what: string, wrong: string, damage: () => () => void) => {
    switchSettings();
    assert.notDeepEqual(agents(), settings, what);
    for (const [scope, back] of scopes) {
      const repair = damage();
      const list = engine.restorePlan(scope);
      assert.deepEqual(keptIn(list.changes), [{ group: "kept", name: LISTED, reason: wrong }], what);
      const lines = engine.restore(true, { expect: list.sha256, scope });
      repair();
      assert.deepEqual(lines.filter((line) => line.includes("could not be checked")), [], what);
      assert.deepEqual(said(lines), [`Packdeck could not put back switched-off hook, subagent or command files: ${wrong}. Then run Restore again; until then what it moved and could not put back stays in ${at("disabled")}.`], what);
      assert.deepEqual([agents(), moved()], [back, files], what);
    }
    assert.ok(engine.status().profiles.every((profile) => !profile.on), what);
  };
  const texts: Array<[what: string, text: string, wrong: string]> = [
    ...["", "[", saved.slice(0, -3), `<<<<<<< HEAD\n${saved}=======\n[]\n>>>>>>> laptop\n`].map((text): [string, string, string] => [`not JSON: ${text.slice(0, 20)}`, text, notJson]),
    ...except("a list").map(([kind, value]): [string, string, string] => [`the file is ${kind}`, JSON.stringify(value), notList]),
    ...["entityKind", "id", "name", "originalPath", "quarantinePath", "sha256"].map((field): [string, string, string] => {
      const entries = JSON.parse(saved) as EntityQuarantineEntry[], called = entries.map(({ name }, at) => field === "name" ? `number ${at + 1}` : name);
      return [`no entry has its ${field}`, JSON.stringify(entries.map((entry) => ({ ...entry, [field]: null }))), `${RECORD} has ${entries.length} entries Packdeck cannot use (${called.join(", ")}); fix them in the Packdeck folder`];
    }),
  ];
  for (const [what, text, wrong] of texts) {
    check(what, wrong, () => { fs.writeFileSync(record, text); return () => { assert.equal(fs.readFileSync(record, "utf8"), text, what); fs.writeFileSync(record, saved); }; });
  }
  const unread = (code: string) => `${RECORD} could not be read (${code}); ${ADVICE}`;
  check("a folder is in its place", unread("EISDIR"), () => { fs.rmSync(record); fs.mkdirSync(record); return () => { fs.rmdirSync(record); fs.writeFileSync(record, saved); }; });
  if (!readsEverything) check("it may not be read", unread(process.platform === "win32" ? "EPERM" : "EACCES"), () => denyRead(record));
  check("it is a link that leads nowhere", `${nowhere(RECORD)}; ${ADVICE}`, () => leadNowhere(record));
  check("its folder is a link that leads nowhere", `${nowhere(RECORD)}; ${ADVICE}`, () => leadNowhere(at("disabled")));
  check("its folder is a file", `${RECORD} is reached through disabled, which is not a folder; ${ADVICE}`, () => {
    const folder = at("disabled");
    fs.renameSync(folder, `${folder}.away`);
    fs.writeFileSync(folder, "synced\n");
    return () => { assert.equal(fs.readFileSync(folder, "utf8"), "synced\n"); fs.rmSync(folder); fs.renameSync(`${folder}.away`, folder); };
  });
  assert.equal(fs.readFileSync(record, "utf8"), saved);

  // The second time there is no record, which is nothing to name.
  for (let time = 0; time < 2; time++) {
    assert.deepEqual(keptIn(engine.restorePlan().changes), []);
    assert.deepEqual(said(engine.restore(true)), []);
    assert.deepEqual([agents(), moved(), fs.existsSync(record)], [whole, new Map(), false]);
  }
  // What else the switches wrote into the agents' settings is not for these narrower scopes.
  const back = () => new Map([...agents()].filter(([file]) => Object.values(own).includes(file)));
  switchFiles();
  engine.restore(true, { scope: CLAUDE });
  assert.deepEqual(back(), new Map([[own.ship, whole.get(own.ship)!]]));
  engine.restore(true, { scope: { kind: "switched-off" } });
  assert.deepEqual([back(), moved(), fs.existsSync(record)], [new Map([...whole].filter(([file]) => Object.values(own).includes(file))), new Map(), false]);
});

test("bounded check: beside an entry Restore cannot use every other switched-off file goes back, and the record is named and keeps that entry", (t) => {
  const { root, homes, at, own, record, switchFiles, agents, readers, whole, moved } = library(t);
  const saved = switchFiles(), entries = JSON.parse(saved) as EntityQuarantineEntry[], off = agents(), files = moved();
  const reviewer = entries.find((entry) => entry.name === "reviewer")!, elsewhere = path.join(path.dirname(reviewer.originalPath), "old", "reviewer.md");
  const backBut = (...names: string[]) => new Map([...off, ...Object.entries(own).filter(([name]) => !names.includes(name)).map(([, file]): [string, string] => [file, whole.get(file)!])]);
  // As the switches above left it, without their scans of the whole library.
  const switchedOff = () => {
    for (const file of [...Object.values(own), path.dirname(elsewhere), at("disabled")]) fs.rmSync(file, { recursive: true, force: true });
    for (const [file, bytes] of files) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes, "base64"); }
    fs.writeFileSync(record, saved);
    assert.deepEqual([agents(), moved()], [off, files]);
  };
  const restore = () => { const { failed, unread } = restoreAllQuarantinedEntities(homes.packdeck, [root], undefined, readers); return [failed, unread]; };
  const told = (dry: boolean, scope?: RestoreScope) => {
    const run = new RestoreRun(dry, scope);
    restoreAllQuarantinedEntities(homes.packdeck, [root], run, readers);
    return run.changes.map(({ group, name, reason }) => [group, name, reason]);
  };
  const listed = () => told(true);
  // The rest of an entry is what the lists show.
  const shown = ["harness", "rootId", "packId", "relativePath", "metadata"];
  const kindOf = (value: unknown) => Array.isArray(value) ? "a list" : { object: "an object", boolean: "true", string: "text" }[typeof value as string]!;
  const claudes = (off: EntityQuarantineEntry[]) => off.filter((entry) => entry.entityKind === "command");
  const names = (off: EntityQuarantineEntry[]) => off.map((entry) => `${entry.entityKind} ${entry.name}`).reverse();
  const nameOf = (damaged: unknown, at: number) => {
    const { name } = Object(damaged) as { name?: unknown };
    return oneWrong(typeof name === "string" ? name : `number ${at + 1}`);
  };
  // rows is the record, which holds damaged beside the entries whose files go back.
  const check = (what: string, rows: unknown[], damaged: unknown, back: EntityQuarantineEntry[]) => {
    switchedOff();
    fs.writeFileSync(record, JSON.stringify(rows));
    const list = (off: EntityQuarantineEntry[]) => [...names(off).map((name) => ["folder", name, undefined]), ["kept", LISTED, nameOf(damaged, rows.indexOf(damaged))]];
    assert.deepEqual([listed(), told(true, CLAUDE), agents()], [list(back), list(claudes(back)), off], what);
    // Alone in the record by then, so its number is 1.
    assert.deepEqual(restore(), [[], nameOf(damaged, 0)], what);
    assert.deepEqual([agents(), JSON.parse(fs.readFileSync(record, "utf8"))], [backBut(...entries.filter((entry) => !back.includes(entry)).map((entry) => entry.name)), [damaged]], what);
  };
  assert.deepEqual([restore(), agents()], [[[], undefined], backBut()]);
  for (const [place, entry] of entries.entries()) {
    for (const [field, value] of Object.entries(entry)) {
      const { [field as keyof EntityQuarantineEntry]: _, ...without } = entry;
      const changes: Array<[string, object]> = [["left out", without], ...except(kindOf(value)).map(([kind, other]): [string, object] => [kind, { ...entry, [field]: other }])];
      for (const [change, damaged] of changes) {
        const what = `${entry.name}: ${field} is ${change}`;
        if (shown.includes(field) || (field === "harnesses" && change === "left out")) {
          switchedOff();
          fs.writeFileSync(record, JSON.stringify(entries.with(place, damaged as EntityQuarantineEntry)));
          assert.deepEqual([listed(), told(true, CLAUDE), agents()], [...[entries, claudes(entries)].map((back) => names(back).map((name) => ["folder", name, undefined])), off], what);
          assert.deepEqual([restore(), agents(), fs.existsSync(record)], [[[], undefined], backBut(), false], what);
          continue;
        }
        for (const at of [place, place + 1]) check(`${what}, beside the whole entry`, entries.toSpliced<unknown>(at, 0, damaged), damaged, entries);
        check(what, entries.with(place, damaged as EntityQuarantineEntry), damaged, entries.filter((other) => other !== entry));
        fs.writeFileSync(record, JSON.stringify([entry]));
        assert.deepEqual([restore(), agents(), moved(), fs.existsSync(record)], [[[], undefined], backBut(), new Map(), false], what);
      }
    }
  }
  for (const [kind, value] of except("an object")) {
    for (let at = 0; at <= entries.length; at++) check(`an entry is ${kind}`, entries.toSpliced<unknown>(at, 0, value), value, entries);
  }
  // An entry Restore can use but whose file did not go back stays too, whatever it shares with one that did.
  const lost = { ...reviewer, originalPath: elsewhere, quarantinePath: `${reviewer.quarantinePath}.old` };
  const wrong = { ...reviewer, sha256: "0".repeat(64) }, sameCopy = { ...reviewer, originalPath: elsewhere };
  const ship = entries.find((entry) => entry.name === "ship")!, itsFolder = { ...ship, originalPath: path.dirname(elsewhere) };
  // A subagent kept as a folder, whose moved copy holds the reviewer's.
  const copies = path.dirname(reviewer.quarantinePath), sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
  const folder = { ...itsFolder, entityKind: reviewer.entityKind, name: "old", isDirectory: true, quarantinePath: copies, sha256: "" };
  const inFolder = { ...ship, originalPath: elsewhere };
  // The same with a file of its own beside the reviewer's, and the digest of one or both.
  const notes = { ...folder, sha256: sha256(`${sha256("notes")}  notes.md`) }, both = { ...folder, sha256: sha256(`${sha256("notes")}  notes.md\n${reviewer.sha256}  reviewer.md`) };
  const nowhereToGo = { ...reviewer, originalPath: "" };
  const missing = "quarantined copy is missing", taken = "something else is already there", mismatch = "quarantined copy no longer matches the recorded SHA-256 digest";
  const inNoFolder = `Cannot safely switch reviewer: parent path ${path.dirname(elsewhere)} is a link or not a plain directory`;
  const linked = entries.filter((entry) => entry.isSymlink).map((entry) => ({ ...entry, originalPath: path.dirname(elsewhere) }));
  // The last entry goes back first.
  const cases: Array<[rows: EntityQuarantineEntry[], stays?: EntityQuarantineEntry, why?: string]> = [
    [[lost, ...entries], lost, missing],
    [[...entries, lost], lost, missing],
    [[wrong, ...entries], wrong, taken],
    [[...entries, wrong], wrong, mismatch],
    [[sameCopy, ...entries], sameCopy, missing],
    [[...entries, sameCopy], reviewer, missing],
    [[itsFolder, sameCopy], itsFolder, taken],
    [[sameCopy, itsFolder], sameCopy, inNoFolder],
    ...linked.map((link): [EntityQuarantineEntry[], EntityQuarantineEntry, string] => [[sameCopy, link], sameCopy, inNoFolder]),
    [[inFolder, folder], inFolder, taken],
    [[folder, reviewer], folder, missing],
    [[notes, reviewer]],
    [[both, reviewer], both, mismatch],
    [[reviewer, ...entries]],
    [[reviewer, sameCopy, reviewer], sameCopy, missing],
    [[...entries, nowhereToGo], nowhereToGo, "refusing to restore outside allowed roots"],
  ];
  for (const [at, [rows, stays, why]] of cases.entries()) {
    const what = `case ${at + 1}`, back = rows.filter((entry) => entry !== stays);
    const layOut = () => {
      switchedOff();
      if (rows[0] === notes || rows[0] === both) fs.writeFileSync(path.join(copies, "notes.md"), "notes");
      fs.writeFileSync(record, JSON.stringify(rows));
    };
    const left = () => (fs.existsSync(record) ? JSON.parse(fs.readFileSync(record, "utf8")) : []) as EntityQuarantineEntry[];
    layOut();
    const forClaude = told(true, CLAUDE);
    assert.ok(forClaude.every(([, name]) => name === "command ship"), what);
    assert.deepEqual([told(false, CLAUDE), left().filter((entry) => !claudes([entry]).length)], [forClaude, rows.filter((entry) => !claudes([entry]).length)], what);
    layOut();
    const list = listed();
    assert.deepEqual(list.filter(([group]) => group === "kept"), stays ? [["kept", `${stays.entityKind} ${stays.name}`, why]] : [], what);
    assert.deepEqual([told(false), agents()], [list, new Map([...off, ...back.map((entry): [string, string] =>
      entry === folder ? [elsewhere, whole.get(own.reviewer)!]
      : entry === notes ? [path.join(path.dirname(elsewhere), "notes.md"), Buffer.from("notes").toString("base64")]
      : [entry.originalPath, whole.get(own[entry.name])!])])], what);
    assert.deepEqual(left(), stays ? [stays] : [], what);
  }
});

// Intent: the list looked through the folder of moved files again after each of them, so 400 files took over a minute.
test("the list Restore shows first looks at as much for each switched-off file, however many lie in one folder", (t) => {
  const { root, homes, record, switchFiles, readers } = library(t);
  const reviewer = (JSON.parse(switchFiles()) as EntityQuarantineEntry[]).find((entry) => entry.name === "reviewer")!;
  const copies = path.dirname(reviewer.quarantinePath);
  let looks = 0;
  const { lstatSync, readdirSync } = fs;
  const looksFor = (count: number) => {
    for (let at = 0; at < count; at++) fs.copyFileSync(reviewer.quarantinePath, path.join(copies, `agent-${at}.md`));
    // In the order the folder lists them, in which a search for a file that stays passes every one that went back.
    const rows = fs.readdirSync(copies).reverse().map((name) => ({ ...reviewer, name, originalPath: path.join(path.dirname(reviewer.originalPath), name), quarantinePath: path.join(copies, name) }));
    fs.writeFileSync(record, JSON.stringify(rows));
    looks = 0;
    const { restored } = restoreAllQuarantinedEntities(homes.packdeck, [root], new RestoreRun(true), readers);
    const seen = looks;
    assert.equal(restored.length, rows.length);
    return seen;
  };
  t.mock.method(fs, "lstatSync", ((...given: Parameters<typeof lstatSync>) => { looks++; return lstatSync(...given); }) as typeof lstatSync);
  t.mock.method(fs, "readdirSync", ((...given: Parameters<typeof readdirSync>) => { const names = readdirSync(...given); looks += names.length; return names; }) as typeof readdirSync);
  const [ten, twenty, thirty] = [10, 20, 30].map(looksFor);
  assert.ok(ten > 0);
  assert.equal(thirty - twenty, twenty - ten);
});

// Rule (bounded check): a switch and its undo move only the file of their own entry. They never replace another copy, and
//   never drop another entry with the same id, which tells where a copy Packdeck could not match goes: VISION.md, "When a
//   file cannot be read or matched to Packdeck's record, Packdeck leaves it alone and says so."
// Bound: a subagent and a slash command, beside an entry with a path that is no text, before and after theirs, and beside
//   one whose digest does not match; the switch of one file, the Undo the window offers after a subagent's, and the switch
//   that several files and every hook file go through, each way and undone; and a linked subagent made again with another
//   target. A subagent is not switched off beside an entry with every field Restore needs, whether or not that entry's own
//   copy could go back, and a slash command beside neither: Packdeck shows that as a conflict until it is resolved.
test("bounded check: a switch and its undo move their own file beside another entry with the same id, and leave that entry", (t) => {
  const { root, homes, engine, own, record, switchFiles, whole } = library(t);
  const entries = JSON.parse(switchFiles()) as EntityQuarantineEntry[];
  const recorded = () => JSON.parse(fs.readFileSync(record, "utf8"));
  const toggle = (entry: EntityQuarantineEntry, on: boolean) => entry.entityKind === "command" ? engine.toggleCommand(entry.id, on) : engine.toggleAgent(entry.id, on);
  for (const entry of entries.filter((item) => !item.isSymlink)) {
    const file = own[entry.name], damaged = { ...entry, originalPath: 3 };
    const wrong = { ...entry, sha256: "0".repeat(64) }, rows = [...entries, wrong], left = rows.filter((other) => other !== entry);
    fs.writeFileSync(record, JSON.stringify(rows));
    checkedMove(homes.packdeck, { ...entry, targetPath: file }, { enabled: true }, [root])!()!();
    assert.deepEqual([fs.existsSync(file), recorded()], [false, rows], entry.name);
    toggle(entry, true);
    assert.throws(() => toggle(entry, false), entry.entityKind === "command" ? /Conflict: / : /another copy is already switched off/);
    assert.deepEqual([fs.readFileSync(file, "base64"), recorded()], [whole.get(file), left], entry.name);
    fs.mkdirSync(path.dirname(entry.quarantinePath), { recursive: true });
    fs.renameSync(file, entry.quarantinePath);
    for (const rows of [[damaged, ...entries], [...entries, damaged]]) {
      const isOn = (on: boolean, how: string) => {
        const what = `${entry.entityKind} ${entry.name}, the damaged entry ${rows[0] === damaged ? "before" : "after"} it, ${how}`;
        const held = (recorded() as Array<Record<string, unknown>>).filter((item) => item.id === entry.id);
        assert.deepEqual(held.filter((item) => item.originalPath === 3), [damaged], what);
        assert.deepEqual([fs.existsSync(file) ? fs.readFileSync(file, "base64") : null, fs.existsSync(entry.quarantinePath), held.length], on ? [whole.get(file), false, 1] : [null, true, 2], what);
      };
      fs.writeFileSync(record, JSON.stringify(rows));
      if (entry.entityKind === "command") {
        engine.toggleCommand(entry.id, true);
        isOn(true, "switched on");
        assert.throws(() => engine.toggleCommand(entry.id, false), /^PackdeckError: .*Conflict: /);
        isOn(true, "refused");
        fs.mkdirSync(path.dirname(entry.quarantinePath), { recursive: true });
        fs.renameSync(file, entry.quarantinePath);
        continue;
      }
      for (const on of [true, false]) { engine.toggleAgent(entry.id, on); isOn(on, `switched ${on ? "on" : "off"}`); }
      const { undoKeys } = engine.toggleAgentsMany([{ id: entry.id, enabled: true }]);
      isOn(true, "switched on with an Undo");
      const undo: AgentSwitch & { expect?: string } = { id: entry.id, enabled: false, expect: undoKeys[entry.id] };
      assert.ok(undo.expect);
      engine.toggleAgentsMany([undo]);
      isOn(false, "switched off by that Undo");
      const move = (on: boolean) => checkedMove(homes.packdeck, { ...entry, targetPath: file }, { enabled: on }, [root])!();
      for (const on of [true, false]) {
        move(on)!();
        isOn(!on, `switched ${on ? "on" : "off"} and undone`);
        move(on);
        isOn(on, `switched ${on ? "on" : "off"} again`);
      }
    }
  }
  const link = entries.find((entry) => entry.isSymlink);
  if (!link) return;
  fs.writeFileSync(record, JSON.stringify(entries));
  const other = path.join(root, "work", "other.md");
  fs.copyFileSync(path.join(root, "work", "planner.md"), other);
  fs.symlinkSync(other, own.planner);
  assert.throws(() => toggle(link, false), /another copy is already switched off/);
  assert.deepEqual([fs.readlinkSync(own.planner), recorded()], [other, entries]);
  fs.rmSync(own.planner);
  toggle(link, true);
  assert.equal(fs.readlinkSync(own.planner), whole.get(own.planner));
});

// Intent: such a link was taken for a file never saved, so Restore said it was done while the agents' settings still held
// Packdeck's entries, and saved an empty record over the link.
test("Restore stops and names profiles.json, state.json or switches.json when it is a link that leads nowhere, and leaves the link", (t) => {
  const { engine, at, switchSettings, agents, whole } = library(t);
  switchSettings();
  const before = agents();
  for (const name of ["profiles.json", "state.json", "switches.json"]) {
    const named = (error: unknown) => error instanceof Error && error.message.includes(nowhere(name));
    const putBack = leadNowhere(at(name));
    assert.throws(() => engine.restorePlan(), named, name);
    assert.throws(() => engine.restore(true), named, name);
    putBack();
    assert.deepEqual(agents(), before, name);
  }
  engine.restore(true);
  assert.deepEqual(agents(), whole);
});
