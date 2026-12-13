import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { switchEntry, type Template } from "../src/harness-switch.ts";
import { answering, id, only, scratch } from "./harness-fixture.ts";

// Fixed seed, so every run tries the same cases; the case counts can be raised for a wider run.
const seed = 0x263;
const wide = Number(process.env.PACKDECK_PROPERTY_SCALE ?? 1);
function random(state: number) {
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const int = (limit: number) => Math.floor(next() * limit);
  const pick = <T>(values: readonly T[]) => values[int(values.length)];
  return { int, pick, chance: (share = 0.5) => next() < share };
}
type Random = ReturnType<typeof random>;

const names = ["alpha", "Beta", "release-notes", "a.b", "x_1", "disabled-not"];

// A settings file as a person might write it, with the one stretch a switch may change named apart from the rest.
interface Document { before: string; region: string; after: string; listed: string[]; comments: string[]; name: string; enabled: boolean }

function jsonList(r: Random): Document {
  const eol = r.pick(["\n", "\r\n"]);
  const name = r.pick(names);
  const listed = names.filter((other) => r.chance(0.3) && other !== name);
  const enabled = r.chance();
  if (!enabled) listed.splice(r.int(listed.length + 1), 0, name);
  const lines = r.chance();
  const region = !listed.length ? r.pick(["[]", "[ ]", `[${eol}    ]`])
    : lines ? `[${eol}      ${listed.map((item) => JSON.stringify(item)).join(`,${eol}      `)}${eol}    ]`
    : `[${listed.map((item) => JSON.stringify(item)).join(r.pick([",", ", "]))}]`;
  const before = `{${eol}  ${r.pick(["", `"note": "skills.disabled ${name}",${eol}  `])}"skills": {${eol}    ${r.pick(["", `"limit": 3,${eol}    `])}"disabled": `;
  const after = `${r.pick(["", `,${eol}    "other": ["${name}"]`])}${eol}  }${r.pick(["", `,${eol}  "disabled": ["${name}"]`])}${eol}}${r.pick(["", eol])}`;
  return { before, region, after, listed, comments: [], name, enabled };
}

function tomlList(r: Random): Document {
  const eol = r.pick(["\n", "\r\n"]);
  const name = r.pick(names);
  const listed = names.filter((other) => r.chance(0.3) && other !== name);
  const enabled = r.chance();
  if (!enabled) listed.splice(r.int(listed.length + 1), 0, name);
  const comments: string[] = [];
  const comment = () => { const text = `# note ${comments.length} "${name}", ]`; comments.push(text); return text; };
  const quote = (value: string) => (r.chance(0.3) ? `'${value}'` : JSON.stringify(value));
  let region: string;
  if (!listed.length) region = r.pick(["[]", "[ ]"]);
  else if (r.chance()) region = `[${listed.map(quote).join(", ")}${r.pick(["", ","])}]`;
  else {
    const last = r.chance();
    region = `[${eol}${listed.map((item, index) => {
      const above = r.chance(0.25) ? `  ${comment()}${eol}` : "";
      const comma = index < listed.length - 1 || last ? "," : "";
      return `${above}  ${quote(item)}${comma}${r.chance(0.3) ? ` ${comment()}` : ""}`;
    }).join(eol)}${eol}]`;
  }
  const before = `${r.pick(["", `# mine${eol}`, `[ui]${eol}disabled = ["${name}"]${eol}${eol}`])}[skills]${eol}${r.pick(["", `max = 3 # keep${eol}`])}disabled = `;
  const after = r.pick(["", eol, ` # trailing${eol}`, `${eol}${eol}[other]${eol}disabled = ["${name}"]${eol}`]);
  return { before, region, after, listed, comments, name, enabled };
}

function jsonBoolean(r: Random): Document {
  const eol = r.pick(["\n", "\r\n", ""]);
  const name = r.pick(names);
  const enabled = r.chance();
  const space = () => r.pick(["", " ", `${eol}  `]);
  const other = r.pick(names.filter((item) => item !== name));
  const before = `{${eol}"skills":${space()}{${r.pick(["", `"${other}":{"enabled":${enabled}},`])}${space()}${JSON.stringify(name)}:${space()}{${r.pick(["", `"note":"enabled",`])}"enabled":${space()}`;
  const after = `${r.pick(["", `,"level":2`])}}${r.pick(["", `,"${other}x":{"enabled":${!enabled}}`])}}${r.pick(["", `,"enabled":${enabled}`])}${eol}}${eol}`;
  return { before, region: String(enabled), after, listed: [], comments: [], name, enabled };
}

