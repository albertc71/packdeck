import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, packDir } from "../src/paths.ts";
import { loadProfiles, PackdeckError } from "../src/store.ts";
import type { PackRecord } from "../src/types.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { localGitTransport } from "./local-git-transport.ts";
import { scratchFolder } from "./scratch-folder.ts";

// README Adding packs: re-adding a pack with --skills keeps every profile's held named skill switchable and never
// silently swaps it for a different skill of the same name. Every switch resolves all profiles' named skills, so an
// ambiguous copy breaks switching an unrelated profile (Other) as well as the holding one (Writing).

const API = "---\nname: api-design\ndescription: Design HTTP endpoints for the billing service.\n---\n\nUse plural nouns in paths.\n";
const GRAPHQL = "---\nname: api-design\ndescription: Design GraphQL schemas for the web app.\n---\n\nPrefer connections over lists.\n";
const GRPC = "---\nname: api-design\ndescription: Design gRPC protobuf services for internal RPCs.\n---\n\nVersion every package.\n";
const NOTES = "---\nname: release-notes\ndescription: Write release notes from merged changes.\n---\n\nLead with what people notice.\n";
const RULES = "---\nname: house-rules\ndescription: House rules for every change.\n---\n\nSmall commits.\n";
const REST_SCRIPT = "#!/usr/bin/env sh\necho rest-check\n";
const GRAPHQL_SCRIPT = "#!/usr/bin/env sh\necho graphql-check\n";

