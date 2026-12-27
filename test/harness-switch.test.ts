import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { answering, id, listed, manifestFor, only, scratch, settingsFile, switchPackage } from "./harness-fixture.ts";

// Every file of the Agent and every record a switch could touch, so "nothing written" is compared byte for byte.
function written(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const full = path.join(entry.parentPath, entry.name);
    const key = path.relative(dir, full);
    if (key.startsWith(path.join("packdeck", ".code-views")) || key === "orbit-switches" || key.startsWith(`orbit-switches${path.sep}`)) continue;
    if (entry.isFile()) out[key] = createHash("sha256").update(fs.readFileSync(full)).digest("hex");
    else if (entry.isSymbolicLink()) out[key] = `link:${fs.readlinkSync(full)}`;
  }
  return out;
}

// Intent (the task's goal): a disabled list and a boolean in JSON and TOML, each editing only the chosen skill's entry
// and preserving comments, formatting and line endings.
const cases = [
  {
    template: "json-disabled-list",
    before: '{\r\n  "theme": "dark",\r\n  "skills": {\r\n    "disabled": [\r\n      "beta"\r\n    ]\r\n  },\r\n  "keys": [1, 2]\r\n}\r\n',
    after: '{\r\n  "theme": "dark",\r\n  "skills": {\r\n    "disabled": [\r\n      "beta",\r\n      "alpha"\r\n    ]\r\n  },\r\n  "keys": [1, 2]\r\n}\r\n',
    field: "skills.disabled",
  },
  {
    template: "json-boolean",
    before: '{"skills":{"alpha":{"enabled": true, "note":"keep"},"beta":{"enabled":true}},"other":1}',
    after: '{"skills":{"alpha":{"enabled": false, "note":"keep"},"beta":{"enabled":true}},"other":1}',
    field: "skills.alpha.enabled",
  },
  {
    template: "toml-disabled-list",
    before: '# mine\r\n[skills]\r\ndisabled = [\r\n  "beta", # kept\r\n]\r\nmax = 3\r\n\r\n[ui]\r\ntheme = "x" # also mine\r\n',
    after: '# mine\r\n[skills]\r\ndisabled = [\r\n  "beta", # kept\r\n  "alpha",\r\n]\r\nmax = 3\r\n\r\n[ui]\r\ntheme = "x" # also mine\r\n',
    field: "skills.disabled",
  },
  {
    template: "toml-boolean",
    before: '[skills.alpha]\nenabled = true # on for now\n\n[skills."beta"]\nenabled = false',
    after: '[skills.alpha]\nenabled = false # on for now\n\n[skills."beta"]\nenabled = false',
    field: "skills.alpha.enabled",
  },
];
for (const { template, before, after, field } of cases) {
  test(`${template}: the preview shows the entry, Apply changes only it and Undo puts the bytes back without the plugin`, only, async (t) => {
    const { file, read, approve, preview, views, engine, home, orbit } = scratch(t, template, before);
    fs.chmodSync(file, 0o640);
    approve();
    const shown = await preview("alpha");
    assert.deepEqual({ file: shown.file, field: shown.field, skill: shown.skill, enabled: shown.enabled }, { file, field, skill: "alpha", enabled: false });
    assert.equal(read(), before, "a preview writes nothing");
    shown.apply();
    assert.equal(read(), after);
    assert.equal(fs.statSync(file).mode & 0o777, 0o640);
    assert.equal(engine.plugins.history().sets[0].summary[0], `Switch alpha off for Orbit in ${path.join(orbit, settingsFile(template))}`);
    views.remove(id);
    engine.plugins.undo();
    assert.equal(read(), before);
    assert.equal(fs.statSync(file).mode & 0o777, 0o640);
    assert.equal(fs.existsSync(path.join(home, "harness-switches.json")), false);
    assert.deepEqual(views.list(), [], "Undo does not bring the plugin or its permission back");
  });
}

test("a skill switched back on leaves the list's other entries and layout", only, async (t) => {
  const { read, approve, flip } = scratch(t, "toml-disabled-list", '[skills]\ndisabled = ["beta", "alpha"] # why\n');
  approve();
  await flip("alpha");
  assert.equal(read(), '[skills]\ndisabled = ["beta"] # why\n');
});

