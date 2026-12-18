import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { codeViews } from "../src/code-views.ts";
import { openEngine } from "../src/engine.ts";
import { homesFromEnv } from "../src/paths.ts";
import { loadTags } from "../src/store.ts";
import { only, scratch } from "./harness-fixture.ts";
import { id, localPackage } from "./local-view-fixture.ts";

const matt = fileURLToPath(new URL("fixtures/matt/", import.meta.url));
type Engine = ReturnType<typeof openEngine>;
// One operation in a library made for it: act runs it, saved reads back what it wrote, notices drains what its
// caller shows beside the answer.
type Arranged = { home: string; engine: Engine; act: () => unknown; refusal: RegExp; saved: () => unknown; notices: () => string[] };
type Operation = { skip?: boolean; arrange: (t: import("node:test").TestContext, refused: boolean) => Promise<Arranged> };

function library(t: import("node:test").TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-cleanup-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, "packdeck");
  const homes = homesFromEnv({ PACKDECK_HOME: home }, dir);
  const engine = openEngine({ home, homes, allowRoots: [dir], registerWithCli: false });
  return { dir, home, engine };
}

// The CLI's plugins on, off and deny and the desktop's Local code plugins buttons call these.
function codeView(prepare: (views: ReturnType<typeof codeViews>, source: string) => void, act: (views: ReturnType<typeof codeViews>, source: string) => unknown, refusal: RegExp): Operation["arrange"] {
  return async (t) => {
    const { dir, home, engine } = library(t);
    const views = codeViews(home);
    const source = localPackage(dir);
    prepare(views, source);
    const listed = () => views.list().map(({ id, approved, enabled }) => ({ id, approved, enabled }));
    return { home, engine, act: () => act(views, source), refusal, saved: listed, notices: () => views.notices() };
  };
}
const approve = (views: ReturnType<typeof codeViews>, source: string) => {
  views.add(source);
  views.review(id).apply();
};

const operations: Record<string, Operation & { done: unknown; kept: unknown }> = {};
const code = { skip: only.skip };
const off = { id, approved: true, enabled: false };
const on = { id, approved: true, enabled: true };
const added = { id, approved: false, enabled: false };
operations["code view add"] = { ...code, done: [added], kept: [added], arrange: (t, refused) =>
  codeView((views, source) => { if (refused) views.add(source); }, (views, source) => views.add(source), /Duplicate ID/)(t, refused) };
operations["code view approval"] = { ...code, done: [on], kept: [added], arrange: (t, refused) => {
  let review: { apply(): void };
  return codeView((views, source) => {
    views.add(source);
    review = views.review(id);
    if (refused) views.deny(id);
  }, () => review.apply(), /no longer current/)(t, refused);
} };
operations["code view off"] = { ...code, done: [off], kept: [added], arrange: (t, refused) =>
  codeView((views, source) => (refused ? views.add(source) : approve(views, source)), (views) => views.switch(id, false), /Review this installation again/)(t, refused) };
operations["code view on"] = { ...code, done: [on], kept: [], arrange: (t, refused) =>
  codeView((views, source) => {
    if (refused) return;
    approve(views, source);
    views.switch(id, false);
  }, (views) => views.switch(id, true), /Package missing or damaged/)(t, refused) };
operations["code view deny"] = { ...code, done: [added], kept: [on], arrange: (t, refused) =>
  codeView(approve, (views) => views.deny(refused ? "code:Not-A-Name" : id), /Expected a unique code:name/)(t, refused) };
operations["code view remove"] = { ...code, done: [], kept: [on], arrange: (t, refused) =>
  codeView(approve, (views) => views.remove(refused ? "code:missing" : id), /ENOENT/)(t, refused) };

// Turning alpha off for Orbit through an approved skill switch, as the desktop's Apply under a preview does. An
// outside edit after the preview is the refusal: Apply checks the settings file under the lock.
const disabled = (text: string) => (JSON.parse(text) as { skills: { disabled: string[] } }).skills.disabled;
operations["skill switch apply"] = { ...code, done: ["alpha"], kept: ["mine"], arrange: async (t, refused) => {
  const made = scratch(t);
  made.approve();
  const shown = await made.preview("alpha");
  if (refused) fs.writeFileSync(made.file, '{\n  "skills": {\n    "disabled": ["mine"]\n  }\n}\n');
  return { home: made.home, engine: made.engine, act: () => shown.apply(), refusal: /changed/, saved: () => disabled(made.read()), notices: () => made.views.notices() };
} };

