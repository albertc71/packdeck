// Intent: a report that Apply of a staged set stopped with every file as before, and its change card then read "Not recorded"
// and offered only Close. The rule: when Apply of a staged set stops, the card offers the set again exactly when everything is
// as it was before the press; a set that was applied, or whose changes were not all put back, is never offered again. What
// could not be put back is put back by the next locked write once the disk works again.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { recoverPluginWrites } from "../src/plugin-writes.ts";
import { readHistory } from "../src/plugins.ts";
import { plainFolder } from "./scratch-folder.ts";

type Engine = ReturnType<typeof openEngine>;
type Kind = { prepare: (engine: Engine, root: string) => void; operations: (root: string) => unknown[] };

const matt = fileURLToPath(new URL("./fixtures/matt", import.meta.url));
const KINDS: Record<string, Kind> = {
  "swaps two agents and puts two skills back": {
    prepare(engine, root) {
      const folder = path.join(root, ".claude", "skills");
      fs.mkdirSync(path.join(folder, "release-notes"));
      fs.writeFileSync(path.join(folder, "release-notes", "SKILL.md"), "---\nname: release-notes\ndescription: How this team writes its release notes\n---\n\nName each fix.\n");
      engine.scan();
      for (const relativePath of ["release-notes", "team/changelog"]) engine.toggleInstalledSkill({ packId: "installed:claude", relativePath, harness: "kimi", enabled: false });
      // The first skill goes back into a folder that is there; the second one's folder is gone, so the set makes it again.
      fs.rmSync(path.join(folder, "team"), { recursive: true, force: true });
    },
    operations: (root) => [{ op: "remove", id: "agent:kimi" }, { op: "add", id: "agent:orbit", manifest: { id: "orbit", name: "Orbit", reload: "open a fresh session", skills: [{ path: path.join(root, ".claude", "skills"), switch: "quarantine" }] } }],
  },
  "changes a profile and switches it on": {
    prepare(engine, root) {
      // Grok Build gets a copy of the profile's plugin, which Packdeck prepares in Grok's own plugins folder.
      fs.mkdirSync(path.join(root, ".grok"));
      engine.addToProfile(engine.createProfile("Daily").name, engine.add(matt).id, "tdd");
    },
    operations: () => [{ op: "add-member", profile: "profile:Daily", pack: "pack:matt", skill: "grill-with-docs" }, { op: "switch", id: "profile:Daily", enabled: true }],
  },
  "removes a pack": { prepare: (engine) => { engine.add(matt); }, operations: () => [{ op: "remove", id: "pack:matt" }] },
};

// How the disk fails from the chosen write on: that write alone, that write although it was done, or every write after it too,
// so that putting back fails as well, or only those in an agent's folders, so that Packdeck's own record still works.
const FAILURES = ["fails once", "is reported as failed though it was done", "fails, and every write after it", "fails, and every write after it in an agent's folders"] as const;
const WRITES = ["writeFileSync", "renameSync", "mkdirSync", "mkdtempSync", "copyFileSync", "cpSync", "rmSync", "rmdirSync", "unlinkSync", "symlinkSync", "chmodSync", "appendFileSync", "utimesSync"] as const;

// The card's own record and the write lock are left out: a disk that cannot take the record back either leaves the set closed.
const NOT_THE_SET = /[\\/]staged-sets(?:[\\/]|$)|[\\/]\.write-lock|[\\/]\.retired-lock|[\\/]\.lock-/;
// What a stopped Apply may leave without changing anything a person or an agent reads: Packdeck's own working copies, and the
// note of which agent installs it remembers, which only makes the next switch install again.
const LEFTOVERS = /^\.packdeck\/(?:(?:plugin-history|\.publish-[^/]*)\/|\.plugin-write-[^/]*\.tmp$)|^\.packdeck\/agent-installs\.json(?:\.next)?$|(?:^|\/)\.plugin-backup-[^/]*$/;

function filesIn(root: string): Record<string, string> {
  return Object.fromEntries(fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory()).map((entry) => path.join(entry.parentPath, entry.name)).filter((file) => !NOT_THE_SET.test(file))
    .map((file) => [path.relative(root, file).replaceAll(path.sep, "/"), fs.lstatSync(file).isSymbolicLink() ? `link to ${fs.readlinkSync(file)}` : fs.readFileSync(file, "utf8")] as const)
    .filter(([file]) => !LEFTOVERS.test(file)));
}

function changed(before: Record<string, string>, after: Record<string, string>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((file) => before[file] !== after[file]).sort();
}

