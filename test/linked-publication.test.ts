import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { rememberInstall } from "../src/agent-installs.ts";
import { loadApprovals } from "../src/approvals.ts";
import {
  activeCopies,
  profileOmissions,
  publishedPluginReader,
  refreshAfterWithdrawal,
  refreshUndoPlugins,
  savedPluginPublished,
  savedPluginUnsafe,
  writeProfilePlugins,
} from "../src/apply.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { COMMANDS_RECORD } from "../src/plugin-parts.ts";
import { withPluginWrites, writeDigest } from "../src/plugin-writes.ts";
import { loadProfiles, loadSettings } from "../src/store.ts";
import { scopeExecutableSearch, writeExecutableStandIn } from "./executable-stand-in.ts";
import { scratchFolder } from "./scratch-folder.ts";

const commandText = "---\ndescription: Draft release notes\n---\nSummarize changes since the last release.\n";
const skillText = "---\nname: summarize\ndescription: Summarize a release\n---\nUse the original notes.\n";
const skillFile = path.join("skills", "summarize", "SKILL.md");
const homesToTry = ["plain", "linked home", "linked parent"] as const;

function setup(t: TestContext, shape: typeof homesToTry[number], { withSkill = true } = {}) {
  const root = scratchFolder(t, "packdeck-publication-");
  const homes = defaultHomes(root);
  const target = shape === "plain" ? homes.packdeck : path.join(root, "packdeck-data");
  fs.mkdirSync(target);
  if (shape === "linked home") fs.symlinkSync(target, homes.packdeck, "junction");
  if (shape === "linked parent") {
    const parent = path.join(root, "linked");
    fs.symlinkSync(root, parent, "junction");
    homes.packdeck = path.join(parent, path.basename(target));
  }
  for (const folder of [homes.claude, homes.codex]) fs.mkdirSync(folder);
  const settings = [path.join(homes.claude, "settings.json"), path.join(homes.codex, "config.toml")];
  const original = ['{"model":"fixture"}\n', 'model = "fixture"\n'];
  settings.forEach((file, i) => fs.writeFileSync(file, original[i]));
  const pack = path.join(root, "notes");
  fs.mkdirSync(path.join(pack, "commands"), { recursive: true });
  fs.mkdirSync(path.join(pack, ".claude-plugin"));
  fs.writeFileSync(path.join(pack, ".claude-plugin", "plugin.json"), '{"name":"notes"}');
  fs.writeFileSync(path.join(pack, "commands", "draft-notes.md"), commandText);
  if (withSkill) {
    fs.mkdirSync(path.dirname(path.join(pack, skillFile)), { recursive: true });
    fs.writeFileSync(path.join(pack, skillFile), skillText);
  }
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });
  const { id } = engine.add(pack);
  engine.createProfile("Notes");
  engine.addToProfile("Notes", id);
  const report = engine.on("Notes");
  assert.deepEqual(
    report.effects.filter((line) => /could not keep its record|reached through a link/.test(line)),
    [],
    `${shape}:\n${report.effects.join("\n")}`,
  );
  const folder = path.join(target, "generated", "marketplace", "plugins", "pd-notes");
  const record = path.join(target, "generated", "published", "pd-notes.json");
  const command = path.join(folder, "commands", "draft-notes.md");
  assert.equal(fs.readFileSync(command, "utf8"), commandText, shape);
  if (withSkill) assert.equal(fs.readFileSync(path.join(folder, skillFile), "utf8"), skillText, shape);
  assert.ok(fs.lstatSync(record).isFile(), shape);
  return { root, homes, target, engine, folder, record, command, settings, original, packId: id };
}

