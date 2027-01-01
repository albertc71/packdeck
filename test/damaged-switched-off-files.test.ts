// Intent: the report that Restore stopped on "Unexpected end of JSON input", naming no file, when the record of
// switched-off files was damaged. VISION.md: "When a file cannot be read or matched to Packdeck's record, Packdeck leaves
// it alone and says so."
// Rule (bounded check): whatever disabled/entities.json holds, Restore goes through and puts back the agents' settings and
//   each switched-off file the record still tells how to put back. When that is not every one, it names the record and
//   what is wrong with it, and leaves the rest of the record and the moved files as they were, so that Restore puts them
//   back once the record is right. The list Restore shows first says the same, as README.md promises: it names "what it
//   leaves as it is, with the reason", and a Restore held to that list goes through.
// Bound: a record of a subagent, a slash command and a linked subagent as Packdeck saves it, with each value of an entry
//   swapped for every other kind of JSON value and each field left out, in the entry's place and beside the whole one; an
//   entry that is no object, at every place; the whole file swapped the same way; texts that are no JSON; a file that
//   cannot be read; and a link that leads nowhere in place of the file or its folder.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { checkedMove, restoreAllQuarantinedEntities } from "../src/quarantine.ts";
import { RestoreRun, type RestoreChange } from "../src/restore-plan.ts";
import type { EntityQuarantineEntry } from "../src/types.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { except, hookedLibrary } from "./hooked-library.ts";

const RECORD = "disabled/entities.json", ADVICE = "fix it or put back a working copy in the Packdeck folder";
const LISTED = "switched-off hook, subagent and command files";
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
  const moved = () => new Map([...files()].filter(([file]) => file.startsWith(at("disabled") + path.sep) && file !== record));
  // The agents' files as they were before Packdeck first ran, which every Restore is held against, and the three written here.
  const settings = agentsOwn(untouched), now = files();
  const whole = new Map([...settings, ...[path.join(root, "work", "planner.md"), ...Object.values(own)].filter((file) => now.has(file)).map((file): [string, string] => [file, now.get(file)!])]);
  for (const file of Object.values(own)) assert.ok(whole.has(file) && !settings.has(file));
  switchSettings();
  switchFiles();
  engine.restore(true);
  assert.deepEqual([agents(), moved(), fs.existsSync(record)], [whole, new Map(), false]);
  return { root, homes, engine, at, own, record, switchFiles, switchSettings, agents, whole, moved };
}

test("bounded check: Restore puts the agents' settings back beside a record of switched-off files it cannot read, names that record and why, and puts the files back once it is right", (t) => {
  const { engine, at, own, record, switchFiles, switchSettings, agents, whole, moved } = library(t);
  const settings = new Map([...whole].filter(([file]) => !Object.values(own).includes(file)));
  const saved = switchFiles(), files = moved();
  const said = (lines: string[]) => lines.filter((line) => line.includes("switched-off"));
  const notJson = `${RECORD} is not valid JSON; ${ADVICE}`, notList = `${RECORD} is not a list of switched-off files; ${ADVICE}`;
  const check = (what: string, wrong: string, damage: () => () => void) => {
    switchSettings();
    assert.notDeepEqual(agents(), settings, what);
    const repair = damage();
    const list = engine.restorePlan();
    assert.deepEqual(keptIn(list.changes), [{ group: "kept", name: LISTED, reason: wrong }], what);
    const lines = engine.restore(true, { expect: list.sha256 });
    repair();
    assert.deepEqual(said(lines), [`Packdeck could not put back switched-off hook, subagent or command files: ${wrong}. Then run Restore again; until then what it moved and could not put back stays in ${at("disabled")}.`], what);
    assert.deepEqual([agents(), moved()], [settings, files], what);
    assert.ok(engine.status().profiles.every((profile) => !profile.on), what);
  };
  const texts: Array<[what: string, text: string, wrong: string]> = [
    ...["", "[", saved.slice(0, -3), `<<<<<<< HEAD\n${saved}=======\n[]\n>>>>>>> laptop\n`].map((text): [string, string, string] => [`not JSON: ${text.slice(0, 20)}`, text, notJson]),
    ...except("a list").map(([kind, value]): [string, string, string] => [`the file is ${kind}`, JSON.stringify(value), notList]),
  ];
  for (const [what, text, wrong] of texts) {
    check(what, wrong, () => { fs.writeFileSync(record, text); return () => { assert.equal(fs.readFileSync(record, "utf8"), text, what); fs.writeFileSync(record, saved); }; });
  }
  const unread = (code: string) => `${RECORD} could not be read (${code}); ${ADVICE}`;
  check("a folder is in its place", unread("EISDIR"), () => { fs.rmSync(record); fs.mkdirSync(record); return () => { fs.rmdirSync(record); fs.writeFileSync(record, saved); }; });
  if (!readsEverything) check("it may not be read", unread(process.platform === "win32" ? "EPERM" : "EACCES"), () => denyRead(record));
  check("it is a link that leads nowhere", `${nowhere(RECORD)}; ${ADVICE}`, () => leadNowhere(record));
  check("its folder is a link that leads nowhere", `${nowhere(RECORD)}; ${ADVICE}`, () => leadNowhere(at("disabled")));
  assert.equal(fs.readFileSync(record, "utf8"), saved);

  // The second time there is no record, which is nothing to name.
  for (let time = 0; time < 2; time++) {
    assert.deepEqual(keptIn(engine.restorePlan().changes), []);
    assert.deepEqual(said(engine.restore(true)), []);
    assert.deepEqual([agents(), moved(), fs.existsSync(record)], [whole, new Map(), false]);
  }
});