// Intent: "Reject ambiguous settings, unsafe links, moved roots, unrelated entries and unrecognised schemas."
const unrecognised: [string, string, string, RegExp][] = [
  ["a repeated JSON key", "json-disabled-list", '{"skills":{"disabled":[]},"skills":{"disabled":["x"]}}', /repeat the key/],
  ["JSON with comments", "json-disabled-list", '{\n// note\n"skills":{"disabled":[]}}', /not plain JSON/],
  ["a list of numbers", "json-disabled-list", '{"skills":{"disabled":[1]}}', /recognised form/],
  ["a repeated list item", "json-disabled-list", '{"skills":{"disabled":["x","x"]}}', /recognised form/],
  ["no list", "json-disabled-list", '{"skills":{}}', /recognised form/],
  ["both JSON forms", "json-disabled-list", '{"skills":{"disabled":[],"alpha":{"enabled":true}}}', /recognised form/],
  ["a boolean as text", "json-boolean", '{"skills":{"alpha":{"enabled":"yes"}}}', /recognised form/],
  ["a dotted TOML key", "toml-disabled-list", 'skills.disabled = []\n', /recognised form/],
  ["an inline TOML table", "toml-boolean", 'skills = { alpha = { enabled = true } }\n', /recognised form/],
  ["a repeated TOML table", "toml-disabled-list", '[skills]\ndisabled = []\n[skills]\n', /recognised form/],
  ["a repeated TOML key", "toml-disabled-list", '[skills]\ndisabled = []\n"disabled" = ["x"]\n', /repeat disabled/],
  ["an array of tables", "toml-disabled-list", '[skills]\ndisabled = []\n[[skills.config]]\npath = "x"\n', /recognised form/],
  ["a list that is not closed", "toml-disabled-list", '[skills]\ndisabled = [\n', /recognised/],
  ["a list missing a comma", "toml-disabled-list", '[skills]\ndisabled = ["x" "y"]\n', /recognised form/],
  ["a line that is not TOML", "toml-disabled-list", '[skills]\ndisabled = []\nwhat is this\n', /not recognised TOML/],
];
for (const [what, template, settings, why] of unrecognised) {
  test(`${what} is refused before approval and nothing is written`, only, (t) => {
    const { dir, views } = scratch(t, template, settings);
    views.add(switchPackage(dir, template));
    const start = written(dir);
    assert.throws(() => views.review(id), why);
    assert.equal(views.inspect(id).approved, false);
    assert.deepEqual(written(dir), start);
  });
}

test("two settings files, a linked file or a hard-linked file is refused", only, (t) => {
  const make: [(s: ReturnType<typeof scratch>) => void, RegExp][] = [
    [({ orbit }) => fs.writeFileSync(path.join(orbit, "config.toml"), ""), /ambiguous/],
    [({ file, dir }) => { fs.renameSync(file, path.join(dir, "real.json")); fs.symlinkSync(path.join(dir, "real.json"), file); }, /linked or redirected/],
    [({ file, dir }) => fs.linkSync(file, path.join(dir, "second.json")), /linked or redirected/],
  ];
  for (const [arrange, why] of make) {
    const made = scratch(t);
    made.views.add(switchPackage(made.dir));
    arrange(made);
    const start = written(made.dir);
    assert.throws(() => made.views.review(id), why);
    assert.deepEqual(written(made.dir), start);
  }
});

test("only an Agent the person added, with its own settings folder, can be a target", only, (t) => {
  const { dir, views, engine, env } = scratch(t);
  const add = (destination: string, name: string) => {
    const folder = switchPackage(dir, "json-disabled-list", name);
    fs.writeFileSync(path.join(folder, "manifest.json"), JSON.stringify(manifestFor("json-disabled-list", destination)));
    return () => views.add(folder);
  };
  assert.throws(add("agent:claude", "built-in"), /an Agent you added/);
  assert.throws(add("agent:nowhere", "missing"), /an Agent you added/);
  const inside = path.join(env.PACKDECK_CLAUDE_HOME, "extra", "skills");
  fs.mkdirSync(inside, { recursive: true });
  fs.mkdirSync(path.join(dir, "loose"));
  engine.plugins.apply({ operations: [
    { op: "add", id: "agent:shadow", manifest: { id: "shadow", name: "Shadow", skills: [{ path: path.join(env.PACKDECK_CLAUDE_HOME, "extra", "skills"), switch: "quarantine" }], reload: "restart" } },
    { op: "add", id: "agent:loose", manifest: { id: "loose", name: "Loose", skills: [{ path: path.join(dir, "loose"), switch: "quarantine" }], reload: "restart" } },
  ] });
  assert.throws(add("agent:shadow", "shadow"), /built-in harness|not a settings folder/);
  assert.throws(add("agent:loose", "home"), /not a settings folder/);
  assert.equal(fs.existsSync(path.join(dir, "packdeck", ".code-views", "orbit-switches.pkg")), false);
});