function tomlBoolean(r: Random): Document {
  const eol = r.pick(["\n", "\r\n"]);
  const name = r.pick(names);
  const enabled = r.chance();
  const table = (value: string) => (/^[A-Za-z0-9_-]+$/.test(value) ? value : JSON.stringify(value));
  const other = r.pick(names.filter((item) => item !== name));
  const before = `${r.pick(["", `# enabled = true${eol}`, `[skills.${table(other)}]${eol}enabled = ${enabled}${eol}${eol}`])}[skills.${table(name)}]${eol}${r.pick(["", `note = "enabled = true"${eol}`])}enabled${r.pick(["=", " = ", "  =  "])}`;
  const after = r.pick(["", eol, ` # why${eol}`, `${eol}level = 2${eol}[ui]${eol}enabled = ${enabled}${eol}`]);
  return { before, region: String(enabled), after, listed: [], comments: [], name, enabled };
}

const documents: Record<Template, (r: Random) => Document> = {
  "json-disabled-list": jsonList, "toml-disabled-list": tomlList, "json-boolean": jsonBoolean, "toml-boolean": tomlBoolean,
};
// The names a list holds, read without the code under test: strings outside comments.
const items = (region: string) => [...region.matchAll(/(#[^\r\n]*)|"([^"]*)"|'([^']*)'/g)].filter((match) => !match[1]).map((match) => match[2] ?? match[3]);

// Intent (the task's goal): a switch "edits only that skill" and preserves "comments, formatting, line endings".
for (const [template, make] of Object.entries(documents) as [Template, (r: Random) => Document][]) {
  test(`${template}: in generated settings a switch changes only the chosen skill's entry`, () => {
    const r = random(seed);
    for (let index = 0; index < 1500 * wide; index++) {
      const document = make(r);
      const text = document.before + document.region + document.after;
      const at = `case ${index}: ${JSON.stringify(text)} ${document.name}`;
      const entry = switchEntry(text, template, document.name);
      assert.equal(entry.enabled, document.enabled, at);
      assert.equal(entry.write(document.enabled), text, at);
      const next = entry.write(!document.enabled);
      assert.ok(next.startsWith(document.before) && next.endsWith(document.after), `${at} -> ${JSON.stringify(next)}`);
      const region = next.slice(document.before.length, next.length - document.after.length);
      if (template.endsWith("boolean")) assert.equal(region, String(!document.enabled), at);
      else {
        const expected = document.enabled ? [...document.listed, document.name] : document.listed.filter((item) => item !== document.name);
        const why = `${at} -> ${JSON.stringify(region)}`;
        assert.deepEqual(items(region), expected, why);
        assert.deepEqual(region.match(/#[^\r\n]*/g) ?? [], document.comments, why);
        if (text.includes("\r\n")) assert.doesNotMatch(next, /(?<!\r)\n/, why);
        else assert.doesNotMatch(next, /\r/, why);
      }
      assert.equal(switchEntry(next, template, document.name).enabled, !document.enabled, at);
    }
  });
}

// Intent (the task's goal): refused sets write nothing; Apply plus Undo restores owned bytes; Restore keeps later edits;
// neither gives back a withdrawn yes. Random orders of those steps run against a plain model of what each should leave.
const skills = ["alpha", "beta", "gamma"];
const shapes: Record<Template, { write: (off: Set<string>, extra: string) => string; read: (text: string) => Set<string> }> = {
  "json-disabled-list": {
    write: (off, extra) => `{"skills":{"disabled":${JSON.stringify([...off])}}${extra}}\n`,
    read: (text) => new Set(JSON.parse(text).skills.disabled),
  },
  "json-boolean": {
    write: (off, extra) => `{"skills":{${skills.map((skill) => `"${skill}":{"enabled":${!off.has(skill)}}`).join(",")}}${extra}}\n`,
    read: (text) => new Set(skills.filter((skill) => !JSON.parse(text).skills[skill].enabled)),
  },
  "toml-disabled-list": {
    write: (off, extra) => `[skills]\ndisabled = [${[...off].map((skill) => `"${skill}"`).join(", ")}]\n${extra}`,
    read: (text) => new Set(items(/^disabled = (.*)$/m.exec(text)![1])),
  },
  "toml-boolean": {
    write: (off, extra) => skills.map((skill) => `[skills.${skill}]\nenabled = ${!off.has(skill)}\n`).join("") + extra,
    read: (text) => new Set(skills.filter((skill) => text.includes(`[skills.${skill}]\nenabled = false\n`))),
  },
};

test("in random orders of switching, editing, Undo and Restore the settings match a plain model", { ...only, timeout: 600_000 }, async (t) => {
  const r = random(seed);
  const seen = { flip: 0, undone: 0, refusedUndo: 0, restored: 0, kept: 0, refusedProposal: 0, refusedStale: 0 };
  for (let run = 0; run < 24 * wide; run++) {
    const template = r.pick(Object.keys(shapes) as Template[]);
    const shape = shapes[template];
    const start = shape.write(new Set(), "");
    const made = scratch(t, template, start, skills);
    made.approve();
    const put = (text: string) => fs.writeFileSync(made.file, text);
    // What Undo would return to, newest last; and what Restore still has to look at.
    let history: { bytes: string; wrote: string; records: number }[] = [];
    let records: { skill: string; off: boolean }[] = [];
    let marks = 0;
    let recorded = true;
    const trail: string[] = [`run ${run} ${template}`];
    for (let step = 0; step < 14; step++) {
      const action = r.pick(["flip", "flip", "flip", "flip", "undo", "undo", "note", "hand", "restore", "bad", "stale"]);
      const before = made.read();
      const off = shape.read(before);
      const skill = r.pick(skills);
      trail.push(`${action} ${skill}`);
      const why = trail.join(", ");
      if (action === "flip") {
        await made.flip(skill);
        const now = shape.read(made.read());
        assert.deepEqual([...now].sort(), skills.filter((name) => (name === skill ? !off.has(name) : off.has(name))), why);
        history.push({ bytes: before, wrote: made.read(), records: records.length });
        records.push({ skill, off: now.has(skill) });
        recorded = true;
        seen.flip++;
      } else if (action === "undo" && history.length) {
        const top = history.at(-1)!;
        if (recorded && before === top.wrote) {
          made.engine.plugins.undo();
          assert.equal(made.read(), top.bytes, why);
          history.pop();
          records = records.slice(0, top.records);
          seen.undone++;
        } else {
          assert.throws(() => made.engine.plugins.undo(), undefined, why);
          assert.equal(made.read(), before, why);
          seen.refusedUndo++;
        }
      } else if (action === "note") {
        put(before + (template.startsWith("json") ? "\n" : `# note ${marks++}\n`));
      } else if (action === "hand") {
        // The person toggles an entry themselves.
        if (off.has(skill)) off.delete(skill);
        else off.add(skill);
        put(shape.write(off, ""));
      } else if (action === "restore") {
        const expected = new Set(off);
        for (const record of records.toReversed()) {
          if (expected.has(record.skill) !== record.off) { seen.kept++; continue; }
          if (record.off) expected.delete(record.skill);
          else expected.add(record.skill);
        }
        const notes = before.match(/^# note \d+$/gm) ?? [];
        assert.deepEqual(made.engine.restore(), [], why);
        assert.deepEqual([...shape.read(made.read())].sort(), [...expected].sort(), why);
        assert.deepEqual(made.read().match(/^# note \d+$/gm) ?? [], notes, why);
        assert.throws(() => made.views.switch(id, true), /Review this installation again/, why);
        // A History set from before Restore no longer matches, so it cannot take the switch back.
        if (records.length) recorded = false;
        records = [];
        made.views.review(id).apply();
        seen.restored++;
      } else if (action === "bad") {
        const reply = r.pick<(input: { skill: string; current: boolean; desired: boolean }) => object>([
          (input) => input,
          ({ skill: ref }) => ({ skill: ref }),
          ({ skill: ref, current }) => (template.endsWith("list") ? { skill: ref, member: !current } : { skill: ref, value: current }),
          ({ skill: ref, desired }) => (template.endsWith("list") ? { skill: ref, value: desired } : { skill: ref, member: desired }),
          ({ desired }) => ({ skill: "f".repeat(32), value: desired, member: !desired }),
        ]);
        await assert.rejects(made.preview(skill, answering(reply)), undefined, why);
        assert.equal(made.read(), before, why);
        seen.refusedProposal++;
      } else if (action === "stale") {
        const shown = await made.preview(skill);
        put(before + "\n");
        assert.throws(() => shown.apply(), undefined, why);
        assert.equal(made.read(), before + "\n", why);
        seen.refusedStale++;
      }
    }
  }
  t.diagnostic(JSON.stringify(seen));
  for (const [what, count] of Object.entries(seen)) assert.ok(count > 0, `no generated order reached ${what}`);
});
