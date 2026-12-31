import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { agents, edit, readJson, writeJson } from "./agent-commands.ts";
import { closed, passesThrough } from "./agent-folders.ts";
import { readsEverything } from "./deny-read.ts";
import { installStandIns } from "./agent-env.ts";
import { scopeExecutableSearch, writeExecutableStandIn } from "./executable-stand-in.ts";
import { scratchFolder } from "./scratch-folder.ts";
import { setup, waitForDom } from "./panel-setup.ts";

installStandIns("echo", "node");

// The Inspector's Deduplicate must remove at least one of this hook's duplicate loads. As the README explains,
// regeneration can leave a hook out of a plugin, but never removes settings entries or merges separate profiles.
test("bounded check: the Hook Inspector offers Deduplicate only for a matching load the profile can drop", async (t) => {
  const { dir, requests, doc, button, nav, until } = await setup(t);
  const group = (command: string, matcher?: string) => ({ matcher, hooks: [{ type: "command", command }] });
  const settings = [
    { agent: "codex", before: "echo audit", files: ["codex/hooks.json", "codex/hooks/extra.json"] },
    { agent: "claude", before: "echo lint", files: ["claude/settings.json", "claude/settings.local.json"] },
  ];
  const commands = settings.map(({ before }) => before);
  const events = ["Stop", "Notification"];
  const declared = (commands: string[]) => Object.fromEntries(events.map((event) => [event, commands.map((command) => group(command))]));
  const putSettings = (all: boolean) => {
    for (const { files, before } of settings) {
      const hooks = declared(all ? commands : [before]);
      for (const file of files) writeJson(path.join(dir, file), { hooks });
    }
  };
  const inspect = async (id: string, expected: "ignored" | "warning" | "action", where: string) => {
    const card = `.hook-card[data-hook-id="${id}"]`;
    await until(`hook row for ${where}`, () => doc.querySelector(card));
    assert.equal(doc.querySelector(card)!.textContent.includes("Duplicate load"), expected !== "ignored", `card: ${where}`);
    doc.querySelector<HTMLButtonElement>(`${card} [data-focus-key="hook-inspect:${id}"]`)!.click();
    const drawer = () => doc.querySelector(".inspector-drawer");
    await waitForDom(doc, `hook overview in ${where}`, () => drawer()?.querySelector('[data-focus-key="hook-open-test-run"]'));
    assert.equal(drawer()!.textContent.includes("Active duplicate load"), expected !== "ignored", `drawer: ${where}`);
    const offer = [...drawer()!.querySelectorAll("button")].some((item) => item.textContent?.trim() === "Deduplicate");
    assert.equal(offer, expected === "action", where);
    button("Close inspector").click();
    await waitForDom(doc, "the Inspector closes", () => !drawer());
  };
  const check = async (stage: "settings only" | "profile on" | "regenerated") => {
    const list = requests["packdeck.hooks.list"]({});
    for (const { agent, before } of settings) {
      for (const event of events) {
        for (const command of commands) {
          const copies = list.filter((hook) => hook.rootId === agent && hook.rawEvent === event && hook.command === command);
          const where = `${stage}: ${agent} ${event} ${command}`;
          assert.equal(copies.length, 2, where);
          // Codex ignores Notification even in its own settings. An existing setting prevents delivery at switch time.
          const ignored = agent === "codex" && event === "Notification";
          const expected = ignored ? "ignored" : stage === "profile on" && command !== before ? "action" : "warning";
          for (const hook of copies) await inspect(hook.id, expected, `${where} in ${hook.relativePath}`);
        }
      }
    }
  };
  putSettings(true);
  nav("skills");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  button("Refresh").click();
  await check("settings only");

  const finish = { SessionEnd: [group("echo finish")] };
  const bash = { PreToolUse: [group("echo review", "Bash")] };
  for (const [name, hooks] of [["guard", { ...declared(commands), ...bash, ...finish }], ["other", finish]] as const) {
    const pack = path.join(dir, name);
    writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name, version: "1.0.0" });
    writeJson(path.join(pack, "hooks/hooks.json"), { hooks });
    requests["packdeck.add"]({ source: pack, folders: [] });
  }
  for (const { id, approvalHash } of requests["packdeck.hooks.list"]({ sourceKind: "library" })) requests["packdeck.part.allow"]({ id, hash: approvalHash! });
  putSettings(false);
  for (const [name, packs] of [["Work", ["guard", "other"]], ["Home", ["other"]]] as const) {
    requests["packdeck.profile.create"]({ name });
    for (const pack of packs) requests["packdeck.profile.add"]({ name, pack });
    requests["packdeck.profile.switch"]({ name, enabled: true });
  }
  putSettings(true);
  writeJson(path.join(dir, "codex/hooks.json"), { hooks: { ...declared(commands), ...bash } });
  const run = group("echo review", "run_command");
  writeJson(path.join(dir, "gemini/hooks.json"), { hooks: { PreToolUse: [run, run] } });
  button("Refresh").click();
  const list = requests["packdeck.hooks.list"]({});
  const other = list.find((hook) => hook.packId === "other")!;
  await inspect(other.id, "warning", "Work omitted this hook but Home still loads it");
  const packBash = list.find((hook) => hook.matcher === "Bash" && hook.sourceKind === "library")!;
  const personal = list.find((hook) => hook.rootId === "gemini" && hook.matcher === "run_command")!;
  assert.ok(personal.duplicateStatus.hookIds?.includes(packBash.id));
  await inspect(personal.id, "warning", "only Antigravity reads run_command as Bash, not Codex");
  await check("profile on");
  requests["packdeck.dedupe"]({ fix: true });
  button("Refresh").click();
  await until("the pack no longer duplicates Bash in Codex", () => doc.querySelector(`.hook-card[data-hook-id="${packBash.id}"]`)?.textContent?.includes("Duplicate, not loaded"));
  await check("regenerated");

  // The README promises to leave a Grok Build folder edited by hand, even if its hooks file still matches.
  writeJson(path.join(dir, "grok/hooks/own.json"), { hooks: bash });
  const grok = requests["packdeck.snapshot"]().hooks.find((hook) => hook.rootId === "grok")!;
  assert.equal(grok.canDeduplicate, true, "Grok Build still has the plugin Packdeck published");
  fs.writeFileSync(path.join(dir, "grok/plugins/pd-work/notes.txt"), "Reviewed locally");
  button("Refresh").click();
  await inspect(grok.id, "warning", "Grok Build keeps the edited plugin folder");
  await inspect(packBash.id, "warning", "the only remaining duplicate is in the edited Grok Build folder");
});

