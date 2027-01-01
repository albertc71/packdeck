// Intent: a report that packdeck skill off tidy --agent codex exited 0 and switched tidy off for every agent, because the
// command passed over a flag it did not know. Such a flag must stop packdeck skill on or off, be named and change
// nothing, and the flags README.md lists must still switch what they name.
// Intent: a second report that packdeck skill off tidy codex, where no skill is called codex, did the same, and that
// tidy notes --harness codx switched nothing and exited 0. A name or an agent that matches nothing must be named, and the
// command must not report success.
// Intent: a third report that packdeck skill off tidy sys, where sys is one of Codex's own skills, exited 0 and left sys on
// without a word. The same happened to a skill that is locked for the agent named, and to the library copy of a skill that
// is also installed. The command must say so and must not report full success.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { homesFromEnv } from "../src/paths.ts";
import { passesThrough } from "./agent-folders.ts";
import { commandHome } from "./command-home.ts";
import { denyRead, readsEverything } from "./deny-read.ts";

// A home where Codex and Grok Build both read ~/.agents/skills, and Codex alone reads the copy of review in
// ~/.codex/skills.
function setup(t: TestContext) {
  const { home, skill, packdeck, files } = commandHome(t, "packdeck-skill-flags-");
  for (const folder of [".agents/skills/tidy", ".agents/skills/review", ".agents/skills/drafts/tidy", ".codex/skills/review"]) skill(folder);
  const read = (file: string) => fs.existsSync(path.join(home, file)) ? fs.readFileSync(path.join(home, file), "utf8") : "";
  // What each agent's own settings switch off: Codex by folder, Claude Code and Grok Build by name.
  const off = () => ({
    claude: Object.entries(JSON.parse(read(".claude/settings.json") || "{}").skillOverrides ?? {}).filter(([, value]) => value === "off").map(([name]) => name).sort(),
    codex: [...read(".codex/config.toml").matchAll(/^path = '(.*)'\nenabled = false$/gm)]
      .map((match) => path.relative(home, path.dirname(match[1])).replaceAll("\\", "/")).sort(),
    grok: [...(/^disabled = \[(.*)\]$/m.exec(read(".grok/config.toml"))?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1]).sort(),
  });
  return { home, packdeck, files, off, skill };
}

// Each word packdeck skill does not know, with how the refusal names it. The refusal also lists the flags the command
// takes, so finding --harness somewhere in it would not show that -harness or --harness=codex was named.
const UNKNOWN: Record<string, RegExp> = {
  "--agent": / does not take --agent;/,
  "--unknown": / does not take --unknown;/,
  "-harness": / does not take -harness;/,
  "--harness=codex": /^--harness takes its value as the next argument/,
};
const KNOWN = ["tidy", "codex", "--pack", "--harness", "--path", "--anyway"];

// Bounded check of one rule: whatever words follow packdeck skill on or off, a flag it does not know stops it, is the
// one named, and nothing on disk changes. Every line of up to four words is run, whether the flag stands before the
// name, after it or where another flag's value belongs.
test("packdeck skill on or off refuses a flag it does not know wherever it stands, names it and changes nothing", async (t) => {
  const { packdeck, files } = setup(t);
  assert.equal((await packdeck("scan")).status, 0);
  const before = files();
  const words = [...KNOWN, ...Object.keys(UNKNOWN)];
  let lines: string[][] = [[]];
  let refused = 0;
  for (let length = 1; length <= 4; length += 1) {
    lines = lines.flatMap((line) => words.map((word) => [...line, word]));
    for (const line of lines) {
      const unknown = line.find((word) => word in UNKNOWN);
      if (!unknown) continue;
      for (const which of ["on", "off"]) {
        const result = await packdeck("skill", which, ...line);
        const said = `packdeck skill ${which} ${line.join(" ")}`;
        assert.equal(result.status, 64, said);
        assert.match(result.stderr, UNKNOWN[unknown], said);
        assert.equal(result.stdout, "", said);
        refused += 1;
      }
    }
  }
  // Ten words in every order less the six known ones in every order, for one to four words, on and off.
  assert.equal(refused, 2 * ((10 + 100 + 1000 + 10000) - (6 + 36 + 216 + 1296)));
  assert.deepEqual(files(), before);
});

