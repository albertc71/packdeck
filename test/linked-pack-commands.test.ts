// Intent: when a library pack's command or subagent file, or its commands or agents folder, is a link, each switch, All off
// and Restore must leave it out without following the link and name it, with the reason, for each profile written without it.
// VISION.md: "Failures are named, never guessed."
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { loadApprovals, saveApprovals } from "../src/approvals.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, packFilesRoot } from "../src/paths.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const SQL = "---\nname: sql-tuning\ndescription: Finds slow queries\n---\n\nRead the query plan first.\n";
const DEPLOY = "---\ndescription: Deploys the branch to staging\n---\n\nDeploy the branch.\n";
const STATUS = "---\ndescription: Shows the status of staging\n---\n\nCheck the staging health.\n";
const PUSH = "---\ndescription: Pushes the branch after checks pass\n---\n\nPush the branch.\n";
const TESTER = "---\nname: tester\ndescription: Runs the tests a change needs\n---\n\nRun the tests.\n";
const REVIEWER = "---\nname: reviewer\ndescription: Reviews a change for regressions\n---\n\nList each problem.\n";
const GUARD = JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/scripts/guard.js" }] }] } });
const SCRIPTS = { "scripts/guard.js": "process.exit(0);\n" };
const LINKED = "it is a link, which Packdeck does not follow";

const EVERY_PART = {
  ".claude-plugin/plugin.json": JSON.stringify({ name: "team-pack" }),
  "skills/sql-tuning/SKILL.md": SQL,
  "commands/deploy.md": DEPLOY,
  "commands/status.md": STATUS,
  "agents/tester.md": TESTER,
  "agents/reviewer.md": REVIEWER,
  "hooks/hooks.json": GUARD,
  ...SCRIPTS,
};

function library(t: TestContext, files: Record<string, string>) {
  const root = scratchFolder(t, "packdeck-linked-pack-cmd-");
  const homes = defaultHomes(root);
  const put = (folder: string, texts: Record<string, string>) => {
    for (const [name, text] of Object.entries(texts)) {
      fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
      fs.writeFileSync(path.join(folder, name), text);
    }
  };
  fs.mkdirSync(homes.codex, { recursive: true });
  put(path.join(homes.claude, "skills"), { "code-review/SKILL.md": "---\nname: code-review\ndescription: Reviews a pull request for regressions\n---\n\nList each problem.\n" });
  put(path.join(root, "team-pack"), files);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.scan();
  const pack = engine.add(path.join(root, "team-pack"));
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id);
  engine.on("Daily");
  for (const part of engine.parts()) if ("hash" in part) engine.allowPart(part.id, part.hash);
  let enabled = true;
  return {
    root, homes, engine, pack,
    at: (name: string) => path.join(packFilesRoot(homes.packdeck, pack.id), name),
    switchSkill: () => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", enabled: (enabled = !enabled) }).effects,
    published: (profile: string) => {
      const read = (name: string) => {
        const place = path.join(homes.packdeck, "generated", "marketplace", "plugins", `pd-${profile.toLowerCase()}`, name);
        return fs.existsSync(place) ? fs.readFileSync(place, "utf8") : "";
      };
      return [
        ...(read("commands/deploy.md") && read("command-skills/deploy/SKILL.md") ? ["deploy"] : []),
        ...(read("commands/status.md") && read("command-skills/status/SKILL.md") ? ["status"] : []),
        ...(read("agents/tester.md") ? ["tester"] : []),
        ...(read("agents/reviewer.md") ? ["reviewer"] : []),
        ...(read("hooks/hooks.json").includes("guard.js") ? ["hook"] : []),
      ];
    },
  };
}

const leftOut = (said: string[]) => said.filter((line) => /^\w+: .*\bleft out\b/.test(line)).sort();
const message = (profile: string, what: string, ...files: string[]) =>
  `${profile}: left out ${what} from team-pack; Packdeck could not read ${files.join(", ")}. The next skill or profile switch tries ${files.length === 1 ? "it" : "them"} again`;

type Row = { kind: string; packId?: string; file?: string; folder?: string; reason?: string };
const unsearchedRows = (rows: Row[]) => rows.filter((row) => row.kind === "unsearched").sort((a, b) => (a.reason ?? "").localeCompare(b.reason ?? ""));

