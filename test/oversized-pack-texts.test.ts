// Intent: the ask "When a library pack's slash command or subagent file is over Packdeck's 5 MB limit, the parts list,
// profile switches and import preview name the file and its size limit instead of leaving it out or calling it missing".
// VISION.md: "Failures are named, never guessed." The import preview's half is test/profile-import-unread-settings.test.ts's.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { LIMITS } from "../src/checks.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, packFilesRoot } from "../src/paths.ts";
import { loadProfiles, saveProfiles } from "../src/store.ts";
import type { ProfileMember } from "../src/types.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const FILES = {
  ".claude-plugin/plugin.json": JSON.stringify({ name: "team-pack", commands: "./ops/status.md" }),
  "skills/sql-tuning/SKILL.md": "---\nname: sql-tuning\ndescription: Finds slow queries\n---\n\nRead the query plan first.\n",
  "commands/deploy.md": "---\ndescription: Deploys the branch to staging\n---\n\nDeploy the branch.\n",
  "ops/status.md": "---\ndescription: Shows the status of staging\n---\n\nCheck the staging health.\n",
  "agents/tester.md": "---\nname: qa-tester\ndescription: Runs the tests a change needs\n---\n\nRun the tests.\n",
  "agents/reviewer.md": "---\nname: reviewer\ndescription: Reviews a change for regressions\n---\n\nList each problem.\n",
};
type File = keyof typeof FILES;
const [DEPLOY, STATUS, TESTER, REVIEWER] = ["commands/deploy.md", "ops/status.md", "agents/tester.md", "agents/reviewer.md"] as const satisfies File[];
// What each file is called in a notice, and where a generated plugin holds it.
const CALLED: Partial<Record<File, string>> = { [DEPLOY]: "the command deploy.md", [STATUS]: "the command status.md", [TESTER]: "the subagent tester.md", [REVIEWER]: "the subagent reviewer.md" };
const TOO_LARGE = "it is larger than 5 MB";

// A library holding the pack, and one profile for each way a profile can hold a command or subagent: with the whole pack,
// picked with the id Packdeck saves, picked by name alone as an import whose file left the id out saves it, or not at all.
function library(t: TestContext) {
  const root = scratchFolder(t, "packdeck-oversized-");
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.claude, { recursive: true });
  for (const [name, text] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(root, "team-pack", name)), { recursive: true });
    fs.writeFileSync(path.join(root, "team-pack", name), text);
  }
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(path.join(root, "team-pack"));
  for (const name of ["Daily", "Picked", "Named", "Reader"]) engine.createProfile(name);
  engine.addToProfile("Daily", pack.id);
  engine.addToProfile("Picked", pack.id, undefined, undefined, { kind: "command", memberName: "deploy" });
  engine.addToProfile("Picked", pack.id, undefined, undefined, { kind: "agent", memberName: "qa-tester" });
  engine.addToProfile("Reader", pack.id, "sql-tuning");
  const byName: ProfileMember[] = [{ packId: pack.id, kind: "command", memberName: "deploy" }, { packId: pack.id, kind: "agent", memberName: "qa-tester" }];
  saveProfiles(homes.packdeck, loadProfiles(homes.packdeck).map((profile) => (profile.name === "Named" ? { ...profile, members: byName } : profile)));
  const at = (file: File) => path.join(packFilesRoot(homes.packdeck, pack.id), file);
  return {
    root, engine, at,
    resize: (file: File, bytes: number) => {
      fs.writeFileSync(at(file), FILES[file]);
      fs.truncateSync(at(file), bytes);
    },
    // What the parts list of one profile shows and what it says it cannot show.
    listed: (profile: string) => {
      const rows = engine.parts(profile) as { kind: string; packId?: string; file?: string; reason?: string }[];
      return {
        shown: rows.filter((row) => !row.reason).map((row) => row.file).sort(),
        notShown: rows.filter((row) => row.reason).sort((a, b) => (a.file! < b.file! ? -1 : 1)),
      };
    },
    published: (profile: string) => ([DEPLOY, STATUS, TESTER, REVIEWER] as const).filter((file) =>
      fs.existsSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", `pd-${profile.toLowerCase()}`, file.replace(/^ops/, "commands")))).sort(),
  };
}

const row = (file: File, why = TOO_LARGE) => ({ kind: "unread", packId: "team-pack", file, reason: `${CALLED[file]} cannot be shown; Packdeck could not read ${file} (${why})` });
const leftOut = (said: string[]) => said.filter((line) => /\bleft out\b/.test(line)).sort();
const message = (profile: string, what: string, files: string[], why = TOO_LARGE) =>
  `${profile}: left out ${what} from team-pack; Packdeck could not read ${files.map((file) => `${file} (${why})`).join(", ")}. The next skill or profile switch tries ${files.length === 1 ? "it" : "them"} again`;

