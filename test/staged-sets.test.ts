import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto, { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { engineFromEnv, openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { parseChangeSet, pluginEffects, readHistory } from "../src/plugins.ts";
import { decideStaged, listStaged, readStaged, stageSet, STAGED_LIMITS, stagedDir } from "../src/staged-sets.ts";
import { loadProfiles, PackdeckError } from "../src/store.ts";
import { canLinkFiles } from "./link-swap.ts";
import { plainFolder } from "./scratch-folder.ts";

// Intent: the person's own coding agent writes a change set and runs packdeck plugins stage <file>. The staged set is
// kept as an agent-made record and shows on the app's change card; only the person's Apply in the app applies it, and
// Undo takes it back. A staged set changes nothing until Apply, and one that touches the locked core is refused.

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "..", "src", "cli.ts");
const DAILY_SET = { title: "Daily with tdd, no Grok Build Send", operations: [{ op: "add-member", profile: "profile:Daily", pack: "pack:matt", skill: "tdd" }, { op: "switch", id: "route:grok", enabled: false }] };

// Scratch Packdeck and agent homes that the real command line and the engine share, a library pack and a profile.
// The engine's network asks nothing of the computer's: every lookup is recorded in looked and fails.
function scratch(t: import("node:test").TestContext) {
  const root = plainFolder("packdeck-staged-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  // HOME too, so no agent folder of the computer running the tests is scanned or written.
  const env = { ...process.env, HOME: root, USERPROFILE: root, PACKDECK_HOME: path.join(root, "packdeck"), PACKDECK_CLAUDE_HOME: path.join(root, "claude"), PACKDECK_CODEX_HOME: path.join(root, "codex"), PACKDECK_GEMINI_HOME: path.join(root, "gemini"), PACKDECK_GROK_HOME: path.join(root, "grok"), PACKDECK_AGENTS_SKILLS: path.join(root, "agents"), PACKDECK_GEMINI_SKILLS: path.join(root, "gemini-skills"), PACKDECK_REGISTER_CLI: "0" };
  const home = env.PACKDECK_HOME;
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
  assert.equal(run("add", path.join(here, "fixtures", "matt")).status, 0);
  assert.equal(run("profile", "create", "Daily").status, 0);
  const looked: string[] = [];
  const engine = engineFromEnv(env, { lookup: async (host) => { looked.push(host); throw new Error("no network in tests"); } });
  const write = (name: string, value: unknown) => {
    const file = path.join(root, "work", name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n");
    return file;
  };
  // Every file under the scratch homes but the staged sets' own folder, the agent's working folder and the write lock.
  const hashes = () => {
    const out: Record<string, string> = {};
    const walk = (dir: string) => {
      for (const entry of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
        const file = path.join(dir, entry.name);
        if (file === stagedDir(home) || file === path.join(root, "work") || entry.name === ".write-lock") continue;
        if (entry.isDirectory()) walk(file);
        else out[path.relative(root, file)] = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
      }
    };
    walk(root);
    return out;
  };
  const panel = createPanelRequests(engine) as unknown as Record<string, (input?: unknown) => any>;
  return { root, home, env, run, engine, write, hashes, panel, looked };
}

const plugin = (engine: ReturnType<typeof engineFromEnv>, id: string) => engine.plugins.list().find((item) => item.id === id);
const members = (home: string) => loadProfiles(home).find((profile) => profile.name === "Daily")!.members.map((member) => member.skillName);

test("packdeck plugins stage keeps an agent-made set and changes nothing else until the app's Apply", (t) => {
  const { home, run, engine, write, hashes } = scratch(t);
  const file = write("set.json", DAILY_SET);
  const before = hashes();
  const staged = run("plugins", "stage", file, "--json");
  assert.equal(staged.status, 0, staged.stderr);
  const answer = JSON.parse(staged.stdout);
  assert.deepEqual(answer.steps, ["Add pack:matt/tdd to profile:Daily", "Switch route:grok off"]);
  assert.equal(answer.title, DAILY_SET.title);
  assert.equal(answer.changed, false);
  assert.deepEqual(hashes(), before, "staging writes nothing outside its own folder");
  assert.equal(plugin(engine, "route:grok")!.enabled, true);
  assert.deepEqual(members(home), []);
  assert.deepEqual(engine.plugins.history().sets, []);
  const [record] = listStaged(home);
  assert.equal(record.id, answer.staged);
  assert.equal(record.agentMade, true);
  assert.equal(record.name, "set.json");
  assert.equal(record.file, fs.readFileSync(file, "utf8"));
  assert.deepEqual(record.set, DAILY_SET);
  assert.equal(record.decision, undefined);
  assert.deepEqual(fs.readdirSync(stagedDir(home)), [`${answer.staged}.json`]);

  // Without --json the command says nothing changed and where the person applies it.
  const plain = run("plugins", "stage", write("again.json", DAILY_SET));
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stderr, /^Nothing has changed yet\. The set waits on the change card in Packdeck's Plugins view until the person presses Apply there/);
  assert.deepEqual(hashes(), before);
});

test("a staged set that touches the locked core, or any locked record, is refused whole and keeps nothing", (t) => {
  const { home, run, write, hashes } = scratch(t);
  const before = hashes();
  const valid = { op: "switch", id: "view:studio", enabled: false };
  for (const [operation, reason] of [
    [{ op: "switch", id: "core:library", enabled: false }, "core:library is locked and is never changed by a set"],
    [{ op: "switch", id: "core:consent", enabled: false }, "core:consent is locked and is never changed by a set"],
    [{ op: "set", id: "core:journal", key: "text", value: "x" }, "core:journal is locked and is never changed by a set"],
    [{ op: "remove", id: "core:blockers" }, "core:blockers: locked"],
    [{ op: "switch", id: "warning:hook", enabled: false }, "warning:hook is locked and is never changed by a set"],
    [{ op: "switch", id: "view:plugins", enabled: false }, "view:plugins is locked and is never changed by a set"],
  ] as const) {
    const refused = run("plugins", "stage", write("locked.json", { operations: [valid, operation] }));
    assert.equal(refused.status, 4, `${operation.id} is refused`);
    assert.equal(refused.stderr.trim(), `the set is refused, so nothing was staged: operation 2: ${reason}`);
    assert.equal(refused.stdout, "");
  }
  assert.equal(fs.existsSync(stagedDir(home)), false, "a refused set keeps no record");
  assert.deepEqual(hashes(), before);
  // A file that is not a change set is refused the same way.
  for (const [text, reason] of [["not json", "the change set file is not valid JSON"], [JSON.stringify({ operations: [valid], extra: 1 }), /unknown field|extra/]] as const) {
    const refused = run("plugins", "stage", write("bad.json", text));
    assert.equal(refused.status, 64);
    assert.match(refused.stderr, typeof reason === "string" ? new RegExp(`^${reason}`) : reason);
  }
  assert.equal(fs.existsSync(stagedDir(home)), false);
});

test("only the app's Apply applies a staged set: no command, no call without the person mark and no stale check changes anything", async (t) => {
  const { home, run, engine, write, hashes, panel } = scratch(t);
  const file = write("set.json", DAILY_SET);
  const id = JSON.parse(run("plugins", "stage", file, "--json").stdout).staged;
  const before = hashes();
  const shown = panel["packdeck.plugins.staged.check"]({ id });
  assert.equal(shown.ok, true);
  assert.match(shown.digest, /^[0-9a-f]{64}$/);

  // The engine's own call without the person mark, as the command line would make it.
  assert.throws(() => engine.stagedSets.decide({ id, decision: "apply", digest: shown.digest }), /a staged set is applied only by the person's Apply in Packdeck's Plugins view/);
  // Apply needs the digest of the check that was shown.
  await assert.rejects(async () => panel["packdeck.plugins.staged.decide"]({ id, decision: "apply" }), /Apply needs the digest of the check that was shown/);
  // No plugins command reaches a staged set by its id.
  for (const args of [["plugins", "apply", id], ["plugins", "on", id], ["plugins", "off", id], ["plugins", "stage", id]]) assert.notEqual(run(...args).status, 0, args.join(" "));
  assert.deepEqual(hashes(), before);
  assert.equal(readStaged(home, id).decision, undefined);

  // The Daily profile changed after the card's check: Apply with the digest the card showed refuses, nothing changes,
  // and the set waits again.
  engine.addToProfile("Daily", "matt", "grill-with-docs");
  const changed = hashes();
  assert.notEqual(panel["packdeck.plugins.staged.check"]({ id }).digest, shown.digest);
  await assert.rejects(async () => panel["packdeck.plugins.staged.decide"]({ id, decision: "apply", digest: shown.digest }), /differs from what was shown, so nothing changed/);
  assert.deepEqual(hashes(), changed);
  assert.equal(readStaged(home, id).decision, undefined);
  engine.removeFromProfile("Daily", "matt", "grill-with-docs");
  assert.deepEqual(members(home), []);

  // The app's Apply, with the check it showed.
  const applied = panel["packdeck.plugins.staged.decide"]({ id, decision: "apply", digest: panel["packdeck.plugins.staged.check"]({ id }).digest });
  assert.deepEqual(applied.applied.steps, ["Add pack:matt/tdd to profile:Daily", "Switch route:grok off"]);
  assert.equal(applied.staged.decision, "applied");
  assert.equal(applied.staged.history, applied.applied.id);
  assert.equal(plugin(engine, "route:grok")!.enabled, false);
  assert.deepEqual(members(home), ["tdd"]);
  assert.deepEqual(engine.plugins.history().sets.map((set: { title?: string }) => set.title), [DAILY_SET.title]);
  // A second press finds the choice made and changes nothing.
  const after = hashes();
  assert.throws(() => panel["packdeck.plugins.staged.decide"]({ id, decision: "apply", digest: shown.digest }), /you already chose what to do with this staged set/);
  assert.deepEqual(hashes(), after);
});

test("Undo takes an applied staged set back byte for byte, Discard and Close change nothing else", (t) => {
  const { home, run, engine, write, hashes, panel } = scratch(t);
  const first = JSON.parse(run("plugins", "stage", write("set.json", DAILY_SET), "--json").stdout).staged;
  const second = JSON.parse(run("plugins", "stage", write("other.json", { title: "Quiet", operations: [{ op: "switch", id: "view:studio", enabled: false }] }), "--json").stdout).staged;
  assert.deepEqual(panel["packdeck.plugins.staged"]().map((item: { id: string }) => item.id).sort(), [first, second].sort());
  const before = hashes();

  assert.deepEqual(panel["packdeck.plugins.staged.decide"]({ id: second, decision: "discard" }), {});
  assert.deepEqual(hashes(), before, "Discard changes nothing");
  assert.deepEqual(listStaged(home).map((item) => item.id), [first]);

  panel["packdeck.plugins.staged.decide"]({ id: first, decision: "apply", digest: panel["packdeck.plugins.staged.check"]({ id: first }).digest });
  assert.notDeepEqual(hashes(), before);
  const undone = panel["packdeck.plugins.staged.undo"]({ id: first });
  assert.equal(undone.staged.decision, "undone");
  assert.deepEqual(hashes(), before, "Undo puts every file back");
  assert.equal(plugin(engine, "route:grok")!.enabled, true);
  assert.throws(() => panel["packdeck.plugins.staged.undo"]({ id: first }), /only an applied staged set can be undone/);

  panel["packdeck.plugins.staged.close"]({ id: first });
  assert.deepEqual(listStaged(home), []);
  assert.deepEqual(hashes(), before, "Close changes nothing else");
  assert.throws(() => panel["packdeck.plugins.staged.decide"]({ id: first, decision: "discard" }), /no such staged set/);
  assert.match(panel["packdeck.plugins.staged.check"]({ id: "../plugins" }).refusals[0].text, /invalid staged set id/);
});

// Intent (a stopped Apply leaves a staged set you cannot review again): what is left of the set decides, not the error's words.
test("Apply that stops after the set took effect keeps the set off the card's choices, and one that left nothing puts the choice back", (t) => {
  const { home, engine } = scratch(t);
  const checked = engine.plugins.check(DAILY_SET);
  const record = stageSet(home, { name: "set.json", file: JSON.stringify(DAILY_SET), set: parseChangeSet(DAILY_SET), checked });
  const recorded = path.join(home, "staged-sets", `${record.id}.json`);
  const waiting = fs.readFileSync(recorded);
  const decide = (apply: () => never) => decideStaged(home, { id: record.id, decision: "apply", person: true }, apply);
  assert.throws(() => decide(() => { throw new Error("the disk went away"); }), /^Error: the disk went away$/);
  assert.equal(readStaged(home, record.id).decision, undefined);
  const unknown = decide(() => {
    engine.plugins.apply(DAILY_SET, checked.digest);
    throw new Error("the disk went away");
  });
  assert.match(unknown.warning!, /^Packdeck could not confirm that the set was applied\. Check its History\. the disk went away$/);
  assert.equal(readStaged(home, record.id).decision, "unconfirmed");
  assert.throws(() => decideStaged(home, { id: record.id, decision: "apply", person: true }, () => { throw new Error("never called"); }), /you already chose/);
  // Then the disk refuses more than the write that stopped Apply: History cannot be read, or the choice cannot be put back.
  for (const [method, name] of [["readFileSync", "plugin-history.json"], ["renameSync", `${record.id}.json`]] as const) {
    fs.writeFileSync(recorded, waiting);
    const real = fs[method] as (...args: unknown[]) => unknown;
    const closed = decide(() => {
      t.mock.method(fs, method, (...args: unknown[]) => {
        if (args.some((arg) => typeof arg === "string" && path.basename(arg) === name)) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
        return real(...args);
      });
      throw new Error("the disk went away");
    });
    t.mock.restoreAll();
    assert.match(closed.warning!, /the disk went away$/, "the card is told why Apply stopped");
    assert.equal(readStaged(home, record.id).decision, "unconfirmed");
  }
});

test("a staged set expires a day after it was staged, and at most twenty wait at once", (t) => {
  const { home, engine } = scratch(t);
  const checked = engine.plugins.check(DAILY_SET);
  const at = Date.parse("2026-12-01T09:00:00Z");
  const stage = (now: number) => stageSet(home, { name: "set.json", file: "{}", set: parseChangeSet(DAILY_SET), checked }, now);
  const kept = stage(at);
  assert.deepEqual(listStaged(home, at + STAGED_LIMITS.lifetimeMs).map((item) => item.id), [kept.id]);
  assert.throws(() => decideStaged(home, { id: kept.id, decision: "apply", person: true }, () => { throw new Error("never called"); }, at + STAGED_LIMITS.lifetimeMs + 1), /no such staged set; it was discarded, closed or expired/);
  assert.deepEqual(fs.readdirSync(stagedDir(home)), [], "the expired record is removed");

  const waiting = Array.from({ length: STAGED_LIMITS.waiting }, () => stage(at));
  assert.throws(() => stage(at), { message: "20 staged sets already wait in Packdeck's Plugins view; the person applies or discards one there before another is staged" });
  assert.equal(listStaged(home, at).length, STAGED_LIMITS.waiting);
  decideStaged(home, { id: waiting[0].id, decision: "discard" }, () => { throw new Error("never called"); }, at);
  assert.ok(stage(at).id);
  // A file larger than the card shows is refused.
  assert.throws(() => stageSet(home, { name: "big.json", file: "x".repeat(STAGED_LIMITS.fileBytes + 1), set: parseChangeSet(DAILY_SET), checked }, at), /a staged change set file is at most 64 KB/);
});

test("stage refuses an oversized file or a full card before it reads the set or fetches a logo, and Apply without the person mark before the write lock", async (t) => {
  const { home, engine, looked } = scratch(t);
  const logo = { operations: [{ op: "set", id: "agent:helper", key: "logo", value: "https://logos.example/helper.png" }] };
  const big = JSON.stringify(logo) + " ".repeat(STAGED_LIMITS.fileBytes);
  await assert.rejects(engine.stagedSets.stage({ name: "big.json", text: big }), { message: "a staged change set file is at most 64 KB" });
  await assert.rejects(engine.stagedSets.stage({ name: "big.json", text: "not json" + " ".repeat(STAGED_LIMITS.fileBytes) }), { message: "a staged change set file is at most 64 KB" });
  const checked = engine.plugins.check(DAILY_SET);
  for (let i = 0; i < STAGED_LIMITS.waiting; i++) stageSet(home, { name: "set.json", file: "{}", set: parseChangeSet(DAILY_SET), checked });
  await assert.rejects(engine.stagedSets.stage({ name: "logo.json", text: JSON.stringify(logo) }), { message: /^20 staged sets already wait in Packdeck.s Plugins view/ });
  assert.deepEqual(looked, [], "no logo link was looked up");
  assert.equal(listStaged(home).length, STAGED_LIMITS.waiting);
  // The person mark is asked for before the write lock is taken: while another live process holds the lock, a call
  // without the mark is still refused for the mark, and one with it finds the library busy.
  const lock = path.join(home, ".write-lock");
  fs.mkdirSync(lock);
  try {
    fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify({ pid: process.ppid }));
    const id = listStaged(home)[0].id;
    assert.throws(() => engine.stagedSets.decide({ id, decision: "apply", digest: "0".repeat(64) }), { message: "a staged set is applied only by the person's Apply in Packdeck's Plugins view" });
    assert.throws(() => engine.stagedSets.decide({ id, decision: "apply", digest: "0".repeat(64), person: true }), /^Error: Packdeck is writing this library; try again/);
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
});

test("a staged record is read only from a plain file whose every field is as Packdeck writes it", (t) => {
  const { root, home, engine } = scratch(t);
  const at = Date.parse("2026-12-01T09:00:00Z");
  const good = stageSet(home, { name: "set.json", file: "{}", set: parseChangeSet(DAILY_SET), checked: engine.plugins.check(DAILY_SET) }, at);
  const plant = (changes: Record<string, unknown>) => {
    const id = crypto.randomUUID();
    fs.writeFileSync(path.join(stagedDir(home), `${id}.json`), JSON.stringify({ ...good, id, ...changes }));
    return id;
  };
  const planted = [
    plant({ decision: "applied", decidedAt: "soon", history: "h" }),
    plant({ decision: "applied" }),
    plant({ decidedAt: "2026-12-01T10:00:00Z" }),
    plant({ decision: "applied", decidedAt: "2026-12-01T10:00:00Z", history: 7 }),
    plant({ checked: { ok: true } }),
    plant({ checked: { ...good.checked, steps: [{ text: "x" }] } }),
    plant({ checked: { ...good.checked, refusals: [{ n: "1", text: "x" }] } }),
    plant({ checked: { ...good.checked, note: 3 } }),
  ];
  assert.equal(planted.length, 8);
  // A record outside the folder, reached through a link, and a folder named like a record.
  const outside = path.join(root, "outside.json");
  const linked = crypto.randomUUID();
  fs.writeFileSync(outside, JSON.stringify({ ...good, id: linked }));
  const link = canLinkFiles(t, root) ? path.join(stagedDir(home), `${linked}.json`) : undefined;
  if (link) fs.symlinkSync(outside, link);
  const folder = path.join(stagedDir(home), `${crypto.randomUUID()}.json`);
  fs.mkdirSync(folder);
  assert.deepEqual(listStaged(home, at).map((item) => item.id), [good.id]);
  for (const id of [...planted, linked]) assert.throws(() => readStaged(home, id, at), /no such staged set/);

  // Past every lifetime the unreadable records go, while the link, what it points to and the folder stay untouched.
  assert.deepEqual(listStaged(home, Date.now() + 2 * STAGED_LIMITS.lifetimeMs), []);
  assert.deepEqual(fs.readdirSync(stagedDir(home)).sort(), [path.basename(folder), ...(link ? [path.basename(link)] : [])].sort());
  assert.equal(JSON.parse(fs.readFileSync(outside, "utf8")).id, linked);
  assert.ok(fs.statSync(folder).isDirectory());
});

// Formal verification, bounded check. Rule: a staged set changes the plugin list, profiles, History or agent settings
// only when the person's Apply in the app (the person mark and the digest of the check the card shows) lands on an
// undecided set, or Undo lands on the set that Apply made; staging, a refused locked-core set, Apply without the person
// mark or with another check's digest, Discard, a second press and Undo of anything else change nothing. Every
// sequence of up to four events runs on a fresh library through the engine's own calls; the expected state comes from
// a small record of the events, not from Packdeck's code.
test("bounded: only the person's Apply on a waiting staged set, or Undo of what it applied, changes anything", async (t) => {
  type Event = "stage" | "stage locked" | "apply" | "apply without the person mark" | "apply another check" | "discard" | "undo";
  const events: Event[] = ["stage", "stage locked", "apply", "apply without the person mark", "apply another check", "discard", "undo"];
  const GROK_OFF = { title: "Stop sending through Grok Build", operations: [{ op: "switch", id: "route:grok", enabled: false }] };
  const LOCKED = { title: "Switch the library off", operations: [{ op: "switch", id: "core:library", enabled: false }] };
  const sequences: Event[][] = [];
  const grow = (prefix: Event[]) => { if (prefix.length) sequences.push(prefix); if (prefix.length < 4) for (const event of events) grow([...prefix, event]); };
  grow([]);
  assert.equal(sequences.length, 7 + 49 + 343 + 2401);
  const base = plainFolder("packdeck-staged-bounded-");
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  let applies = 0;
  let undos = 0;
  for (const [n, sequence] of sequences.entries()) {
    const root = path.join(base, String(n));
    const homes = { packdeck: path.join(root, "packdeck"), claude: path.join(root, "claude"), codex: path.join(root, "codex"), gemini: path.join(root, "gemini"), grok: path.join(root, "grok"), skillRoots: [], userHome: root };
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false, accountsHome: path.join(root, "accounts"), agy: () => null, network: { lookup: async () => { throw new Error("no network in tests"); } } });
    const home = homes.packdeck;
    // Every file but the staged sets' own folder and the write lock.
    const written = () => {
      const out: Record<string, string> = {};
      const walk = (dir: string) => {
        for (const entry of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
          const file = path.join(dir, entry.name);
          if (file === stagedDir(home) || entry.name === ".write-lock") continue;
          if (entry.isDirectory()) walk(file);
          else out[path.relative(root, file)] = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
        }
      };
      walk(root);
      return out;
    };
    const name = sequence.join(", ");
    // The record: each kept staged set and what the person chose, and the History the presses made.
    const staged: Array<{ id: string; decision?: "applied" | "undone" | "discarded"; history?: string }> = [];
    const history: Array<{ id: string; grokOffBefore: boolean }> = [];
    let grokOff = false;
    for (const [step, event] of sequence.entries()) {
      const at = `${name} (event ${step + 1})`;
      const before = written();
      const target = staged.at(-1);
      const id = target?.id ?? "00000000-0000-4000-8000-000000000000";
      const waiting = target !== undefined && target.decision === undefined;
      if (event === "stage" || event === "stage locked") {
        if (event === "stage") staged.push({ id: (await engine.stagedSets.stage({ name: "set.json", text: JSON.stringify(GROK_OFF) })).id });
        else await assert.rejects(engine.stagedSets.stage({ name: "locked.json", text: JSON.stringify(LOCKED) }), /^PackdeckError: the set is refused, so nothing was staged: operation 1: core:library is locked/, at);
        assert.deepEqual(written(), before, at);
      } else if (event === "undo") {
        if (target?.decision !== "applied") {
          assert.throws(() => engine.stagedSets.undo({ id }), at);
          assert.deepEqual(written(), before, at);
        } else {
          engine.stagedSets.undo({ id });
          const undone = history.pop()!;
          assert.equal(undone.id, target.history, at);
          grokOff = undone.grokOffBefore;
          target.decision = "undone";
          undos += 1;
        }
      } else if (event === "discard") {
        if (waiting) {
          engine.stagedSets.decide({ id, decision: "discard" });
          target.decision = "discarded";
        } else assert.throws(() => engine.stagedSets.decide({ id, decision: "discard" }), at);
        assert.deepEqual(written(), before, at);
      } else {
        const digest = event === "apply another check" || !waiting ? "0".repeat(64) : engine.stagedSets.check({ id }).digest;
        const person = event === "apply without the person mark" ? {} : { person: true };
        if (event !== "apply" || !waiting) {
          assert.throws(() => engine.stagedSets.decide({ id, decision: "apply", digest, ...person }), at);
          assert.deepEqual(written(), before, at);
        } else {
          const applied = engine.stagedSets.decide({ id, decision: "apply", digest, ...person });
          history.push({ id: applied.applied!.id, grokOffBefore: grokOff });
          grokOff = true;
          target.decision = "applied";
          target.history = applied.applied!.id;
          applies += 1;
        }
      }
      assert.equal(pluginEffects(home).off.has("route:grok"), grokOff, at);
      assert.deepEqual(readHistory(home).sets.map((entry) => entry.id), history.map((entry) => entry.id), at);
      // Sets staged within the same millisecond have no order of their own, so both sides are compared by id.
      const byId = (a: [string, unknown], b: [string, unknown]) => a[0].localeCompare(b[0]);
      assert.deepEqual(listStaged(home).map((item): [string, unknown] => [item.id, item.decision]).sort(byId), staged.filter((item) => item.decision !== "discarded").map((item): [string, unknown] => [item.id, item.decision]).sort(byId), at);
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
  // The record lets 238 Applies and 24 Undos through across the sequences, so both kinds of change were reached.
  assert.deepEqual({ applies, undos }, { applies: 238, undos: 24 });
});