// Moves a file or folder out of its pack and leaves a link to it, as a pack added from a folder or cloned with Git can hold.
function replaceWithLink(place: string, outside: string): () => void {
  const moved = path.join(outside, `${path.basename(place)}-${fs.readdirSync(outside).length}`);
  const isDir = fs.statSync(place).isDirectory();
  fs.renameSync(place, moved);
  fs.symlinkSync(moved, place, isDir ? "junction" : "file");
  return () => {
    fs.rmSync(place);
    fs.renameSync(moved, place);
  };
}

// Bounded check of one rule on the real engine: whenever a library pack's command or subagent file, or its commands or
// agents folder, is a link, every switch, All off and Restore goes through without following the link and names each such
// linked file or folder once, with the reason, for each profile written without the commands or subagents it holds, while
// publishing every unaffected plain part and saying nothing for a profile holding only a skill. Every combination of plain,
// linked file and linked folder for commands and agents (3 x 3 = 9 states) is tried in all 4 on/off states of Daily and
// Picked across all 7 actions (252 cases), plus an initial Restore and post-repair verification for every combination.
test("bounded check: whenever a library pack's command or subagent file, or its commands or agents folder, is a link, every switch, All off and Restore leaves it out and names it once for each affected profile", (t) => {
  const { root, homes, engine, pack, at, switchSkill, published } = library(t, EVERY_PART);
  engine.createProfile("Picked");
  for (const [kind, memberName] of [["command", "deploy"], ["agent", "tester"], ["hook", "hook on PreToolUse matching Bash"]] as const) {
    engine.addToProfile("Picked", pack.id, undefined, undefined, { kind, memberName });
  }
  engine.createProfile("Reader");
  engine.addToProfile("Reader", pack.id, "sql-tuning");
  for (const profile of ["Picked", "Reader"]) engine.on(profile);
  const allowed = loadApprovals(homes.packdeck);
  assert.equal(allowed.length, 1);
  const dailyAll = ["deploy", "status", "tester", "reviewer", "hook"];
  const pickedAll = ["deploy", "tester", "hook"];
  assert.deepEqual([published("Daily"), published("Picked"), published("Reader")], [dailyAll, pickedAll, []]);

  const isOn = (name: string) => engine.status().profiles.find((profile) => profile.name === name)!.on;
  const flip = (name: string) => (isOn(name) ? engine.off(name) : engine.on(name)).effects;
  const actions: Record<string, () => string[]> = {
    // First while code-review is still on, so turning all skills off writes every profile.
    "turn all skills off": () => engine.allPacksOff().effects,
    "switch a skill": () => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", enabled: true }).effects,
    "switch Daily": () => flip("Daily"),
    "switch Picked": () => flip("Picked"),
    "confirm the preview of switching Daily": () => {
      const set = { operations: [{ op: "switch", id: "profile:Daily", enabled: !isOn("Daily") }] };
      return engine.plugins.apply(set, engine.plugins.check(set).digest).effects;
    },
    "turn all profiles off": () => engine.allProfilesOff().effects,
    restore: () => engine.restore(),
  };

  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  type LinkMode = "plain" | "file" | "folder";
  const modes: LinkMode[] = canLinkFiles(t, outside) ? ["plain", "file", "folder"] : ["plain", "folder"];
  const switchedOn = [[], ["Daily"], ["Picked"], ["Daily", "Picked"]];
  let tried = 0;

  for (const cmdMode of modes) {
    for (const agentMode of modes) {
      const mend: (() => void)[] = [];
      if (cmdMode === "file") mend.push(replaceWithLink(at("commands/deploy.md"), outside));
      if (cmdMode === "folder") mend.push(replaceWithLink(at("commands"), outside));
      if (agentMode === "file") mend.push(replaceWithLink(at("agents/tester.md"), outside));
      if (agentMode === "folder") mend.push(replaceWithLink(at("agents"), outside));

      const says = [
        ...(cmdMode === "file" ? [
          message("Daily", "the command deploy.md", `${at("commands/deploy.md")} (${LINKED})`),
          message("Picked", "the command deploy.md", `${at("commands/deploy.md")} (${LINKED})`),
        ] : []),
        ...(cmdMode === "folder" ? [
          message("Daily", "any commands in commands", `${at("commands")} (${LINKED})`),
          message("Picked", "the command deploy", `${at("commands")} (${LINKED})`),
        ] : []),
        ...(agentMode === "file" ? [
          message("Daily", "the subagent tester.md", `${at("agents/tester.md")} (${LINKED})`),
          message("Picked", "the subagent tester.md", `${at("agents/tester.md")} (${LINKED})`),
        ] : []),
        ...(agentMode === "folder" ? [
          message("Daily", "any subagents in agents", `${at("agents")} (${LINKED})`),
          message("Picked", "the subagent tester", `${at("agents")} (${LINKED})`),
        ] : []),
      ].sort();

      const dailyReadable = [
        ...(cmdMode === "plain" ? ["deploy", "status"] : cmdMode === "file" ? ["status"] : []),
        ...(agentMode === "plain" ? ["tester", "reviewer"] : agentMode === "file" ? ["reviewer"] : []),
        "hook",
      ];
      const pickedReadable = [
        ...(cmdMode === "plain" ? ["deploy"] : []),
        ...(agentMode === "plain" ? ["tester"] : []),
        "hook",
      ];
      const combo = `commands=${cmdMode}, agents=${agentMode}`;

      const step = (what: string, from: string) => {
        const label = `${what} from ${from} (${combo})`;
        assert.deepEqual(leftOut(actions[what]()), says, label);
        const dropHook = (items: string[]) => (what === "restore" ? items.filter((item) => item !== "hook") : items);
        assert.deepEqual([published("Daily"), published("Picked"), published("Reader")], [dropHook(dailyReadable), dropHook(pickedReadable), []], label);
        if (what === "restore") saveApprovals(homes.packdeck, allowed);
      };

      try {
        // Restore runs first while the earlier plain copies are still published.
        step("restore", "the start");
        for (const on of switchedOn) {
          for (const what of Object.keys(actions)) {
            for (const profile of ["Daily", "Picked"]) if (isOn(profile) !== on.includes(profile)) step(`switch ${profile}`, "between two cases");
            step(what, `${on.join(" and ") || "no profile"} on`);
            tried += 1;
          }
        }
      } finally {
        for (const repair of mend.reverse()) repair();
      }
      assert.deepEqual(leftOut(switchSkill()), [], `repaired after ${combo}`);
      assert.deepEqual([published("Daily"), published("Picked")], [dailyAll, pickedAll], `repaired after ${combo}`);
    }
  }
  assert.equal(tried, modes.length * modes.length * 4 * 7);
  t.diagnostic(`${tried} cases`);
});

