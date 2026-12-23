// Intent: PACK-575 lesson 4 - after a switch or a file change Packdeck rebuilds and sends only the parts of the library
// that changed, and an old state never shows as current.
// Rule 3 (bounded check): for every pair of edits to a skill folder, one after the other, the hash a rebuild reuses is
//   the hash a fresh read of the files gives.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { canonicalSkillIdentity, createSharedReads } from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests, createSnapshotMemory } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { createSnapshotHolder, type SnapshotStamp } from "../src/snapshot-parts.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

// A hash is reused only once its files are 2 s old, so a test moves the clock on instead of waiting.
function filesHaveSettled(t: TestContext) {
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 10_000);
}

// Returns once the file system's clock has moved on, so the next write cannot carry the last one's times.
function nextFileTime(dir: string) {
  const probe = path.join(dir, "clock");
  const time = () => { fs.writeFileSync(probe, ""); return fs.statSync(probe, { bigint: true }).ctimeNs; };
  for (const from = time(); time() === from;);
}

const skill = (name: string, body: string) => `---\nname: ${name}\ndescription: ${name} helper\n---\n\n${body}\n`;

test("bounded check: after every pair of edits to a skill folder, a reused hash is what a fresh read gives", (t) => {
  const root = scratchFolder(t, "packdeck-hash-");
  const folder = path.join(root, "tdd");
  const file = (name: string) => path.join(folder, name);
  let edit = 0;
  const flip = (name: string) => fs.readFileSync(file(name), "utf8").replace(/Step ./, () => `Step ${++edit % 10}`);
  const keepTimes = (name: string, write: () => void) => {
    const { atime, mtime } = fs.statSync(file(name));
    write();
    fs.utimesSync(file(name), atime, mtime);
  };
  const edits: Record<string, () => void> = {
    "nothing": () => {},
    "a longer file": () => fs.appendFileSync(file("SKILL.md"), "More.\n"),
    "same size and modified time": () => keepTimes("SKILL.md", () => fs.writeFileSync(file("SKILL.md"), flip("SKILL.md"))),
    "replaced, same size and modified time": () => keepTimes("notes.md", () => {
      fs.writeFileSync(path.join(root, "new"), flip("notes.md"));
      fs.renameSync(path.join(root, "new"), file("notes.md"));
    }),
    "two files trade names": () => {
      fs.renameSync(file("SKILL.md"), path.join(root, "held"));
      fs.renameSync(file("notes.md"), file("SKILL.md"));
      fs.renameSync(path.join(root, "held"), file("notes.md"));
    },
    "a file added": () => fs.writeFileSync(file(`extra-${++edit}.md`), "Extra\n"),
    "a file renamed": () => {
      fs.writeFileSync(file("moving.md"), "Moving\n");
      fs.renameSync(file("moving.md"), file(`moved-${++edit}.md`));
    },
    "a file removed": () => fs.rmSync(file("spare.md"), { force: true }),
    "the whole folder replaced": () => {
      fs.renameSync(folder, path.join(root, `old-${++edit}`));
      fs.mkdirSync(folder);
      fs.writeFileSync(file("SKILL.md"), skill("tdd", `Step ${edit % 10}`));
      fs.writeFileSync(file("notes.md"), "Step x\n");
    },
    ...(canLinkFiles(t, root) ? {
      "a linked file pointed elsewhere": () => {
        fs.rmSync(file("linked.md"), { force: true });
        fs.symlinkSync(path.join(root, ++edit % 2 ? "target-a" : "target-b"), file("linked.md"));
      },
      "a linked file's target edited": () => fs.writeFileSync(path.join(root, "target-a"), `Step ${++edit % 10}\n`),
    } : {}),
  };
  fs.writeFileSync(path.join(root, "target-a"), "Step a\n");
  fs.writeFileSync(path.join(root, "target-b"), "Step b\n");
  filesHaveSettled(t);
  const reads = createSharedReads();
  const hash = () => canonicalSkillIdentity(folder, [], "claude")?.sha256;
  for (const [first, applyFirst] of Object.entries(edits)) {
    for (const [second, applySecond] of Object.entries(edits)) {
      fs.rmSync(folder, { recursive: true, force: true });
      fs.mkdirSync(folder);
      fs.writeFileSync(file("SKILL.md"), skill("tdd", "Step 0"));
      fs.writeFileSync(file("notes.md"), "Step y\n");
      fs.writeFileSync(file("spare.md"), "Spare\n");
      reads.during(hash);
      for (const apply of [applyFirst, applySecond]) {
        nextFileTime(root);
        apply();
        const fresh = hash();
        assert.ok(fresh);
        assert.equal(reads.during(hash), fresh, `${first}, then ${second}`);
      }
    }
  }
});