test("packdeck skill refuses a flag it does not know, or one without its value, before it makes a folder of its own", async (t) => {
  const { home, packdeck } = setup(t);
  assert.match((await packdeck("skill", "off", "tidy", "--agent", "codex")).stderr, UNKNOWN["--agent"]);
  for (const words of [["--harness"], ["--harness", ""], ["--harness", "--pack", "installed:agents"], ["--harness", "--anyway"]]) {
    const result = await packdeck("skill", "off", "tidy", ...words);
    assert.equal(result.status, 64, words.join(" "));
    assert.equal(result.stderr, "--harness needs a value", words.join(" "));
  }
  assert.equal(fs.existsSync(path.join(home, ".packdeck")), false);
});

test("packdeck skill switches the skills, agents, pack and folder its own flags name", async (t) => {
  const { packdeck, off } = setup(t);
  assert.equal((await packdeck("scan")).status, 0);
  const everything = ["skill", "on", "tidy", "review", "--harness", "all"];
  const [drafts, review, tidy, codexReview] = [".agents/skills/drafts/tidy", ".agents/skills/review", ".agents/skills/tidy", ".codex/skills/review"];
  const forms: Array<[string, { codex: string[]; grok: string[] }]> = [
    ["skill off review --harness codex", { codex: [review, codexReview], grok: [] }],
    ["skill off --harness grok review", { codex: [], grok: ["review"] }],
    ["skill off review --pack installed:agents --json", { codex: [review], grok: ["review"] }],
    ["skill off review --pack installed:codex", { codex: [codexReview], grok: [] }],
    ["skill off tidy --path drafts/tidy --harness codex", { codex: [drafts], grok: [] }],
    ["skill off tidy review --harness codex", { codex: [drafts, review, tidy, codexReview], grok: [] }],
    ["skill off tidy review --harness all", { codex: [drafts, review, tidy, codexReview], grok: ["review", "tidy"] }],
  ];
  for (const [line, expected] of forms) {
    const result = await packdeck(...line.split(" "));
    assert.equal(result.status, 0, `${line}: ${result.stderr}`);
    assert.deepEqual(off(), { claude: [], ...expected }, line);
    assert.equal((await packdeck(...everything)).status, 0);
    assert.deepEqual(off(), { claude: [], codex: [], grok: [] }, `on again after ${line}`);
  }
});

// Every copy of a skill in the home the next check runs in, and the agents there that read its folder.
const COPIES = [
  { name: "tidy", pack: "installed:agents", at: "tidy", folder: ".agents/skills/tidy", readers: ["codex", "grok"] },
  { name: "tidy", pack: "installed:agents", at: "drafts/tidy", folder: ".agents/skills/drafts/tidy", readers: ["codex", "grok"] },
  { name: "review", pack: "installed:agents", at: "review", folder: ".agents/skills/review", readers: ["codex", "grok"] },
  { name: "review", pack: "installed:codex", at: "review", folder: ".codex/skills/review", readers: ["codex"] },
  { name: "deploy", pack: "installed:codex", at: "deploy", folder: ".codex/skills/deploy", readers: ["codex"] },
  // In the library: switched only when it is the one name given, and not with --harness all.
  { name: "libby", pack: "team-pack", at: undefined, folder: ".packdeck/library/team-pack/files/skills/libby", readers: ["claude", "codex", "grok"] },
];
// Agents a switch cannot be for, with how the refusal names each: mistyped, one Packdeck switches only MCP servers for,
// removed from Plugins, without a folder, switched off in Plugins.
const NO_SWITCH: Record<string, RegExp> = {
  codx: / is called codx; agents here: claude, codex, grok$/,
  "gemini-cli": / is called gemini-cli; agents here: claude, codex, grok$/,
  opencode: / is called opencode; agents here: claude, codex, grok$/,
  pi: /^Packdeck found no Pi folder on this computer/,
  kimi: /^agent:kimi is switched off in Plugins$/,
};