// Intent: the same ask across every place a pack can keep commands and subagents, plus dangling links, symlink loops,
// packs without skills, shared folders, and links that take nothing away.
test("linked nested files and folders, manifest-declared paths, linked parent folders, dangling links, loops and packs without skills are named once, and non-markdown file links stay quiet", (t) => {
  const manifest = JSON.stringify({ name: "team-pack" });
  const base = { ".claude-plugin/plugin.json": manifest, "skills/sql-tuning/SKILL.md": SQL, "commands/deploy.md": DEPLOY, "agents/tester.md": TESTER };
  const { "skills/sql-tuning/SKILL.md": _, ...withoutSkill } = base;
  const declared = {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "team-pack", commands: ["./ops/rollback.md", "./ops/db"], agents: ["./ops/auditor.md", "./ops/specialists"] }),
    "skills/sql-tuning/SKILL.md": SQL,
    "ops/rollback.md": DEPLOY,
    "ops/db/vacuum.md": PUSH,
    "ops/auditor.md": TESTER,
    "ops/specialists/lead.md": REVIEWER,
  };
  type Shape = {
    shape: string;
    files: Record<string, string>;
    spoil: (at: (name: string) => string, outside: string) => void;
    says: [what: string, file: string, why: string][];
    unsearched?: [what: string, folder: string, why: string][];
    fileLinks?: true;
    stillPublished?: string[];
  };
  const folderWhy = (folder: string) => `its folder ${folder} is a link, which Packdeck does not follow`;
  const shapes: Shape[] = [
    {
      shape: "nested linked command and subagent files beside plain neighbours",
      files: { ...base, "commands/git/push.md": PUSH, "agents/team/lead.md": REVIEWER },
      spoil: (at, outside) => { replaceWithLink(at("commands/git/push.md"), outside); replaceWithLink(at("agents/team/lead.md"), outside); },
      says: [
        ["the command git/push.md", "commands/git/push.md", LINKED],
        ["the subagent team/lead.md", "agents/team/lead.md", LINKED],
      ],
      fileLinks: true,
      stillPublished: ["commands/deploy.md", "agents/tester.md"],
    },
    {
      shape: "nested linked subfolders inside commands and agents beside plain neighbours",
      files: { ...base, "commands/git/push.md": PUSH, "agents/team/lead.md": REVIEWER },
      spoil: (at, outside) => { replaceWithLink(at("commands/git"), outside); replaceWithLink(at("agents/team"), outside); },
      says: [
        ["any commands in commands/git", "commands/git", LINKED],
        ["any subagents in agents/team", "agents/team", LINKED],
      ],
      unsearched: [
        ["any commands in commands/git", "commands/git", LINKED],
        ["any subagents in agents/team", "agents/team", LINKED],
      ],
      stillPublished: ["commands/deploy.md", "agents/tester.md"],
    },
    {
      shape: "manifest-declared command and subagent files replaced by links",
      files: declared,
      spoil: (at, outside) => { replaceWithLink(at("ops/rollback.md"), outside); replaceWithLink(at("ops/auditor.md"), outside); },
      says: [
        ["the command rollback.md", "ops/rollback.md", LINKED],
        ["the subagent auditor.md", "ops/auditor.md", LINKED],
      ],
      fileLinks: true,
      stillPublished: ["commands/vacuum.md", "agents/lead.md"],
    },
    {
      shape: "manifest-declared command and subagent folders replaced by links",
      files: declared,
      spoil: (at, outside) => { replaceWithLink(at("ops/db"), outside); replaceWithLink(at("ops/specialists"), outside); },
      says: [
        ["any commands in ops/db", "ops/db", LINKED],
        ["any subagents in ops/specialists", "ops/specialists", LINKED],
      ],
      unsearched: [
        ["any commands in ops/db", "ops/db", LINKED],
        ["any subagents in ops/specialists", "ops/specialists", LINKED],
      ],
      stillPublished: ["commands/rollback.md", "agents/auditor.md"],
    },
    {
      shape: "linked parent folder leading to manifest-declared files and folders",
      files: declared,
      spoil: (at, outside) => { replaceWithLink(at("ops"), outside); },
      says: [
        ["the command rollback.md", "ops/rollback.md", folderWhy("ops")],
        ["any commands in ops/db", "ops/db", folderWhy("ops")],
        ["the subagent auditor.md", "ops/auditor.md", folderWhy("ops")],
        ["any subagents in ops/specialists", "ops/specialists", folderWhy("ops")],
      ],
      unsearched: [
        ["any commands in ops/db", "ops/db", folderWhy("ops")],
        ["any subagents in ops/specialists", "ops/specialists", folderWhy("ops")],
      ],
    },
    {
      shape: "linked parent folder that leads to an empty folder without the declared files or folders",
      files: {
        ".claude-plugin/plugin.json": JSON.stringify({ name: "team-pack", commands: ["./ops/rollback.md", "./ops/db"] }),
        "skills/sql-tuning/SKILL.md": SQL,
        "ops/notes.txt": "Nothing declared here.\n",
      },
      spoil: (at, outside) => { replaceWithLink(at("ops"), outside); },
      says: [],
    },
    {
      shape: "dangling links for a command file, a subagent file, a subfolder and a declared parent folder",
      files: { ...base, "commands/git/push.md": PUSH, "ops/rollback.md": DEPLOY, ".claude-plugin/plugin.json": JSON.stringify({ name: "team-pack", commands: "./ops/rollback.md" }) },
      spoil: (at, outside) => {
        const drop = (rel: string) => {
          const place = at(rel);
          const isDir = fs.statSync(place).isDirectory();
          const gone = path.join(outside, `gone-${path.basename(place)}`);
          fs.rmSync(place, { recursive: true, force: true });
          fs.symlinkSync(gone, place, isDir ? "junction" : "file");
        };
        drop("commands/deploy.md");
        drop("agents/tester.md");
        drop("commands/git");
        drop("ops");
      },
      says: [
        ["the command deploy.md", "commands/deploy.md", LINKED],
        ["the subagent tester.md", "agents/tester.md", LINKED],
        ["any commands in commands/git", "commands/git", LINKED],
        ["the command rollback.md", "ops/rollback.md", folderWhy("ops")],
      ],
      unsearched: [["any commands in commands/git", "commands/git", LINKED]],
      fileLinks: true,
    },
    {
      shape: "dangling commands and agents folders",
      files: base,
      spoil: (at, outside) => {
        for (const folder of ["commands", "agents"]) {
          const place = at(folder);
          fs.rmSync(place, { recursive: true, force: true });
          fs.symlinkSync(path.join(outside, `gone-${folder}`), place, "junction");
        }
      },
      says: [
        ["any commands in commands", "commands", LINKED],
        ["any subagents in agents", "agents", LINKED],
      ],
      unsearched: [
        ["any commands in commands", "commands", LINKED],
        ["any subagents in agents", "agents", LINKED],
      ],
    },
    {
      shape: "pack without skills with linked command file and linked agents folder",
      files: withoutSkill,
      spoil: (at, outside) => { replaceWithLink(at("commands/deploy.md"), outside); replaceWithLink(at("agents"), outside); },
      says: [
        ["the command deploy.md", "commands/deploy.md", LINKED],
        ["any subagents in agents", "agents", LINKED],
      ],
      unsearched: [["any subagents in agents", "agents", LINKED]],
      fileLinks: true,
    },
    {
      shape: "pack without skills with self-loop links on a command file and the agents folder",
      files: withoutSkill,
      spoil: (at) => {
        fs.rmSync(at("commands/deploy.md"));
        fs.symlinkSync("deploy.md", at("commands/deploy.md"), "file");
        fs.rmSync(at("agents"), { recursive: true, force: true });
        fs.symlinkSync("agents", at("agents"), "dir");
      },
      says: [
        ["the command deploy.md", "commands/deploy.md", LINKED],
        ["any subagents in agents", "agents", LINKED],
      ],
      unsearched: [["any subagents in agents", "agents", LINKED]],
      fileLinks: true,
    },
    {
      shape: "manifest sharing one linked folder for both commands and subagents, plus trailing slash dedup",
      files: {
        ".claude-plugin/plugin.json": JSON.stringify({ name: "team-pack", commands: ["./shared/", "./commands/"], agents: "./shared" }),
        "skills/sql-tuning/SKILL.md": SQL,
        "shared/run.md": DEPLOY,
        "commands/deploy.md": DEPLOY,
      },
      spoil: (at, outside) => { replaceWithLink(at("shared"), outside); replaceWithLink(at("commands"), outside); },
      says: [
        ["any commands and subagents in shared", "shared", LINKED],
        ["any commands in commands", "commands", LINKED],
      ],
      unsearched: [
        ["any commands and subagents in shared", "shared", LINKED],
        ["any commands in commands", "commands", LINKED],
      ],
    },
    {
      shape: "symlink to a non-markdown regular file inside commands stays quiet, while an alias link to a plain command is named",
      files: { ...base, "commands/notes.txt": "Internal notes.\n" },
      spoil: (at, outside) => {
        replaceWithLink(at("commands/notes.txt"), outside);
        fs.symlinkSync("deploy.md", at("commands/alias.md"), "file");
      },
      says: [["the command alias.md", "commands/alias.md", LINKED]],
      fileLinks: true,
      stillPublished: ["commands/deploy.md", "agents/tester.md"],
    },
    {
      shape: "linked default commands folder pointing at a plain folder the manifest already reads takes nothing away",
      files: {
        ".claude-plugin/plugin.json": JSON.stringify({ name: "team-pack", commands: "./custom-commands" }),
        "skills/sql-tuning/SKILL.md": SQL,
        "custom-commands/deploy.md": DEPLOY,
      },
      spoil: (at) => { fs.symlinkSync("custom-commands", at("commands"), "junction"); },
      says: [],
      stillPublished: ["commands/deploy.md"],
    },
    {
      shape: "linked manifest-declared folder pointing at the plain default commands folder or a later plain declared folder takes nothing away",
      files: {
        ".claude-plugin/plugin.json": JSON.stringify({ name: "team-pack", commands: ["./alias-default", "./alias-later", "./later-commands"] }),
        "skills/sql-tuning/SKILL.md": SQL,
        "commands/deploy.md": DEPLOY,
        "later-commands/status.md": STATUS,
      },
      spoil: (at) => {
        fs.symlinkSync("commands", at("alias-default"), "junction");
        fs.symlinkSync("later-commands", at("alias-later"), "junction");
      },
      says: [],
      stillPublished: ["commands/deploy.md", "commands/status.md"],
    },
    {
      shape: "symlink to a directory whose name ends in .md inside commands",
      files: { ...base, "commands/nested.md/push.md": PUSH },
      spoil: (at, outside) => { replaceWithLink(at("commands/nested.md"), outside); },
      says: [["any commands in commands/nested.md", "commands/nested.md", LINKED]],
      unsearched: [["any commands in commands/nested.md", "commands/nested.md", LINKED]],
      stillPublished: ["commands/deploy.md", "agents/tester.md"],
    },
    {
      shape: "broken plugin.json beside a linked command file and linked agents folder names all three",
      files: base,
      spoil: (at, outside) => {
        const p = at(".claude-plugin/plugin.json");
        fs.writeFileSync(p, fs.readFileSync(p).subarray(0, -1));
        replaceWithLink(at("commands/deploy.md"), outside);
        replaceWithLink(at("agents"), outside);
      },
      says: [
        ["any commands, subagents, hooks and tool servers that need .claude-plugin/plugin.json", ".claude-plugin/plugin.json", "its JSON is broken"],
        ["the command deploy.md", "commands/deploy.md", LINKED],
        ["any subagents in agents", "agents", LINKED],
      ],
      unsearched: [["any subagents in agents", "agents", LINKED]],
      fileLinks: true,
    },
  ];

  for (const { shape, files, spoil, says, unsearched = [], fileLinks, stillPublished = [] } of shapes) {
    const { root, homes, engine, at, switchSkill } = library(t, files);
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    if (fileLinks && !canLinkFiles(t, outside)) continue;
    spoil(at, outside);
    const expected = says.map(([what, file, why]) => message("Daily", what, `${at(file)} (${why})`)).sort();
    assert.deepEqual(leftOut(engine.restore()), expected, `${shape}, Restore`);
    assert.deepEqual(leftOut(switchSkill()), expected, `${shape}, switch`);
    assert.deepEqual(
      unsearchedRows(engine.parts() as Row[]),
      unsearched.map(([what, folder, why]) => ({
        kind: "unsearched",
        packId: "team-pack",
        folder,
        reason: `${what} cannot be shown; Packdeck could not read ${folder} (${why})`,
      })).sort((a, b) => a.reason.localeCompare(b.reason)),
      `${shape}, parts list`,
    );
    // Profile exports carry only hooks and tool servers, never commands or subagents.
    const brokenManifest = says.some(([, file]) => file === ".claude-plugin/plugin.json");
    // Which versions cannot import an export with a broken manifest is test/profile-import-unread-settings.test.ts's to
    // check. A link alone must add no warning at all.
    const exportWarnings = engine.exportProfiles().warnings.filter((line) => !brokenManifest || !line.startsWith("Packdeck 0.3.0 "));
    const expectedExport = brokenManifest
      ? ["This export leaves out any hooks and tool servers that need .claude-plugin/plugin.json from team-pack; this computer could not read .claude-plugin/plugin.json (its JSON is broken)."]
      : [];
    assert.deepEqual(exportWarnings, expectedExport, `${shape}, export`);
    for (const rel of stillPublished) {
      assert.ok(fs.existsSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily", rel)), `${shape}: ${rel} must stay published`);
    }
  }
});