function matchingProfiles(t: TestContext, present: ("claude" | "grok" | "gemini" | "codex")[]) {
  const root = scratchFolder(t, "pd-repeat-");
  const homes = defaultHomes(root);
  for (const agent of present) fs.mkdirSync(homes[agent], { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const hooks = { Stop: [{ hooks: [{ type: "command", command: "echo audit" }] }] };
  for (const [profile, packs] of [["Work", ["first", "second"]], ["Home", ["third"]]] as const) {
    engine.createProfile(profile);
    for (const name of packs) {
      const pack = path.join(root, name);
      writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name, version: "1.0.0" });
      writeJson(path.join(pack, "hooks/hooks.json"), { hooks });
      const { id } = engine.add(pack);
      const part = engine.hooks({ sourceKind: "library" }).find((row) => row.packId === id)!;
      engine.allowPart(part.id, part.approvalHash!);
      engine.addToProfile(profile, id);
    }
    engine.on(profile);
  }
  const generated = path.join(homes.packdeck, "generated/marketplace/plugins");
  return { homes, engine, generated, hooks, snapshot: createPanelRequests(engine)["packdeck.snapshot"] };
}

// The Inspector promises fewer starts, not a different winner among equivalent parts in a profile.
test("Deduplicate counts ordinary starts once each across both Work orders beside Home", (t) => {
  // Both readers of the generated plugin need a home so both start with one Work declaration.
  const { homes, engine, generated, snapshot } = matchingProfiles(t, ["claude", "codex"]);
  const file = path.join(generated, "pd-work/hooks/hooks.json");
  const [start] = readJson(file).hooks.Stop;
  const profiles = path.join(homes.packdeck, "profiles.json");
  const rows = () => snapshot().hooks.map((row) => [row.packId, row.duplicateStatus.status, Boolean(row.canDeduplicate)]).sort();
  for (const swap of [false, true]) {
    if (swap) edit(profiles, (list) => { list.find((profile: { name: string }) => profile.name === "Work").members.reverse(); });
    for (const count of [1, 2]) {
      edit(file, (copy) => { copy.hooks.Stop = Array(count).fill(start); });
      const extra = count === 2;
      assert.deepEqual(rows(), [
        ["first", "active-duplicate", extra],
        ["second", extra ? "active-duplicate" : "inactive-duplicate", extra],
        ["third", "active-duplicate", extra],
      ], `Work starts: ${count}, swap: ${swap}`);
    }
  }
  engine.dedupe({ fix: true });
  assert.equal(readJson(file).hooks.Stop.length, 1);
  assert.deepEqual(rows(), [["first", "inactive-duplicate", false], ["second", "active-duplicate", false], ["third", "active-duplicate", false]]);
});