// Bounded check of one rule: packdeck skill on or off exits 0 only when every name it is given picks out a skill it can
// switch, in the pack and folder and for the agent it names, and then it switches each and nothing else. Otherwise it
// names each one that does not, or the agent, and nothing on disk changes. Every line of one or two names is run, in
// every order.
test("packdeck skill on or off names every name or agent that matches nothing and then changes nothing", async (t) => {
  const { home, packdeck, files, off, skill } = setup(t);
  skill(".codex/skills/deploy");
  skill("team-pack/skills/libby");
  fs.mkdirSync(path.join(home, ".gemini"));
  fs.writeFileSync(path.join(home, ".gemini/settings.json"), "{}\n");
  const removal = path.join(home, "removal.json");
  fs.writeFileSync(removal, JSON.stringify({ operations: [{ op: "remove", id: "agent:opencode" }] }));
  for (const words of [["scan"], ["add", path.join(home, "team-pack")], ["plugins", "off", "agent:kimi"], ["plugins", "apply", removal]]) {
    const result = await packdeck(...words);
    assert.equal(result.status, 0, `${words.join(" ")}: ${result.stderr}`);
  }
  const names = ["tidy", "review", "deploy", "libby", "codex"];
  const lines = names.flatMap((first) => [[first], ...names.map((second) => [first, second])]);
  const scopes: Array<{ harness?: string; pack?: string; at?: string }> = [
    ...[undefined, "all", "codex", "grok"].flatMap((harness) => [{ harness }, { harness, pack: "installed:codex" }, { harness, at: "drafts/tidy" }]),
    ...Object.keys(NO_SWITCH).map((harness) => ({ harness })),
  ];
  let run = 0;
  // Off, then on with the same words, so each line starts with every skill on: Grok Build switches by name, so a copy left
  // off by an earlier line would keep the name off for the others.
  for (const line of lines) for (const { harness, pack, at } of scopes) for (const which of ["off", "on"]) {
    const words = ["skill", which, ...line, ...(harness ? ["--harness", harness] : []), ...(pack ? ["--pack", pack] : []), ...(at ? ["--path", at] : [])];
    const said = `packdeck ${words.join(" ")}`;
    const agent = harness === "all" ? undefined : harness;
    const alone = line.length === 1 && harness !== "all";
    const copies = COPIES.filter((copy) => line.includes(copy.name) && (copy.pack !== "team-pack" || alone)
      && (!agent || copy.readers.includes(agent)) && (!pack || copy.pack === pack) && (!at || copy.at === at));
    const passed = [...new Set(line)].filter((name) => !copies.some((copy) => copy.name === name));
    const before = files();
    const result = await packdeck(...words);
    run += 1;
    if (agent && agent in NO_SWITCH) assert.match(result.stderr, NO_SWITCH[agent], said);
    else if (passed.length) {
      const named = result.stderr.split(/[ ;]+/);
      assert.deepEqual([...new Set(line)].filter((name) => named.includes(name)), passed, `${said}: ${result.stderr}`);
    } else {
      assert.equal(result.status, 0, `${said}: ${result.stderr}`);
      const switched = (reader: string, as: "name" | "folder") => which === "on" || (agent && agent !== reader) ? []
        : [...new Set(copies.filter((copy) => copy.readers.includes(reader)).map((copy) => copy[as]))].sort();
      assert.deepEqual(off(), { claude: switched("claude", "name"), codex: switched("codex", "folder"), grok: switched("grok", "name") }, said);
      continue;
    }
    const unknownAgent = Boolean(agent && (agent === "codx" || agent === "gemini-cli" || agent === "opencode"));
    const pureNotFound = !(agent && agent in NO_SWITCH)
      && result.stderr.replace(/; nothing was switched$/, "").split("; ").every((clause) => /^no skill /.test(clause));
    assert.equal(result.status, unknownAgent ? 64 : pureNotFound ? 3 : 4, said);
    assert.equal(result.stdout, "", said);
    assert.deepEqual(files(), before, said);
  }
  assert.equal(run, (5 + 25) * (4 * 3 + 5) * 2);
});

