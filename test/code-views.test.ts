// PACK-201: exact, deliberate approval and irreversible withdrawal across the desktop and CLI.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { codeViews } from "../src/code-views.ts";
import { openEngine } from "../src/engine.ts";
import { homesFromEnv } from "../src/paths.ts";
import { builtins } from "../src/plugins.ts";
import { echo, id, localPackage, manifest } from "./local-view-fixture.ts";

const supported = { skip: process.platform !== "linux" || process.arch !== "x64" };
const signal = () => new AbortController().signal;
function setup(t: import("node:test").TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "code-view-"));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const home = path.join(dir, "packdeck");
  const homes = homesFromEnv({ PACKDECK_HOME: home }, dir);
  const engine = openEngine({ home, homes, allowRoots: [dir], registerWithCli: false });
  const views = codeViews(home);
  const source = localPackage(dir);
  const storage = path.join(home, ".code-views");
  const pkg = path.join(storage, "profile-groups.pkg");
  const grant = path.join(storage, "permissions", "profile-groups");
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [path.resolve(import.meta.dirname, "../src/cli.ts"), "plugins", ...args, "--json"], {
    env: { HOME: dir, PACKDECK_HOME: home, PACKDECK_REGISTER_CLI: "0", PATH: "" }, encoding: "utf8", stdio: "pipe",
  }));
  return { home, source, views, engine, pkg, grant, cli };
}

test("accept exactly one bounded local contract and no built-in alias or script", supported, t => {
  const { source, views, cli } = setup(t);
  const file = path.join(source, "manifest.json");
  for (const change of [{ permissions: ["files"] }, { point: "route" }, { destination: "remote" }, { install: "setup" }, { id: "code:Skills" },
    ...builtins().map(p => ({ id: `code:${p.id.split(":")[1]}` }))]) {
    fs.writeFileSync(file, JSON.stringify({ ...manifest, ...change }));
    assert.throws(() => views.add(source));
  }
  fs.writeFileSync(file, JSON.stringify(manifest).replace("{", '{"schema":1,'));
  assert.throws(() => views.add(source));
  fs.writeFileSync(file, JSON.stringify(manifest));
  const extra = path.join(source, "install.sh");
  fs.writeFileSync(extra, "exit 1");
  assert.throws(() => views.add(source));
  fs.unlinkSync(extra);
  fs.linkSync(file, `${source}.link`);
  assert.throws(() => views.add(source));
  fs.unlinkSync(`${source}.link`);
  assert.equal(views.add(source).enabled, false);
  assert.throws(() => views.add(source), /Duplicate/);
  assert.throws(() => cli("on", id, "--yes"));
  assert.throws(() => cli("on", id));
});

test("one-use review binds the installation even after byte rollback, uninstall or scope damage", supported, async t => {
  const { views, source, pkg, grant, home } = setup(t);
  views.add(source);
  const review = views.review(id);
  const original = fs.readFileSync(pkg);
  const record = JSON.parse(original.toString());
  const changed = Buffer.from(echo);
  changed[changed.length - 2] ^= 1;
  fs.writeFileSync(pkg, JSON.stringify({ ...record, module: changed.toString("base64") }));
  assert.throws(review.apply);
  fs.writeFileSync(pkg, original);
  assert.throws(review.apply);
  const second = views.review(id);
  second.apply();
  assert.throws(second.apply);
  const ticket = fs.readFileSync(grant);
  views.deny(id);
  fs.writeFileSync(grant, ticket);
  assert.throws(() => views.switch(id, true));
  for (const key of ["home", "id", "installation", "policy", "digest", "destination", "origin", "permissions"]) {
    views.review(id).apply();
    const prior = JSON.parse(fs.readFileSync(grant, "utf8"));
    prior.scope[key] = "changed";
    fs.writeFileSync(grant, JSON.stringify(prior));
    let calls = 0;
    await assert.rejects(views.open(id, async () => { calls++; return { rows: [] }; }, signal()));
    assert.equal(calls, 0, key);
    assert.equal(codeViews(home).inspect(id).approved, false);
  }
  const last = views.review(id);
  views.remove(id);
  views.add(source);
  assert.throws(last.apply);
  views.review(id).apply();
  fs.writeFileSync(path.join(home, "plugins.json"), JSON.stringify({ version: 1, plugins: [{ id, enabled: true }] }));
  await assert.rejects(views.open(id, async () => ({ rows: [] }), signal()), /Conflicting/);
  assert.equal(views.inspect(id).approved, false);
});