test("two skills with one name, or a skill outside the Agent's folders, are not offered", only, (t) => {
  const made = scratch(t);
  fs.mkdirSync(path.join(made.orbit, "skills", "group", "alpha"), { recursive: true });
  fs.writeFileSync(path.join(made.orbit, "skills", "group", "alpha", "SKILL.md"), "---\nname: alpha\ndescription: a second alpha\n---\n");
  made.approve();
  const rows = made.views.switches(id).rows;
  assert.deepEqual(rows.map((row) => [row.name, row.enabled]), [["alpha", null], ["alpha", null], ["beta", true]]);
});

// Intent: "only a matching membership or boolean proposal. No file contents, arbitrary paths, keys, patch text, command or program access."
test("any other proposal is refused and nothing is written", only, async (t) => {
  const made = scratch(t);
  made.approve();
  const start = written(made.dir);
  let seen: object | undefined;
  const proposals: ((input: { skill: string; desired: boolean }) => object)[] = [
    ({ skill }) => ({ skill, member: false }),
    ({ skill }) => ({ skill, value: false }),
    () => ({ skill: "0".repeat(32), member: true }),
    ({ skill }) => ({ skill, member: true, path: "/etc/passwd" }),
    ({ skill }) => ({ member: true, skill }),
    ({ skill }) => [{ skill, member: true }],
    (input) => { seen = input; return input; },
  ];
  for (const proposal of proposals) await assert.rejects(made.preview("alpha", answering(proposal)), /something else than this one switch/);
  assert.deepEqual(written(made.dir), start);
  // The worker is told one opaque skill and its two states, never a name, path or setting.
  assert.deepEqual({ ...seen, skill: "" }, { skill: "", current: true, desired: false, field: "member" });
  assert.match((seen as { skill: string }).skill, /^[0-9a-f]{32}$/);
});

// Intent: "The engine rechecks plugin generation, target identity, content and reviewed scope under the write lock."
const changes: [string, (made: ReturnType<typeof scratch>) => void][] = [
  ["the settings were edited", ({ file }) => fs.writeFileSync(file, '{"skills":{"disabled":["mine"]}}\n')],
  ["the settings file was replaced by one with the same bytes", ({ file }) => { fs.copyFileSync(file, `${file}.new`); fs.renameSync(`${file}.new`, file); }],
  ["a second settings file appeared", ({ orbit }) => fs.writeFileSync(path.join(orbit, "config.toml"), "")],
  ["the skill folder moved", ({ orbit }) => fs.renameSync(path.join(orbit, "skills"), path.join(orbit, "elsewhere"))],
  ["the settings folder was replaced", ({ orbit }) => { fs.renameSync(orbit, `${orbit}-old`); fs.cpSync(`${orbit}-old`, orbit, { recursive: true }); }],
  ["the skill was removed", ({ orbit }) => fs.rmSync(path.join(orbit, "skills", "alpha"), { recursive: true })],
  ["the permission was revoked", ({ views }) => { views.deny(id); }],
  ["the plugin was paused and resumed", ({ views }) => { views.switch(id, false); views.switch(id, true); }],
  ["the plugin was removed", ({ views }) => { views.remove(id); }],
  ["the Agent was switched off", ({ engine }) => { engine.plugins.apply({ operations: [{ op: "switch", id: "agent:orbit", enabled: false }] }); }],
];
for (const [what, change] of changes) {
  test(`Apply is refused and writes nothing when ${what} after the preview`, only, async (t) => {
    const made = scratch(t);
    made.approve();
    const shown = await made.preview("alpha");
    change(made);
    const start = written(made.dir);
    assert.throws(() => shown.apply());
    assert.deepEqual(written(made.dir), start);
  });
}

// Intent (the task's goal): "outside edits" are preserved. A program that takes no Packdeck lock can write while Apply does.
test("an outside edit that lands while Apply writes is kept and nothing is switched", only, async (t) => {
  const made = scratch(t);
  made.approve();
  const shown = await made.preview("alpha");
  const start = written(made.dir);
  const edit = '{"skills":{"disabled":["mine"]}}\n';
  const write = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (target: fs.PathOrFileDescriptor, ...rest: [string, fs.WriteFileOptions?]) => {
    write(target, ...rest);
    if (path.basename(String(target)).startsWith(".settings.json.")) write(made.file, edit);
  });
  assert.throws(() => shown.apply(), /changed/);
  t.mock.restoreAll();
  assert.equal(made.read(), edit);
  write(made.file, listed);
  assert.deepEqual(written(made.dir), start);
});