for (const shape of homesToTry) test(`the publishing record under a ${shape} governs command reporting and Restore`, (t) => {
  const { root, engine, folder, record, command, settings, original, target, packId } = setup(t, shape);
  const library = () => engine.commands().find((item) => item.sourceKind === "library")!;
  const loadout = () => engine.loadout().agents.flatMap(({ harness, entries }) => entries
    .filter((entry) => entry.scope === "profile" && entry.kind === "command" && entry.activeOnSession)
    .map(() => harness)).sort();
  const active = (agents: string[]) => {
    assert.deepEqual(library().activeHarnesses ?? [], agents);
    assert.deepEqual(engine.readCommand(library().id).command.activeHarnesses ?? [], agents);
    assert.deepEqual(loadout(), agents);
  };
  active(["claude", "codex"]);

  fs.writeFileSync(command, `${commandText}\nEdited.\n`);
  active(["codex"]);
  fs.writeFileSync(command, commandText);
  active(["claude", "codex"]);

  const commandDir = path.dirname(command);
  const moved = path.join(root, "moved");
  fs.renameSync(commandDir, moved);
  fs.symlinkSync(moved, commandDir, "junction");
  active(["codex"]);
  fs.unlinkSync(commandDir);
  fs.renameSync(moved, commandDir);
  active(["claude", "codex"]);

  const recordDir = path.dirname(record);
  fs.renameSync(recordDir, moved);
  fs.symlinkSync(moved, recordDir, "junction");
  active([]);
  const keptRecord = fs.readFileSync(record);
  const refused = engine.restore().join("\n");
  assert.match(refused, /did not finish rewriting its generated plugins pd-notes/);
  assert.equal(fs.readFileSync(command, "utf8"), commandText);
  assert.deepEqual(fs.readFileSync(record), keptRecord);
  fs.unlinkSync(recordDir);
  fs.renameSync(moved, recordDir);
  assert.deepEqual(settings.map((file) => fs.readFileSync(file, "utf8")), original);

  const updated = `${commandText}\nUpdated.\n`;
  fs.writeFileSync(path.join(target, "library", packId, "files", "commands", "draft-notes.md"), updated);
  engine.restore();
  assert.equal(fs.readFileSync(command, "utf8"), updated);
  assert.equal(fs.readFileSync(path.join(folder, skillFile), "utf8"), skillText);
  engine.deleteProfile("Notes");
  const restored = engine.restore();
  assert.ok(restored.some((line) => /Packdeck removed .*pd-notes/.test(line)), restored.join("\n"));
  assert.deepEqual(
    restored.filter((line) => /reached through a link/.test(line)),
    [],
    restored.join("\n"),
  );
  assert.equal(fs.existsSync(folder), false);
  assert.equal(fs.existsSync(record), false);
});

test("a linked library outside the allowed roots cannot receive a settings backup", (t) => {
  const root = scratchFolder(t, "packdeck-backup-");
  const homes = defaultHomes(root);
  const target = path.join(root, "outside");
  fs.mkdirSync(target);
  fs.symlinkSync(target, homes.packdeck, "junction");
  fs.mkdirSync(homes.claude);
  const file = path.join(homes.claude, "settings.json");
  fs.writeFileSync(file, "{}\n");
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [homes.claude], registerWithCli: false });
  engine.createProfile("Notes");
  assert.throws(() => engine.on("Notes"), /refusing to write outside Packdeck's homes: .*backups/);
  assert.deepEqual(fs.readdirSync(path.join(target, "backups")), []);
  assert.equal(fs.readFileSync(file, "utf8"), "{}\n");
});

test("a publication reader refuses a different destination of the Packdeck home link", (t) => {
  const { root, homes, target } = setup(t, "linked home");
  const read = publishedPluginReader(homes.packdeck, "pd-notes");
  assert.ok(read(COMMANDS_RECORD)?.byteLength);
  fs.unlinkSync(homes.packdeck);
  const moved = path.join(root, "relocated");
  fs.renameSync(target, moved);
  fs.symlinkSync(moved, homes.packdeck, "junction");
  assert.throws(() => read(COMMANDS_RECORD), /is reached through a link or could not be checked/);
  assert.ok(publishedPluginReader(homes.packdeck, "pd-notes")(COMMANDS_RECORD)?.byteLength);
});