// The skills of the next check: the agents that load each, and whether a library pack holds it too. Copilot has no setting
// for a skill, so its switch moves the skill's folder.
const RULED: Record<string, { folder: string; readers: string[]; system?: boolean; inLibrary?: boolean; locked?: string }> = {
  notes: { folder: ".agents/skills/notes", readers: ["codex", "grok", "copilot"] },
  sys: { folder: ".codex/skills/.system/sys", readers: ["codex"], system: true },
  // Holds a skill of its own, so its folder has to stay and Copilot keeps loading it.
  base: { folder: ".agents/skills/base", readers: ["codex", "grok", "copilot"], locked: "copilot" },
  libby: { folder: ".agents/skills/libby", readers: ["codex", "grok", "copilot"], inLibrary: true },
  // Holds a skill of its own too, and Copilot is the only agent that loads it, so no switch reaches it.
  bundle: { folder: ".copilot/skills/bundle", readers: ["copilot"], locked: "copilot" },
};
// Why a switch of several stops at this name, or undefined where the switch leaves nothing of it undone.
function stopsAt(name: string, which: string, harness?: string, pack?: string): string | undefined {
  const skill = RULED[name];
  if (!skill || (pack && !skill.folder.startsWith(".agents/"))) return `no skill ${name}${pack ? ` in ${pack}` : ""}`;
  const agent = harness === "all" ? undefined : harness;
  if (agent && !skill.readers.includes(agent)) return `${name} is not loaded by ${agent}`;
  if (skill.system && which === "off" && !harness) return `${name} is a system skill, switched off only by itself or with --harness`;
  if (skill.locked && which === "off" && (agent ? agent === skill.locked : skill.readers.length === 1)) return `${name} cannot be switched${agent ? ` for ${agent}` : ""}: Contains nested skills; cannot quarantine`;
  // Copilot reads no library skill, so for it the installed copy is all there is.
  if (skill.inLibrary && !pack && agent !== "copilot") return `${name} is also a library skill in team-pack, switched only by itself and without --harness all (add --pack installed:agents for the installed copy alone)`;
  return undefined;
}

// Bounded check of one rule: packdeck skill on or off with several names exits 0 only when every skill the names pick
// out, a library copy included, ends as asked for the agent given or, with none given, for every agent that can switch
// it, with a line for each agent that cannot. Otherwise it gives the reason for each name it stops at, and nothing on
// disk changes. Every line of two names is run in every order, and every single name with --harness all, which takes the
// same way.
test("packdeck skill on or off with several names says which skill it would leave as it was and then changes nothing", async (t) => {
  const { home, packdeck, files, off, skill } = setup(t);
  fs.mkdirSync(path.join(home, ".copilot"));
  for (const { folder } of Object.values(RULED)) skill(folder);
  for (const holder of ["base", "bundle"]) skill(`${RULED[holder].folder}/part`);
  skill("team-pack/skills/libby");
  for (const words of [["scan"], ["add", path.join(home, "team-pack")]]) assert.equal((await packdeck(...words)).status, 0);
  const names = [...Object.keys(RULED), "codex"];
  // What each agent loads, read from the disk: a skill whose folder is there and that its settings do not switch off.
  const loaded = () => {
    const { codex, grok } = off();
    return Object.fromEntries(Object.entries(RULED).map(([name, { folder, readers }]) => [name, readers.filter((agent) =>
      fs.existsSync(path.join(home, folder, "SKILL.md")) && !(agent === "codex" && codex.includes(folder)) && !(agent === "grok" && grok.includes(name)))]));
  };
  const everything = loaded();
  assert.deepEqual(everything, Object.fromEntries(Object.entries(RULED).map(([name, { readers }]) => [name, readers])));
  const pairs = names.flatMap((first) => names.map((second) => [first, second]));
  const scopes = [undefined, "all", "codex", "grok", "copilot"].flatMap((harness) => [{ harness, pack: undefined }, { harness, pack: "installed:agents" }]);
  let run = 0;
  let refused = 0;
  for (const { harness, pack } of scopes) for (const line of harness === "all" ? [...pairs, ...names.map((name) => [name])] : pairs) for (const which of ["off", "on"]) {
    const words = ["skill", which, ...line, ...(harness ? ["--harness", harness] : []), ...(pack ? ["--pack", pack] : [])];
    const said = `packdeck ${words.join(" ")}`;
    const picked = [...new Set(line)];
    const stops = picked.flatMap((name) => stopsAt(name, which, harness, pack) ?? []);
    const before = files();
    const result = await packdeck(...words);
    run += 1;
    if (stops.length) {
      refused += 1;
      // One name that no agent can switch names every kept-on agent and the reason, as it does without --harness all.
      const alone = line.length === 1 && stops[0].startsWith("bundle cannot be switched");
      assert.equal(result.stderr, alone ? "bundle was not switched for GitHub Copilot CLI: Contains nested skills; cannot quarantine" : `${stops.join("; ")}; nothing was switched`, said);
      const pureNotFound = !alone && stops.every((clause) => /^no skill /.test(clause));
      assert.equal(result.status, pureNotFound ? 3 : 4, said);
      assert.equal(result.stdout, "", said);
      assert.deepEqual(files(), before, said);
      continue;
    }
    assert.equal(result.status, 0, `${said}: ${result.stderr}`);
    const now = loaded();
    const agent = harness === "all" ? undefined : harness;
    for (const [name, { readers, locked }] of Object.entries(RULED)) {
      if (!picked.includes(name)) assert.deepEqual(now[name], everything[name], `${said} leaves ${name} alone`);
      else for (const reader of readers) if (!agent || agent === reader) assert.equal(now[name].includes(reader), which === "on" || reader === locked, `${said}: ${name} for ${reader}`);
    }
    const left = which === "off" && !agent && picked.includes("base");
    assert.deepEqual(result.stderr.split("\n").filter((text) => text.includes(" was not switched for ")),
      left ? ["base was not switched for GitHub Copilot CLI: Contains nested skills; cannot quarantine."] : [], said);
  }
  assert.equal(run, (5 * 2 * 36 + 2 * 6) * 2);
  assert.ok(refused > 0 && refused < run);
  assert.deepEqual(loaded(), everything);
});

