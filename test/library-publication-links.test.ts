import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { PACKDECK_TOOLS_ID } from "../src/builtin-packs.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, libraryRoot, packDir } from "../src/paths.ts";
import { PackdeckError } from "../src/store.ts";
import { contents, redirector } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

// VISION.md: Packdeck changes only what it can match to its own record. Adding the built-in tools pack and saving a
// pack built with AI must never write, rename or remove through a library or pack folder that is a link, whether it
// was one before the command or became one after Packdeck's last check of the library: each refuses, the link stays
// and what it leads to is unchanged.

type Level = "library" | "pack";

function engineIn(t: TestContext) {
  const base = scratchFolder(t, "packdeck-publish-");
  const homes = defaultHomes(base);
  const home = homes.packdeck;
  return { base, home, engine: openEngine({ home, homes, allowRoots: [base], registerWithCli: false }) };
}

function refusal(level: Level, id: string): string {
  return level === "library" ? "the library must not be a link" : `${id} is not a plain pack folder`;
}

type Start = "first add" | "update";

// Each stage names when the library or pack folder becomes a link: before the command, once the new copy is staged
// beside the library, or once an older copy has moved out of the library to make room.
const builtinStages: Record<Start, string[]> = {
  "first add": ["before the command", "after staging the record"],
  update: ["before the command", "after staging the record", "after the older copy moved aside"],
};

function addBuiltin(t: TestContext, level: Level, start: Start, stage: string): void {
  const { base, home, engine } = engineIn(t);
  const slot = packDir(home, PACKDECK_TOOLS_ID);
  let older: string[] | undefined;
  if (start === "update") {
    engine.add(PACKDECK_TOOLS_ID);
    // An older Packdeck's copy: another version and other text, which an update replaces.
    const record = path.join(slot, "pack.json");
    fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(fs.readFileSync(record, "utf8")), version: "0".repeat(64) }, null, 2) + "\n");
    fs.writeFileSync(path.join(slot, "files", "packdeck-build", "SKILL.md"), "---\nname: packdeck-build\ndescription: An older text.\n---\n");
    older = contents(slot);
  } else if (level === "pack") {
    // An empty folder in the slot passes the ownership check, so a first add has a pack folder to swap too.
    fs.mkdirSync(slot, { recursive: true });
  }

  const link = level === "library" ? libraryRoot(home) : slot;
  const moved = path.join(base, "moved");
  // Once the older copy is out the slot is empty, so the link put there leads to a folder that is not Packdeck's.
  if (level === "pack" && stage === "after the older copy moved aside") {
    fs.mkdirSync(moved);
    fs.writeFileSync(path.join(moved, "NOTES.md"), "not Packdeck's\n");
  }
  const { redirect, after, held } = redirector(t, link, moved);
  if (stage === "before the command") redirect();
  else if (stage === "after staging the record") after("writeFileSync", (file) => path.basename(path.dirname(file)).startsWith(".builtin-") && path.basename(file).startsWith(".pack.json."));
  else after("renameSync", (file) => file === slot);

  const label = `${start} ${stage}`;
  let failure: unknown;
  try {
    engine.add(PACKDECK_TOOLS_ID);
  } catch (error) {
    failure = error;
  }
  t.mock.restoreAll();
  assert.ok(held(), `${label}: the folder became a link`);
  assert.ok(fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink(), `${label}: the link stays`);
  assert.deepEqual(contents(moved), held(), `${label}: nothing changed behind the link`);
  assert.ok(failure instanceof PackdeckError, `${label}: the add is refused`);
  const kept = /; Packdeck kept the older copy of builtin:packdeck-tools as (\.builtin-retired-[0-9a-f-]+) in its own folder: /.exec(failure.message);
  const leftovers = fs.readdirSync(home).filter((name) => name.startsWith(".builtin"));
  if (stage === "after the older copy moved aside") {
    // Putting the older copy back would move it through the link, so it stays out of the library and is named.
    assert.ok(failure.message.startsWith(refusal(level, PACKDECK_TOOLS_ID)), `${label}: ${failure.message}`);
    assert.ok(kept, `${label}: the error names the older copy it kept: ${failure.message}`);
    assert.deepEqual(contents(path.join(home, kept[1])), older, `${label}: the older copy is kept whole`);
    assert.deepEqual(leftovers, [kept[1]], `${label}: only the older copy is left beside the library`);
  } else {
    assert.equal(failure.message, refusal(level, PACKDECK_TOOLS_ID), label);
    assert.deepEqual(leftovers, [], `${label}: the staged copy is cleaned up`);
  }
}

for (const level of ["library", "pack"] as const) {
  for (const start of Object.keys(builtinStages) as Start[]) {
    test(`${start === "update" ? "updating" : "adding"} the built-in tools pack refuses a linked ${level} folder`, async (t) => {
      for (const stage of builtinStages[start]) await t.test(stage, (t) => addBuiltin(t, level, start, stage));
    });
  }
}

const BUILT = {
  name: "release-notes",
  description: "Writes release notes from the git log.",
  files: [{ path: "release-notes/SKILL.md", text: "---\nname: release-notes\ndescription: Writes release notes from the git log. Use when preparing a release.\n---\n\n# release-notes\n\nRead the git log since the last tag and group changes by type.\n" }],
};

function saveBuild(t: TestContext, level: Level, stage: string): void {
  const { base, home, engine } = engineIn(t);
  const draft = engine.stageBuild("A skill that writes release notes from the git log", ["claude"], "skill") as { id: string };
  engine.validateDraft(draft.id, JSON.stringify(BUILT));
  const id = "built:release-notes";
  const slot = packDir(home, id);
  // An empty folder in the slot is neither listed nor refused, so the save has a pack folder to swap too.
  if (level === "pack") fs.mkdirSync(slot, { recursive: true });

  const link = level === "library" ? libraryRoot(home) : slot;
  const moved = path.join(base, "moved");
  const { redirect, after, held } = redirector(t, link, moved);
  if (stage === "before the command") redirect();
  else after("writeFileSync", (file) => path.basename(path.dirname(file)).startsWith(".publish-") && path.basename(file).startsWith(".pack.json."));

  assert.throws(() => engine.confirmDraft(draft.id), (error) => error instanceof PackdeckError && error.message === refusal(level, id), stage);
  t.mock.restoreAll();
  assert.ok(held(), `${stage}: the folder became a link`);
  assert.ok(fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink(), `${stage}: the link stays`);
  assert.deepEqual(contents(moved), held(), `${stage}: nothing changed behind the link`);
  assert.ok(fs.existsSync(path.join(home, "drafts", draft.id, "draft.json")), `${stage}: the draft is kept to save later`);
  assert.deepEqual(fs.readdirSync(home).filter((name) => name.startsWith(".publish-")), [], `${stage}: the staged pack is cleaned up`);
}

for (const level of ["library", "pack"] as const) {
  test(`saving a pack built with AI refuses a linked ${level} folder`, async (t) => {
    for (const stage of ["before the command", "after staging the record"]) await t.test(stage, (t) => saveBuild(t, level, stage));
  });
}