// Bounded check of one rule on the real engine: a command or subagent a profile holds is in its parts list and its
// generated plugin whenever its file is within the limit; otherwise the parts list and each switch name its file when that
// is over the limit, or, for a subagent that is not found by its name, each subagent file over the limit, since that name
// may be inside one; and nothing else is named. A command and two subagents, each within the limit, over it or gone, and a
// command the manifest declares elsewhere, within it or over it, are tried with four profiles: 3 x 3 x 3 x 2 x 4 = 216
// cases. Each state follows another, so a file back within the limit is published again without a notice.
test("bounded check: whichever of a pack's command and subagent files are over 5 MB or gone, the parts list and a switch name each oversized file with the limit for each profile it may be missing from, and nothing else", (t) => {
  const { engine, at, resize, listed, published } = library(t);
  const states = ["within", "over", "gone"] as const;
  type State = (typeof states)[number];
  let on = false;
  let cases = 0;
  for (const deploy of states) for (const status of ["within", "over"] as const) for (const tester of states) for (const reviewer of states) {
    const now: [File, State][] = [[DEPLOY, deploy], [STATUS, status], [TESTER, tester], [REVIEWER, reviewer]];
    for (const [file, state] of now) {
      if (state === "over") resize(file, LIMITS.fileBytes + 1);
      else if (state === "within") fs.writeFileSync(at(file), FILES[file]);
      else fs.rmSync(at(file), { force: true });
    }
    const within = (...files: File[]) => files.filter((file) => now.some(([name, state]) => name === file && state === "within")).sort();
    const over = (...files: File[]) => files.filter((file) => now.some(([name, state]) => name === file && state === "over")).sort();
    const own = (files: File[]) => files.map((file) => ({ what: CALLED[file]!, files: [file] }));
    // The subagent both picks name is in tester.md under another name than the file's, which only its saved id tells.
    const maybe = tester === "within" ? [] : over(TESTER, REVIEWER);
    const byName = maybe.length > 0 ? [{ what: "the subagent qa-tester", files: maybe }] : [];
    const expected: Record<string, { holds: File[]; lost: { what: string; files: File[] }[] }> = {
      Daily: { holds: within(DEPLOY, STATUS, TESTER, REVIEWER), lost: own(over(DEPLOY, STATUS, TESTER, REVIEWER)) },
      Picked: { holds: within(DEPLOY, TESTER), lost: [...own(over(DEPLOY)), ...(tester === "over" ? own([TESTER]) : byName)] },
      Named: { holds: within(DEPLOY, TESTER), lost: [...own(over(DEPLOY)), ...byName] },
      Reader: { holds: [], lost: [] },
    };
    const said = leftOut((on ? engine.off("Daily") : engine.on("Daily")).effects);
    on = !on;
    assert.deepEqual(
      said,
      Object.entries(expected).flatMap(([profile, { lost }]) => lost.map(({ what, files }) => message(profile, what, files.map(at)))).sort(),
      `switch: ${JSON.stringify(now)}`,
    );
    for (const [profile, { holds, lost }] of Object.entries(expected)) {
      const label = `${profile}: ${JSON.stringify(now)}`;
      assert.deepEqual(listed(profile), { shown: holds, notShown: lost.flatMap(({ files }) => files).sort().map((file) => row(file)) }, label);
      assert.deepEqual(published(profile), holds, label);
      cases += 1;
    }
  }
  assert.equal(cases, 216);
  t.diagnostic(`${cases} cases`);
});

// Intent: the same ask, "over Packdeck's 5 MB limit": 5 MB is 5,242,880 bytes, and a file of exactly that size is not over it.
// README.md: "Each skill or profile switch, All off and Restore then name what was left out, the file or folder and the reason".
test("a command file of exactly 5 MB is listed and published, and with one byte more the whole library's parts list, All off and Restore name it", (t) => {
  const { engine, at, resize, listed, published } = library(t);
  const text = Buffer.from(FILES[DEPLOY].padEnd(5_242_880, `${"Check each step of the rollout. ".repeat(30)}\n`));
  fs.writeFileSync(at(DEPLOY), text);
  assert.deepEqual(leftOut(engine.on("Picked").effects), []);
  assert.deepEqual([listed("Picked").notShown, published("Picked")], [[], [TESTER, DEPLOY]]);

  resize(DEPLOY, 5_242_881);
  assert.deepEqual((engine.parts() as { reason?: string }[]).filter((part) => part.reason), [row(DEPLOY)]);
  const says = ["Daily", "Named", "Picked"].map((profile) => message(profile, "the command deploy.md", [at(DEPLOY)]));
  assert.deepEqual(leftOut(engine.allProfilesOff().effects), says);
  assert.deepEqual(leftOut(engine.restore()), says);
});

// Intent: VISION.md, "Failures are named, never guessed": the parts list names a command or subagent file it skips for any
// other reason a switch already names, not only for its size.
test("the parts list names a command file that cannot be read and a subagent file that is a link", { skip: readsEverything }, (t) => {
  const { root, at, listed } = library(t);
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  if (!canLinkFiles(t, outside)) return;
  fs.renameSync(at(TESTER), path.join(outside, "tester.md"));
  fs.symlinkSync(path.join(outside, "tester.md"), at(TESTER), "file");
  const reopen = denyRead(at(DEPLOY));
  try {
    const { shown, notShown } = listed("Picked");
    assert.deepEqual(shown, []);
    assert.deepEqual(notShown.map((part) => ({ ...part, reason: part.reason!.replace(/\((?:EACCES|EPERM)\)/, "(refused)") })), [row(TESTER, "it is a link, which Packdeck does not follow"), row(DEPLOY, "refused")]);
  } finally {
    reopen();
  }
});