test("packdeck skill off with several names stops at a skill a link locks and at one it cannot read, and takes a system skill that is off already", async (t) => {
  const { home, packdeck, files, off, skill } = setup(t);
  for (const folder of [".agents/skills/base", ".codex/skills/.system/sys", ".codex/skills/shut", ".agents/skills/notes", ".codex/skills/.system/notes"]) skill(folder);
  fs.mkdirSync(path.join(home, ".copilot/skills"), { recursive: true });
  const base = path.join(home, ".agents/skills/base");
  fs.symlinkSync(base, path.join(home, ".copilot/skills/linked"), process.platform === "win32" ? "junction" : "dir");
  assert.equal((await packdeck("scan")).status, 0);
  let before = files();
  const locked = await packdeck("skill", "off", "tidy", "base", "--harness", "copilot");
  assert.match(locked.stderr, /^base cannot be switched for copilot: Targeted by linked skill \(.+\)[^;]*; nothing was switched$/);
  assert.equal(locked.status, 4);
  assert.deepEqual(files(), before);

  assert.equal((await packdeck("skill", "off", "sys")).status, 0);
  assert.deepEqual(off().codex, [".codex/skills/.system/sys"]);
  const both = await packdeck("skill", "off", "review", "sys");
  assert.equal(both.status, 0, both.stderr);
  assert.deepEqual(off().codex, [".agents/skills/review", ".codex/skills/.system/sys", ".codex/skills/review"]);

  if (readsEverything) return;
  const shut = path.join(home, ".codex/skills/shut/SKILL.md");
  const allow = denyRead(shut);
  // The inventory Packdeck keeps notes a file it could not read, so what a refusal leaves alone is compared after a look.
  assert.equal((await packdeck("scan")).status, 0);
  allow();
  before = files();
  denyRead(shut);
  const unread = await packdeck("skill", "off", "tidy", "shut");
  allow();
  assert.ok(unread.stderr.startsWith(`shut cannot be switched: Packdeck could not read ${shut} (`), unread.stderr);
  assert.ok(unread.stderr.endsWith("; nothing was switched"), unread.stderr);
  assert.equal(unread.status, 1);
  assert.deepEqual(files(), before);

  // Codex's own copy of notes stays, and the copy beside it is switched.
  const own = path.join(home, ".codex/skills/.system/notes/SKILL.md");
  const open = denyRead(own);
  const twin = await packdeck("skill", "off", "tidy", "notes");
  open();
  assert.equal(twin.status, 0, twin.stderr);
  assert.ok(off().codex.includes(".agents/skills/notes"));
  assert.equal(twin.stderr.split("\n").filter((line) => line.startsWith(`notes was not switched for Codex: Packdeck could not read ${own} (`)).length, 1, twin.stderr);
});