test("only enabled, approved bytes reach dispatch; Off and CLI denial also discard late output", supported, async t => {
  const { home, source, views, cli } = setup(t);
  views.add(source);
  const pack = path.join(home, "library", "matt");
  fs.mkdirSync(pack);
  fs.writeFileSync(path.join(pack, "pack.json"), JSON.stringify({ id: "matt", skills: [{ packId: "matt", name: "tdd", directory: source }] }));
  for (const action of ["none", "pause", "withdraw", "remove", "replace", "library"]) {
    if (!views.inspect(id).approved) views.review(id).apply();
    let dispatch!: (send: () => void) => void;
    let release!: () => void;
    let aborted!: Promise<void>;
    const work = views.open(id, async (bytes, point, generation, input, cancel, send) => {
      assert.deepEqual(bytes, echo);
      assert.equal(point, "view");
      assert.ok(generation > 0n);
      const data = Buffer.from(input).toString();
      assert.match(data, /^\{"rows":\[\{"id":"[a-f0-9]{32}","enabled":false\}\]\}$/);
      dispatch = send!;
      aborted = new Promise(resolve => cancel.addEventListener("abort", () => resolve()));
      await new Promise<void>(resolve => { release = resolve; });
      return JSON.parse(data);
    }, signal());
    if (action === "pause") { views.switch(id, false); views.switch(id, true); }
    if (action === "withdraw") {
      assert.match(cli("deny", id).notice, /not confirmed/);
      await aborted;
    }
    if (action === "remove" || action === "replace") views.remove(id);
    if (action === "replace") { views.add(source); views.review(id).apply(); }
    if (action === "library") fs.rmSync(pack, { recursive: true });
    let sent = false;
    if (action === "none") dispatch(() => { sent = true; });
    else assert.throws(() => dispatch(() => { sent = true; }));
    assert.equal(sent, action === "none");
    release();
    if (action === "none") {
      const result = await work;
      const key = result.items[0].id;
      assert.equal(result.navigate(key).name, "tdd");
      views.switch(id, false);
      await assert.rejects(views.open(id, async () => ({ rows: [] }), signal()));
      views.switch(id, true);
      assert.throws(() => result.navigate(key));
    } else await assert.rejects(work);
    if (action === "remove") views.add(source);
  }
});

test("reject plugin-supplied markup, actions and foreign skill IDs", supported, async t => {
  const { views, source } = setup(t);
  views.add(source);
  views.review(id).apply();
  for (const output of [{ rows: [], html: "<input>" }, { rows: [], apply: true }, { rows: [{ id: "outside", enabled: false }] }]) {
    await assert.rejects(views.open(id, async () => output, signal()));
  }
});

test("Restore withdraws before recovery; damaged History, interrupted cleanup and restart cannot regrant", supported, t => {
  const { home, views, source, cli, engine, grant } = setup(t);
  views.add(source);
  views.review(id).apply();
  fs.writeFileSync(path.join(home, "plugin-history.json"), "{");
  fs.writeFileSync(path.join(home, ".plugin-write.json"), "{");
  assert.equal(cli("deny", id).approved, false);
  assert.equal(codeViews(home).inspect(id).approved, false);
  fs.unlinkSync(path.join(home, ".plugin-write.json"));
  views.review(id).apply();
  fs.writeFileSync(path.join(home, ".plugin-write.json"), "{");
  fs.writeFileSync(path.join(home, "settings.json"), "{");
  assert.throws(() => engine.restore());
  assert.equal(fs.existsSync(grant), false);
  assert.equal(codeViews(home).inspect(id).approved, false);
});

test("every built-in switch: refusal leaves settings alone and Undo restores owned bytes, not grants", supported, t => {
  const { home, source, views, engine } = setup(t);
  views.add(source);
  const settings = path.join(home, "plugins.json");
  const read = () => fs.existsSync(settings) ? fs.readFileSync(settings) : null;
  for (const plugin of [...builtins(), { id, locked: true, kind: "view" }]) {
    views.review(id).apply();
    const before = read();
    const set = { operations: [{ op: "switch", id: plugin.id, enabled: false }] };
    if (plugin.locked || plugin.kind === "prompt") {
      assert.throws(() => engine.plugins.apply(set));
      assert.equal(views.inspect(id).enabled, true);
      views.deny(id);
    } else {
      engine.plugins.apply(set);
      views.switch(id, false);
      views.switch(id, true);
      views.deny(id);
      engine.plugins.undo();
    }
    assert.deepEqual(read(), before, plugin.id);
    assert.equal(codeViews(home).inspect(id).approved, false);
  }
});
test("a failed withdrawal blocks launches even after the storage obstacle disappears", supported, async t => {
  const { views, source, grant, home, engine } = setup(t);
  views.add(source);
  views.review(id).apply();
  const storage = path.dirname(path.dirname(grant));
  const seals = path.join(storage, ".seal-profile-groups");
  for (const file of [seals, grant]) {
    fs.renameSync(file, `${file}.held`);
    fs.mkdirSync(file);
  }
  assert.throws(() => views.deny(id), /not be confirmed/);
  for (const file of [seals, grant]) {
    fs.rmdirSync(file);
    fs.renameSync(`${file}.held`, file);
  }
  assert.throws(() => codeViews(home).review(id), /Repair storage/);
  engine.restore();
  assert.equal(views.inspect(id).approved, false);
});