test("saved plugin checks and undo refresh work through a linked Packdeck home and still refuse links below it", (t) => {
  const { root, homes, target, folder } = setup(t, "linked home");
  const saved = path.join(homes.packdeck, "generated");
  const savedFolder = path.join(saved, "marketplace", "plugins", "pd-notes");

  assert.equal(savedPluginPublished(homes.packdeck, saved, "pd-notes", savedFolder), true);
  assert.equal(savedPluginUnsafe(homes.packdeck, saved, "pd-notes", savedFolder), false);
  assert.equal(savedPluginPublished(homes.packdeck, saved, "pd-notes", path.join(root, "outside")), false);
  assert.deepEqual(refreshUndoPlugins(homes.packdeck, homes.packdeck, true, new Map(), homes), []);

  const moved = path.join(root, "moved-plugin");
  fs.renameSync(folder, moved);
  fs.symlinkSync(moved, folder, "junction");
  assert.equal(savedPluginPublished(homes.packdeck, saved, "pd-notes", savedFolder), false);
  const left = refreshUndoPlugins(homes.packdeck, homes.packdeck, true, new Map(), homes);
  assert.ok(left.some((line) => line.includes("Packdeck left") && line.includes("pd-notes")), left.join("\n"));

  const dangling = path.join(root, "dangling-home");
  fs.symlinkSync(path.join(root, "missing"), dangling, "junction");
  const danglingSaved = path.join(dangling, "generated");
  const danglingFolder = path.join(danglingSaved, "marketplace", "plugins", "pd-notes");
  assert.throws(() => publishedPluginReader(dangling, "pd-notes"), /is reached through a link or could not be checked/);
  assert.equal(savedPluginPublished(dangling, danglingSaved, "pd-notes", danglingFolder), false);
  assert.equal(savedPluginUnsafe(dangling, danglingSaved, "pd-notes", danglingFolder), true);
  assert.equal(profileOmissions(dangling, loadProfiles(homes.packdeck)[0], new Set(["claude"])).length, 0);
  assert.ok(refreshUndoPlugins(dangling, dangling, true, new Map(), homes)[0]?.includes("Packdeck left"));
});

for (const action of ["rewrite", "switch", "approve on", "approve off", "change setting"] as const) test(`${action} refuses a home redirect after staging and leaves the other library intact`, (t) => {
  const { homes, target, engine, packId, folder, record } = setup(t, "linked home");
  const server = path.join(folder, ".mcp.json");
  const other = setup(t, "plain");
  fs.appendFileSync(path.join(other.target, "library", other.packId, "files", skillFile), "Other library.\n");
  if (action === "rewrite") fs.rmSync(other.record);
  const sentinel = path.join(other.folder, "commands", "sentinel.md");
  fs.writeFileSync(sentinel, "sentinel\n");
  fs.appendFileSync(path.join(other.target, "generated", "marketplace", ".claude-plugin", "marketplace.json"), "\n");
  const before = writeDigest(other.target);
  const granting = action === "approve on" || action === "approve off";
  if (action === "approve off") engine.off("Notes");
  if (granting) {
    // Interrupt the second publication so reconciliation has to remove the grant from the first.
    engine.createProfile("Later");
    engine.addToProfile("Later", packId);
    engine.off("Later");
  }
  const pack = path.join(target, "library", packId, "files");
  fs.writeFileSync(path.join(pack, "commands", "draft-notes.md"), `${commandText}\nUpdated.\n`);
  const approve = () => {
    fs.writeFileSync(path.join(pack, ".mcp.json"), '{"mcpServers":{"docs":{"type":"http","url":"https://docs.example.com/mcp"}}}');
    const part = engine.parts().find((item) => item.kind === "server");
    assert.ok(part && "id" in part && "hash" in part);
    engine.allowPart(part.id, part.hash);
  };

  const realMkdir = fs.mkdirSync;
  let switched = false;
  const mock = t.mock.method(fs, "mkdirSync", ((file: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
    const made = realMkdir(file, options);
    if (!switched && String(file).endsWith(path.join("marketplace", "plugins", granting ? "pd-later.next" : "pd-notes.next"))) {
      if (granting) assert.ok(fs.existsSync(server));
      switched = true;
      fs.unlinkSync(homes.packdeck);
      fs.symlinkSync(other.target, homes.packdeck, "junction");
      if (granting) assert.deepEqual(activeCopies(target, homes, loadApprovals(target)).filter((item) => item.copy === folder), []);
    }
    return made;
  }) as typeof fs.mkdirSync);

  assert.throws(() => {
    if (action === "rewrite") writeProfilePlugins(homes.packdeck, []);
    else if (action === "switch") engine.off("Notes");
    else if (action === "change setting") engine.setSingleSkillSwitch(true);
    else approve();
  }, /moved while Packdeck was writing it/);
  mock.mock.restore();
  assert.equal(switched, true);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "sentinel\n");
  assert.equal(writeDigest(other.target), before);
  assert.equal(fs.readFileSync(path.join(folder, skillFile), "utf8"), skillText);
  assert.deepEqual(loadApprovals(target), []);
  assert.equal(fs.existsSync(server), false);
  assert.equal(loadSettings(target).singleSkillSwitch, "off");
  assert.equal(loadProfiles(target).find((profile) => profile.name === "Notes")?.on, action !== "approve off");
  assert.ok(fs.existsSync(record));
});

