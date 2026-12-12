import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { tomlStringArrayItems } from "../src/toml-edit.ts";
import type { StateFile } from "../src/types.ts";

// Intent (a Grok entry the person wrote after Packdeck took its own out was taken out by the next switch on): switching a
// library skill on for Grok takes out only an entry Packdeck wrote and has not since taken out, so a person's later
// disabled entry for that name stays; restore keeps it too, and still gives back Grok's settings byte for byte when the
// person never edited them. That holds as well for a home an earlier version switched, which kept its record of the
// entry after its own switch on took the name out.
//
// Bounded check: every order of up to DEPTH steps, from each starting home, run on the real engine. A step is one of
// Packdeck switching pstack's tdd off, switching it on, switching blast-radius off (which applies tdd's saved switch
// again and, where the person did not list blast-radius, adds an entry of Packdeck's beside tdd), or the person editing
// [skills].disabled by hand: adding tdd where it is not listed, taking it out where it is. After every step the list and
// the panel's read of it are checked; after the last step restore runs and is checked. The expected answers come from
// the model below, written from the rule. The defect lives in how the engine's journal and list edits meet, which a
// specification of the design would leave out, so the check runs the engine itself, in every order to a bound.
const DEPTH = 4;
const packFixture = fileURLToPath(new URL("fixtures/pstack", import.meta.url));
const CLI = "[cli]\ninstaller = 'internal'\n";
const NO_TABLE = CLI;
const PERSON = `${CLI}\n[skills]\ndisabled = ["blast-radius"]\n`;
const starts = [
  { name: "no [skills] table", text: NO_TABLE, items: [] as string[], tdd: false, earlier: false },
  { name: "the person's own list", text: PERSON, items: ["blast-radius"], tdd: false, earlier: false },
  { name: "the person's list already holding tdd", text: `${CLI}\n[skills]\ndisabled = ["blast-radius", "tdd"]\n`, items: ["blast-radius"], tdd: true, earlier: false },
  { name: "no [skills] table after an earlier version switched tdd off and on", text: NO_TABLE, items: [], tdd: false, earlier: true },
  { name: "the person's own list after an earlier version switched tdd off and on", text: PERSON, items: ["blast-radius"], tdd: false, earlier: true },
];
type Step = "off" | "on" | "other" | "hand";

// What the rule says, from what each step does:
// - listed: tdd is in [skills].disabled;
// - mine: the entry is the one Packdeck wrote and has not taken out since;
// - off: Packdeck's saved switch has tdd off, so every switch Packdeck makes writes tdd again where it is missing;
// - ghost: the person took Packdeck's entry out and Packdeck has not run since, so putting it back lists tdd again as
//   Packdeck last wrote it, perhaps in another place in the list, which Packdeck cannot tell from its own entry;
// - other: Packdeck has switched blast-radius off;
// - edited: the person changed the file.
type Model = { listed: boolean; mine: boolean; off: boolean; ghost: boolean; other: boolean; edited: boolean };

function expect(model: Model, step: Step): Model {
  const next = { ...model };
  if (step === "hand") {
    next.edited = true;
    if (model.listed) Object.assign(next, { listed: false, mine: false, ghost: model.mine });
    else Object.assign(next, { listed: true, mine: model.ghost, ghost: false });
    return next;
  }
  next.ghost = false;
  if (step === "off") next.off = true;
  if (step === "on") next.off = false;
  if (step === "other") next.other = true;
  if (step === "on" && model.listed && model.mine) Object.assign(next, { listed: false, mine: false });
  if (step !== "on" && next.off && !model.listed) Object.assign(next, { listed: true, mine: true });
  return next;
}