// The README distinguishes a closed plugin that stops the entire fix from one it can replace or skip.
test("Deduplicate keeps a Claude Code warning but offers no rebuild beside a blocking plugin folder", { skip: readsEverything || passesThrough }, (t) => {
  const { homes, engine, generated, hooks, snapshot } = matchingProfiles(t, ["claude", "grok", "gemini", "codex"]);
  edit(path.join(homes.claude, "settings.json"), (settings) => { settings.hooks = hooks; });
  const grok = path.join(homes.grok, "plugins");
  const current = path.join(homes.gemini, "plugins/pd-work");
  const former = path.join(homes.gemini, "plugins/pd-former");
  const cache = path.join(homes.codex, "plugins/cache/packdeck/pd-work");
  for (const folder of [current, former, path.join(generated, "pd-former"), path.join(cache, "0.0.0")]) {
    fs.cpSync(path.join(generated, "pd-work"), folder, { recursive: true });
  }
  const stops = [grok, path.join(grok, "pd-work"), path.join(grok, "pd-work/hooks"), current];
  const continues = [path.dirname(current), former, path.dirname(cache), cache, path.join(cache, "0.0.0"), path.join(generated, "pd-home/hooks")];
  for (const folder of [...stops, ...continues]) closed([folder], () => {
    const { hooks, unopenedFolders } = snapshot();
    const own = hooks.find((row) => row.rootId === "claude")!;
    assert.ok(unopenedFolders.some((item) => item.path === folder), folder);
    assert.equal(own.duplicateStatus.status, "active-duplicate", folder);
    assert.equal(Boolean(own.canDeduplicate), continues.includes(folder), folder);
    if (stops.includes(folder)) assert.throws(() => engine.dedupe({ fix: true }), /and changed nothing/, folder);
  });
  closed([former, cache], () => engine.dedupe({ fix: true }));
  assert.equal(snapshot().hooks.find((row) => row.rootId === "claude")!.duplicateStatus.status, "unique");
});

