import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, packDir } from "../src/paths.ts";
import { loadProfiles, PackdeckError } from "../src/store.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Intent, from the report this fixes: adding a pack again with --skills was accepted when it gave a skill a profile holds by
// name a second, different copy, after which no profile could be switched, or when it took that skill from the path the
// profile recorded, after which that profile could not be turned on.

const API = "---\nname: api-design\ndescription: Design HTTP endpoints for the billing service.\n---\n\nUse plural nouns in paths.\n";
const GRAPHQL = "---\nname: api-design\ndescription: Design GraphQL schemas for the web app.\n---\n\nPrefer connections over lists.\n";
const NOTES = "---\nname: release-notes\ndescription: Write release notes from merged changes.\n---\n\nLead with what people notice.\n";
const RULES = "---\nname: house-rules\ndescription: House rules for every change.\n---\n\nSmall commits.\n";

function setup(t: TestContext, second: string) {
  const root = scratchFolder(t, "packdeck-reopen-held-");
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  write("team-pack/set-a/api-design/SKILL.md", API);
  write("team-pack/set-b/api-design/SKILL.md", second);
  write("team-pack/set-b/release-notes/SKILL.md", NOTES);
  write("house/house-rules/SKILL.md", RULES);
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const source = path.join(root, "team-pack");
  engine.add(path.join(root, "house"));
  engine.createProfile("Other");
  engine.addToProfile("Other", "house");
  return { engine, source, home: homes.packdeck, record: path.join(packDir(homes.packdeck, "team-pack"), "pack.json") };
}

const refusal = (message: string) => (error: unknown) => {
  assert.ok(error instanceof PackdeckError);
  assert.equal(error.message, message);
  return true;
};

test("adding a pack again is refused when it brings a second, different copy of a skill a profile holds by name", (t) => {
  const { engine, source, record } = setup(t, GRAPHQL);
  engine.add(source, ["set-a"]);
  engine.createProfile("Writing");
  engine.addToProfile("Writing", "team-pack", "api-design");
  const before = fs.readFileSync(record, "utf8");
  assert.throws(() => engine.add(source, ["set-a", "set-b"]),
    refusal("Writing holds api-design, but api-design is in files/set-a/api-design and files/set-b/api-design; name the folder with --skills"));
  assert.equal(fs.readFileSync(record, "utf8"), before);
  engine.on("Other");
  engine.on("Writing");
});

test("adding a pack again is refused when a held skill leaves the path its profile recorded, and names the folder that keeps it", (t) => {
  const { engine, source, record } = setup(t, GRAPHQL);
  for (const { first, path: recorded, next, folder } of [
    { first: ["set-a"], path: "api-design", next: ["set-a/api-design"], folder: "set-a" },
    { first: ["set-a/api-design"], path: ".", next: ["set-a"], folder: "set-a/api-design" },
    { first: [], path: "set-a/api-design", next: ["set-a"], folder: "." },
  ]) {
    engine.add(source, first);
    engine.createProfile("Saved");
    engine.addToProfile("Saved", "team-pack", "api-design", recorded);
    const before = fs.readFileSync(record, "utf8");
    assert.throws(() => engine.add(source, next),
      refusal(`Saved holds api-design by its path in ${folder}; name ${folder} with --skills, or remove api-design from Saved`));
    assert.equal(fs.readFileSync(record, "utf8"), before);
    engine.on("Saved");
    engine.add(source, [folder, "set-b/release-notes"]);
    engine.on("Saved");
    engine.off("Saved");
    engine.deleteProfile("Saved");
    engine.removePack("team-pack");
  }
});

// Rule: adding a pack again with --skills is refused, with the pack's record left byte for byte as it was, when a skill a
// profile holds by name would be gone, would have two different copies, or would leave the path the profile recorded; any
// other is accepted, and then every profile whose skills the pack has can be turned on.
// Bounded check: every start and every new choice of one or two of these six folders, a profile with no recorded path and
// with each path a copy can have, and a second copy that differs and one that is the same.

// Where each folder named with --skills puts the pack's two api-design copies, typed from how the files lie.
const COPIES: Record<string, { copy: "a" | "b"; at: string }[]> = {
  ".": [{ copy: "a", at: "set-a/api-design" }, { copy: "b", at: "set-b/api-design" }],
  "set-a": [{ copy: "a", at: "api-design" }],
  "set-b": [{ copy: "b", at: "api-design" }],
  "set-a/api-design": [{ copy: "a", at: "." }],
  "set-b/api-design": [{ copy: "b", at: "." }],
  "set-b/release-notes": [],
};
const FOLDERS = Object.keys(COPIES);
const CHOICES = FOLDERS.flatMap((first, index) => [[first], ...FOLDERS.slice(index + 1).map((second) => [first, second])]);
const PATHS = [undefined, "set-a/api-design", "set-b/api-design", "api-design", "."];

for (const same of [false, true]) {
  test(`every way to add a pack again keeps the skills profiles hold by name, or is refused: ${same ? "the same" : "a different"} second copy`, (t) => {
    const { engine, source, home, record } = setup(t, same ? API : GRAPHQL);
    engine.add(source);
    const starts = CHOICES.map((folders) => {
      engine.add(source, folders);
      return { folders, text: fs.readFileSync(record, "utf8") };
    });
    engine.createProfile("Writing");
    const profiles = loadProfiles(home);
    const outcomes = { accepted: 0, refused: 0 };
    const switched = new Set<string>();
    for (const at of PATHS) {
      const member = { packId: "team-pack", skillName: "api-design", ...(at === undefined ? {} : { relativePath: at }) };
      const saved = JSON.stringify(profiles.map((profile) => (profile.name === "Writing" ? { ...profile, members: [member] } : profile)));
      const found = (folders: string[]) => folders.flatMap((folder) => COPIES[folder]).filter((copy) => at === undefined || copy.at === at);
      for (const start of starts) {
        for (const next of CHOICES) {
          const says = `${start.folders.join(" + ")} to ${next.join(" + ")}, recorded path ${at ?? "none"}`;
          fs.writeFileSync(record, start.text);
          fs.writeFileSync(path.join(home, "profiles.json"), saved);
          const copies = new Set(found(next).map(({ copy }) => copy));
          const gone = next.every((folder) => COPIES[folder].length === 0);
          const refused = gone || (copies.size === 2 && !same) || (copies.size === 0 && found(start.folders).length > 0);
          if (refused) {
            assert.throws(() => engine.add(source, next), (error) => error instanceof PackdeckError && error.message.startsWith("Writing holds api-design"), says);
            assert.equal(fs.readFileSync(record, "utf8"), start.text, says);
            outcomes.refused++;
            continue;
          }
          engine.add(source, next);
          outcomes.accepted++;
          // A switch reads the pack's record and the profiles, so each pair of them is switched once, not once a start.
          const state = `${at}\n${fs.readFileSync(record, "utf8")}`;
          if (switched.has(state)) continue;
          switched.add(state);
          assert.doesNotThrow(() => engine.on("Other"), says);
          if (copies.size > 0) assert.doesNotThrow(() => engine.on("Writing"), says);
        }
      }
    }
    t.diagnostic(`${outcomes.accepted} accepted, ${outcomes.refused} refused, ${switched.size} states switched`);
    assert.equal(outcomes.accepted + outcomes.refused, PATHS.length * CHOICES.length ** 2);
  });
}