test("bounded check: beside an entry Restore cannot use every other switched-off file goes back, and the record is named and keeps that entry", (t) => {
  const { root, homes, own, record, switchFiles, agents, whole, moved } = library(t);
  const saved = switchFiles(), entries = JSON.parse(saved) as EntityQuarantineEntry[], off = agents(), files = moved();
  const backBut = (...names: string[]) => new Map([...off, ...Object.entries(own).filter(([name]) => !names.includes(name)).map(([, file]): [string, string] => [file, whole.get(file)!])]);
  // As the switches above left it, without their scans of the whole library.
  const switchedOff = () => {
    for (const file of Object.values(own)) fs.rmSync(file);
    for (const [file, bytes] of files) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes, "base64"); }
    fs.writeFileSync(record, saved);
    assert.deepEqual([agents(), moved()], [off, files]);
  };
  const restore = () => { const { failed, unread } = restoreAllQuarantinedEntities(homes.packdeck, [root]); return [failed, unread]; };
  const listed = () => {
    const run = new RestoreRun(true);
    restoreAllQuarantinedEntities(homes.packdeck, [root], run);
    return run.changes.map(({ group, name, reason }) => [group, name, reason]);
  };
  // The rest of an entry is what the lists show.
  const shown = ["harness", "rootId", "packId", "relativePath", "metadata"];
  const kindOf = (value: unknown) => Array.isArray(value) ? "a list" : { object: "an object", boolean: "true", string: "text" }[typeof value as string]!;
  const names = (off: EntityQuarantineEntry[]) => off.map((entry) => `${entry.entityKind} ${entry.name}`).reverse();
  const nameOf = (damaged: unknown, at: number) => {
    const { name } = Object(damaged) as { name?: unknown };
    return oneWrong(typeof name === "string" ? name : `number ${at + 1}`);
  };
  // rows is the record, which holds damaged beside the entries whose files go back.
  const check = (what: string, rows: unknown[], damaged: unknown, back: EntityQuarantineEntry[]) => {
    switchedOff();
    fs.writeFileSync(record, JSON.stringify(rows));
    assert.deepEqual([listed(), agents()], [[...names(back).map((name) => ["folder", name, undefined]), ["kept", LISTED, nameOf(damaged, rows.indexOf(damaged))]], off], what);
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
          assert.deepEqual([listed(), agents()], [names(entries).map((name) => ["folder", name, undefined]), off], what);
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
  // An entry Restore can use but whose file did not go back stays too, whatever id it has.
  const reviewer = entries.find((entry) => entry.name === "reviewer")!;
  const lost = { ...reviewer, originalPath: `${reviewer.originalPath}.old`, quarantinePath: `${reviewer.quarantinePath}.old` };
  for (const at of [0, entries.length]) {
    switchedOff();
    fs.writeFileSync(record, JSON.stringify(entries.toSpliced(at, 0, lost)));
    assert.deepEqual(restore(), [[{ entry: lost, error: "Cannot restore reviewer: quarantined copy is missing" }], undefined]);
    assert.deepEqual([agents(), JSON.parse(fs.readFileSync(record, "utf8"))], [backBut(), [lost]]);
  }
});

// Rule (bounded check): beside a damaged entry with the same id, a switch and its undo move their own file, and the damaged
//   entry stays in the record for the person to fix.
// Bound: a subagent and a slash command, the damaged entry before and after theirs; the switch of one file, and the one
//   that several files and every hook file go through, each way and undone. A slash command that is back beside an entry
//   with its id is a conflict Packdeck shows and does not switch until it is resolved.
test("bounded check: a switch and its undo move their own file beside a damaged entry with the same id, and leave that entry", (t) => {
  const { root, homes, engine, own, record, switchFiles, whole } = library(t);
  const entries = JSON.parse(switchFiles()) as EntityQuarantineEntry[];
  for (const entry of entries.filter((item) => !item.isSymlink)) {
    const file = own[entry.name], damaged = { ...entry, originalPath: 3 };
    for (const rows of [[damaged, ...entries], [...entries, damaged]]) {
      const isOn = (on: boolean, how: string) => {
        const what = `${entry.entityKind} ${entry.name}, the damaged entry ${rows[0] === damaged ? "before" : "after"} it, ${how}`;
        const held = (JSON.parse(fs.readFileSync(record, "utf8")) as Array<Record<string, unknown>>).filter((item) => item.id === entry.id);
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
      const move = (on: boolean) => checkedMove(homes.packdeck, { ...entry, targetPath: file }, { enabled: on }, [root])!();
      for (const on of [true, false]) {
        move(on)!();
        isOn(!on, `switched ${on ? "on" : "off"} and undone`);
        move(on);
        isOn(on, `switched ${on ? "on" : "off"} again`);
      }
    }
  }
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