function library(t: TestContext) {
  const root = scratchFolder(t, "packdeck-partial-");
  const homes = defaultHomes(root);
  const write = (home: "claude" | "codex", name: string, body: string) => {
    const folder = path.join(homes[home], "skills", name);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), skill(name, body));
    fs.writeFileSync(path.join(folder, "notes.md"), `${name} notes\n`);
  };
  for (let index = 0; index < 60; index++) write("claude", `helper-${index}`, `Helper ${index}`);
  write("claude", "tdd", "Red, green 1");
  write("codex", "tdd", "Red, green 1");
  const open = (options?: Parameters<typeof createPanelRequests>[1]) =>
    createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }), options);
  const requests = open();
  // The first scan writes Packdeck's own files.
  requests["packdeck.scan"]();
  return { homes, write, open, requests };
}
type Requests = ReturnType<typeof createPanelRequests>;

// As the panel does: ask from the version held, and take the answer as it arrives from the other process.
function panel(requests: Requests) {
  const holder = createSnapshotHolder<any>();
  return (since: SnapshotStamp | null = holder.since()) => {
    const answer = structuredClone(requests["packdeck.snapshot"]({ since }));
    return { answer, partial: "changes" in answer, size: JSON.stringify(answer).length, shown: holder.take(answer) };
  };
}

test("after a switch, an edit, an added and a removed skill, the changes sent add up to what a new engine reads", (t) => {
  const { homes, write, open, requests } = library(t);
  filesHaveSettled(t);
  const ask = panel(requests);
  const first = ask();
  assert.equal(first.partial, false);
  const tdd = first.shown.installed.find((item: any) => item.packId === "installed:claude" && item.name === "tdd");
  const steps: Record<string, () => void> = {
    "switched off": () => { requests["packdeck.installed.toggle"]({ pack: tdd.packId, path: tdd.relativePath, harness: "claude", enabled: false }); },
    "switched on": () => { requests["packdeck.installed.toggle"]({ pack: tdd.packId, path: tdd.relativePath, harness: "claude", enabled: true }); },
    "edited": () => { write("claude", "tdd", "Red, green 2"); },
    "added": () => { write("claude", "new-helper", "New"); },
    "removed": () => { fs.rmSync(path.join(homes.claude, "skills", "helper-7"), { recursive: true }); },
    "nothing": () => {},
  };
  for (const [what, apply] of Object.entries(steps)) {
    nextFileTime(homes.packdeck);
    apply();
    const { shown, partial, size } = ask();
    const fresh = structuredClone(open()["packdeck.snapshot"]());
    assert.deepStrictEqual(shown, fresh, what);
    assert.equal(JSON.stringify(shown), JSON.stringify(fresh), `${what}, in the same order`);
    assert.ok(partial, `${what} sends only the changes`);
    assert.ok(size < JSON.stringify(fresh).length / 5, `${what} sends ${size} of ${JSON.stringify(fresh).length}`);
  }
});