// The person's own edit of [skills].disabled, written the way a text editor would, apart from Packdeck's TOML code.
function handEdit(text: string, add: boolean): string {
  const lines = text.split("\n");
  const header = lines.indexOf("[skills]");
  const line = header < 0 ? -1 : lines.findIndex((item, i) => i > header && item.startsWith("disabled = ["));
  if (line >= 0) {
    const items = (JSON.parse(lines[line].slice("disabled = ".length)) as string[]).filter((item) => item !== "tdd");
    lines[line] = `disabled = [${[...items, ...(add ? ["tdd"] : [])].map((item) => `"${item}"`).join(", ")}]`;
    return lines.join("\n");
  }
  assert.ok(add, "a list without tdd is only added to");
  if (header >= 0) {
    lines.splice(header + 1, 0, 'disabled = ["tdd"]');
    return lines.join("\n");
  }
  return `${text}\n[skills]\ndisabled = ["tdd"]\n`;
}

// Puts back the record an earlier version kept after its own switch off and on of a skill: the same journal this version
// keeps, with the skill's entry still standing before the list's snapshot (read from that version's state.json).
function earlierRecord(home: string, grokFile: string, name = "tdd"): void {
  const file = path.join(home, "state.json");
  const state = JSON.parse(fs.readFileSync(file, "utf8")) as StateFile;
  const book = Object.values(state.files).find((journal) => journal.path === fs.realpathSync(grokFile));
  assert.ok(book, "the switch left a record of Grok's settings");
  const raw = book.entries.findIndex((entry) => entry.pointer === "tarr-raw:skills/disabled");
  assert.ok(raw >= 0 && !book.entries.some((entry) => entry.pointer === `tarr:skills.disabled/${name}`));
  book.entries.splice(raw, 0, { pointer: `tarr:skills.disabled/${name}`, before: "absent" });
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
}

function* orders(depth: number): Generator<Step[]> {
  if (depth === 0) return;
  for (const step of ["off", "on", "other", "hand"] as Step[]) {
    yield [step];
    for (const rest of orders(depth - 1)) yield [step, ...rest];
  }
}

const sorted = <T>(items: T[], key: (item: T) => string) => [...items].sort((a, b) => key(a).localeCompare(key(b)));

for (const start of starts) {
  test(`switching tdd on for Grok takes out only Packdeck's own entry, in every order of up to ${DEPTH} steps, from ${start.name}`, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-grok-orders-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const root = path.join(dir, "home");
    const homes = defaultHomes(root);
    const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const setup = open();
    const pack = setup.add(packFixture);
    const file = path.join(homes.grok, "config.toml");
    fs.mkdirSync(homes.grok, { recursive: true });
    fs.writeFileSync(file, start.text);
    if (start.earlier) {
      setup.skillSwitch("tdd", false, pack.id);
      setup.skillSwitch("tdd", true, pack.id);
      earlierRecord(homes.packdeck, file);
    }
    // The journal names absolute paths. Recreate the entire starting home at the same
    // address, then run every step and restore on a fresh engine for this order.
    const saved = path.join(dir, "saved");
    fs.renameSync(root, saved);
    let cases = 0;
    for (const order of orders(DEPTH)) {
      fs.cpSync(saved, root, { recursive: true });
      const engine = open();
      const read = () => fs.readFileSync(file, "utf8");
      const listed = () => tomlStringArrayItems(read(), "skills", "disabled").map((item) => item.value).sort();
      let model: Model = { listed: start.tdd, mine: false, off: false, ghost: false, other: false, edited: false };
      const otherOwn = !start.items.includes("blast-radius");
      for (const [index, step] of order.entries()) {
        const where = `${start.name}, after ${order.slice(0, index + 1).join(", ")}`;
        if (step === "off") engine.skillSwitch("tdd", false, pack.id);
        if (step === "on") engine.skillSwitch("tdd", true, pack.id);
        if (step === "other") engine.skillSwitch("blast-radius", false, pack.id);
        if (step === "hand") fs.writeFileSync(file, handEdit(read(), !model.listed));
        const next = expect(model, step);
        const others = [...start.items.map((name) => ({ name, packdeck: false })), ...(next.other && otherOwn ? [{ name: "blast-radius", packdeck: true }] : [])];
        const tdd = next.listed ? [{ name: "tdd", packdeck: next.mine }] : [];
        assert.deepEqual(listed(), [...others, ...tdd].map((item) => item.name).sort(), where);
        assert.deepEqual(sorted(engine.grokSkillsOff(), (item) => item.name), sorted([...others, ...tdd], (item) => item.name), `the panel's read, ${where}`);
        model = next;
      }
      const where = `${start.name}, restore after ${order.join(", ")}`;
      engine.restore();
      assert.deepEqual(listed(), [...start.items, ...(model.listed && !model.mine ? ["tdd"] : [])].sort(), where);
      if (!model.edited) assert.equal(read(), start.text, `bytes as before Packdeck, ${where}`);
      cases += 1;
      fs.rmSync(root, { recursive: true });
    }
    assert.equal(cases, (4 ** (DEPTH + 1) - 4) / 3);
  });
}