function redirectOnRename(t: TestContext, at: string, configured: string, other: string) {
  const rename = fs.renameSync;
  let redirected = false;
  const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (redirected || to !== at) return;
    redirected = true;
    fs.unlinkSync(configured);
    fs.symlinkSync(other, configured, "junction");
  });
  return () => {
    mock.mock.restore();
    assert.ok(redirected);
  };
}

for (const action of ["deny at plugin rename", "deny at record rename", "package runners", "named hook", "server switch"] as const) test(`${action} keeps withdrawal in the original library after a home redirect`, (t) => {
  const { root, homes, target, engine, packId, folder, record } = setup(t, "linked home");
  const other = setup(t, "plain");
  const sentinel = path.join(other.folder, "commands", "sentinel.md");
  fs.writeFileSync(sentinel, "sentinel\n");
  const before = writeDigest(other.target);
  const pack = path.join(target, "library", packId, "files");
  const hook = action === "named hook";
  const config = hook ? path.join("hooks", "hooks.json") : ".mcp.json";
  if (hook || action === "package runners") {
    const bin = path.join(root, "bin");
    writeExecutableStandIn(bin, hook ? "node" : "npx");
    t.after(scopeExecutableSearch(bin));
  }
  if (hook) {
    fs.mkdirSync(path.join(pack, "hooks"));
    fs.writeFileSync(path.join(pack, "hooks", "check.mjs"), "process.exit(0);\n");
    fs.writeFileSync(path.join(pack, config), '{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"node ${CLAUDE_PLUGIN_ROOT}/hooks/check.mjs"}]}]}}');
  } else {
    if (action === "package runners") engine.setPackageRunners(true);
    const docs = action === "package runners" ? { command: "npx", args: ["-y", "docs@1.2.3"] } : { type: "http", url: "https://docs.example.com/mcp" };
    fs.writeFileSync(path.join(pack, config), JSON.stringify({ mcpServers: { docs } }));
  }
  const part = engine.parts().find((item) => item.kind === (hook ? "hook" : "server"));
  assert.ok(part && "id" in part && "hash" in part);
  engine.allowPart(part.id, part.hash);
  assert.ok(fs.existsSync(path.join(folder, config)));

  const checkRedirect = redirectOnRename(t, action === "deny at plugin rename" ? folder : record, homes.packdeck, other.target);
  const report = hook ? engine.switchNamedHooks([part.id], false)
    : action === "package runners" ? engine.setPackageRunners(false)
    : action === "server switch" ? engine.toggleMcpServer(part.id, false)
    : engine.denyPart(part.id);
  checkRedirect();
  assert.equal(fs.readFileSync(sentinel, "utf8"), "sentinel\n");
  assert.equal(writeDigest(other.target), before);
  assert.deepEqual(loadApprovals(target), []);
  assert.equal(fs.existsSync(path.join(folder, config)), false);
  assert.match(report.effects.join("\n"), /could not refresh .*moved while Packdeck was writing it/);
});

