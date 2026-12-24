// Intent: a report that Apply of a staged set stopped with every file as before, and its change card then read "Not recorded"
// and offered only Close. The rule: when Apply of a staged set stops, the card offers the set again exactly when everything is
// as it was before the press; a set that was applied, or whose changes were not all put back, is never offered again.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { plainFolder } from "./scratch-folder.ts";

type Engine = ReturnType<typeof openEngine>;
type Kind = { prepare: (engine: Engine) => void; operations: (root: string) => unknown[] };

const matt = fileURLToPath(new URL("./fixtures/matt", import.meta.url));
const KINDS: Record<string, Kind> = {
  "swaps two agents and puts a skill back": {
    prepare(engine) {
      engine.scan();
      engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "changelog", harness: "kimi", enabled: false });
    },
    operations: (root) => [{ op: "remove", id: "agent:kimi" }, { op: "add", id: "agent:orbit", manifest: { id: "orbit", name: "Orbit", reload: "open a fresh session", skills: [{ path: path.join(root, ".claude", "skills"), switch: "quarantine" }] } }],
  },
  "changes a profile and switches it on": {
    prepare(engine) {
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
const LEFTOVERS = /^\.packdeck\/(?:plugin-history|\.publish-[^/]*)\/|^\.packdeck\/agent-installs\.json(?:\.next)?$|(?:^|\/)\.plugin-backup-[^/]*$|\.tmp$/;

function filesIn(root: string): Record<string, string> {
  return Object.fromEntries(fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory()).map((entry) => path.join(entry.parentPath, entry.name)).filter((file) => !NOT_THE_SET.test(file))
    .map((file) => [path.relative(root, file).replaceAll(path.sep, "/"), fs.lstatSync(file).isSymbolicLink() ? `link to ${fs.readlinkSync(file)}` : fs.readFileSync(file, "utf8")] as const)
    .filter(([file]) => !LEFTOVERS.test(file)));
}

function changed(before: Record<string, string>, after: Record<string, string>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((file) => before[file] !== after[file]).sort();
}

// Presses Apply on a fresh staged set and lets the disk fail at the write numbered at. Returns undefined when Apply made fewer writes.
async function stopAt(t: TestContext, kind: Kind, failure: (typeof FAILURES)[number], at: number) {
  const root = plainFolder("packdeck-stop-");
  try {
    const homes = defaultHomes(root);
    for (const home of [homes.packdeck, homes.claude, homes.kimi!]) fs.mkdirSync(home, { recursive: true });
    const skill = path.join(root, ".claude", "skills", "changelog");
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: changelog\ndescription: How this team writes its changelog\n---\n\nList each change.\n");
    const commands: string[] = [];
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner: { run: (command) => { commands.push(command); return { code: 0, stdout: "", stderr: "" }; } } });
    kind.prepare(engine);
    const { id } = await engine.stagedSets.stage({ name: "set.json", text: JSON.stringify({ operations: kind.operations(root) }) });
    const { ok, digest } = engine.stagedSets.check({ id });
    assert.ok(ok);
    const before = filesIn(root);
    // Node loads cpSync's helpers on first use and keeps the fs functions it finds then, so they load before any is replaced.
    fs.cpSync(fileURLToPath(import.meta.url), path.join(root, "copied.tmp"));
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
    try { engine.stagedSets.decide({ id, decision: "apply", digest, person: true }); }
    catch { stopped = true; }
    finally { t.mock.restoreAll(); }
    if (writes < at) return undefined;
    const card = engine.stagedSets.list()[0].decision ?? "offered again";
    return { card, stopped, commands, changed: changed(before, filesIn(root)), digest, checkedAgain: card === "offered again" ? engine.stagedSets.check({ id }) : undefined };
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
      assert.equal(end.stopped, end.card === "offered again", `the press says why it stopped, ${where}`);
      if (!end.checkedAgain) continue;
      assert.deepEqual(end.commands, [], `no agent command ran, ${where}`);
      assert.deepEqual([end.checkedAgain.ok, end.checkedAgain.digest], [true, end.digest], `the card's check reads as before the press, ${where}`);
    }
    t.diagnostic(JSON.stringify(seen));
    assert.deepEqual(Object.keys(seen).sort(), ["applied", "offered again", "unconfirmed"], "every ending was reached");
  });
}