// The README's Codex retry and VISION.md's ownership rule: only a reinstall can clear a hook in Codex's cache.
test("Deduplicate on an installed Codex hook needs agent commands and the copy Packdeck installed, even after the pack was removed", (t) => {
  const root = scratchFolder(t, "packdeck-hook-cache-");
  const homes = defaultHomes(root);
  for (const folder of [homes.codex, homes.claude]) fs.mkdirSync(folder, { recursive: true });
  const pack = path.join(root, "guard");
  const declared = { hooks: { Stop: [{ hooks: [{ type: "command", command: "echo audit" }] }] } };
  writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name: "guard", version: "1.0.0" });
  writeJson(path.join(pack, "hooks/hooks.json"), declared);
  const refused: { agent?: string } = {};
  const open = (registerWithCli: boolean) => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli, runner: agents(homes, refused, []) });
  const engine = open(true);
  const { id } = engine.add(pack);
  const hook = engine.hooks({ sourceKind: "library" })[0]!;
  engine.allowPart(hook.id, hook.approvalHash!);
  engine.createProfile("Work");
  engine.addToProfile("Work", id);
  engine.on("Work");
  writeJson(path.join(homes.codex, "hooks.json"), declared);
  const cache = path.join(homes.codex, "plugins/cache/packdeck/pd-work");
  const copy = path.join(cache, fs.readdirSync(cache)[0]);
  for (const removed of [false, true]) {
    if (removed) {
      refused.agent = "codex";
      engine.removeFromProfile("Work", id);
      engine.removePack(id);
      delete refused.agent;
    }
    for (const owned of [true, false]) {
      const original = path.join(root, "original");
      if (!owned) {
        fs.renameSync(copy, original);
        fs.cpSync(original, copy, { recursive: true });
      }
      for (const commands of [false, true]) {
        const hooks = createPanelRequests(open(commands))["packdeck.snapshot"]().hooks;
        const where = JSON.stringify({ removed, owned, commands });
        assert.equal(hooks.length, removed ? 1 : 2, where);
        for (const row of hooks) {
          assert.equal(row.duplicateStatus.status, "active-duplicate", where);
          assert.equal(Boolean(row.canDeduplicate), owned && commands, `${where}: ${row.rootId}`);
        }
      }
      if (!owned) {
        if (!removed) {
          // With commands on, one unverified Codex copy prevents the whole switch, even for Claude Code.
          const settings = path.join(homes.claude, "settings.json");
          edit(settings, (value) => { value.hooks = declared.hooks; });
          assert.throws(() => engine.dedupe({ fix: true }), /cannot verify it installed/);
          for (const commands of [false, true]) {
            const rows = createPanelRequests(open(commands))["packdeck.snapshot"]().hooks;
            const claude = rows.find((row) => row.rootId === "claude")!;
            assert.equal(Boolean(claude.canDeduplicate), !commands, `Claude Code with agent commands ${commands ? "on" : "off"}`);
          }
          edit(settings, (value) => { delete value.hooks; });
        }
        fs.renameSync(copy, path.join(root, removed ? "replacement-after" : "replacement-before"));
        fs.renameSync(original, copy);
      }
    }
  }
  engine.dedupe({ fix: true });
  assert.equal(engine.hooks()[0].duplicateStatus.status, "unique");
});

// The README's Codex retry must stay available after a new approval even when the command text did not change.
test("Deduplicate retries an owned Codex copy after a different script was approved at the same path", (t) => {
  const root = scratchFolder(t, "pd-reapprove-");
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.codex, { recursive: true });
  const refused: { agent?: string } = {};
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner: agents(homes, refused, []) });
  const pack = path.join(root, "guard");
  const declared = (file: string) => ({ hooks: { Stop: [{ hooks: [{ type: "command", command: `node "${file}" --strict` }] }] } });
  const original = "#!/usr/bin/env node\nconsole.log('checked')\n";
  const replacement = "#!/usr/bin/env node\nconsole.log('reviewed')\n";
  writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name: "guard", version: "1.0.0" });
  writeJson(path.join(pack, "hooks/hooks.json"), declared("${CLAUDE_PLUGIN_ROOT}/check.mjs"));
  fs.writeFileSync(path.join(pack, "check.mjs"), original);
  const { id } = engine.add(pack);
  const part = () => engine.hooks({ sourceKind: "library" })[0];
  const first = part();
  engine.allowPart(first.id, first.approvalHash!);
  engine.createProfile("Work");
  engine.addToProfile("Work", id);
  engine.on("Work");
  const mine = path.join(root, "check.mjs");
  fs.writeFileSync(mine, original);
  writeJson(path.join(homes.codex, "hooks.json"), declared(mine));
  const cache = path.join(homes.codex, "plugins/cache/packdeck/pd-work");
  const installed = () => {
    const parts = path.join(cache, fs.readdirSync(cache)[0], "parts");
    return fs.readFileSync(path.join(parts, fs.readdirSync(parts)[0], "check.mjs"), "utf8");
  };
  fs.writeFileSync(path.join(first.pluginRoot!, "check.mjs"), replacement);
  refused.agent = "codex";
  const next = part();
  engine.allowPart(next.id, next.approvalHash!);
  delete refused.agent;
  const panel = createPanelRequests(engine);
  const own = () => panel["packdeck.snapshot"]().hooks.find((row) => row.rootId === "codex")!;
  assert.equal(installed(), original);
  const before = own();
  assert.equal(before.duplicateStatus.status, "active-duplicate");
  assert.equal(before.canDeduplicate, true, "retry replaces different bytes at the same plugin path");
  panel["packdeck.dedupe"]({ fix: true });
  assert.equal(installed(), replacement);
  assert.equal(fs.readFileSync(mine, "utf8"), original);
  assert.equal(own().duplicateStatus.status, "unique");
});