// Intent: a profile that picks one command or subagent must name only a linked file or folder that can hold it, never a
// linked folder in another plugin or subfolder, and must still match a subagent whose front matter name differs from its file.
test("picked commands and subagents name only the linked file or folder that holds them, across plugins, subfolders and renamed subagents", (t) => {
  const plugin = (folder: string, skill: string, command: string, subCommand: string, agentFile: string, agentName: string) => Object.fromEntries(Object.entries({
    ".claude-plugin/plugin.json": JSON.stringify({ name: folder }),
    [`skills/${skill}/SKILL.md`]: SQL.replace("sql-tuning", skill),
    [`commands/${command}.md`]: DEPLOY,
    [`commands/git/${subCommand}.md`]: PUSH,
    [`agents/${agentFile}.md`]: `---\nname: ${agentName}\ndescription: Runs checks for ${folder}\n---\n\nRun checks.\n`,
  }).map(([name, text]) => [`plugins/${folder}/${name}`, text]));
  const { root, engine, pack, at, switchSkill } = library(t, {
    ...plugin("db", "sql-tuning", "deploy", "push", "tester", "qa-tester"),
    ...plugin("web", "page-speed", "publish", "tag", "auditor", "web-auditor"),
  });
  engine.off("Daily");
  engine.createProfile("PickedDeploy");
  engine.addToProfile("PickedDeploy", pack.id, undefined, undefined, { kind: "command", memberName: "deploy" });
  engine.createProfile("PickedPush");
  engine.addToProfile("PickedPush", pack.id, undefined, undefined, { kind: "command", memberName: "git/push" });
  engine.createProfile("PickedAgent");
  engine.addToProfile("PickedAgent", pack.id, undefined, undefined, { kind: "agent", memberName: "qa-tester" });
  for (const name of ["PickedDeploy", "PickedPush", "PickedAgent"]) engine.on(name);

  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  const forProfile = (said: string[], profile: string) => leftOut(said).filter((line) => line.startsWith(`${profile}: `));

  const mendWeb = replaceWithLink(at("plugins/web/commands"), outside);
  const mendGit = replaceWithLink(at("plugins/db/commands/git"), outside);
  try {
    const said = switchSkill();
    assert.deepEqual(forProfile(said, "PickedDeploy"), []);
    assert.deepEqual(unsearchedRows(engine.parts("PickedDeploy") as Row[]), []);
    assert.deepEqual(forProfile(said, "PickedPush"), [
      message("PickedPush", "the command git/push", `${at("plugins/db/commands/git")} (${LINKED})`),
    ]);
    assert.deepEqual(unsearchedRows(engine.parts("PickedPush") as Row[]), [{
      kind: "unsearched",
      packId: "team-pack",
      folder: "plugins/db/commands/git",
      reason: `any commands in plugins/db/commands/git cannot be shown; Packdeck could not read plugins/db/commands/git (${LINKED})`,
    }]);
    assert.deepEqual(forProfile(said, "PickedAgent"), []);
  } finally {
    mendGit();
  }

  const mendDb = replaceWithLink(at("plugins/db/commands"), outside);
  try {
    const said = switchSkill();
    assert.deepEqual(forProfile(said, "PickedDeploy"), [
      message("PickedDeploy", "the command deploy", `${at("plugins/db/commands")} (${LINKED})`),
    ]);
    assert.deepEqual(unsearchedRows(engine.parts("PickedDeploy") as Row[]), [{
      kind: "unsearched",
      packId: "team-pack",
      folder: "plugins/db/commands",
      reason: `any commands in plugins/db/commands cannot be shown; Packdeck could not read plugins/db/commands (${LINKED})`,
    }]);
  } finally {
    mendDb();
    mendWeb();
  }

  if (canLinkFiles(t, outside)) {
    const mendAgent = replaceWithLink(at("plugins/db/agents/tester.md"), outside);
    try {
      const expected = [message("PickedAgent", "the subagent tester.md", `${at("plugins/db/agents/tester.md")} (${LINKED})`)];
      assert.deepEqual(forProfile(engine.restore(), "PickedAgent"), expected, "Restore");
      assert.deepEqual(forProfile(switchSkill(), "PickedAgent"), expected, "switch");
    } finally {
      mendAgent();
    }
  }

  // A directory link in place of a picked .md file lands in unreadConfigs as a part-folder rather than parts.unread.
  const deployFile = at("plugins/db/commands/deploy.md");
  const deployBytes = fs.readFileSync(deployFile);
  const dirTarget = path.join(outside, "dir-for-deploy");
  fs.mkdirSync(dirTarget);
  fs.rmSync(deployFile);
  fs.symlinkSync(dirTarget, deployFile, "junction");
  try {
    const expected = [message("PickedDeploy", "the command deploy", `${deployFile} (${LINKED})`)];
    assert.deepEqual(forProfile(engine.restore(), "PickedDeploy"), expected, "dir-link Restore");
    assert.deepEqual(forProfile(switchSkill(), "PickedDeploy"), expected, "dir-link switch");
    assert.deepEqual(unsearchedRows(engine.parts("PickedDeploy") as Row[]), [{
      kind: "unsearched",
      packId: "team-pack",
      folder: "plugins/db/commands/deploy.md",
      reason: `any commands in plugins/db/commands/deploy.md cannot be shown; Packdeck could not read plugins/db/commands/deploy.md (${LINKED})`,
    }]);
  } finally {
    fs.rmSync(deployFile);
    fs.writeFileSync(deployFile, deployBytes);
  }
});

