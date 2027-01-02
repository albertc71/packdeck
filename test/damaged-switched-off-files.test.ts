// Intent: the report that Restore stopped on "Unexpected end of JSON input", naming no file, when the record of
// switched-off files was damaged. VISION.md: "When a file cannot be read or matched to Packdeck's record, Packdeck leaves
// it alone and says so."
// Rule (bounded check): whatever disabled/entities.json holds, Restore goes through and puts back the agents' settings and
//   each switched-off file the record still tells how to put back. When that is not every one, it names the record and
//   what is wrong with it, and leaves the rest of the record and the moved files as they were, so that Restore puts them
//   back once the record is right. The list Restore shows first says the same, as docs/restore.md promises: it names "what it
//   leaves as it is, with the reason", and a Restore held to that list goes through. Restore for one agent, and for the
//   switched-off items alone, does so for what it covers, and leaves the entries of files that others use too.
// Bound: a record of a subagent, a slash command and a linked subagent as Packdeck saves it. Every record below is listed and
//   restored three times from the same start: for all agents, for Claude Code alone, whose slash command no other agent uses,
//   and for the switched-off items alone.
//   With a hook, a tool server and a profile to put back too: a record swapped for every other kind of JSON value; null for a
//   text Restore needs, in every entry; texts that are no JSON; a file that cannot be read; a link that leads nowhere in
//   place of the file or its folder; and a file in place of its folder.
//   With the switched-off files alone: each value of an entry swapped for every other kind of JSON value, each path emptied
//   and each field left out, in the entry's place and beside the whole one; an entry that is no object, at every place; and
//   entries Restore can use whose places or moved copies meet, those of the subagent and of the slash command in both orders.
//   A record put right is restored after the Restore for all agents only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { agentReaders, agentReadersAt, type AgentSwitch } from "../src/agents.ts";
import { leavingOut } from "../src/closed-folders.ts";
import { commandReaders } from "../src/commands.ts";
import { copiesOutOfSight } from "../src/dedupe.ts";
import { checkedMove, restoreAllQuarantinedEntities } from "../src/quarantine.ts";
import { RestoreRun, type RestoreChange, type RestoreScope } from "../src/restore-plan.ts";
import type { EntityQuarantineEntry, InstalledCopy } from "../src/types.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { except, hookedLibrary } from "./hooked-library.ts";

const RECORD = "disabled/entities.json", ADVICE = "fix it or put back a working copy in the Packdeck folder";
const LISTED = "switched-off hook, subagent and command files";
const CLAUDE: RestoreScope = { kind: "agent", agent: "claude" }, ITEMS: RestoreScope = { kind: "switched-off" };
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
  return { root, homes, engine, at, own, record, claudeSettings, files, switchFiles, switchSettings, agents, readers, whole, moved };
}

