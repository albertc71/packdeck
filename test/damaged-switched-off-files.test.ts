// Intent: the report that Restore stopped on "Unexpected end of JSON input", naming no file, when the record of
// switched-off files was damaged. VISION.md: "When a file cannot be read or matched to Packdeck's record, Packdeck leaves
// it alone and says so."
// Rule (bounded check): whatever disabled/entities.json holds, Restore goes through and puts back the agents' settings and
//   each switched-off file the record still tells how to put back. When that is not every one, it names the record and
//   what is wrong with it, and leaves the rest of the record and the moved files as they were, so that Restore puts them
//   back once the record is right. The list Restore shows first says the same, as README.md promises: it names "what it
//   leaves as it is, with the reason", and a Restore held to that list goes through.
// Bound: a record of a subagent, a slash command and a linked subagent as Packdeck saves it, with each value of an entry
//   swapped for every other kind of JSON value and each field left out; the whole file swapped the same way; texts that
//   are no JSON; and a file that cannot be read.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { restoreAllQuarantinedEntities } from "../src/quarantine.ts";
import { RestoreRun, type RestoreChange } from "../src/restore-plan.ts";
import type { EntityQuarantineEntry } from "../src/types.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { except, hookedLibrary } from "./hooked-library.ts";

const RECORD = "disabled/entities.json", ADVICE = "fix it or put back a working copy in the Packdeck folder";
const LISTED = "switched-off hook, subagent and command files";
const keptIn = (changes: RestoreChange[]) => changes.filter((change) => change.group === "kept" && change.name === LISTED);
const oneWrong = (entry: string) => `${RECORD} has an entry Packdeck cannot use (${entry}); fix it in the Packdeck folder`;

function library(t: TestContext) {
  const { root, homes, engine, at, files } = hookedLibrary(t);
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
  const agents = () => new Map([...files()].filter(([file]) => !file.startsWith(homes.packdeck + path.sep)));
  const moved = () => new Map([...files()].filter(([file]) => file.startsWith(at("disabled") + path.sep) && file !== record));
  // What Restore leaves with a whole record, which a damaged one is held against.
  switchSettings();
  switchFiles();
  engine.restore(true);
  const whole = agents();
  assert.deepEqual([Object.values(own).every((file) => whole.has(file)), moved(), fs.existsSync(record)], [true, new Map(), false]);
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
    ...except("an object").map(([kind, value]): [string, string, string] => [`an entry is ${kind}`, JSON.stringify([...JSON.parse(saved), value]), notList]),
  ];
  for (const [what, text, wrong] of texts) {
    check(what, wrong, () => { fs.writeFileSync(record, text); return () => { assert.equal(fs.readFileSync(record, "utf8"), text, what); fs.writeFileSync(record, saved); }; });
  }
  const unread = (code: string) => `${RECORD} could not be read (${code}); ${ADVICE}`;
  check("a folder is in its place", unread("EISDIR"), () => { fs.rmSync(record); fs.mkdirSync(record); return () => { fs.rmdirSync(record); fs.writeFileSync(record, saved); }; });
  if (!readsEverything) check("it may not be read", unread(process.platform === "win32" ? "EPERM" : "EACCES"), () => denyRead(record));
  assert.equal(fs.readFileSync(record, "utf8"), saved);

  assert.deepEqual(keptIn(engine.restorePlan().changes), []);
  assert.deepEqual(said(engine.restore(true)), []);
  assert.deepEqual([agents(), moved(), fs.existsSync(record)], [whole, new Map(), false]);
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
  assert.deepEqual([restore(), agents()], [[[], undefined], backBut()]);
  for (const [place, entry] of entries.entries()) {
    for (const [field, value] of Object.entries(entry)) {
      const { [field as keyof EntityQuarantineEntry]: _, ...without } = entry;
      const changes: Array<[string, object]> = [["left out", without], ...except(kindOf(value)).map(([kind, other]): [string, object] => [kind, { ...entry, [field]: other }])];
      for (const [change, damaged] of changes) {
        const what = `${entry.name}: ${field} is ${change}`;
        switchedOff();
        fs.writeFileSync(record, JSON.stringify(entries.with(place, damaged as EntityQuarantineEntry)));
        const usable = shown.includes(field) || (field === "harnesses" && change === "left out");
        const back = entries.filter((other) => usable ? true : other !== entry).map((other) => `${other.entityKind} ${other.name}`);
        const stays = usable ? [] : [["kept", LISTED, oneWrong(field === "name" ? `number ${place + 1}` : entry.name)]];
        assert.deepEqual([listed(), agents()], [[...back.reverse().map((name) => ["folder", name, undefined]), ...stays], off], what);
        assert.deepEqual(restore(), [[], usable ? undefined : oneWrong(field === "name" ? `number ${place + 1}` : entry.name)], what);
        assert.deepEqual(agents(), usable ? backBut() : backBut(entry.name), what);
        if (usable) continue;
        assert.deepEqual(JSON.parse(fs.readFileSync(record, "utf8")), [damaged], what);
        fs.writeFileSync(record, JSON.stringify([entry]));
        assert.deepEqual([restore(), agents(), moved(), fs.existsSync(record)], [[[], undefined], backBut(), new Map(), false], what);
      }
    }
  }
});
