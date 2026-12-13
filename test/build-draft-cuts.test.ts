import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { engineFromEnv } from "../src/engine.ts";
import { SKILL, tree, workspace } from "./build-draft-fixture.ts";
import { deadHolder } from "./dead-holder.ts";

// The checks take the library lock, recover a stopped writer and save draft.json, so they run on a copy of the draft
// in a library of its own: the draft itself goes on to the next step exactly as the cut left it. These tests save
// no packs, so the copy needs only the draft.
function usableOnCopy(env: Record<string, string | undefined>, id: string, label: string): void {
  const copy = fs.mkdtempSync(path.join(path.dirname(env.PACKDECK_HOME!), "copy-"));
  try {
    fs.cpSync(path.join(env.PACKDECK_HOME!, "drafts", id), path.join(copy, "drafts", id), { recursive: true });
    assert.equal((engineFromEnv({ ...env, PACKDECK_HOME: copy }).check(id) as { blocked: boolean }).blocked, false, label);
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

// Intent: the review of the AI build part asked that a validate stopped on either side of the draft.json save, its
// one commit point, never loses the last good preview. Rule: a validate that fails at any one file-system step, or
// stops there as a killed process would, leaves the draft holding its earlier preview or the new one, whole and
// usable, and the next validate leaves only the record and its current files. A validate makes about a dozen
// file-system writes, so every stop point is tried on the real engine rather than a sample.
const MUTATORS = ["mkdirSync", "mkdtempSync", "writeFileSync", "renameSync", "rmSync", "unlinkSync", "rmdirSync", "copyFileSync", "cpSync", "chmodSync"] as const;

// Counts file-system writes into the drafts folder and fails write number `at`: only that one when the step fails;
// when the process stops there, every later write anywhere fails too. The library lock's own writes are not counted:
// a lock left by a failed release is the lock's own concern, and one left by a stopped process is recovered below.
function interrupt(drafts: string, at: number | null, mode: "fails" | "stops") {
  const originals = Object.fromEntries(MUTATORS.map((name) => [name, fs[name]]));
  let calls = 0;
  for (const name of MUTATORS) {
    (fs as Record<string, unknown>)[name] = (...args: unknown[]) => {
      const counted = path.resolve(String(args[0])).startsWith(drafts + path.sep);
      if (counted) calls += 1;
      if (at !== null && ((counted && calls === at) || (mode === "stops" && calls >= at))) throw Object.assign(new Error(`EIO: interrupted, ${String(args[0])}`), { code: "EIO" });
      return (originals[name] as (...values: unknown[]) => unknown)(...args);
    };
  }
  return { calls: () => calls, restore: () => Object.assign(fs, originals) };
}

test("a validate stopped or failing at any file-system step keeps the earlier preview or the new one whole, and the next validate cleans up", (t) => {
  const { env, engine } = workspace(t);
  const reply = (round: number) => JSON.stringify({ name: "notes", description: `Round ${round}.`, files: [{ path: "notes/SKILL.md", text: SKILL }, { path: "notes/reference/round.md", text: `Round ${round}.\n` }] });
  const start = (earlier: boolean) => {
    const id = (engine.stageBuild("Keep notes", [], "skill") as { id: string }).id;
    if (earlier) engine.validateDraft(id, reply(1));
    return { id, folder: path.join(env.PACKDECK_HOME, "drafts", id) };
  };
  const drafts = path.resolve(env.PACKDECK_HOME, "drafts");
  let tried = 0;
  for (const earlier of [false, true]) {
    const measured = start(earlier);
    const probe = interrupt(drafts, null, "fails");
    try { engine.validateDraft(measured.id, reply(2)); } finally { probe.restore(); }
    const steps = probe.calls();
    assert.ok(steps >= 4, `a validate made ${steps} writes`);
    for (const mode of ["fails", "stops"] as const) {
      for (let at = 1; at <= steps; at += 1) {
        const label = `${earlier ? "with" : "without"} an earlier preview, ${mode} at write ${at} of ${steps}`;
        const { id, folder } = start(earlier);
        const stop = interrupt(drafts, at, mode);
        // A failure after the save may be passed over, since the new preview is already whole.
        try { engine.validateDraft(id, reply(2)); } catch (error) { assert.match((error as Error).message, /^(?:invalid reply: )?this computer cannot [^()]+ \(EIO\)$/, label); } finally { stop.restore(); }
        // A stopped process leaves its library lock behind, naming a process that is no longer running.
        const owner = path.join(env.PACKDECK_HOME, ".write-lock", "owner.json");
        if (mode === "stops" && fs.existsSync(owner)) fs.writeFileSync(owner, JSON.stringify({ pid: deadHolder() }));
        const record = JSON.parse(fs.readFileSync(path.join(folder, "draft.json"), "utf8"));
        const round = record.preview ? record.preview.description : null;
        assert.ok((earlier ? ["Round 1.", "Round 2."] : [null, "Round 2."]).includes(round), `${label}: preview ${round}`);
        if (round !== null) {
          assert.equal(tree(path.join(folder, record.preview.filesFolder)).get("notes/reference/round.md"), `${round}\n`, label);
          usableOnCopy(env, id, label);
        }
        engine.validateDraft(id, reply(3));
        const kept = JSON.parse(fs.readFileSync(path.join(folder, "draft.json"), "utf8")).preview.filesFolder;
        assert.deepEqual(fs.readdirSync(folder).sort(), ["draft.json", kept].sort(), label);
        engine.cancelDraft(id);
        tried += 1;
      }
    }
  }
  assert.ok(tried >= 16, `tried ${tried} stop points`);
});

// The order-of-events spec of the same design, written from the rule rather than read from the code: a validate
// writes its revision folder, saves a copy of the record and renames it over draft.json (the one commit point), then
// removes every other folder and record copy, the earlier preview and what an earlier stopped validate left among
// them. A failed step before the commit removes the new folder and its own copy; a stopped process does nothing
// more. Every order of up to three validates, each whole or cut at any of its steps, failing or stopped, is
// explored and the rule checked after each.
type SpecState = { record: string | null; folders: Map<string, "partial" | "whole">; copies: Set<string> };
type Cut = { at: number; mode: "fails" | "stops" } | null;
// The breaks this spec must catch: the record saved before the files are whole, and leftovers removed before the
// commit, as an earlier design did, so a validate refused before its commit changes what an earlier one left.
type Break = "record-first" | "cleanup-first" | null;

function specValidate(state: SpecState, name: string, cut: Cut, broken: Break = null): { state: SpecState; steps: number; committed: boolean } {
  const next: SpecState = { record: state.record, folders: new Map(state.folders), copies: new Set(state.copies) };
  const leftovers = [
    ...[...state.folders.keys()].filter((folder) => folder !== state.record).map((folder) => ({ act: () => { next.folders.delete(folder); } })),
    ...[...state.copies].map((item) => ({ act: () => { next.copies.delete(item); } })),
  ];
  const earlier = state.record;
  const retire = earlier ? [{ act: () => { next.folders.delete(earlier); } }] : [];
  const steps: { act: () => void; commit?: boolean }[] = [];
  if (broken === "cleanup-first") steps.push(...leftovers);
  steps.push({ act: () => next.folders.set(name, "partial") });
  const write = { act: () => next.folders.set(name, "whole") };
  let made = false;
  const copy = `${name}.tmp`;
  const save = [{ act: () => { next.copies.add(copy); made = true; } }, { act: () => { next.record = name; next.copies.delete(copy); }, commit: true }];
  steps.push(...(broken === "record-first" ? [...save, { act: () => {} }, write] : [{ act: () => {} }, write, ...save]));
  steps.push(...(broken === "cleanup-first" ? retire : [...leftovers, ...retire]));
  let committed = false;
  for (let index = 0; index < steps.length; index += 1) {
    if (cut && cut.at === index + 1) {
      // A failed step is undone where the code undoes it: the copy of the record, then the new folder.
      if (cut.mode === "fails" && !committed) {
        if (made) next.copies.delete(copy);
        next.folders.delete(name);
      }
      return { state: next, steps: steps.length, committed };
    }
    steps[index].act();
    if (steps[index].commit) committed = true;
  }
  return { state: next, steps: steps.length, committed };
}

function specOrders(broken: Break): { orders: number; failures: string[] } {
  const failures: string[] = [];
  let orders = 0;
  const explore = (state: SpecState, depth: number, trail: string[], previous: string | null) => {
    // The rule after any validate, whole or cut: the record names a whole folder, the earlier one or the new one.
    if (state.record !== null && state.folders.get(state.record) !== "whole") failures.push(`${trail.join(", ")}: record names a ${state.folders.get(state.record) ?? "missing"} folder`);
    // A whole validate after any of them leaves only the record and its folder.
    const after = specValidate(state, `v${depth}-clean`, null, broken).state;
    orders += 1;
    if (after.copies.size > 0 || [...after.folders.keys()].join() !== after.record) failures.push(`${trail.join(", ")}, then a whole validate: leaves ${[...after.folders.keys(), ...after.copies].join(" ")}`);
    if (depth === 3) return;
    const name = `v${depth}`;
    const { steps } = specValidate(state, name, null, broken);
    for (const mode of ["fails", "stops"] as const) {
      for (let at = 1; at <= steps; at += 1) {
        const { state: cut, committed } = specValidate(state, name, { at, mode }, broken);
        if (![previous, name].includes(cut.record)) failures.push(`${trail.join(", ")}, ${name} ${mode} at ${at}: record ${cut.record}`);
        // A validate that stops or fails before its commit leaves every folder and record copy that was there before
        // it, as it was.
        if (!committed) {
          const lost = [...state.folders].filter(([folder, kind]) => cut.folders.get(folder) !== kind).map(([folder]) => folder);
          lost.push(...[...state.copies].filter((item) => !cut.copies.has(item)));
          if (lost.length > 0) failures.push(`${trail.join(", ")}, ${name} ${mode} at ${at} before its commit: removed ${lost.join(" ")}`);
        }
        explore(cut, depth + 1, [...trail, `${name} ${mode} at step ${at} of ${steps}`], cut.record);
      }
    }
  };
  const start: SpecState = { record: null, folders: new Map(), copies: new Set() };
  explore(start, 0, ["no preview"], null);
  const earlier = specValidate(start, "first", null, broken).state;
  explore(earlier, 0, ["a preview"], "first");
  return { orders, failures };
}

test("the order-of-events spec of validate keeps a whole preview across any order of up to three cut validates", () => {
  const good = specOrders(null);
  assert.deepEqual(good.failures, []);
  assert.ok(good.orders > 1000, `${good.orders} orders`);
  // The spec can fail: with the record saved before the files are whole, it finds the order that loses the preview,
  // and with leftovers removed before the commit, the order whose refused validate removes what an earlier one left.
  assert.ok(specOrders("record-first").failures.some((failure) => failure.includes("record names a partial folder")));
  assert.ok(specOrders("cleanup-first").failures.some((failure) => failure.includes("before its commit: removed")));
});

// The spec's orders on the real engine: a first validate cut at any write, failing or stopped, then a recovering
// validate cut at any of its own writes, then a whole validate. Each step is checked as in the test above.
test("a validate cut while recovering from an earlier cut validate still keeps a whole preview, and a whole one cleans up", (t) => {
  const { env, engine } = workspace(t);
  const files = (round: number) => [{ path: "notes/SKILL.md", text: SKILL }, { path: "notes/reference/round.md", text: `Round ${round}.\n` }, { path: "notes/reference/guide.md", text: `Guide for round ${round}.\n` }];
  const reply = (round: number) => JSON.stringify({ name: "notes", description: `Round ${round}.`, files: files(round) });
  const whole = (round: number) => new Map([["notes", "<folder>"], ["notes/reference", "<folder>"], ...files(round).map((file) => [file.path, file.text] as [string, string])]);
  const drafts = path.resolve(env.PACKDECK_HOME, "drafts");
  const owner = path.join(env.PACKDECK_HOME, ".write-lock", "owner.json");
  const cut = (id: string, round: number, at: number, mode: "fails" | "stops", label: string) => {
    const stop = interrupt(drafts, at, mode);
    try { engine.validateDraft(id, reply(round)); } catch (error) { assert.match((error as Error).message, /^(?:invalid reply: )?this computer cannot [^()]+ \(EIO\)$/, label); } finally { stop.restore(); }
    if (mode === "stops" && fs.existsSync(owner)) fs.writeFileSync(owner, JSON.stringify({ pid: deadHolder() }));
    return stop.calls();
  };
  const holds = (id: string, folder: string, allowed: (string | null)[], label: string) => {
    const record = JSON.parse(fs.readFileSync(path.join(folder, "draft.json"), "utf8"));
    const round = record.preview ? record.preview.description : null;
    assert.ok(allowed.includes(round), `${label}: preview ${round}`);
    if (round !== null) {
      // Every file of the preview, as that round's reply wrote it, and the checks, run on a copy, read it as unchanged.
      assert.deepEqual(tree(path.join(folder, record.preview.filesFolder)), whole(Number(/\d+/.exec(round)![0])), label);
      usableOnCopy(env, id, label);
    }
    return round;
  };
  let tried = 0;
  for (const earlier of [false, true]) {
    for (const firstMode of ["fails", "stops"] as const) {
      for (let first = 1; ; first += 1) {
        const id = (engine.stageBuild("Keep notes", [], "skill") as { id: string }).id;
        const folder = path.join(drafts, id);
        if (earlier) engine.validateDraft(id, reply(1));
        const prefix = `${earlier ? "with" : "without"} an earlier preview, ${firstMode} at write ${first}`;
        const reached = cut(id, 2, first, firstMode, prefix) >= first;
        const after = holds(id, folder, earlier ? ["Round 1.", "Round 2."] : [null, "Round 2."], prefix);
        const before = tree(folder);
        // Every recovery starts at the same cut, including any dead writer's
        // lock outside drafts. Keep the original paths the draft recorded.
        const checkpoint = path.join(path.dirname(env.PACKDECK_HOME), "checkpoint");
        fs.cpSync(env.PACKDECK_HOME, checkpoint, { recursive: true });
        for (const secondMode of ["fails", "stops"] as const) {
          for (let second = 1; ; second += 1) {
            if (secondMode !== "fails" || second !== 1) {
              fs.rmSync(env.PACKDECK_HOME, { recursive: true });
              fs.cpSync(checkpoint, env.PACKDECK_HOME, { recursive: true });
            }
            const label = `${prefix}, then ${secondMode} at write ${second}`;
            const made = cut(id, 3, second, secondMode, label);
            // A cut before the commit leaves every entry the first cut left, leftovers included, as it was.
            if (holds(id, folder, [after, "Round 3."], label) === after) {
              const now = tree(folder);
              for (const [entry, content] of before) assert.equal(now.get(entry), content, `${label}: ${entry}`);
            }
            engine.validateDraft(id, reply(4));
            const kept = JSON.parse(fs.readFileSync(path.join(folder, "draft.json"), "utf8")).preview.filesFolder;
            assert.deepEqual(fs.readdirSync(folder).sort(), ["draft.json", kept].sort(), label);
            assert.equal((engine.check(id) as { blocked: boolean }).blocked, false, label);
            engine.cancelDraft(id);
            tried += 1;
            if (made < second || !reached) break;
          }
          if (!reached) break;
        }
        fs.rmSync(checkpoint, { recursive: true });
        if (!reached) break;
      }
    }
  }
  assert.ok(tried > 200, `tried ${tried} orders`);
});