test("bounded check: Restore puts the agents' settings back beside a record of switched-off files it cannot read, names that record and why, and puts the files back once it is right", (t) => {
  const { homes, engine, at, own, record, claudeSettings, files, switchFiles, switchSettings, agents, whole, moved } = library(t);
  const saved = switchFiles();
  switchSettings();
  const switched = agents(), copies = moved();
  const profilesOn = () => engine.status().profiles.filter((profile) => profile.on).map(({ name }) => name);
  // Every scope starts from the same files. Restore for all agents takes out plugin folders, which Packdeck tells from copies
  // of them, so after it everything is switched again. The narrower scopes change files only.
  let start = files();
  const switchedOff = (afterAll: boolean) => {
    if (afterAll) {
      engine.restore(true);
      switchFiles();
      switchSettings();
      start = files();
    }
    for (const file of files().keys()) if (!start.has(file)) fs.rmSync(file);
    const now = files();
    for (const [file, bytes] of start) if (now.get(file) !== bytes) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes, "base64"); }
    assert.deepEqual([agents(), moved(), fs.readFileSync(record, "utf8"), profilesOn()], [switched, copies, saved, ["Daily"]]);
  };
  const settings = new Map([...whole].filter(([file]) => !Object.values(own).includes(file)));
  const codexConfig = path.join(homes.codex, "config.toml"), serverOff = '[mcp_servers.docs]\nenabled = false\ncommand = "docs-server"\n';
  const inClaude = JSON.parse(switched.get(claudeSettings)!) as object, inCodex = Buffer.from(switched.get(codexConfig)!, "base64").toString();
  assert.deepEqual([Object.keys(inClaude), inCodex.startsWith(serverOff)], [["enabledPlugins", "extraKnownMarketplaces"], true]);
  // The agents' settings each Restore is to leave and the profiles still on, told from those files and not by a Restore. For
  // Claude Code alone it takes out the profile there and leaves the hook off, which Grok Build reads too; for the switched-off
  // items it puts back the hook and Codex's tool server and leaves the profile.
  const { hooks } = JSON.parse(settings.get(claudeSettings)!) as { hooks: object };
  const scopes: Array<[scope: RestoreScope | undefined, back: Map<string, string>, on: string[], files: string[]]> = [
    [CLAUDE, new Map([...switched, [claudeSettings, "{}"]]), ["Daily"], [own.ship]],
    [ITEMS, new Map([...switched, [claudeSettings, JSON.stringify({ ...inClaude, hooks })], [codexConfig, Buffer.from(inCodex.replace("enabled = false\n", "")).toString("base64")]]), ["Daily"], Object.values(own)],
    [undefined, settings, [], Object.values(own)],
  ];
  const said = (lines: string[]) => lines.filter((line) => line.includes("switched-off"));
  const notJson = `${RECORD} is not valid JSON; ${ADVICE}`, notList = `${RECORD} is not a list of switched-off files; ${ADVICE}`;
  const check = (damaged: string, wrong: string, damage: () => () => void) => {
    for (const [scope, back, on] of scopes) {
      const what = `${damaged}, ${scope?.kind ?? "all"}`;
      switchedOff(scope === CLAUDE);
      const repair = damage();
      const list = engine.restorePlan(scope);
      assert.deepEqual(keptIn(list.changes), [{ group: "kept", name: LISTED, reason: wrong }], what);
      const lines = engine.restore(true, { expect: list.sha256, scope });
      repair();
      assert.deepEqual(lines.filter((line) => line.includes("could not be checked")), [], what);
      assert.deepEqual(said(lines), [`Packdeck could not put back switched-off hook, subagent or command files: ${wrong}. Then run Restore again; until then what it moved and could not put back stays in ${at("disabled")}.`], what);
      assert.deepEqual([agents(), moved(), profilesOn()], [back, copies, on], what);
    }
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

  // Right again after the last Restore above. The second time there is no record, which is nothing to name.
  for (let time = 0; time < 2; time++) {
    assert.deepEqual(keptIn(engine.restorePlan().changes), []);
    assert.deepEqual(said(engine.restore(true)), []);
    assert.deepEqual([agents(), moved(), fs.existsSync(record)], [whole, new Map(), false]);
  }
  for (const [scope, back, , covered] of scopes) {
    switchedOff(scope === CLAUDE);
    assert.deepEqual([keptIn(engine.restorePlan(scope).changes), said(engine.restore(true, { scope }))], [[], []]);
    assert.deepEqual(agents(), new Map([...back, ...covered.map((file): [string, string] => [file, whole.get(file)!])]));
  }
});