test("a rebuild reads a skill's files again only when they changed or may just have, and always after Refresh", (t) => {
  const { homes, write, requests } = library(t);
  // Only the duplicate check's hash opens a skill's notes.
  const notes: string[] = [];
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", ((file: never, ...rest: never[]) => {
    if (String(file).endsWith("notes.md")) notes.push(path.basename(path.dirname(String(file))));
    return read(file, ...rest);
  }) as typeof fs.readFileSync);
  const ask = panel(requests);
  const opened = () => { notes.length = 0; ask(); return [...notes].sort(); };
  assert.equal(opened().length, 62, "the first rebuild opens every skill once");
  assert.equal(opened().length, 62, "files written less than 2 s ago are opened again, since their times may not tell");
  filesHaveSettled(t);
  assert.equal(opened().length, 62);
  assert.deepEqual(opened(), []);
  nextFileTime(homes.packdeck);
  write("claude", "helper-3", "Changed");
  assert.deepEqual(opened(), ["helper-3"]);
  requests["packdeck.scan"]();
  assert.equal(opened().length, 62, "Refresh forgets what was kept");
});

// Intent: PACK-611 - Loadout uses the readings the library view keeps, with the same result as before.
test("Loadout opens a skill's files again only when they changed, shows what a new engine shows, and leaves the kept readings for the next rebuild", (t) => {
  const { homes, write, open, requests } = library(t);
  // A profile that is on holds a library skill, which only the rebuild's duplicate check reads.
  const source = path.join(path.dirname(homes.packdeck), "release-kit");
  fs.mkdirSync(path.join(source, "skills", "changelog"), { recursive: true });
  fs.writeFileSync(path.join(source, "skills", "changelog", "SKILL.md"), skill("changelog", "Group changes by reader."));
  fs.writeFileSync(path.join(source, "skills", "changelog", "notes.md"), "changelog notes\n");
  const pack = requests["packdeck.add"]({ source, folders: [] }) as { id: string };
  requests["packdeck.profile.create"]({ name: "Releases" });
  requests["packdeck.profile.add"]({ name: "Releases", pack: pack.id });
  requests["packdeck.profile.switch"]({ name: "Releases", enabled: true });
  const notes: string[] = [];
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", ((file: never, ...rest: never[]) => {
    if (String(file).endsWith("notes.md")) notes.push(path.basename(path.dirname(String(file))));
    return read(file, ...rest);
  }) as typeof fs.readFileSync);
  const opened = (work: () => unknown) => { notes.length = 0; work(); return [...new Set(notes)].sort(); };
  const shown = (from: Requests) => {
    const { generatedAt, ...report } = structuredClone(from["packdeck.loadout"]({}));
    return report;
  };
  filesHaveSettled(t);
  assert.ok(opened(() => requests["packdeck.snapshot"]()).includes("changelog"));
  assert.deepEqual(opened(() => shown(requests)), [], "nothing changed since the library was read");
  nextFileTime(homes.packdeck);
  write("claude", "helper-3", "Changed");
  write("codex", "new-helper", "New");
  assert.deepEqual(opened(() => shown(requests)), ["helper-3", "new-helper"]);
  assert.deepEqual(opened(() => requests["packdeck.snapshot"]()), [], "the rebuild after a Loadout opens nothing twice");
  const report = shown(requests);
  assert.deepStrictEqual(report, shown(open()));
  const claude = report.agents.find((agent) => agent.harness === "claude")!;
  assert.equal(claude.entries.filter((entry) => entry.kind === "skill").length, 62, "61 installed and the profile's one");
});

// The desktop engine builds its requests again when the login shell's PATH arrives, usually at the first switch.
test("requests that replace earlier ones with their memory send only what changed since", (t) => {
  const { write, open } = library(t);
  const memory = createSnapshotMemory();
  const before = structuredClone(open({ memory })["packdeck.snapshot"]({ since: null })) as any;
  write("claude", "helper-3", "Changed");
  const answer = structuredClone(open({ memory })["packdeck.snapshot"]({ since: before.stamp })) as any;
  assert.ok("changes" in answer);
  const holder = createSnapshotHolder<any>();
  holder.take(before);
  assert.deepStrictEqual(holder.take(answer), structuredClone(open()["packdeck.snapshot"]()));
});
