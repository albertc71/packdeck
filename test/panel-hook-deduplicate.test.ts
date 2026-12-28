import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { agents, edit, writeJson } from "./agent-commands.ts";
import { installStandIns } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";
import { setup, waitForDom } from "./panel-setup.ts";

installStandIns("echo");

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
  const inspect = async (id: string, expected: boolean, where: string) => {
    const card = `.hook-card[data-hook-id="${id}"]`;
    await until(`duplicate warning for ${where}`, () => doc.querySelector(card)?.textContent?.includes("Duplicate load"));
    doc.querySelector<HTMLButtonElement>(`${card} [data-focus-key="hook-inspect:${id}"]`)!.click();
    const drawer = () => doc.querySelector(".inspector-drawer");
    await waitForDom(doc, `active duplicate in ${where}`, () => drawer()?.textContent?.includes("Active duplicate load"));
    const offer = [...drawer()!.querySelectorAll("button")].some((item) => item.textContent?.trim() === "Deduplicate");
    assert.equal(offer, expected, where);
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
          // An existing setting prevents delivery at switch time. Codex never gets Notification.
          const delivered = command !== before && (agent !== "codex" || event !== "Notification");
          for (const hook of copies) await inspect(hook.id, stage === "profile on" && delivered, `${where} in ${hook.relativePath}`);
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
  writeJson(path.join(dir, ".agents/hooks.json"), { hooks: { PreToolUse: [run, run] } });
  button("Refresh").click();
  const list = requests["packdeck.hooks.list"]({});
  const other = list.find((hook) => hook.packId === "other")!;
  await inspect(other.id, false, "Work omitted this hook but Home still loads it");
  await inspect(list.find((hook) => hook.rootId === "agents")!.id, false, "only Antigravity reads run_command as Bash, not Codex");
  await check("profile on");
  requests["packdeck.dedupe"]({ fix: true });
  button("Refresh").click();
  const packBash = list.find((hook) => hook.matcher === "Bash" && hook.sourceKind === "library")!;
  await until("the pack no longer duplicates Bash in Codex", () => doc.querySelector(`.hook-card[data-hook-id="${packBash.id}"]`)?.textContent?.includes("Duplicate, not loaded"));
  await check("regenerated");

  // The README promises to leave a Grok Build folder edited by hand, even if its hooks file still matches.
  writeJson(path.join(dir, "grok/hooks/own.json"), { hooks: bash });
  const grok = requests["packdeck.snapshot"]().hooks.find((hook) => hook.rootId === "grok")!;
  assert.equal(grok.canDeduplicate, true, "Grok Build still has the plugin Packdeck published");
  fs.writeFileSync(path.join(dir, "grok/plugins/pd-work/notes.txt"), "Reviewed locally");
  button("Refresh").click();
  await inspect(grok.id, false, "Grok Build keeps the edited plugin folder");
  await inspect(packBash.id, false, "the only remaining duplicate is in the edited Grok Build folder");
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