test("packdeck skill with several names says which agent keeps a system skill on, and only when it is switched off", async (t) => {
  const { home, packdeck, off, skill } = setup(t);
  // Kimi Code reads Codex's folder too. It has no setting for a skill, and Packdeck never moves a system skill's folder.
  fs.mkdirSync(path.join(home, ".kimi"));
  skill(".codex/skills/.system/sys");
  assert.equal((await packdeck("scan")).status, 0);
  const kept = async (...words: string[]) => {
    const result = await packdeck("skill", ...words);
    assert.equal(result.status, 0, result.stderr);
    return result.stderr.split("\n").filter((line) => line.includes(" was not switched for "));
  };
  const kimi = "sys was not switched for Kimi Code CLI: Built-in system skill cannot be quarantined.";
  assert.deepEqual(await kept("off", "tidy", "sys", "--harness", "all"), [kimi]);
  assert.ok(off().codex.includes(".codex/skills/.system/sys"));
  // Off for Codex already, so nothing is left to switch and Kimi Code still loads it.
  assert.deepEqual(await kept("off", "sys", "sys"), [kimi]);
  assert.deepEqual(await kept("on", "tidy", "sys", "--harness", "all"), []);
  assert.deepEqual(off().codex, []);
});

test("packdeck skill off with several names offers --anyway only where it lets the whole switch through, and does it with --anyway", async (t) => {
  const { home, packdeck, files, skill } = setup(t);
  for (const name of ["lint", "suite", "bundle", "bundle/part"]) skill(`.cursor/skills/${name}`);
  const cursor = (name: string) => path.join(home, ".cursor/skills", name);
  fs.symlinkSync(cursor("lint"), cursor("suite/related"), process.platform === "win32" ? "junction" : "dir");
  assert.equal((await packdeck("scan")).status, 0);
  const before = files();
  const kept = "suite links to another skill (lint), so Packdeck leaves its folder in place";
  const offered = await packdeck("skill", "off", "suite", "lint", "--harness", "cursor");
  assert.ok(offered.stderr.startsWith(`suite cannot be switched for cursor: ${kept}; nothing was switched. Switching suite off anyway moves its folder until you switch it on again.`), offered.stderr);
  assert.ok(offered.stderr.endsWith("To do that, run the same command with --anyway."), offered.stderr);
  assert.equal(offered.status, 4);
  const nested = "bundle cannot be switched for cursor: Contains nested skills; cannot quarantine; nothing was switched";
  for (const [words, said] of [
    [["suite", "bundle", "--harness", "cursor"], `suite cannot be switched for cursor: ${kept}; ${nested}`],
    [["suite", "bundle", "--harness", "cursor", "--anyway"], nested],
  ] as Array<[string[], string]>) {
    const result = await packdeck("skill", "off", ...words);
    assert.equal(result.stderr, said);
    assert.equal(result.status, 4);
  }
  assert.deepEqual(files(), before);
  // Grok Build reads the folder too and has a setting for a skill, so with no agent named the folder stays only for Cursor.
  const some = await packdeck("skill", "off", "suite", "lint");
  assert.equal(some.status, 0, some.stderr);
  assert.ok(some.stderr.split("\n").includes(`suite was not switched for Grok Build desktop: ${kept}.`), some.stderr);
  assert.ok(fs.existsSync(cursor("suite")));
  assert.equal((await packdeck("skill", "on", "suite", "lint")).status, 0);
  for (const scope of [[], ["--harness", "cursor"], ["--harness", "all"]]) {
    const done = await packdeck("skill", "off", "suite", "lint", "--anyway", ...scope);
    assert.equal(done.status, 0, done.stderr);
    assert.deepEqual([fs.existsSync(cursor("suite")), fs.existsSync(cursor("lint"))], [false, false], scope.join(" "));
    const on = await packdeck("skill", "on", "suite", "lint", ...scope);
    assert.equal(on.status, 0, on.stderr);
    assert.ok(fs.existsSync(cursor("suite/related/SKILL.md")), "its link leads there again");
  }
});