for (const action of ["one server", "server set", "one hook", "hook set", "mixed hooks"] as const) test(`${action} stops at the original library after a home redirect`, (t) => {
  const first = setup(t, "linked home");
  // Discover the second pack by its manifest. A copied skill names its original folder, which can hide the
  // matching hook when the same pack is scanned through a different link.
  const other = setup(t, "plain", { withSkill: false });
  const hook = action.includes("hook");
  if (hook) {
    const bin = path.join(first.root, "bin");
    writeExecutableStandIn(bin, "node");
    t.after(scopeExecutableSearch(bin));
  }
  const approve = ({ target, engine, packId }: typeof first) => {
    const pack = path.join(target, "library", packId, "files");
    if (hook) {
      fs.mkdirSync(path.join(pack, "hooks"));
      fs.writeFileSync(path.join(pack, "hooks", "check.mjs"), "process.exit(0);\n");
      const entries = ["Bash", "Edit"].map((matcher) => ({ matcher, hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/hooks/check.mjs" }] }));
      fs.writeFileSync(path.join(pack, "hooks", "hooks.json"), JSON.stringify({ hooks: { PreToolUse: entries } }));
    } else {
      const mcpServers = Object.fromEntries(["docs", "notes"].map((name) => [name, { type: "http", url: `https://${name}.example.com/mcp` }]));
      fs.writeFileSync(path.join(pack, ".mcp.json"), JSON.stringify({ mcpServers }));
    }
    for (const part of engine.parts()) {
      if (part.kind === (hook ? "hook" : "server") && "id" in part && "hash" in part) engine.allowPart(part.id, part.hash);
    }
    return loadApprovals(target).map(({ id }) => id);
  };
  const ids = approve(first);
  assert.equal(ids.length, 2);
  assert.deepEqual(approve(other), ids);
  fs.writeFileSync(path.join(other.folder, "commands", "sentinel.md"), "sentinel\n");
  const before = writeDigest(other.target);
  const { engine, homes, record } = first;
  let items = ids.map((id) => ({ id, enabled: false }));
  if (action === "mixed hooks") {
    fs.writeFileSync(path.join(homes.codex, "hooks.json"), '{"hooks":{"PostToolUse":[{"hooks":[{"type":"command","command":"echo local"}]}]}}');
    const own = engine.hooks({ sourceKind: "installed", harness: "codex" }).find((item) => item.command === "echo local");
    assert.ok(own);
    items = [{ id: own.id, enabled: false }, items[0]];
  }
  const checkRedirect = redirectOnRename(t, record, homes.packdeck, other.target);
  const moved = /moved while Packdeck was writing it/;
  if (action === "hook set") {
    assert.throws(() => engine.toggleHooksMany(items), (error: Error) =>
      error.message.startsWith(`${homes.packdeck} is reached through a link or moved while Packdeck was writing it`));
  } else {
    const report = action === "one server" ? engine.toggleMcpServer(ids[0], false)
      : action === "server set" ? engine.toggleMcpServersMany(items)
      : action === "one hook" ? engine.toggleHook(ids[0], false)
      : engine.toggleHooksMany(items);
    assert.match(report.effects.join("\n"), moved);
    if ("errors" in report) {
      assert.deepEqual(report.errors.map(({ id }) => id), [ids[1]]);
      assert.match(report.errors[0].error, moved);
    }
    if ("hooks" in report) assert.ok(report.hooks.find(({ id }) => id === items[0].id)?.stashed);
    const withdrawn = "mcp" in report ? report.mcp : "hook" in report ? report.hook
      : "results" in report ? report.results[0].mcp : report.hooks.find(({ id }) => id === ids[0]);
    assert.equal(withdrawn?.approvalStatus, "needs-yes");
  }
  checkRedirect();
  assert.deepEqual(loadApprovals(first.target).map(({ id }) => id), ids.slice(1));
  assert.deepEqual(loadApprovals(other.target).map(({ id }) => id), ids);
  assert.equal(writeDigest(other.target), before);
});

test("saved plugin checks reject a redirected generated folder under a linked Packdeck home", (t) => {
  const { root, homes, target } = setup(t, "linked home");
  const saved = path.join(homes.packdeck, "generated");
  const savedFolder = path.join(saved, "marketplace", "plugins", "pd-notes");
  assert.equal(savedPluginPublished(homes.packdeck, saved, "pd-notes", savedFolder), true);
  assert.equal(savedPluginUnsafe(homes.packdeck, saved, "pd-notes", savedFolder), false);

  const realGenerated = path.join(target, "generated");
  const movedGenerated = path.join(root, "moved-generated");
  fs.renameSync(realGenerated, movedGenerated);
  fs.symlinkSync(movedGenerated, realGenerated, "junction");
  assert.equal(savedPluginPublished(homes.packdeck, saved, "pd-notes", savedFolder), false);

  fs.writeFileSync(path.join(movedGenerated, "marketplace", "plugins", "pd-notes", ".mcp.json"), '{"mcpServers":{"x":{"command":"echo"}}}\n');
  assert.equal(savedPluginUnsafe(homes.packdeck, saved, "pd-notes", savedFolder), true);
});

test("recovery writes and refreshAfterWithdrawal use the resolved base under a linked Packdeck home", (t) => {
  const { root, homes, target, engine, folder, record, packId } = setup(t, "linked home");
  const claudeSettings = path.join(homes.claude, "settings.json");
  const installsFile = path.join(target, "agent-installs.json");
  rememberInstall(homes.packdeck, claudeSettings, "pd-notes@packdeck");
  assert.match(fs.readFileSync(installsFile, "utf8"), /pd-notes@packdeck/);

  fs.writeFileSync(path.join(target, "library", packId, "files", "commands", "draft-notes.md"), `${commandText}\nUpdated.\n`);
  fs.writeFileSync(path.join(folder, ".mcp.json"), '{"mcpServers":{"x":{"command":"echo"}}}\n');
  const rebuilt = withPluginWrites(homes.packdeck, () => refreshUndoPlugins(homes.packdeck, homes.packdeck, false, new Map(), homes));
  assert.ok(rebuilt.some((line) => line.includes("Rebuilt Notes's plugin")), rebuilt.join("\n"));
  assert.equal(fs.existsSync(path.join(folder, ".mcp.json")), false);
  assert.doesNotMatch(fs.readFileSync(installsFile, "utf8"), /pd-notes@packdeck/);

  fs.rmSync(folder, { recursive: true, force: true });
  const withheld = withPluginWrites(homes.packdeck, () => refreshAfterWithdrawal(
    homes.packdeck,
    { homes, allowRoots: [root], registerWithCli: false },
    [path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-notes")],
  ));
  assert.deepEqual(withheld.filter((line) => line.includes("Packdeck left")), []);
  assert.ok(fs.lstatSync(path.join(folder, "commands", "draft-notes.md")).isFile());
  assert.ok(fs.lstatSync(record).isFile());

  // Undo rejects a saved plugin with unverified executable content. Without a profile it cannot rebuild a safe copy.
  engine.off("Notes");
  engine.deleteProfile("Notes");
  fs.writeFileSync(path.join(folder, ".mcp.json"), '{"mcpServers":{"x":{"command":"echo"}}}\n');
  const removed = withPluginWrites(homes.packdeck, () => refreshUndoPlugins(homes.packdeck, homes.packdeck, false, new Map(), homes));
  assert.ok(removed.some((line) => line.includes("Left out the saved plugin pd-notes")), removed.join("\n"));
  assert.equal(fs.existsSync(folder), false);
  assert.equal(fs.existsSync(record), false);
});

test("profileOmissions and unreadable switches read the record under a linked Packdeck home", (t) => {
  const root = scratchFolder(t, "packdeck-linked-omissions-");
  const homes = defaultHomes(root);
  const target = path.join(root, "packdeck-data");
  fs.mkdirSync(target);
  fs.symlinkSync(target, homes.packdeck, "junction");
  for (const folder of [homes.claude, homes.codex]) fs.mkdirSync(folder);
  fs.writeFileSync(path.join(homes.claude, "settings.json"), '{"model":"fixture"}\n');
  fs.writeFileSync(path.join(homes.codex, "config.toml"), 'model = "fixture"\n');
  const pack = path.join(root, "dup");
  const skillDir = path.join(pack, "skills", "broken");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: broken\ndescription: Broken\n---\nBody.\n");
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const { id } = engine.add(pack);
  fs.writeFileSync(path.join(target, "library", id, "files", "skills", "broken", "SKILL.md"), "---\nname: broken\ndescription: [unclosed\n");
  engine.createProfile("Dup");
  engine.addToProfile("Dup", id);
  engine.on("Dup");

  const profile = loadProfiles(homes.packdeck).find((item) => item.name === "Dup")!;
  const omissions = profileOmissions(homes.packdeck, profile, new Set(["claude", "codex"]));
  assert.equal(omissions.length, 1);
  assert.equal(omissions[0].name, "broken");
  assert.equal(omissions[0].directory, path.join(homes.packdeck, "library", id, "files", "skills", "broken"));
  assert.equal(omissions[0].reason, "front-matter");

  // With switches.json damaged, activeCopies consults withoutSwitches, which reads the recorded publication.
  fs.writeFileSync(path.join(target, "switches.json"), "{");
  const items = activeCopies(homes.packdeck, homes, [], new Map(), [profile]);
  assert.deepEqual(items, [], JSON.stringify(items));

  const recordDir = path.join(target, "generated", "published");
  const moved = path.join(root, "moved-published");
  fs.renameSync(recordDir, moved);
  fs.symlinkSync(moved, recordDir, "junction");
  assert.deepEqual(profileOmissions(homes.packdeck, profile, new Set(["claude", "codex"])), []);
  const unverified = activeCopies(homes.packdeck, homes, [], new Map(), [profile]);
  assert.ok(unverified.some((item) => item.unverified), JSON.stringify(unverified));
});
