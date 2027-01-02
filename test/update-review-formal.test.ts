import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, packDir } from "../src/paths.ts";
import { contentDigest, diffFiles, treeFiles } from "../src/update-review.ts";
import { scratchFolder } from "./scratch-folder.ts";

const EVENTS = ["publish 1", "publish 2", "publish 3", "preview", "apply latest", "apply first", "another window updates"] as const;
const APPLIES: ReadonlyArray<typeof EVENTS[number]> = ["apply latest", "apply first", "another window updates"];

const skill = (version: number) => `---\nname: notes\ndescription: Write release notes.\n---\nList changes, version ${version}.\n`;

// The rule, from the goal "Before a pack update replaces anything, a person sees what changed ... with Update and Not
// now": an update replaces a pack's saved files only when the person approved the review that shows that exact change,
// and then the saved files are exactly the reviewed ones, in whatever order the source changes, reviews are read and
// approvals are given.
// Bounded check on the real engine: a review of version 1 to 2 is read, then every sequence of three events followed by
// an apply. The model holds only which version is saved, which the source has, and which pair each review showed.
test("saved files change only to the version an approved review showed, after every short order of publishing, reading and applying", async (t) => {
  const prefixes = EVENTS.flatMap((a) => EVENTS.flatMap((b) => EVENTS.map((c) => [a, b, c])));
  let applied = 0;
  let refused = 0;
  for (const events of prefixes.flatMap((prefix) => APPLIES.map((last) => [...prefix, last]))) {
    const root = fs.realpathSync(scratchFolder(t, "pack-review-order-"));
    const homes = defaultHomes(root);
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
    const source = path.join(root, "notes", "SKILL.md");
    fs.mkdirSync(path.dirname(source));
    fs.writeFileSync(source, skill(1));
    const pack = engine.add(path.dirname(source));
    engine.setPackUpdates(true);
    const saved = () => fs.readFileSync(path.join(packDir(homes.packdeck, pack.id), "files", "SKILL.md"), "utf8");
    let library = 1;
    let published = 2;
    fs.writeFileSync(source, skill(published));
    const read = async () => {
      const review = (await engine.update(pack.id)).review!;
      return { stamp: review.stamp, from: library, to: published };
    };
    const first = await read();
    let latest = first;
    const trace = ["publish 2", "preview"];
    for (const event of events) {
      trace.push(event);
      const label = trace.join(", ");
      if (event.startsWith("publish")) {
        published = Number(event.at(-1));
        fs.writeFileSync(source, skill(published));
      } else if (event === "another window updates") {
        const { review } = await engine.update(pack.id);
        assert.equal(Boolean(review), published !== library, label);
        if (review) await engine.update(pack.id, review.stamp);
        library = published;
      } else {
        const approval = event === "apply latest" ? latest : event === "apply first" ? first : undefined;
        const result = await engine.update(pack.id, approval?.stamp);
        const differs = published !== library;
        const shown = approval !== undefined && approval.from === library && approval.to === published;
        if (differs && shown) {
          library = published;
          applied++;
          assert.equal(result.review, undefined, label);
        } else {
          assert.equal(Boolean(result.review), differs, label);
          assert.equal(result.stale, differs && approval ? true : undefined, label);
          if (result.review) latest = { stamp: result.review.stamp, from: library, to: published };
          if (differs && approval) refused++;
        }
      }
      assert.equal(saved(), skill(library), label);
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
  // Both outcomes of an approval must have happened, or the check says nothing about one of them.
  assert.ok(applied > 0 && refused > 0, `${applied} applied, ${refused} refused`);
});

const linked = process.platform !== "win32";
type State = "absent" | "a" | "b" | "program a" | "link a" | "binary";
const PRESENT: State[] = ["a", "b", ...(linked ? ["program a", "link a"] as const : []), "binary"];

// Every tree of notes.md beside hooks, which is absent, one file, or a folder holding run.sh.
const TREES: Array<Record<string, State>> = (["absent", ...PRESENT] as State[]).flatMap((notes) => [
  { "notes.md": notes },
  ...PRESENT.map((hooks) => ({ "notes.md": notes, hooks })),
  ...PRESENT.map((run) => ({ "notes.md": notes, "hooks/run.sh": run })),
]);

function build(root: string, tree: Record<string, State>, history: string) {
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.writeFileSync(path.join(root, ".git", "HEAD"), history);
  for (const [name, state] of Object.entries(tree)) {
    if (state === "absent") continue;
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (state === "link a") fs.symlinkSync("a", file);
    else fs.writeFileSync(file, state === "b" ? "b" : state === "binary" ? Buffer.from([0x61, 0x00]) : "a");
    if (state === "program a") fs.chmodSync(file, 0o755);
  }
}

// The rule, from the goal "a person sees what changed: files added, removed and changed": the review lists every file
// added, removed and changed between the saved pack and the new one, and no other file. Git's own folder is history
// rather than a file of the pack.
// Bounded check of every pair of TREES: a link whose target reads like a file's text, a file that only became a program
// and a file that became a folder are all among them.
test("the listed files are exactly those added, removed and changed, for every pair of small trees", (t) => {
  const root = fs.realpathSync(scratchFolder(t, "pack-review-files-"));
  const [before, after] = ["before", "after"].map((side) => TREES.map((tree, index) => {
    const folder = path.join(root, side, String(index));
    build(folder, tree, side);
    return { tree, files: treeFiles(folder) };
  }));
  for (const old of before) for (const next of after) {
    const names = [...new Set([...Object.keys(old.tree), ...Object.keys(next.tree)])].sort();
    const expected = names.flatMap((name) => {
      const [was, is] = [old.tree[name] ?? "absent", next.tree[name] ?? "absent"];
      return was === is ? [] : [[was === "absent" ? "added" : is === "absent" ? "removed" : "changed", name]];
    });
    const label = `${JSON.stringify(old.tree)} to ${JSON.stringify(next.tree)}`;
    assert.deepEqual(diffFiles(old.files, next.files).map((file) => [file.change, file.path]), expected, label);
    // The digest decides whether there is anything to review at all.
    assert.equal(contentDigest(old.files) === contentDigest(next.files), expected.length === 0, label);
  }
});