test("packdeck skill off does not offer --anyway while a library copy of the same skill stops the switch as well", async (t) => {
  const { home, packdeck, files, skill } = setup(t);
  // Copilot has no setting for a skill, so no agent can switch suite while its folder has to stay.
  for (const folder of [".copilot/skills/lint", ".copilot/skills/suite", "team-pack/skills/suite"]) skill(folder);
  fs.symlinkSync(path.join(home, ".copilot/skills/lint"), path.join(home, ".copilot/skills/suite/related"), process.platform === "win32" ? "junction" : "dir");
  for (const words of [["scan"], ["add", path.join(home, "team-pack")]]) assert.equal((await packdeck(...words)).status, 0);
  const before = files();
  const library = "suite is also a library skill in team-pack, switched only by itself and without --harness all (add --pack installed:copilot for the installed copy alone); nothing was switched";
  for (const words of [["suite", "lint"], ["suite", "--harness", "all"]]) {
    const refused = await packdeck("skill", "off", ...words);
    assert.equal(refused.stderr, `suite cannot be switched: suite links to another skill (lint), so Packdeck leaves its folder in place; ${library}`);
    assert.equal(refused.status, 4);
    const anyway = await packdeck("skill", "off", ...words, "--anyway");
    assert.equal(anyway.stderr, library);
    assert.equal(anyway.status, 4);
  }
  assert.deepEqual(files(), before);
  const installed = await packdeck("skill", "off", "suite", "lint", "--pack", "installed:copilot");
  assert.ok(installed.stderr.endsWith("To do that, run the same command with --anyway."), installed.stderr);
  assert.equal((await packdeck("skill", "off", "suite", "lint", "--pack", "installed:copilot", "--anyway")).status, 0);
  assert.ok(!fs.existsSync(path.join(home, ".copilot/skills/suite")));
});

test("packdeck skill names a flag typed with a long dash, an agent beside one name, and a name left empty", async (t) => {
  const { packdeck, files } = setup(t);
  assert.equal((await packdeck("scan")).status, 0);
  const before = files();
  for (const [words, said, code] of [
    [["tidy", "—harness", "codex"], "no skill —harness; no skill codex; nothing was switched", 3],
    [["tidy", "--harness", "Codex"], "no agent Packdeck can switch skills for is called Codex; agents here: claude, codex, grok", 64],
    [["tidy", ""], "skill needs a name", 64],
  ] as Array<[string[], string, number]>) {
    const result = await packdeck("skill", "off", ...words);
    assert.equal(result.stderr, said);
    assert.equal(result.status, code, said);
  }
  assert.deepEqual(files(), before);
});