// The same rule where Grok's home has moved since Packdeck switched tdd off and on in the earlier one, as GROK_HOME can
// move it: restore still undoes Packdeck's record of the earlier home's settings, and leaves the person's tdd there.
for (const earlier of [false, true]) {
  test(`restore keeps a tdd the person wrote in a Grok home that ${earlier ? "an earlier version" : "Packdeck"} switched before Grok's home moved`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-grok-moved-"));
    try {
      const homes = defaultHomes(root);
      const work = path.join(homes.grok, "work");
      const file = path.join(work, "config.toml");
      fs.mkdirSync(work, { recursive: true });
      fs.writeFileSync(file, PERSON);
      const before = openEngine({ home: homes.packdeck, homes: { ...homes, grok: work }, allowRoots: [root], registerWithCli: false });
      const pack = before.add(packFixture);
      before.skillSwitch("tdd", false, pack.id);
      before.skillSwitch("tdd", true, pack.id);
      if (earlier) earlierRecord(homes.packdeck, file);
      const person = handEdit(fs.readFileSync(file, "utf8"), true);
      fs.writeFileSync(file, person);
      openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }).restore();
      assert.equal(fs.readFileSync(file, "utf8"), person);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

// A skill's name may run over two lines, as a block value in its SKILL.md's front matter can, and Grok's settings list it
// with the line break written as \n. An entry the person writes for it after an earlier version's switch off and on is
// theirs too, for the panel, a switch on and restore.
test("a two-line skill name the person lists after an earlier version switched it off and on stays theirs", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-grok-two-lines-"));
  try {
    const homes = defaultHomes(root);
    const name = "tdd\nnotes";
    const source = path.join(root, "two-lines");
    fs.cpSync(packFixture, source, { recursive: true });
    fs.writeFileSync(path.join(source, "skills", "tdd", "SKILL.md"), "---\nname: |\n  tdd\n  notes\ndescription: pstack's test-driven workflow.\n---\n\n# tdd\n\nRed, then green.\n");
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const pack = engine.add(source);
    const file = path.join(homes.grok, "config.toml");
    fs.mkdirSync(homes.grok, { recursive: true });
    fs.writeFileSync(file, PERSON);
    engine.skillSwitch(name, false, pack.id);
    assert.deepEqual(tomlStringArrayItems(fs.readFileSync(file, "utf8"), "skills", "disabled").map((item) => item.value), ["blast-radius", name]);
    engine.skillSwitch(name, true, pack.id);
    earlierRecord(homes.packdeck, file, name);
    const person = `${CLI}\n[skills]\ndisabled = ["blast-radius", "tdd\\nnotes"]\n`;
    fs.writeFileSync(file, person);
    assert.deepEqual(sorted(engine.grokSkillsOff(), (item) => item.name), [{ name: "blast-radius", packdeck: false }, { name, packdeck: false }]);
    engine.skillSwitch(name, true, pack.id);
    assert.equal(fs.readFileSync(file, "utf8"), person);
    engine.restore();
    assert.equal(fs.readFileSync(file, "utf8"), person);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