// The Inspector can remove the stale install even when two settings entries or two other profiles will still match.
test("Deduplicate retries the old Codex copy beside both settings and profile duplicates, leaving those pairs intact", (t) => {
  const root = scratchFolder(t, "packdeck-hook-pairs-");
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.codex, { recursive: true });
  const refused: { agent?: string } = {};
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner: agents(homes, refused, []) });
  const group = (command: string) => ({ hooks: [{ type: "command", command }] });
  const stop = group("echo audit");
  for (const name of ["work", "release", "review"]) {
    const pack = path.join(root, name);
    writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name, version: "1.0.0" });
    writeJson(path.join(pack, "hooks/hooks.json"), { hooks: { SessionEnd: [group("echo finish")], ...(name === "work" && { Stop: [stop] }) } });
    const { id } = engine.add(pack);
    for (const part of engine.hooks({ sourceKind: "library" }).filter((row) => row.packId === id)) engine.allowPart(part.id, part.approvalHash!);
    engine.createProfile(name);
    engine.addToProfile(name, id);
    engine.on(name);
  }
  refused.agent = "codex";
  engine.removeFromProfile("work", "work");
  engine.removePack("work");
  delete refused.agent;
  for (const file of ["hooks.json", "hooks/extra.json"]) writeJson(path.join(homes.codex, file), { hooks: { Stop: [stop] } });
  const panel = createPanelRequests(engine);
  const pairs = () => panel["packdeck.snapshot"]().hooks.map(({ rootId, duplicateStatus, canDeduplicate }) =>
    [rootId, duplicateStatus.status, duplicateStatus.codexCopies, Boolean(canDeduplicate)]).sort();
  const roots = ["codex", "codex", "library:release", "library:review"];
  const before = pairs();
  engine.dedupe({ fix: true });
  assert.deepEqual(pairs(), roots.map((id) => [id, "active-duplicate", undefined, false]));
  assert.deepEqual(before, roots.map((id) => [id, "active-duplicate", ["pd-work"], true]));
});

// The README's skill hook rule: offer a rebuild only when it drops a repeat, even if another skill keeps the same hook.
test("Deduplicate follows whether the next plugin keeps an approved skill hook", (t) => {
  const root = scratchFolder(t, "packdeck-hook-skill-");
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.claude, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = path.join(root, "release");
  writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name: "release", version: "1.0.0" });
  const skills = ["ship", "tag"];
  for (const name of skills) {
    const skill = path.join(pack, "skills", name);
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, "SKILL.md"), `---\nname: ${name}\ndescription: Ships a release.\nhooks:\n  Stop:\n    - hooks:\n        - type: command\n          command: echo audit\n---\nShip it.\n`);
  }
  const { id } = engine.add(pack);
  for (const hook of engine.hooks({ sourceKind: "library" })) engine.allowPart(hook.id, hook.approvalHash!);
  engine.createProfile("Work");
  engine.addToProfile("Work", id);
  engine.on("Work");
  edit(path.join(homes.claude, "settings.json"), (settings) => { settings.hooks = { Stop: [{ hooks: [{ type: "command", command: "echo audit" }] }] }; });
  const panel = createPanelRequests(engine);
  const rows = () => panel["packdeck.snapshot"]().hooks.filter((row) => row.duplicateStatus.status === "active-duplicate")
    .map((row) => [row.relativePath, Boolean(row.canDeduplicate)]).sort();
  const retained = [["settings.json", false], ["skills/ship/SKILL.md", false], ["skills/tag/SKILL.md", false]];
  assert.deepEqual(rows(), retained);
  engine.dedupe({ fix: true });
  assert.deepEqual(rows(), retained);

  // A profile edited since the last switch can still deliver both skills but no longer their hooks.
  const file = path.join(homes.packdeck, "profiles.json");
  const [work] = JSON.parse(fs.readFileSync(file, "utf8"));
  writeJson(file, [{ ...work, members: skills.map((skillName) => ({ packId: id, skillName })) }]);
  assert.deepEqual(rows()[0], ["settings.json", true], "skills without the whole pack");
  engine.dedupe({ fix: true });
  assert.deepEqual(rows(), []);
  writeJson(file, [work]);
  engine.dedupe({ fix: true });
  assert.deepEqual(rows(), retained);

  for (const [i, name] of skills.entries()) {
    fs.cpSync(path.join(pack, "skills", name), path.join(homes.claude, "skills", name), { recursive: true });
    assert.deepEqual(rows()[0], ["settings.json", true], `personal skill: ${name}`);
    engine.dedupe({ fix: true });
    assert.deepEqual(rows(), i === 0 ? [["settings.json", false], ["skills/tag/SKILL.md", false]] : []);
  }
});