// Intent: README.md, "names any agent folder it could not open, since the skill may be inside". A name found only in a closed
// folder cannot be told from a mistyped one, so it stops the others too, and they switch once it is left out.
test("packdeck skill names the closed folder a name it cannot match may be in and switches nothing, and switches the others without that name", { skip: readsEverything || passesThrough }, async (t) => {
  const { home, packdeck, files, off, skill } = setup(t);
  skill(".claude/skills/code-review");
  skill(".codex/skills/deploy");
  skill(".codex/skills/.system/sys");
  assert.equal((await packdeck("scan")).status, 0);
  const claude = path.join(home, ".claude");
  // Any command, scan too, drops Packdeck's list of the skills in a folder it cannot open. The next scan writes it again.
  const kept = () => files().filter(([file]) => file !== ".packdeck/library/installed--claude/pack.json");
  const before = kept();
  const whileClosed = async (...words: string[]) => {
    const open = denyRead(claude);
    try { return await packdeck(...words); } finally { open(); }
  };
  const unopened = `Packdeck could not open ${claude} (EACCES)`;
  for (const [words, said, expectedCode] of [
    [["tidy", "code-review", "review"], `no skill code-review; ${unopened}; nothing was switched`, 1],
    [["tidy", "code-review", "--pack", "installed:claude"], `${unopened}, so it cannot switch the skills in it`, 1],
    [["code-review"], `no skill code-review; ${unopened}`, 1],
    [["code-review", "--pack", "installed:claude"], `${unopened}, so it cannot switch the skills in it`, 1],
    // Both Grok Build apps read ~/.claude/skills too, so a copy of deploy may be there for it.
    [["deploy", "--harness", "grok"], `deploy is not loaded by grok; ${unopened}`, 1],
    // The closed folder is not why this one stays on, so it is not named.
    [["tidy", "sys"], "sys is a system skill, switched off only by itself or with --harness; nothing was switched", 4],
  ] as Array<[string[], string, number]>) {
    const refused = await whileClosed("skill", "off", ...words);
    assert.equal(refused.stderr, said);
    assert.equal(refused.status, expectedCode, said);
  }
  assert.deepEqual(kept(), before);

  const others = await whileClosed("skill", "off", "tidy", "review");
  assert.equal(others.status, 0, others.stderr);
  assert.ok(others.stdout.includes(unopened), others.stdout);
  assert.deepEqual(off(), { claude: [], codex: [".agents/skills/drafts/tidy", ".agents/skills/review", ".agents/skills/tidy", ".codex/skills/review"], grok: ["review", "tidy"] });
});

// The command always gives a name, so the engine is asked directly, as code that uses it can ask.
test("the engine refuses a switch by name that is given no names, and records nothing", async (t) => {
  const { home, packdeck, files } = setup(t);
  assert.equal((await packdeck("scan")).status, 0);
  const engine = openEngine({ home: path.join(home, ".packdeck"), homes: homesFromEnv(process.env), allowRoots: [], registerWithCli: false });
  const before = files();
  for (const enabled of [false, true]) assert.throws(() => engine.toggleInstalledMany({ names: [], enabled }), /^PackdeckError: skill needs a name$/);
  assert.deepEqual(files(), before);
});

// The command switches one name for one agent another way, so only a caller of the engine gets here.
test("the engine says why one name stays on for the agent it is given, not for the first agent that loads the skill", async (t) => {
  const { home, packdeck, files, skill } = setup(t);
  fs.mkdirSync(path.join(home, ".copilot"));
  for (const folder of [".agents/skills/base", ".agents/skills/base/part"]) skill(folder);
  assert.equal((await packdeck("scan")).status, 0);
  const engine = openEngine({ home: path.join(home, ".packdeck"), homes: homesFromEnv(process.env), allowRoots: [], registerWithCli: false });
  const before = files();
  assert.throws(() => engine.toggleInstalledMany({ names: ["base"], harness: "copilot", enabled: false }), /^PackdeckError: base cannot be switched for copilot: Contains nested skills; cannot quarantine; nothing was switched$/);
  assert.deepEqual(files(), before);
});

test("packdeck skill off names a skill no agent found here reads, though on still puts back its folder where Packdeck moved it", async (t) => {
  const { home, packdeck, files, skill } = setup(t);
  skill(".agents/skills/notes");
  skill(".claude/skills/kept");
  fs.mkdirSync(path.join(home, ".copilot"));
  assert.equal((await packdeck("scan")).status, 0);
  const notes = path.join(home, ".agents/skills/notes");
  assert.equal((await packdeck("skill", "off", "notes", "--harness", "copilot")).status, 0);
  assert.equal(fs.existsSync(notes), false, "Copilot has no setting for a skill, so its folder is moved");
  for (const agent of [".codex", ".grok", ".copilot"]) fs.rmSync(path.join(home, agent), { recursive: true });
  const on = await packdeck("skill", "on", "notes", "kept");
  assert.equal(on.status, 0, on.stderr);
  assert.equal(fs.existsSync(notes), true);
  const before = files();
  const refused = await packdeck("skill", "off", "notes", "kept");
  assert.equal(refused.stderr, "no agent Packdeck found on this computer reads notes; nothing was switched");
  assert.equal(refused.status, 4);
  assert.deepEqual(files(), before);
});