test("bounded check: beside an entry Restore cannot use every other switched-off file goes back, and the record is named and keeps that entry", (t) => {
  const { root, homes, at, own, record, switchFiles, agents, readers, whole, moved } = library(t);
  const entries = JSON.parse(switchFiles()) as EntityQuarantineEntry[], off = agents(), files = moved();
  const [reviewer, ship] = ["reviewer", "ship"].map((name) => entries.find((entry) => entry.name === name)!);
  const inOld = (entry: EntityQuarantineEntry) => path.join(path.dirname(entry.originalPath), "old", path.basename(entry.originalPath));
  const copies = path.dirname(reviewer.quarantinePath), sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
  // As the switches above left it, without their scans of the whole library.
  const switchedOff = (rows: unknown[]) => {
    for (const file of [...Object.values(own), ...[reviewer, ship].map((entry) => path.dirname(inOld(entry))), at("disabled")]) fs.rmSync(file, { recursive: true, force: true });
    for (const [file, bytes] of files) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes, "base64"); }
    assert.deepEqual([agents(), moved()], [off, files]);
    if (rows.some((row) => row === notes || row === both)) fs.writeFileSync(path.join(copies, "notes.md"), "notes");
    fs.writeFileSync(record, JSON.stringify(rows));
  };
  const told = (dry: boolean, scope?: RestoreScope) => {
    const run = new RestoreRun(dry, scope);
    restoreAllQuarantinedEntities(homes.packdeck, [root], run, readers);
    return run.changes.map(({ group, name, reason }) => [group, name, reason]);
  };
  const left = () => (fs.existsSync(record) ? JSON.parse(fs.readFileSync(record, "utf8")) : []) as unknown[];
  // Only Claude Code uses a slash command in its own folder. Grok Build reads its subagents too.
  const claudesOwn = (entry: EntityQuarantineEntry) => entry.entityKind === "command" && [ship.originalPath, inOld(ship)].includes(entry.originalPath);
  const scopes: Array<[scope: RestoreScope | undefined, covers: (entry: EntityQuarantineEntry) => boolean]> = [[CLAUDE, claudesOwn], [ITEMS, () => true], [undefined, () => true]];
  // The file an entry puts back, and what is in it.
  const landed = (entry: EntityQuarantineEntry): [string, string] =>
    entry === folder ? [inOld(reviewer), whole.get(own.reviewer)!]
    : entry === notes ? [path.join(notes.originalPath, "notes.md"), Buffer.from("notes").toString("base64")]
    : [entry.originalPath, whole.get(own[entry.name])!];
  const named = (damaged: unknown, rows: unknown[]) => {
    const { name } = Object(damaged) as { name?: unknown };
    return ["kept", LISTED, oneWrong(typeof name === "string" ? name : `number ${rows.indexOf(damaged) + 1}`)];
  };
  // In each scope, the list and then the Restore. rows is the record, which can hold an entry Restore cannot use and one it
  // can whose file stays away, and why. Every other file the scope covers goes back, the last one first.
  const check = (what: string, rows: unknown[], { damaged, stays, why }: { damaged?: unknown; stays?: EntityQuarantineEntry; why?: string } = {}) => {
    for (const [scope, covers] of scopes) {
      const covered = ([...new Set(rows.toReversed())].filter((row) => row !== damaged) as EntityQuarantineEntry[]).filter(covers);
      const back = covered.filter((entry) => entry !== stays), keeps = rows.filter((row) => !back.includes(row as EntityQuarantineEntry));
      const says = (rows: unknown[]) => [...covered.map((entry) => entry === stays ? ["kept", `${entry.entityKind} ${entry.name}`, why] : ["folder", `${entry.entityKind} ${entry.name}`, undefined]), ...(damaged === undefined ? [] : [named(damaged, rows)])];
      const title = `${what}, ${scope?.kind ?? "all"}`;
      switchedOff(rows);
      const copied = [...moved()];
      assert.deepEqual([told(true, scope), agents(), left()], [says(rows), off, rows], title);
      // By then the files that went back are off the record, which gives a later entry another number.
      assert.deepEqual([told(false, scope), agents(), left()], [says(keeps), new Map([...off, ...back.map(landed)]), keeps], title);
      assert.deepEqual(moved(), new Map(copied.filter(([file]) => !back.some((entry) => `${file}${path.sep}`.startsWith(entry.quarantinePath + path.sep)))), title);
    }
  };
  // A subagent kept as a folder, whose moved copy holds the reviewer's; and the same with a file of its own beside the
  // reviewer's, and the digest of one or both.
  const folder = { ...reviewer, name: "old", originalPath: path.dirname(inOld(reviewer)), isDirectory: true, quarantinePath: copies, sha256: "" };
  const notes = { ...folder, sha256: sha256(`${sha256("notes")}  notes.md`) }, both = { ...folder, sha256: sha256(`${sha256("notes")}  notes.md\n${reviewer.sha256}  reviewer.md`) };

  check("a whole record", entries);
  // The rest of an entry is what the lists show.
  const shown = ["harness", "rootId", "packId", "relativePath", "metadata"], places = ["originalPath", "quarantinePath", "symlinkTarget"];
  const kindOf = (value: unknown) => Array.isArray(value) ? "a list" : { object: "an object", boolean: "true", string: "text" }[typeof value as string]!;
  for (const [place, entry] of entries.entries()) {
    for (const [field, value] of Object.entries(entry)) {
      const { [field as keyof EntityQuarantineEntry]: _, ...without } = entry;
      const values = [...except(kindOf(value)), ...(places.includes(field) ? [["empty text", ""]] : [])] as Array<[string, unknown]>;
      for (const [change, damaged] of [["left out", without], ...values.map(([kind, other]) => [kind, { ...entry, [field]: other }])] as Array<[string, EntityQuarantineEntry]>) {
        const what = `${entry.name}: ${field} is ${change}`;
        if (shown.includes(field) || (field === "harnesses" && change === "left out")) {
          check(what, entries.with(place, damaged));
          continue;
        }
        for (const at of [place, place + 1]) check(`${what}, beside the whole entry`, entries.toSpliced(at, 0, damaged), { damaged });
        check(what, entries.with(place, damaged), { damaged });
        fs.writeFileSync(record, JSON.stringify([entry]));
        assert.deepEqual([told(false), agents(), moved(), left()], [[["folder", `${entry.entityKind} ${entry.name}`, undefined]], new Map([...off, ...entries.map(landed)]), new Map(), []], what);
      }
    }
  }
  for (const [kind, damaged] of except("an object")) {
    for (let at = 0; at <= entries.length; at++) check(`an entry is ${kind}`, (entries as unknown[]).toSpliced(at, 0, damaged), { damaged });
  }
  // An entry Restore can use but whose file did not go back stays too, whatever it shares with one that did.
  const missing = "quarantined copy is missing", taken = "something else is already there", mismatch = "quarantined copy no longer matches the recorded SHA-256 digest";
  for (const entry of [reviewer, ship]) {
    const lost = { ...entry, originalPath: inOld(entry), quarantinePath: `${entry.quarantinePath}.old` }, wrong = { ...entry, sha256: "0".repeat(64) }, sameCopy = { ...entry, originalPath: inOld(entry) };
    check(`${entry.name}: no copy, before it`, [lost, ...entries], { stays: lost, why: missing });
    check(`${entry.name}: no copy, after it`, [...entries, lost], { stays: lost, why: missing });
    check(`${entry.name}: another digest, before it`, [wrong, ...entries], { stays: wrong, why: taken });
    check(`${entry.name}: another digest, after it`, [...entries, wrong], { stays: wrong, why: mismatch });
    check(`${entry.name}: the same copy, before it`, [sameCopy, ...entries], { stays: sameCopy, why: missing });
    check(`${entry.name}: the same copy, after it`, [...entries, sameCopy], { stays: entry, why: missing });
    check(`${entry.name}: twice`, [entry, ...entries]);
    check(`${entry.name}: twice, with the same copy between`, [entry, sameCopy, entry], { stays: sameCopy, why: missing });
  }
  const sameCopy = { ...reviewer, originalPath: inOld(reviewer) }, itsFolder = { ...ship, originalPath: folder.originalPath }, inFolder = { ...ship, originalPath: inOld(reviewer) };
  const inNoFolder = `Cannot safely switch reviewer: parent path ${folder.originalPath} is a link or not a plain directory`;
  check("a file where another needs a folder", [itsFolder, sameCopy], { stays: itsFolder, why: taken });
  check("a file where the next needs a folder", [sameCopy, itsFolder], { stays: sameCopy, why: inNoFolder });
  for (const link of entries.filter((entry) => entry.isSymlink)) check("a link where the next needs a folder", [sameCopy, { ...link, originalPath: folder.originalPath }], { stays: sameCopy, why: inNoFolder });
  check("a file in a folder that went back", [inFolder, folder], { stays: inFolder, why: taken });
  check("a folder whose copy held only what went back", [folder, reviewer], { stays: folder, why: missing });
  check("a folder whose copy matches once the other went back", [notes, reviewer]);
  check("a folder whose copy no longer matches once the other went back", [both, reviewer], { stays: both, why: mismatch });
});