// The Inspector must recognize the same pack-file argument from the library and from settings naming its published path.
for (const form of ["echo", "script", "renamed script", "script in a $& folder"]) test(`Deduplicate follows a pack file passed to a program when Claude Code keeps or displaces its skill (${form})`, (t) => {
  const root = scratchFolder(t, "pd-argument-");
  const homes = defaultHomes(path.join(root, form === "script in a $& folder" ? "First $& Last" : "First Last"));
  fs.mkdirSync(homes.claude, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = path.join(root, "release");
  const group = (script: string, matcher?: string) => {
    const program = form === "echo" ? "echo" : `node "\${CLAUDE_PLUGIN_ROOT}/${script}"`;
    return { matcher, hooks: [{ type: "command", command: `${program} "\${CLAUDE_PLUGIN_ROOT}/check.mjs" "release check"` }] };
  };
  writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name: "release", version: "1.0.0" });
  fs.writeFileSync(path.join(pack, "check.mjs"), "#!/usr/bin/env node\nprocess.exit(0);\n");
  if (form !== "echo") fs.writeFileSync(path.join(pack, "run.mjs"), "console.log(process.argv[2]);\n");
  if (form === "renamed script") fs.copyFileSync(path.join(pack, "run.mjs"), path.join(pack, "twin.mjs"));
  writeJson(path.join(pack, "hooks/hooks.json"), { hooks: { PreToolUse: [group("run.mjs")] } });
  const ship = path.join(pack, "skills/ship");
  fs.mkdirSync(ship, { recursive: true });
  const hooks = { PreToolUse: [group(form === "renamed script" ? "twin.mjs" : "run.mjs", "*")] };
  fs.writeFileSync(path.join(ship, "SKILL.md"), `---\nname: ship\ndescription: Ships a release.\nhooks: ${JSON.stringify(hooks)}\n---\nShip it.\n`);
  const { id } = engine.add(pack);
  for (const part of engine.hooks({ sourceKind: "library" })) engine.allowPart(part.id, part.approvalHash!);
  engine.createProfile("Work");
  engine.addToProfile("Work", id);
  engine.on("Work");
  const panel = createPanelRequests(engine);
  const rows = () => panel["packdeck.snapshot"]().hooks.filter((row) => row.duplicateStatus.status === "active-duplicate")
    .map((row) => [row.relativePath, Boolean(row.canDeduplicate)]).sort();
  const ordinary = "hooks/hooks.json", skill = "skills/ship/SKILL.md";
  assert.deepEqual(rows(), [[ordinary, false], [skill, false]]);
  const personal = path.join(homes.claude, "skills/ship");
  fs.cpSync(ship, personal, { recursive: true });
  assert.deepEqual(rows(), [[ordinary, true], [skill, true]], "both pack rows can lose the skill start");
  fs.rmSync(personal, { recursive: true });
  // The agent expands only the root. Even on Windows the rest of the argument keeps the writer's forward slashes.
  const plugin = path.join(homes.packdeck, "generated/marketplace/plugins/pd-work");
  const emitted = readJson(path.join(plugin, "hooks/hooks.json")).hooks.PreToolUse[0].hooks[0].command;
  const command = emitted.replaceAll("${CLAUDE_PLUGIN_ROOT}", () => plugin);
  edit(path.join(homes.claude, "settings.json"), (value) => { value.hooks = { PreToolUse: [{ hooks: [{ type: "command", command }] }] }; });
  assert.deepEqual(rows(), [[ordinary, false], ["settings.json", false], [skill, false]], "all three starts are retained");
  fs.cpSync(ship, personal, { recursive: true });
  assert.deepEqual(rows(), [[ordinary, true], ["settings.json", true], [skill, true]], "only the plugin skill will lose a start");
  engine.dedupe({ fix: true });
  assert.deepEqual(rows(), [["settings.json", false]], "settings still name the generated file beside the retained ordinary hook");
});