// Intent: toggling a person's own subagent or slash command rewrites saved profiles too and must name linked pack commands
// or subagents, and a profile preview shown before a command or folder becomes a link (or plain again) must not apply.
test("switching an installed subagent or command names linked pack commands and folders, and a stale preview is refused", (t) => {
  const { root, homes, engine, at, published } = library(t, EVERY_PART);
  const ownAgent = path.join(homes.claude, "agents", "helper.md");
  const ownCommand = path.join(homes.claude, "commands", "ship.md");
  for (const [file, text] of [
    [ownAgent, "---\nname: helper\ndescription: Helps with local checks\n---\n\nCheck locally.\n"],
    [ownCommand, "---\ndescription: Ships the release\n---\n\nShip it.\n"],
  ] as const) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  engine.scan();
  engine.addToProfile("Daily", "", undefined, undefined, { kind: "agent", memberId: "claude:agent:agents/helper.md" });
  engine.addToProfile("Daily", "", undefined, undefined, { kind: "command", memberName: "ship" });
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);

  const toggleDaily = { operations: [{ op: "switch" as const, id: "profile:Daily", enabled: false }] };
  const digestBeforeLink = engine.plugins.check(toggleDaily).digest;
  const mendCommands = replaceWithLink(at("commands"), outside);
  const mendAgent = canLinkFiles(t, outside) ? replaceWithLink(at("agents/tester.md"), outside) : null;
  const expected = [
    message("Daily", "any commands in commands", `${at("commands")} (${LINKED})`),
    ...(mendAgent ? [message("Daily", "the subagent tester.md", `${at("agents/tester.md")} (${LINKED})`)] : []),
  ].sort();

  try {
    assert.throws(() => engine.plugins.apply(toggleDaily, digestBeforeLink), /differs from what was shown/);
    const digestWhileLinked = engine.plugins.check(toggleDaily).digest;

    for (const enabled of [false, true]) {
      assert.deepEqual(leftOut(engine.toggleAgent("claude:agent:agents/helper.md", enabled).effects), expected, `toggleAgent ${enabled}`);
      assert.deepEqual(leftOut(engine.toggleCommand("claude:command:ship.md", enabled).effects), expected, `toggleCommand ${enabled}`);
    }
    assert.deepEqual(published("Daily"), mendAgent ? ["reviewer", "hook"] : ["tester", "reviewer", "hook"]);

    if (mendAgent) mendAgent();
    mendCommands();
    assert.throws(() => engine.plugins.apply(toggleDaily, digestWhileLinked), /differs from what was shown/);
    assert.deepEqual(leftOut(engine.plugins.apply(toggleDaily, engine.plugins.check(toggleDaily).digest).effects), []);
    assert.deepEqual(published("Daily"), ["deploy", "status", "tester", "reviewer", "hook"]);
  } finally {
    if (fs.lstatSync(at("commands"), { throwIfNoEntry: false })?.isSymbolicLink()) mendCommands();
    if (mendAgent && fs.lstatSync(at("agents/tester.md"), { throwIfNoEntry: false })?.isSymbolicLink()) mendAgent();
  }
});