// Intent: an entry without a place was taken for one in the folder Packdeck runs in, so Restore forgot the copies below it
// that an agent still loads from a closed folder.
test("an entry of switched-off files without a place leaves the copies on record in closed folders", (t) => {
  const { homes, record, switchFiles } = library(t);
  const copyAt = (folder: string): InstalledCopy => ({ kind: "agent", name: "reviewer", root: folder, path: path.join(folder, "reviewer.md"), realPath: path.join(folder, "reviewer.md"), sha256: "0".repeat(64), loadedBy: ["claude"] });
  const closed = path.join(process.cwd(), "closed", "agents"), copies = [copyAt(closed), copyAt(path.join(homes.claude, "agents"))];
  const counted = () => leavingOut([closed, path.join(homes.claude, "agents")].map((folder) => ({ path: folder, error: new Error("closed") })), () => copiesOutOfSight(homes.packdeck, homes, copies));
  const entries = JSON.parse(switchFiles()) as EntityQuarantineEntry[];
  // The reviewer that Packdeck moved away counts no more.
  assert.deepEqual(counted(), [copies[0]]);
  for (const originalPath of ["", null, 3]) {
    fs.writeFileSync(record, JSON.stringify([...entries, { ...entries[0], originalPath }]));
    assert.deepEqual(counted(), [copies[0]], JSON.stringify(originalPath));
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
  // The code sets the command's exit status, which docs/commands.md gives as 5 for a conflict.
  const refused = { message: /another copy is already switched off/, cliCode: "CONFLICT" };
  for (const entry of entries.filter((item) => !item.isSymlink)) {
    const file = own[entry.name], damaged = { ...entry, originalPath: 3 };
    const wrong = { ...entry, sha256: "0".repeat(64) }, rows = [...entries, wrong], left = rows.filter((other) => other !== entry);
    fs.writeFileSync(record, JSON.stringify(rows));
    checkedMove(homes.packdeck, { ...entry, targetPath: file }, { enabled: true }, [root])!()!();
    assert.deepEqual([fs.existsSync(file), recorded()], [false, rows], entry.name);
    toggle(entry, true);
    assert.throws(() => toggle(entry, false), entry.entityKind === "command" ? /Conflict: / : refused);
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
  assert.throws(() => toggle(link, false), refused);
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