// Match loaded and future skill-hook occurrences once each by profile, skill folder and effective hook,
// so a wildcard matcher with a different part ID stays retained while dropping one of two declarations offers a rebuild.
test("Deduplicate matches skill hook occurrences by effective hook and count", (t) => {
  const root = scratchFolder(t, "packdeck-hook-skill-occ-");
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.claude, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = path.join(root, "release");
  writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name: "release", version: "1.0.0" });
  const writeSkill = (name: string, hooksYaml: string) => {
    const dir = path.join(pack, "skills", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Ships a release.\nhooks:\n  Stop:\n${hooksYaml}---\nShip it.\n`);
  };
  const plain = "    - hooks:\n        - type: command\n          command: echo audit\n";
  writeSkill("ship", plain);
  writeSkill("tag", plain);
  const { id } = engine.add(pack);
  for (const hook of engine.hooks({ sourceKind: "library" })) engine.allowPart(hook.id, hook.approvalHash!);
  engine.createProfile("Work");
  engine.addToProfile("Work", id);
  engine.on("Work");
  edit(path.join(homes.claude, "settings.json"), (settings) => { settings.hooks = { Stop: [{ hooks: [{ type: "command", command: "echo audit" }] }] }; });
  const panel = createPanelRequests(engine);
  const rows = () => panel["packdeck.snapshot"]().hooks.filter((row) => row.duplicateStatus.status === "active-duplicate")
    .map((row) => [row.relativePath, Boolean(row.canDeduplicate)]).sort();

  const publishedShip = path.join(homes.packdeck, "generated/marketplace/plugins/pd-work/skills/ship/SKILL.md");
  const originalShip = fs.readFileSync(publishedShip, "utf8");
  const hookLine = /^hooks: (.+)$/m.exec(originalShip)![1];
  const parsed = JSON.parse(hookLine) as { Stop: Array<Record<string, unknown>> };
  const writeShipHooks = (stop: Array<Record<string, unknown>>) =>
    fs.writeFileSync(publishedShip, originalShip.replace(hookLine, JSON.stringify({ Stop: stop })));

  // Case 1: published ship carries matcher "*" (different part ID) while the approved unqualified hook is back in the library.
  writeShipHooks([{ matcher: "*", ...parsed.Stop[0] }]);
  assert.deepEqual(rows(), [["settings.json", false], ["skills/tag/SKILL.md", false]], "wildcard copy still written back under unqualified ID");

  // Case 2: published ship carries two identical occurrences while the library keeps only one approved declaration.
  writeShipHooks([parsed.Stop[0], parsed.Stop[0]]);
  assert.deepEqual(rows(), [["settings.json", true], ["skills/ship/SKILL.md", true], ["skills/tag/SKILL.md", true]], "extra duplicate occurrence can be dropped");
  engine.dedupe({ fix: true });
  assert.deepEqual(rows(), [["settings.json", false], ["skills/ship/SKILL.md", false], ["skills/tag/SKILL.md", false]], "after rebuild only one occurrence remains in ship");
});

// The README's Codex retry still helps when the replacement pack stands by beside a direct start.
test("Deduplicate retries a stale Codex install when the replacement hook will stand by", {
  skip: process.platform === "win32" && "direct starts use a POSIX script's first line",
}, (t) => {
  const root = scratchFolder(t, "packdeck-hook-retry-");
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.codex, { recursive: true });
  const refused: { agent?: string } = {};
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner: agents(homes, refused, []) });
  const declared = (command: string) => ({ hooks: { Stop: [{ hooks: [{ type: "command", command }] }] } });
  const script = "#!/usr/bin/env node\nconsole.log('checked')\n";
  const add = (name: string) => {
    const pack = path.join(root, name);
    writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name, version: "1.0.0" });
    writeJson(path.join(pack, "hooks/hooks.json"), declared('"${CLAUDE_PLUGIN_ROOT}/check"'));
    fs.writeFileSync(path.join(pack, "check"), script, { mode: 0o755 });
    const { id } = engine.add(pack);
    const part = engine.hooks({ sourceKind: "library" }).find((row) => row.packId === id)!;
    engine.allowPart(part.id, part.approvalHash!);
    engine.addToProfile("Work", id);
    return id;
  };
  engine.createProfile("Work");
  const old = add("guard");
  engine.on("Work");
  refused.agent = "codex";
  engine.removeFromProfile("Work", old);
  engine.removePack(old);
  fs.writeFileSync(path.join(root, "check"), script, { mode: 0o755 });
  writeJson(path.join(homes.codex, "hooks.json"), declared("~/check"));
  add("replacement");
  delete refused.agent;
  const own = () => createPanelRequests(engine)["packdeck.snapshot"]().hooks.find((row) => row.rootId === "codex")!;
  const before = own();
  assert.equal(before.duplicateStatus.status, "active-duplicate");
  assert.equal(before.canDeduplicate, true, "the replacement stands by instead of repeating the direct start");
  engine.dedupe({ fix: true });
  assert.equal(own().duplicateStatus.status, "unique");
  assert.equal(engine.hooks({ sourceKind: "library" })[0].duplicateStatus.status, "standby-duplicate");
});

// The README leaves a pack's named program beside a direct start. A changed pack, unlike an approved one,
// no longer publishes that script, so rebuilding then clears the duplicate.
for (const source of ["pack", "skill"]) for (const firstLine of ["env", "full path"]) {
  test(`Deduplicate for a named program in a ${source} hook beside a direct start (${firstLine})`, {
    skip: process.platform === "win32" && "direct starts use a POSIX script's first line",
  }, (t) => {
    const root = scratchFolder(t, "pd-hook-");
    const bin = path.join(root, "bin");
    const checker = writeExecutableStandIn(bin, "checker");
    t.after(scopeExecutableSearch(bin));
    const script = `#!${firstLine === "env" ? "/usr/bin/env checker" : checker}\nexit\n`;
    const skill = source === "skill";
    const homes = defaultHomes(path.join(root, "First Last"));
    const folders = skill ? [homes.claude] : [homes.claude, homes.codex, homes.grok];
    for (const folder of folders) fs.mkdirSync(folder, { recursive: true });
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const pack = path.join(root, "guard");
    const file = skill ? "skills/ship/check" : "check";
    const command = `checker "\${CLAUDE_PLUGIN_ROOT}/${file}" --strict`;
    const hooks = (command: string) => ({ PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] });
    writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name: "guard", version: "1.0.0" });
    if (skill) {
      fs.mkdirSync(path.join(pack, "skills/ship"), { recursive: true });
      fs.writeFileSync(path.join(pack, "skills/ship/SKILL.md"), `---\nname: ship\ndescription: Ships a release.\nhooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks:\n        - type: command\n          command: '${command}'\n---\nShip it.\n`);
    } else writeJson(path.join(pack, "hooks/hooks.json"), { hooks: hooks(command) });
    fs.writeFileSync(path.join(pack, file), script, { mode: 0o755 });
    const { id } = engine.add(pack);
    const part = engine.hooks({ sourceKind: "library" })[0]!;
    engine.allowPart(part.id, part.approvalHash!);
    engine.createProfile("Work");
    engine.addToProfile("Work", id);
    engine.on("Work");
    fs.writeFileSync(path.join(homes.userHome!, "check"), script, { mode: 0o755 });
    const own = hooks("~/check --strict");
    edit(path.join(homes.claude, "settings.json"), (settings) => { settings.hooks = own; });
    if (!skill) writeJson(path.join(homes.codex, "hooks.json"), { hooks: own });
    const panel = createPanelRequests(engine);
    const rows = () => panel["packdeck.snapshot"]().hooks.map(({ rootId, duplicateStatus, canDeduplicate }) =>
      [rootId, duplicateStatus.status, Boolean(canDeduplicate)]).sort();
    const personal = skill ? ["claude"] : ["claude", "codex"];
    const retained = [...personal, "library:guard"].map((name) => [name, "active-duplicate", false]);
    assert.deepEqual(rows(), retained);
    engine.dedupe({ fix: true });
    assert.deepEqual(rows(), retained);
    fs.appendFileSync(path.join(part.pluginRoot!, file), "# changed\n");
    assert.deepEqual(rows().filter(([name]) => name !== "library:guard"), personal.map((name) => [name, "active-duplicate", true]));
    engine.dedupe({ fix: true });
    assert.deepEqual(rows(), [...personal, "library:guard"].map((name) => [name, "unique", false]));
  });
}