test("a preview applies once", only, async (t) => {
  const made = scratch(t);
  made.approve();
  const shown = await made.preview("alpha");
  shown.apply();
  const start = written(made.dir);
  assert.throws(() => shown.apply(), /no longer current/);
  assert.deepEqual(written(made.dir), start);
});

test("Undo refuses a settings file edited since, and leaves the edit", only, async (t) => {
  const made = scratch(t);
  made.approve();
  await made.flip("alpha");
  fs.appendFileSync(made.file, "\n");
  const start = written(made.dir);
  assert.throws(() => made.engine.plugins.undo(), /changed/);
  assert.deepEqual(written(made.dir), start);
});

// Intent: "Undo and Restore work without running or retaining the plugin and never restore withdrawn consent."
test("Restore puts several switches back byte for byte after the plugin and the Agent are removed", only, async (t) => {
  const made = scratch(t);
  made.approve();
  await made.flip("alpha");
  await made.flip("beta");
  await made.flip("alpha");
  made.views.remove(id);
  made.engine.plugins.apply({ operations: [{ op: "remove", id: "agent:orbit" }] });
  assert.deepEqual(made.engine.restore(), []);
  assert.equal(made.read(), listed);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(made.home, "harness-switches.json"), "utf8")).switches, []);
});

test("Restore reverts only the entry Packdeck wrote, keeps later edits and withdraws the permission", only, async (t) => {
  const made = scratch(t, "toml-disabled-list", '[skills]\ndisabled = []\n');
  made.approve();
  await made.flip("alpha");
  fs.writeFileSync(made.file, '# added later\n[skills]\ndisabled = ["alpha", "mine"]\n');
  assert.deepEqual(made.engine.restore(), []);
  assert.equal(made.read(), '# added later\n[skills]\ndisabled = ["mine"]\n');
  assert.equal(made.views.inspect(id).approved, false);
  assert.throws(() => made.views.switch(id, true), /Review this installation again/);
  assert.throws(() => made.views.switches(id), /Review this installation again/);
});

test("Restore leaves an entry it can no longer read safely, names it and keeps its record", only, async (t) => {
  const made = scratch(t);
  made.approve();
  await made.flip("alpha");
  fs.writeFileSync(made.file, '{"skills":"gone"}\n');
  const notices = made.engine.restore();
  assert.equal(made.read(), '{"skills":"gone"}\n');
  assert.match(notices.join("\n"), /did not restore the Orbit switch for alpha in .*settings\.json/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(made.home, "harness-switches.json"), "utf8")).switches.length, 1);
  fs.writeFileSync(made.file, '{"skills":{"disabled":["alpha"]}}\n');
  assert.deepEqual(made.engine.restore(), []);
  assert.equal(made.read(), '{"skills":{"disabled":[]}}\n');
});

// Intent: "Cover ... interrupted operations."
for (const [when, target] of [["before the settings are written", "settings.json"], ["before History is written", "plugin-history.json"]]) {
  test(`a stop ${when} is recovered by the next write`, only, (t) => {
    const made = scratch(t);
    made.approve();
    const start = written(made.dir);
    const script = `
      import fs from "node:fs";
      import path from "node:path";
      import { codeViews } from ${JSON.stringify(new URL("../src/code-views.ts", import.meta.url).href)};
      const views = codeViews(process.argv[1], () => JSON.parse(process.argv[2]));
      const offered = views.switches(${JSON.stringify(id)});
      const shown = await offered.propose(offered.rows[0].ref, async (m, p, g, input, s, dispatch) => { await null; dispatch(() => {}); const v = JSON.parse(input); return { skill: v.skill, member: true }; }, new AbortController().signal);
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => { if (path.basename(to) === ${JSON.stringify(target)}) process.exit(91); rename(from, to); };
      shown.apply();
    `;
    const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", script, made.home, JSON.stringify(made.homes)], { encoding: "utf8", timeout: 30_000 });
    assert.equal(child.status, 91, child.stderr);
    assert.ok(fs.existsSync(path.join(made.home, ".plugin-write.json")));
    made.engine.createProfile("Later");
    const now = written(made.dir);
    // A killed process leaves the copy it had written aside, as every Packdeck write does.
    for (const key of Object.keys(now)) if (key.endsWith(".tmp")) delete now[key];
    delete now[path.join("packdeck", "profiles.json")];
    delete start[path.join("packdeck", "profiles.json")];
    for (const key of Object.keys(now)) if (key.startsWith(path.join("packdeck", "plugin-history", path.sep))) delete now[key];
    for (const key of Object.keys(start)) if (key.startsWith(path.join("packdeck", "plugin-history", path.sep))) delete start[key];
    assert.deepEqual(now, start);
  });
}