function setup(
  t: TestContext,
  second: string,
  options: { scriptA?: string; scriptB?: string; third?: string; extraA?: string } = {},
) {
  const root = scratchFolder(t, "packdeck-reopen-held-");
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  write("team-pack/set-a/api-design/SKILL.md", API);
  write("team-pack/set-b/api-design/SKILL.md", second);
  write("team-pack/set-b/release-notes/SKILL.md", NOTES);
  if (options.scriptA !== undefined) write("team-pack/set-a/api-design/scripts/check.sh", options.scriptA);
  if (options.scriptB !== undefined) write("team-pack/set-b/api-design/scripts/check.sh", options.scriptB);
  if (options.extraA !== undefined) write("team-pack/set-a/api-design/references/rest.md", options.extraA);
  if (options.third !== undefined) write("team-pack/set-c/api-design/SKILL.md", options.third);
  write("house/house-rules/SKILL.md", RULES);
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const source = path.join(root, "team-pack");
  engine.add(path.join(root, "house"));
  engine.createProfile("Other");
  engine.addToProfile("Other", "house");
  const published = (profileSlug: string, relative = "SKILL.md") =>
    path.join(homes.packdeck, "generated", "marketplace", "plugins", profileSlug, "skills", "api-design", relative);
  return {
    root,
    engine,
    source,
    home: homes.packdeck,
    record: path.join(packDir(homes.packdeck, "team-pack"), "pack.json"),
    filesRoot: path.join(packDir(homes.packdeck, "team-pack"), "files"),
    published,
  };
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

test("adding a pack again is refused when it drops the held skill's folder and another folder brings a different skill of the same name", (t) => {
  const { engine, source, record, published } = setup(t, GRAPHQL);
  for (const { first, profile, recorded, active, next, keep } of [
    { first: ["set-a"], profile: "Writing", recorded: undefined, active: false, next: ["set-b"], keep: "set-a/api-design" },
    { first: ["set-a"], profile: "Writing", recorded: undefined, active: false, next: ["set-b/api-design"], keep: "set-a/api-design" },
    { first: ["set-a"], profile: "Saved", recorded: "api-design", active: true, next: ["set-b"], keep: "set-a" },
    { first: ["set-a/api-design"], profile: "Saved", recorded: ".", active: true, next: ["set-b/api-design"], keep: "set-a/api-design" },
    { first: ["set-a"], profile: "Saved", recorded: "api-design", active: true, next: ["set-a/api-design", "set-b"], keep: "set-a" },
  ]) {
    engine.add(source, first);
    engine.createProfile(profile);
    engine.addToProfile(profile, "team-pack", "api-design", recorded);
    if (active) engine.on(profile);
    const before = fs.readFileSync(record, "utf8");
    assert.throws(() => engine.add(source, next),
      refusal(`${profile} holds api-design from set-a/api-design, not set-b/api-design; keep ${keep} with --skills, or remove api-design from ${profile} first`));
    assert.equal(fs.readFileSync(record, "utf8"), before);
    engine.on("Other");
    if (!active) engine.on(profile);
    const slug = `pd-${profile.toLowerCase()}`;
    assert.equal(fs.readFileSync(published(slug), "utf8"), API);
    engine.off("Other");
    engine.off(profile);
    engine.deleteProfile(profile);
    engine.removePack("team-pack");
  }

  // Removing the held skill first lets the person deliberately pick the other folder.
  engine.add(source, ["set-a"]);
  engine.createProfile("Saved");
  engine.addToProfile("Saved", "team-pack", "api-design", "api-design");
  engine.removeFromProfile("Saved", "team-pack", "api-design");
  engine.add(source, ["set-b"]);
  engine.addToProfile("Saved", "team-pack", "api-design", "api-design");
  engine.on("Saved");
  assert.equal(fs.readFileSync(published("pd-saved"), "utf8"), GRAPHQL);
});

test("adding a pack again refuses a swap when SKILL.md matches but supporting files differ, and allows byte-identical copies", (t) => {
  const diffScript = setup(t, API, { scriptA: REST_SCRIPT, scriptB: GRAPHQL_SCRIPT });
  diffScript.engine.add(diffScript.source, ["set-a"]);
  diffScript.engine.createProfile("Writing");
  diffScript.engine.addToProfile("Writing", "team-pack", "api-design");
  const before = fs.readFileSync(diffScript.record, "utf8");
  const expected = "Writing holds api-design from set-a/api-design, not set-b/api-design; keep set-a/api-design with --skills, or remove api-design from Writing first";
  assert.throws(() => diffScript.engine.add(diffScript.source, ["set-b"]), refusal(expected));
  assert.equal(fs.readFileSync(diffScript.record, "utf8"), before);
  // Putting set-b first changes which copy copiesOf publishes, so it is refused too.
  assert.throws(() => diffScript.engine.add(diffScript.source, ["set-b", "set-a"]), refusal(expected));
  assert.equal(fs.readFileSync(diffScript.record, "utf8"), before);
  // Keeping set-a first keeps set-a/api-design as the published copy.
  diffScript.engine.add(diffScript.source, ["set-a", "set-b"]);
  diffScript.engine.on("Writing");
  assert.equal(fs.readFileSync(diffScript.published("pd-writing", "scripts/check.sh"), "utf8"), REST_SCRIPT);

  const extraFile = setup(t, API, { extraA: "REST notes.\n" });
  extraFile.engine.add(extraFile.source, ["set-a"]);
  extraFile.engine.createProfile("Saved");
  extraFile.engine.addToProfile("Saved", "team-pack", "api-design", "api-design");
  assert.throws(() => extraFile.engine.add(extraFile.source, ["set-b"]),
    refusal("Saved holds api-design from set-a/api-design, not set-b/api-design; keep set-a with --skills, or remove api-design from Saved first"));

  const identical = setup(t, API, { scriptA: REST_SCRIPT, scriptB: REST_SCRIPT });
  identical.engine.add(identical.source, ["set-a"]);
  identical.engine.createProfile("Saved");
  identical.engine.addToProfile("Saved", "team-pack", "api-design", "api-design");
  identical.engine.add(identical.source, ["set-b"]);
  identical.engine.on("Saved");
  assert.equal(fs.readFileSync(identical.published("pd-saved"), "utf8"), API);
  assert.equal(fs.readFileSync(identical.published("pd-saved", "scripts/check.sh"), "utf8"), REST_SCRIPT);
});

test("adding a pack again refuses switching folders when a supporting file of the held copy cannot be read to confirm it matches", { skip: readsEverything }, (t) => {
  const { engine, source, record, filesRoot, published } = setup(t, API, { scriptA: REST_SCRIPT, scriptB: REST_SCRIPT });
  engine.add(source, ["set-a"]);
  engine.createProfile("Writing");
  engine.addToProfile("Writing", "team-pack", "api-design");
  const before = fs.readFileSync(record, "utf8");
  const restore = denyRead(path.join(filesRoot, "set-a", "api-design", "scripts", "check.sh"));
  try {
    assert.throws(() => engine.add(source, ["set-b"]),
      refusal("Writing holds api-design from set-a/api-design, not set-b/api-design; keep set-a/api-design with --skills, or remove api-design from Writing first"));
    assert.equal(fs.readFileSync(record, "utf8"), before);
  } finally {
    restore();
  }
  // Once it can be read, the two copies are the same and the other folder is accepted.
  engine.add(source, ["set-b"]);
  engine.on("Writing");
  assert.equal(fs.readFileSync(published("pd-writing", "scripts/check.sh"), "utf8"), REST_SCRIPT);
});

test("adding a pack again refuses switching folders when either copy holds a linked file", (t) => {
  const linked = setup(t, API);
  if (!canLinkFiles(t, linked.root)) return;
  linked.engine.add(linked.source, ["set-a"]);
  linked.engine.createProfile("Writing");
  linked.engine.addToProfile("Writing", "team-pack", "api-design");
  fs.writeFileSync(path.join(linked.filesRoot, "set-a", "notes.md"), "REST notes.\n");
  fs.writeFileSync(path.join(linked.filesRoot, "set-b", "notes.md"), "GraphQL notes.\n");
  // Both folders use the same relative target spelling, but each resolves inside its own folder.
  fs.symlinkSync("../notes.md", path.join(linked.filesRoot, "set-a", "api-design", "notes.md"), "file");
  fs.symlinkSync("../notes.md", path.join(linked.filesRoot, "set-b", "api-design", "notes.md"), "file");
  const before = fs.readFileSync(linked.record, "utf8");
  assert.throws(() => linked.engine.add(linked.source, ["set-b"]),
    refusal("Writing holds api-design from set-a/api-design, not set-b/api-design; keep set-a/api-design with --skills, or remove api-design from Writing first"));
  assert.equal(fs.readFileSync(linked.record, "utf8"), before);
  linked.engine.add(linked.source, ["set-a"]);
});

test("narrowing an already-ambiguous pack to one of its copies is allowed, while swapping to a third different copy is refused", (t) => {
  const { engine, source, home, record, published } = setup(t, GRAPHQL, { third: GRPC });
  engine.add(source, ["set-a", "set-b"]);
  engine.createProfile("Writing");
  const profiles = loadProfiles(home).map((profile) =>
    profile.name === "Writing" ? { ...profile, members: [{ packId: "team-pack", skillName: "api-design" }] } : profile);
  fs.writeFileSync(path.join(home, "profiles.json"), JSON.stringify(profiles, null, 2) + "\n");
  const before = fs.readFileSync(record, "utf8");
  assert.throws(() => engine.add(source, ["set-c"]),
    refusal("Writing holds api-design from set-a/api-design or set-b/api-design, not set-c/api-design; keep set-a/api-design or set-b/api-design with --skills, or remove api-design from Writing first"));
  assert.equal(fs.readFileSync(record, "utf8"), before);
  // Naming set-a/api-design would drop the recorded path, so the refusal names set-a or set-b instead.
  const recordedProfiles = loadProfiles(home).map((profile) =>
    profile.name === "Writing" ? { ...profile, members: [{ packId: "team-pack", skillName: "api-design", relativePath: "api-design" }] } : profile);
  fs.writeFileSync(path.join(home, "profiles.json"), JSON.stringify(recordedProfiles, null, 2) + "\n");
  assert.throws(() => engine.add(source, ["set-c"]),
    refusal("Writing holds api-design from set-a/api-design or set-b/api-design, not set-c/api-design; keep set-a or set-b with --skills, or remove api-design from Writing first"));
  fs.writeFileSync(path.join(home, "profiles.json"), JSON.stringify(profiles, null, 2) + "\n");
  engine.add(source, ["set-b"]);
  engine.on("Writing");
  assert.equal(fs.readFileSync(published("pd-writing"), "utf8"), GRAPHQL);
});

// README Adding packs: the same rule holds when the pack's files were deleted and the add puts them back from its source.
test("putting a pack's lost files back with --skills keeps the held skill, and is refused when another folder's skill would take its name", (t) => {
  for (const { recorded, keep } of [{ recorded: undefined, keep: "set-a/api-design" }, { recorded: "api-design", keep: "set-a" }]) {
    const { engine, source, record, filesRoot, published } = setup(t, API, { scriptA: REST_SCRIPT, scriptB: GRAPHQL_SCRIPT });
    engine.add(source, ["set-a"]);
    engine.createProfile("Writing");
    engine.addToProfile("Writing", "team-pack", "api-design", recorded);
    fs.rmSync(filesRoot, { recursive: true });
    const before = fs.readFileSync(record, "utf8");
    assert.throws(() => engine.add(source, ["set-b", "set-a"]),
      refusal(`Writing holds api-design from set-a/api-design, not set-b/api-design; keep ${keep} with --skills, or remove api-design from Writing first`));
    assert.throws(() => engine.add(source, ["set-b"]), PackdeckError);
    assert.equal(fs.readFileSync(record, "utf8"), before);
    assert.equal(fs.existsSync(filesRoot), false);
    for (const folders of [["set-a"], ["set-a", "set-b"]]) {
      fs.rmSync(filesRoot, { recursive: true, force: true });
      engine.add(source, folders);
      engine.on("Writing");
      assert.equal(fs.readFileSync(published("pd-writing", "scripts/check.sh"), "utf8"), REST_SCRIPT);
    }
  }
});

// README Adding packs: a pack's folders are plain folders. Following a recorded folder that became a link in the source
// would read outside the staged copy and blame --skills for a skill found there.
test("a restore refused over --skills says the source lost a skill whose recorded folder became a link", (t) => {
  for (const target of ["elsewhere", path.join("team-pack", "set-b")]) {
    const { root, engine, source, record, filesRoot } = setup(t, GRAPHQL);
    if (!canLinkFiles(t, root)) return;
    engine.add(source, ["set-a"]);
    const before = fs.readFileSync(record, "utf8");
    fs.rmSync(filesRoot, { recursive: true });
    fs.renameSync(path.join(source, "set-a"), path.join(root, "elsewhere"));
    fs.symlinkSync(path.join(root, target), path.join(source, "set-a"), "dir");
    assert.throws(() => engine.add(source, ["set-b"]),
      refusal("team-pack cannot be restored because the source no longer has api-design in its recorded folder; Packdeck left the library copy alone"), target);
    assert.equal(fs.readFileSync(record, "utf8"), before);
    assert.equal(fs.existsSync(filesRoot), false);
  }
});

test("refusals for a GitHub subfolder pack name folders relative to its subfolder", (t) => {
  const root = scratchFolder(t, "packdeck-reopen-subpath-");
  const repo = path.join(root, "repo");
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  };
  write("catalog/set-a/api-design/SKILL.md", API);
  write("catalog/set-b/api-design/SKILL.md", GRAPHQL);
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Packdeck",
    GIT_AUTHOR_EMAIL: "packdeck@example.com",
    GIT_COMMITTER_NAME: "Packdeck",
    GIT_COMMITTER_EMAIL: "packdeck@example.com",
  };
  execFileSync("git", ["init", "-b", "main"], { cwd: repo, env: gitEnv, stdio: "pipe" });
  execFileSync("git", ["add", "."], { cwd: repo, env: gitEnv, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo, env: gitEnv, stdio: "pipe" });
  const transport = localGitTransport(repo);
  const previous = {
    protocol: process.env.GIT_ALLOW_PROTOCOL,
    count: process.env.GIT_CONFIG_COUNT,
    key: process.env.GIT_CONFIG_KEY_0,
    value: process.env.GIT_CONFIG_VALUE_0,
  };
  process.env.GIT_ALLOW_PROTOCOL = transport.protocol;
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_CONFIG_KEY_0 = `url.${transport.url}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_0 = "https://github.com/acme/repo.git";
  t.after(() => {
    if (previous.protocol === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
    else process.env.GIT_ALLOW_PROTOCOL = previous.protocol;
    if (previous.count === undefined) delete process.env.GIT_CONFIG_COUNT;
    else process.env.GIT_CONFIG_COUNT = previous.count;
    if (previous.key === undefined) delete process.env.GIT_CONFIG_KEY_0;
    else process.env.GIT_CONFIG_KEY_0 = previous.key;
    if (previous.value === undefined) delete process.env.GIT_CONFIG_VALUE_0;
    else process.env.GIT_CONFIG_VALUE_0 = previous.value;
  });
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const link = "https://github.com/acme/repo/tree/main/catalog";
  const pack = engine.add(link, ["set-a"]);
  engine.createProfile("Saved");
  engine.addToProfile("Saved", pack.id, "api-design", "api-design");
  assert.throws(() => engine.add(link, ["set-b"]),
    refusal("Saved holds api-design from set-a/api-design, not set-b/api-design; keep set-a with --skills, or remove api-design from Saved first"));
  engine.deleteProfile("Saved");
  engine.createProfile("Writing");
  engine.addToProfile("Writing", pack.id, "api-design");
  assert.throws(() => engine.add(link, ["set-b"]),
    refusal("Writing holds api-design from set-a/api-design, not set-b/api-design; keep set-a/api-design with --skills, or remove api-design from Writing first"));
  fs.rmSync(path.join(packDir(homes.packdeck, pack.id), "files"), { recursive: true });
  assert.throws(() => engine.add(link, ["set-b"]),
    refusal("acme/repo/catalog cannot be restored because the folders named with --skills leave out api-design in set-a/api-design, so Packdeck left the library copy alone; name set-a with --skills instead"));
  engine.add(link, ["set-a"]);
});

// Rule: adding a pack again with --skills is refused, with the pack's record left byte for byte as it was, when a skill a
// profile holds by name would be gone, would have two copies with different SKILL.md files, would leave the path the
// profile recorded, or would resolve to a different skill from another folder; any other is accepted, every profile whose
// skills the pack has can be turned on, and a profile that held a single skill before still publishes that same skill.
// Putting a pack's lost files back with --skills follows the same rule, and is also refused when those folders leave out
// any skill the record lists; the files then stay gone.
// Bounded check: every start and every new ordered choice of one or two distinct folders among these six, a profile with
// no recorded path and with each path a copy can have, and a second copy with different SKILL.md, identical SKILL.md with
// a different script, or byte-identical files. Each lost start names one folder, since every restore copies the source.

// Where each folder named with --skills puts the pack's two api-design copies, typed from how the files lie.
const COPIES: Record<string, { copy: "a" | "b"; at: string }[]> = {
  ".": [{ copy: "a", at: "set-a/api-design" }, { copy: "b", at: "set-b/api-design" }],
  "set-a": [{ copy: "a", at: "api-design" }],
  "set-b": [{ copy: "b", at: "api-design" }],
  "set-a/api-design": [{ copy: "a", at: "." }],
  "set-b/api-design": [{ copy: "b", at: "." }],
  "set-b/release-notes": [],
};
const HOLD_NOTES = [".", "set-b", "set-b/release-notes"];
const FOLDERS = Object.keys(COPIES);
const holdsNotes = (folders: string[]) => folders.some((folder) => HOLD_NOTES.includes(folder));
const CHOICES = FOLDERS.flatMap((first) => [[first], ...FOLDERS.filter((second) => second !== first).map((second) => [first, second])]);
const PATHS = [undefined, "set-a/api-design", "set-b/api-design", "api-design", "."];

type CopyMode = "different-text" | "different-script" | "identical";
const MODES: { mode: CopyMode; label: string; second: string; scriptB: string }[] = [
  { mode: "different-text", label: "a different SKILL.md", second: GRAPHQL, scriptB: GRAPHQL_SCRIPT },
  { mode: "different-script", label: "identical SKILL.md with a different script", second: API, scriptB: GRAPHQL_SCRIPT },
  { mode: "identical", label: "byte-identical files", second: API, scriptB: REST_SCRIPT },
];

for (const { mode, label, second, scriptB } of MODES) for (const lost of [false, true]) {
  test(`every way to ${lost ? "put a pack's lost files back" : "add a pack again"} keeps each held named skill unchanged or is refused: ${label}`, (t) => {
    const { engine, source, home, record, filesRoot, published } = setup(t, second, { scriptA: REST_SCRIPT, scriptB });
    engine.add(source);
    const starts = (lost ? CHOICES.filter((folders) => folders.length === 1) : CHOICES).map((folders) => {
      engine.add(source, folders);
      return { folders, text: fs.readFileSync(record, "utf8") };
    });
    engine.createProfile("Writing");
    const profiles = loadProfiles(home);
    const outcomes = { accepted: 0, refused: 0 };
    const switched = new Map<string, { text: string; script: string }>();
    for (const at of PATHS) {
      const member = { packId: "team-pack", skillName: "api-design", ...(at === undefined ? {} : { relativePath: at }) };
      const saved = JSON.stringify(profiles.map((profile) => (profile.name === "Writing" ? { ...profile, members: [member] } : profile)));
      const found = (folders: string[]) => folders.flatMap((folder) => COPIES[folder]).filter((copy) => at === undefined || copy.at === at);
      for (const start of starts) {
        const prior = found(start.folders);
        const priorCopies = new Set(prior.map(({ copy }) => copy));
        // A start with two differing SKILL.md files is already ambiguous; any other non-empty start resolves to its first copy.
        const priorResolved = prior.length === 0 || (priorCopies.size === 2 && mode === "different-text") ? null : prior[0].copy;
        for (const next of CHOICES) {
          const says = `${start.folders.join(" + ")} to ${next.join(" + ")}, recorded path ${at ?? "none"}`;
          fs.writeFileSync(record, start.text);
          fs.writeFileSync(path.join(home, "profiles.json"), saved);
          if (lost) fs.rmSync(filesRoot, { recursive: true, force: true });
          const after = found(next);
          const afterCopies = new Set(after.map(({ copy }) => copy));
          const gone = next.every((folder) => COPIES[folder].length === 0);
          const ambiguous = afterCopies.size === 2 && mode === "different-text";
          const lostPath = afterCopies.size === 0 && prior.length > 0;
          const swapped = !ambiguous && after.length > 0 && priorResolved !== null && mode !== "identical" && after[0].copy !== priorResolved;
          // Lost files come back only with every skill folder the record lists.
          const dropped = lost && (start.folders.flatMap((folder) => COPIES[folder]).some(({ copy }) => !next.some((folder) => COPIES[folder].some((kept) => kept.copy === copy)))
            || (holdsNotes(start.folders) && !holdsNotes(next)));
          const refused = dropped || gone || ambiguous || lostPath || swapped;
          if (refused) {
            assert.throws(() => engine.add(source, next), (error) => error instanceof PackdeckError
              && error.message.startsWith(dropped ? "team-pack cannot be restored because the folders named with --skills leave out" : "Writing holds api-design"), says);
            assert.equal(fs.readFileSync(record, "utf8"), start.text, says);
            if (lost) assert.equal(fs.existsSync(filesRoot), false, says);
            outcomes.refused++;
            continue;
          }
          engine.add(source, next);
          outcomes.accepted++;
          // A switch reads the pack's record and the profiles, so each pair of them is switched once, not once a start.
          const state = `${at}\n${fs.readFileSync(record, "utf8")}`;
          let got = switched.get(state);
          if (!got) {
            assert.doesNotThrow(() => engine.on("Other"), says);
            if (afterCopies.size > 0) {
              assert.doesNotThrow(() => engine.on("Writing"), says);
              got = {
                text: fs.readFileSync(published("pd-writing"), "utf8"),
                script: fs.readFileSync(published("pd-writing", "scripts/check.sh"), "utf8"),
              };
            } else {
              got = { text: "", script: "" };
            }
            switched.set(state, got);
          }
          if (after.length > 0) {
            const expectedCopy = priorResolved !== null && mode !== "identical" ? priorResolved : after[0].copy;
            assert.equal(got.text, expectedCopy === "a" ? API : second, says);
            assert.equal(got.script, expectedCopy === "a" ? REST_SCRIPT : scriptB, says);
          }
        }
      }
    }
    t.diagnostic(`${outcomes.accepted} accepted, ${outcomes.refused} refused, ${switched.size} states switched`);
    assert.equal(outcomes.accepted + outcomes.refused, PATHS.length * starts.length * CHOICES.length);
  });
}

// Goal of the restore refusal: a person whose source is whole must not be sent looking for a skill in it.
// Rule: when --skills keeps a pack's lost files from being put back, the refusal says the source lost a recorded skill
// exactly when its recorded folder there no longer holds it. Otherwise it names every recorded skill the named folders
// leave out, and naming exactly the folders it gives puts back every skill the record lists.
// Bounded check: every start and every new ordered choice of one or two of the six folders, with a whole source and with
// each set of the pack's three skill folders deleted from it, for a pack no profile holds. Where a profile holds a name
// that the record has in two different copies, the held-skill rule above still refuses the folders this refusal gives.
const SKILL_NAMES: Record<string, string> = {
  "set-a/api-design": "api-design",
  "set-b/api-design": "api-design",
  "set-b/release-notes": "release-notes",
};
const LOSSES = [0, 1, 2, 3, 4, 5, 6, 7].map((mask) => Object.keys(SKILL_NAMES).filter((_, index) => mask & (1 << index)));

for (const whole of [true, false]) {
  test(`a restore refused over --skills blames ${whole ? "those folders when the source is whole" : "the source only for the skills it lost"}`, (t) => {
    const { engine, source, record, filesRoot } = setup(t, GRAPHQL);
    const holds = (folder: string, skill: string) => folder === "." || skill === folder || skill.startsWith(`${folder}/`);
    const under = (folders: string[]) => [...new Set(folders.flatMap((folder) => Object.keys(SKILL_NAMES).filter((skill) => holds(folder, skill))))];
    engine.add(source);
    const starts = CHOICES.map((folders) => {
      engine.add(source, folders);
      return { folders, text: fs.readFileSync(record, "utf8") };
    });
    const listed = (text: string) => (JSON.parse(text) as PackRecord).skills;
    const outcomes = { accepted: 0, leftOut: 0, lost: 0, noFolder: 0 };
    for (const loss of LOSSES.filter((folders) => (folders.length === 0) === whole)) {
      const kept = loss.map((folder) => ({ folder: path.join(source, folder), text: fs.readFileSync(path.join(source, folder, "SKILL.md")) }));
      for (const { folder } of kept) fs.rmSync(folder, { recursive: true });
      for (const start of starts) {
        const recorded = under(start.folders);
        const lost = recorded.filter((skill) => loss.includes(skill));
        let followed = false;
        for (const next of CHOICES) {
          const says = `${start.folders.join(" + ")} to ${next.join(" + ")}, source without ${loss.join(" + ") || "nothing"}`;
          fs.writeFileSync(record, start.text);
          fs.rmSync(filesRoot, { recursive: true, force: true });
          const leftOut = recorded.filter((skill) => !under(next).includes(skill));
          const noFolder = next.find((folder) => loss.includes(folder));
          let message = "";
          try {
            engine.add(source, next);
          } catch (error) {
            assert.ok(error instanceof PackdeckError, says);
            message = error.message;
            assert.equal(fs.readFileSync(record, "utf8"), start.text, says);
            assert.equal(fs.existsSync(filesRoot), false, says);
          }
          if (noFolder) {
            assert.equal(message, `no skill folder ${noFolder}`, says);
            outcomes.noFolder++;
          } else if (lost.length > 0) {
            const names = /^team-pack cannot be restored because the source no longer has (.+) in its recorded folder;/.exec(message)?.[1];
            assert.deepEqual(names?.split(", "), [...new Set(lost.map((skill) => SKILL_NAMES[skill]))], says);
            outcomes.lost++;
          } else if (leftOut.length > 0) {
            const words = /^team-pack cannot be restored because the folders named with --skills leave out (.+), so Packdeck left the library copy alone; name (.+) with --skills instead$/.exec(message);
            assert.deepEqual(words?.[1].split(", "), leftOut.map((skill) => `${SKILL_NAMES[skill]} in ${skill}`), says);
            const advice = words![2].split(" and ");
            assert.deepEqual(advice, start.folders, says);
            outcomes.leftOut++;
            // The advice depends on the start alone, so it is followed once for each.
            if (!followed) {
              engine.add(source, advice);
              assert.deepEqual(listed(fs.readFileSync(record, "utf8")), listed(start.text), says);
              for (const skill of recorded) assert.ok(fs.existsSync(path.join(filesRoot, skill, "SKILL.md")), says);
              followed = true;
            }
          } else {
            assert.equal(message, "", says);
            outcomes.accepted++;
          }
        }
      }
      for (const { folder, text } of kept) {
        fs.mkdirSync(folder);
        fs.writeFileSync(path.join(folder, "SKILL.md"), text);
      }
    }
    t.diagnostic(`${outcomes.leftOut} left out by --skills, ${outcomes.lost} lost by the source, ${outcomes.noFolder} naming no folder, ${outcomes.accepted} accepted`);
    assert.equal(outcomes.leftOut + outcomes.lost + outcomes.noFolder + outcomes.accepted, starts.length * CHOICES.length * (whole ? 1 : 7));
  });
}