// The desktop's Organize library: Check reply keeps the reply for the shown batch, Apply adds the tags picked from it.
async function organizer(t: import("node:test").TestContext) {
  const { dir, home, engine } = library(t);
  engine.add(matt);
  const request = await engine.organizerRequest();
  const [shown, key] = Object.entries(request.ids).find(([, key]) => key === "matt:skills/tdd")!;
  return { dir, home, engine, request, shown, key };
}
operations["organizer check"] = { done: ["testing"], kept: null, arrange: async (t, refused) => {
  const { dir, home, engine, request, shown } = await organizer(t);
  // Replies are kept only in a plain folder of the library. A standard Windows account may not make a symbolic link but
  // may make a junction, which Packdeck refuses the same way; elsewhere Node ignores the type and makes a symbolic link.
  if (refused) {
    fs.mkdirSync(path.join(dir, "elsewhere"));
    fs.symlinkSync(path.join(dir, "elsewhere"), path.join(home, "organizer-replies"), "junction");
  }
  return {
    home, engine, refusal: /not in a plain folder/, notices: () => engine.recoveryNotices(),
    act: () => engine.organizerCheck({ tags: [{ id: shown, add: ["testing"] }], duplicates: [], drift: [] }, request.sha256, 0, request.snapshot),
    saved: async () => (await engine.organizerRequest()).reply?.tags[0]?.add ?? null,
  };
} };
operations["organizer apply"] = { done: { "matt:skills/tdd": ["testing"] }, kept: {}, arrange: async (t, refused) => {
  const { home, engine, request, key } = await organizer(t);
  // One Apply adds at most five tags to a skill.
  const add = refused ? ["one", "two", "three", "four", "five", "six"] : ["testing"];
  return {
    home, engine, refusal: /at most 5 new tags/, notices: () => engine.recoveryNotices(),
    act: () => engine.organizerApply([{ key, add }], request.sha256, 0, request.snapshot), saved: () => loadTags(home),
  };
} };

// Intent: "A code-view change, a skill switch through a code view, or an organizer tag Apply that finished is reported
// as finished, with the existing lock-release warning, when Packdeck cannot release its write lock afterwards." One that
// was refused keeps its own error and says nothing about the lock, and a lock released normally says nothing.
for (const [name, operation] of Object.entries(operations)) for (const refused of [false, true]) for (const cleanup of ["normal", "rename", "remove"]) {
  test(`${name} keeps its ${refused ? "refusal" : "success"} with ${cleanup} lock cleanup`, { skip: operation.skip }, async (t) => {
    const { home, engine, act, refusal, saved, notices } = await operation.arrange(t, refused);
    const rename = fs.renameSync;
    const remove = fs.rmSync;
    const lock = path.join(home, ".write-lock");
    const retiredPrefix = path.join(home, ".retired-lock-");
    if (cleanup === "rename") t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (path.resolve(String(from)) === lock) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
      rename(from, to);
    });
    if (cleanup === "remove") t.mock.method(fs, "rmSync", (file: fs.PathLike, options?: fs.RmOptions) => {
      if (path.resolve(String(file)).startsWith(retiredPrefix)) throw Object.assign(new Error("directory busy"), { code: "EBUSY" });
      remove(file, options);
    });
    if (refused) await assert.rejects(async () => act(), refusal);
    else await act();
    t.mock.restoreAll();
    assert.equal(fs.existsSync(lock), cleanup === "rename");
    const retired = () => fs.readdirSync(home).some((entry) => entry.startsWith(".retired-lock-"));
    assert.equal(retired(), cleanup === "remove");
    const said = notices();
    if (cleanup !== "normal" && !refused) {
      assert.equal(said.length, 1);
      assert.match(said[0], /could not finish releasing its write lock; the next Packdeck write tries again/);
    } else assert.deepEqual(said, []);
    assert.deepEqual(notices(), [], "the warning is said once");
    assert.deepEqual(await saved(), refused ? operation.kept : operation.done);
    engine.createProfile("Next");
    assert.deepEqual(engine.recoveryNotices(), []);
    assert.ok(!fs.existsSync(lock) && !retired());
  });
}