// Presses Apply on a fresh staged set, or Undo on that set once applied, and lets the disk fail at the write numbered at.
// Returns undefined when the press made fewer writes.
async function stopAt(t: TestContext, kind: Kind, failure: (typeof FAILURES)[number], at: number, button: "Apply" | "Undo" = "Apply") {
  const root = plainFolder("packdeck-stop-");
  try {
    const homes = defaultHomes(root);
    for (const home of [homes.packdeck, homes.claude, homes.kimi!]) fs.mkdirSync(home, { recursive: true });
    const skill = path.join(root, ".claude", "skills", "team", "changelog");
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: changelog\ndescription: How this team writes its changelog\n---\n\nList each change.\n");
    const commands: string[] = [];
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner: { run: (command) => { commands.push(command); return { code: 0, stdout: "", stderr: "" }; } } });
    kind.prepare(engine, root);
    const { id } = await engine.stagedSets.stage({ name: "set.json", text: JSON.stringify({ operations: kind.operations(root) }) });
    const { ok, digest } = engine.stagedSets.check({ id });
    assert.ok(ok);
    // Node loads cpSync's helpers on first use and keeps the fs functions it finds then, so they load before any is replaced.
    fs.cpSync(fileURLToPath(import.meta.url), path.join(root, "copied"));
    const press = () => button === "Apply" ? engine.stagedSets.decide({ id, decision: "apply", digest, person: true }) : engine.stagedSets.undo({ id });
    if (button === "Undo") engine.stagedSets.decide({ id, decision: "apply", digest, person: true });
    const before = filesIn(root);
    commands.length = 0;
    let writes = 0;
    for (const name of WRITES) {
      const real = fs[name] as (...args: unknown[]) => unknown;
      t.mock.method(fs, name, (...args: unknown[]) => {
        if (args.some((arg) => typeof arg === "string" && NOT_THE_SET.test(arg))) return real(...args);
        writes++;
        const agents = args.some((arg) => typeof arg === "string" && path.isAbsolute(arg) && !arg.startsWith(homes.packdeck + path.sep));
        if (writes < at || (writes > at && failure !== FAILURES[2] && !(failure === FAILURES[3] && agents))) return real(...args);
        if (failure === FAILURES[1]) real(...args);
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      });
    }
    let stopped = false;
    try { press(); }
    catch { stopped = true; }
    finally { t.mock.restoreAll(); }
    if (writes < at) return undefined;
    const card = engine.stagedSets.list()[0].decision ?? "offered again";
    const left = changed(before, filesIn(root));
    // The next locked write finishes what a stop left, once the disk works again.
    recoverPluginWrites(homes.packdeck);
    const tookEffect = readHistory(homes.packdeck).sets.length === (button === "Apply" ? 1 : 0);
    return { card, stopped, commands, changed: left, recovered: tookEffect ? [] : changed(before, filesIn(root)), digest, checkedAgain: card === "offered again" ? engine.stagedSets.check({ id }) : undefined };
  } finally {
    t.mock.restoreAll();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

for (const [name, kind] of Object.entries(KINDS)) for (const failure of FAILURES) {
  test(`a set that ${name} is offered again exactly when everything is as before, whichever write of its Apply ${failure}`, async (t) => {
    const seen: Record<string, number> = {};
    for (let at = 1; ; at++) {
      const end = await stopAt(t, kind, failure, at);
      if (!end) break;
      const where = `write ${at}: ${end.card}, changed ${end.changed.join(", ") || "nothing"}`;
      seen[end.card] = (seen[end.card] ?? 0) + 1;
      assert.equal(end.card === "offered again", end.changed.length === 0, where);
      assert.deepEqual(end.recovered, [], `everything is as before once the disk works again, ${where}`);
      assert.equal(end.stopped, end.card === "offered again", `the press says why it stopped, ${where}`);
      if (!end.checkedAgain) continue;
      assert.deepEqual(end.commands, [], `no agent command ran, ${where}`);
      assert.deepEqual([end.checkedAgain.ok, end.checkedAgain.digest], [true, end.digest], `the card's check reads as before the press, ${where}`);
    }
    t.diagnostic(JSON.stringify(seen));
    assert.deepEqual(Object.keys(seen).sort(), ["applied", "offered again", "unconfirmed"], "every ending was reached");
  });
}

// Undo prepares its copies in the same folders as Apply, so the same recovery has to take them away.
test("an Undo that stops leaves everything as before the press once the disk works again, whichever write it stops at", async (t) => {
  let stops = 0;
  for (const failure of [FAILURES[2], FAILURES[3]]) for (let at = 1; ; at++) {
    const end = await stopAt(t, KINDS["swaps two agents and puts two skills back"], failure, at, "Undo");
    if (!end) break;
    if (end.stopped) stops++;
    assert.deepEqual(end.recovered, [], `write ${at} ${failure}`);
  }
  assert.ok(stops > 0, "some press was stopped");
});