// Intent (the task's goal): "never restore withdrawn consent". The desktop applies in a process with no engine open, which
// cannot rebuild generated plugins, so it must leave an interrupted write for one that can.
test("Apply leaves an interrupted write that owes a rebuild to a process with an engine", only, (t) => {
  const made = scratch(t);
  made.approve();
  const script = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import path from "node:path";
    import { codeViews } from ${JSON.stringify(new URL("../src/code-views.ts", import.meta.url).href)};
    import { releasePluginRecovery, replacePluginPath, withPluginWrites, writeDigest } from ${JSON.stringify(new URL("../src/plugin-writes.ts", import.meta.url).href)};
    const home = process.argv[1];
    const offered = codeViews(home, () => JSON.parse(process.argv[2])).switches(${JSON.stringify(id)});
    const shown = await offered.propose(offered.rows[0].ref, async (m, p, g, input, s, dispatch) => { await null; dispatch(() => {}); return { skill: JSON.parse(input).skill, member: true }; }, new AbortController().signal);
    // Another write stops after changing the record of yeses, cannot put it back, and then a yes is taken back.
    const ledger = path.join(home, "approvals.json");
    fs.writeFileSync(ledger, JSON.stringify({ version: 1, approvals: [{ id: "a", packId: "matt", kind: "server", config: "c", key: "a", hash: "h", at: "2026-01-01T00:00:00Z" }] }));
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => { if (String(to) === ledger && path.basename(String(from)).startsWith(".plugin-backup-")) throw new Error("blocked"); rename(from, to); };
    assert.throws(() => withPluginWrites(home, () => {
      const staged = path.join(home, "next.json");
      fs.writeFileSync(staged, JSON.stringify({ version: 1, approvals: [] }));
      replacePluginPath(ledger, staged, { expected: writeDigest(ledger) });
      throw new Error("a later step failed");
    }), /blocked|recovery/);
    assert.equal(releasePluginRecovery(home, ledger, "all"), true);
    fs.renameSync = rename;
    const state = () => [".plugin-write.json", "approvals.json", "plugin-history.json", process.argv[3]].map((name) => fs.readFileSync(path.resolve(home, name), "utf8"));
    const before = state();
    assert.equal(JSON.parse(before[0]).refresh, true);
    assert.throws(() => shown.apply(), /Finish interrupted library recovery/);
    assert.deepEqual(state(), before);
  `;
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", script, made.home, JSON.stringify(made.homes), made.file], { env: { ...made.env, PATH: "", PACKDECK_REGISTER_CLI: "0" }, encoding: "utf8", timeout: 30_000 });
  assert.equal(child.status, 0, child.stderr);
});

// Intent: "Cover ... CLI journeys"; the CLI inspects, pauses, resumes, revokes, undoes and restores, and never approves.
test("the CLI journey inspects, switches and revokes permission, then undoes and restores without it", only, async (t) => {
  const made = scratch(t);
  made.views.add(switchPackage(made.dir));
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", path.resolve(import.meta.dirname, "../src/cli.ts"), ...args, "--json"], { env: { ...made.env, PATH: "", PACKDECK_REGISTER_CLI: "0" }, encoding: "utf8" }));
  const shown = cli("plugins", "inspect", id);
  assert.deepEqual([shown.approved, shown.binding.file, shown.binding.field], [false, made.file, "skills.disabled"]);
  assert.throws(() => cli("plugins", "on", id));
  made.views.review(id).apply();
  await made.flip("alpha");
  assert.equal(cli("plugins", "off", id).enabled, false);
  assert.equal(cli("plugins", "on", id).enabled, true);
  cli("plugins", "undo");
  assert.equal(made.read(), listed);
  await made.flip("beta");
  assert.equal(cli("plugins", "deny", id).approved, false);
  cli("restore");
  assert.equal(made.read(), listed);
  assert.throws(() => cli("plugins", "on", id));
});

