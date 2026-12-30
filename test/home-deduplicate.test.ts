import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { grokCustodyOf } from "../src/apply.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { loadState, saveState } from "../src/store.ts";
import type { CommandRunner, EngineOptions } from "../src/types.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { setup, waitForDom } from "./panel-setup.ts";

function write(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function writeSkill(root: string, name: string, body = `---\nname: ${name}\ndescription: Helps with ${name}.\n---\n\nCheck.\n`) {
  write(path.join(root, name, "SKILL.md"), body);
}

function hookPack(dir: string, name = "guard", command = 'node "${CLAUDE_PLUGIN_ROOT}/guard.mjs"') {
  const pack = path.join(dir, name);
  write(path.join(pack, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version: "1.0.0" }));
  write(path.join(pack, "guard.mjs"), "process.exit(0);\n");
  write(path.join(pack, "hooks", "hooks.json"), JSON.stringify({
    hooks: { PreToolUse: [{ hooks: [{ type: "command", command }] }] },
  }));
  return pack;
}

function makeSandbox(t: TestContext, extra: (dir: string) => Partial<EngineOptions> = () => ({})) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "packdeck-home-dedupe-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = { ...defaultHomes(path.join(root, "home")), packdeck: path.join(root, "packdeck") };
  for (const dir of [homes.claude, homes.codex, homes.gemini, homes.grok, homes.pi!]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false, ...extra(root) });
  const requests = createPanelRequests(engine);
  const homeDedupe = () => (requests["packdeck.snapshot"]() as { dedupe: ReturnType<typeof engine.dedupe> }).dedupe;
  const allowAllHooks = () => {
    for (const part of engine.parts()) if (part.kind === "hook") engine.allowPart(part.id, part.hash);
  };
  return { root, homes, engine, requests, homeDedupe, allowAllHooks };
}

async function openDetails(doc: Document, refresh: () => void, waitFor?: RegExp) {
  const previous = doc.querySelector('[data-testid="dedupe-details"]');
  if (previous) doc.querySelector<HTMLButtonElement>('[data-focus-key="dedupe-details-toggle"]')?.click();
  refresh();
  await waitForDom(doc, "refresh idle", () => doc.querySelector('#app[aria-busy=false] [data-focus-key="dedupe-details-toggle"]:not(:disabled)'));
  if (!doc.querySelector('[data-testid="dedupe-details"]')) {
    doc.querySelector<HTMLButtonElement>('[data-focus-key="dedupe-details-toggle"]')!.click();
  }
  await waitForDom(doc, "dedupe details", () => {
    const details = doc.querySelector('[data-testid="dedupe-details"]');
    return details && (!waitFor || waitFor.test(details.textContent ?? "")) ? details : null;
  });
  return doc.querySelector('[data-testid="dedupe-details"]')!;
}

test("Home hides Deduplicate for former Antigravity copies, personal overlaps, two-profile clashes, shadows, and report-only warnings", async (t) => {
  const { doc, dir, requests, refresh } = await setup(t);
  const own = path.join(dir, "guard.mjs");
  write(own, "process.exit(0);\n");
  const pack = hookPack(dir, "guard");
  requests["packdeck.add"]({ source: pack, folders: [] });
  for (const { id, approvalHash } of requests["packdeck.hooks.list"]({ sourceKind: "library" })) {
    requests["packdeck.part.allow"]({ id, hash: approvalHash! });
  }
  requests["packdeck.profile.create"]({ name: "Work" });
  requests["packdeck.profile.add"]({ name: "Work", pack: "guard" });
  requests["packdeck.profile.switch"]({ name: "Work", enabled: true });

  const copy = path.join(dir, "gemini", "plugins", "pd-work");
  fs.cpSync(path.join(dir, "packdeck", "generated", "marketplace", "plugins", "pd-work"), copy, { recursive: true });
  requests["packdeck.profile.switch"]({ name: "Work", enabled: false });
  requests["packdeck.profile.rename"]({ name: "Work", nextName: "Daily" });
  requests["packdeck.profile.switch"]({ name: "Daily", enabled: true });

  const personal = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: `node ${JSON.stringify(own)}` }] }] } });
  write(path.join(dir, "gemini", "hooks.json"), personal);
  const details = await openDetails(doc, refresh, /Packdeck leaves that copy in place/);
  assert.match(details.textContent!, /Packdeck leaves that copy in place/);
  assert.equal(details.querySelectorAll('[data-focus-key="dedupe-fix"]').length, 0);

  // Two enabled profiles emitting the same skill cannot be resolved by Deduplicate.
  fs.rmSync(path.join(dir, "gemini", "hooks.json"));
  requests["packdeck.profile.create"]({ name: "Second" });
  requests["packdeck.profile.add"]({ name: "Second", pack: "matt", skill: "tdd" });
  requests["packdeck.profile.add"]({ name: "Daily", pack: "matt", skill: "tdd" });
  requests["packdeck.profile.switch"]({ name: "Second", enabled: true });
  const clashDetails = await openDetails(doc, refresh, /emits the same skill tdd/);
  assert.equal(clashDetails.querySelectorAll('[data-focus-key="dedupe-fix"]').length, 0);

  // Personal hooks active in two roots offer no Deduplicate.
  requests["packdeck.profile.switch"]({ name: "Daily", enabled: false });
  requests["packdeck.profile.switch"]({ name: "Second", enabled: false });
  write(path.join(dir, "claude", "settings.json"), personal);
  write(path.join(dir, "grok", "hooks", "guard.json"), personal);
  const personalDetails = await openDetails(doc, refresh, /is active in both/);
  assert.equal(personalDetails.querySelectorAll('[data-focus-key="dedupe-fix"]').length, 0);

  // A report-only warning (unmanaged Grok plugin folder) offers no Deduplicate.
  fs.rmSync(path.join(dir, "grok", "hooks", "guard.json"));
  write(path.join(dir, "claude", "settings.json"), JSON.stringify({ enabledPlugins: { "pd-foreign@packdeck": true } }));
  fs.mkdirSync(path.join(dir, "grok", "plugins", "pd-foreign"), { recursive: true });
  const warningDetails = await openDetails(doc, refresh, /grok-foreign-plugin/);
  assert.equal(warningDetails.querySelectorAll('[data-focus-key="dedupe-fix"]').length, 0);

  // Shadowed personal copies alone offer no Deduplicate.
  const shadow = makeSandbox(t);
  writeSkill(shadow.homes.skillRoots.find((r) => r.id === "agents")!.path, "release-check");
  writeSkill(shadow.homes.skillRoots.find((r) => r.id === "pi")!.path, "release-check");
  const shadowReport = shadow.homeDedupe();
  assert.ok(shadowReport.shadowed.length > 0);
  assert.equal(shadowReport.activeDuplicates.length, 0);
  assert.equal(shadowReport.warnings.length, 0);
  assert.ok(shadowReport.grokFallbacks.every((item) => !item.fixable));
});

test("Home marks owned switched-off Antigravity copies fixable and leaves foreign copies alone", (t) => {
  const { root, homes, engine, homeDedupe, allowAllHooks } = makeSandbox(t);
  const own = path.join(root, "guard.mjs");
  write(own, "process.exit(0);\n");
  const pack = engine.add(hookPack(root, "guard"));
  allowAllHooks();
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");

  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work"), copy, { recursive: true });
  const personal = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: `node ${JSON.stringify(own)}` }] }] } });
  write(path.join(homes.gemini, "hooks.json"), personal);

  // Record the installed copy the way an Antigravity install records it, then switch the profile off while config.json stays on.
  engine.off("Work");
  write(path.join(homes.gemini, "config.json"), JSON.stringify({ plugins: { "pd-work": { enabled: true } } }));
  // Without an ownership record, Packdeck leaves config.json untouched.
  const foreign = homeDedupe().activeDuplicates.filter((item) => item.harness === "antigravity");
  assert.equal(foreign.length, 1);
  assert.equal(foreign[0].fixable, undefined);
  assert.match(foreign[0].detail, /Packdeck leaves that copy in place/);
  engine.dedupe({ fix: true });
  assert.equal(JSON.parse(fs.readFileSync(path.join(homes.gemini, "config.json"), "utf8")).plugins["pd-work"].enabled, true);

  // Once the copy matches the recorded identity and hash, Deduplicate can switch it off in config.json.
  const { key, custody } = grokCustodyOf(homes.packdeck, copy);
  assert.ok(custody);
  const current = loadState(homes.packdeck);
  saveState(homes.packdeck, { ...current, antigravityCopies: { ...current.antigravityCopies, [key]: custody } });
  const owned = homeDedupe().activeDuplicates.filter((item) => item.harness === "antigravity");
  assert.equal(owned.length, 1);
  assert.equal(owned[0].fixable, true);
  assert.match(owned[0].detail, /click Deduplicate to switch it off in Antigravity/);
  // Verify the CLI output never gains fixable or home-only wording.
  const cli = engine.dedupe().activeDuplicates.filter((item) => item.harness === "antigravity");
  assert.equal(cli[0].fixable, undefined);
  assert.match(cli[0].detail, /Packdeck leaves that copy in place/);
  engine.dedupe({ fix: true });
  assert.equal(JSON.parse(fs.readFileSync(path.join(homes.gemini, "config.json"), "utf8")).plugins["pd-work"].enabled, false);
  assert.equal(homeDedupe().activeDuplicates.filter((item) => item.harness === "antigravity").length, 0);
});

test("Home hides Deduplicate for Codex with agent commands off, globally blocks on foreign Codex copies, and allows real retries", (t) => {
  const declared = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "echo hi" }] }] } });
  const off = makeSandbox(t);
  const offPack = off.engine.add(hookPack(off.root, "guard", "echo hi"));
  off.allowAllHooks();
  off.engine.createProfile("Work");
  off.engine.addToProfile("Work", offPack.id);
  off.engine.on("Work");
  fs.cpSync(
    path.join(off.homes.packdeck, "generated", "marketplace", "plugins", "pd-work"),
    path.join(off.homes.codex, "plugins", "cache", "packdeck", "pd-work", "1.0.0"),
    { recursive: true },
  );
  write(path.join(off.homes.codex, "hooks.json"), declared);
  const offHome = off.homeDedupe().activeDuplicates.find((item) => item.harness === "codex")!;
  assert.equal(offHome.fixable, undefined);
  assert.match(offHome.detail, /Packdeck leaves that copy in place/);
  const offCli = off.engine.dedupe().activeDuplicates.find((item) => item.harness === "codex")!;
  assert.equal(offCli.fixable, undefined);
  assert.match(offCli.detail, /run packdeck dedupe --fix to install the plugin again/);

  let failCodex = false;
  let codexRoot = "";
  const runner: CommandRunner = {
    run(command, args) {
      if (command !== "codex" || args[1] !== "add") return { code: 0, stdout: "", stderr: "" };
      if (failCodex) return { code: 1, stdout: "", stderr: "failed" };
      const [slug] = args[2].split("@");
      const target = path.join(codexRoot, "home", ".codex", "plugins", "cache", "packdeck", slug, "1.0.0");
      fs.rmSync(target, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.cpSync(path.join(codexRoot, "packdeck", "generated", "marketplace", "plugins", slug), target, { recursive: true });
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  const on = makeSandbox(t, (dir) => {
    codexRoot = dir;
    return { registerWithCli: true, runner };
  });
  const onPack = on.engine.add(hookPack(on.root, "guard", "echo hi"));
  on.allowAllHooks();
  on.engine.createProfile("Work");
  on.engine.addToProfile("Work", onPack.id);
  on.engine.on("Work");
  failCodex = true;
  write(path.join(on.homes.codex, "hooks.json"), declared);
  write(path.join(on.homes.claude, "settings.json"), declared);
  assert.equal(on.homeDedupe().activeDuplicates.find((item) => item.harness === "codex")?.fixable, true);
  assert.equal(on.homeDedupe().activeDuplicates.find((item) => item.harness === "claude")?.fixable, true);

  // One unverified copy of another profile stops apply() globally, so neither Codex nor Claude offers Deduplicate.
  on.engine.createProfile("Other");
  fs.mkdirSync(path.join(on.homes.codex, "plugins", "cache", "packdeck", "pd-other", "9.9.9"), { recursive: true });
  const blocked = on.homeDedupe().activeDuplicates;
  assert.ok(blocked.some((item) => item.harness === "codex"));
  assert.ok(blocked.some((item) => item.harness === "claude"));
  assert.ok(blocked.every((item) => !item.fixable));
  assert.ok(blocked.every((item) => !item.detail.includes("run packdeck dedupe --fix")));
});

test("Home hides Deduplicate for edited Grok copies and unreadable switches, and respects blocked Grok config and fallback settings", (t) => {
  const { root, homes, engine, homeDedupe, allowAllHooks } = makeSandbox(t);
  const pack = engine.add(hookPack(root, "guard", "echo hi"));
  allowAllHooks();
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  write(path.join(homes.claude, "settings.json"), JSON.stringify({
    hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "echo hi" }] }] },
    enabledPlugins: { "pd-leaked@packdeck": true },
  }));
  // Hand-edit Grok Build's published copy so custody no longer matches.
  write(path.join(homes.grok, "plugins", "pd-work", "hand-edited.txt"), "mine\n");
  const editedGrok = homeDedupe().activeDuplicates.find((item) => item.harness === "grok")!;
  assert.equal(editedGrok.fixable, undefined);
  assert.match(editedGrok.detail, /Packdeck leaves that copy in place/);
  // The Claude hook and remediable Grok fallback leak are still fixable.
  assert.equal(homeDedupe().activeDuplicates.find((item) => item.harness === "claude")?.fixable, true);
  assert.equal(homeDedupe().grokFallbacks.find((item) => item.slug === "pd-leaked")?.fixable, true);
  assert.equal(homeDedupe().warnings.find((item) => item.code === "claude-fallback-plugin")?.fixable, true);

  // If Grok config.toml points outside allowRoots, neither grok-compat-drift nor the fallback leak is offered for Deduplicate.
  const outside = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "packdeck-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const outsideConfig = path.join(outside, "config.toml");
  write(outsideConfig, "[cli]\ninstaller = \"internal\"\n");
  const settingsFile = path.join(homes.packdeck, "settings.json");
  const savedSettings = fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, "utf8")) : {};
  write(settingsFile, JSON.stringify({ ...savedSettings, grokDedupeMode: "disable-compat" }));
  fs.rmSync(path.join(homes.grok, "config.toml"));
  fs.symlinkSync(outsideConfig, path.join(homes.grok, "config.toml"));
  const blockedReport = homeDedupe();
  const blockedDrift = blockedReport.warnings.find((item) => item.code === "grok-compat-drift")!;
  assert.equal(blockedDrift.fixable, undefined);
  assert.match(blockedDrift.message, /Packdeck leaves ~\/\.grok\/config\.toml as it is/);
  assert.equal(blockedReport.grokFallbacks.find((item) => item.slug === "pd-leaked")?.fixable, undefined);
  assert.match(blockedReport.warnings.find((item) => item.code === "claude-fallback-plugin")!.message, /Packdeck leaves its setting/);

  if (!readsEverything) {
    fs.rmSync(path.join(homes.grok, "config.toml"));
    write(path.join(homes.grok, "config.toml"), "[cli]\ninstaller = \"internal\"\n");
    const switches = path.join(homes.packdeck, "switches.json");
    write(switches, "[]\n");
    const reopen = denyRead(switches);
    try {
      const unread = homeDedupe();
      assert.ok(unread.activeDuplicates.every((item) => !item.fixable));
      assert.ok(unread.grokFallbacks.every((item) => !item.fixable));
      assert.ok(unread.warnings.every((item) => !item.fixable));
    } finally {
      reopen();
    }
  } else {
    fs.rmSync(path.join(homes.grok, "config.toml"));
    write(path.join(homes.grok, "config.toml"), "[cli]\ninstaller = \"internal\"\n");
  }

  const drift = homeDedupe().warnings.find((item) => item.code === "grok-compat-drift")!;
  assert.equal(drift.fixable, true);
  assert.match(drift.message, /run packdeck dedupe --fix/);
  engine.dedupe({ fix: true });
  assert.equal(homeDedupe().warnings.some((item) => item.code === "grok-compat-drift"), false);
});

test("Home offers Deduplicate for a leaked Grok fallback when allowed and hides it on a blocked Grok config in the UI", async (t) => {
  const { doc, dir, requests, refresh } = await setup(t);
  const outside = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "packdeck-outside-ui-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const outsideConfig = path.join(outside, "config.toml");
  write(outsideConfig, "[cli]\ninstaller = \"internal\"\n");
  write(path.join(dir, "claude", "settings.json"), JSON.stringify({ enabledPlugins: { "pd-work@packdeck": true } }));
  requests["packdeck.profile.create"]({ name: "Work" });

  let details = await openDetails(doc, refresh, /Click Deduplicate to sync its plugin list\./);
  assert.ok(details.querySelector('[data-focus-key="dedupe-fix"]'));

  fs.rmSync(path.join(dir, "grok", "config.toml"));
  fs.symlinkSync(outsideConfig, path.join(dir, "grok", "config.toml"));
  details = await openDetails(doc, refresh, /Packdeck leaves this plugin setting in place\./);
  assert.equal(details.querySelectorAll('[data-focus-key="dedupe-fix"]').length, 0);
});

test("Home offers Deduplicate for a stale skill-declared hook only after the skill stops declaring it", (t) => {
  const { root, homes, engine, homeDedupe, allowAllHooks } = makeSandbox(t);
  const pack = path.join(root, "skill-pack");
  write(path.join(pack, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "skill-pack", version: "1.0.0" }));
  writeSkill(
    path.join(pack, "skills"),
    "checker",
    "---\nname: checker\ndescription: Checks edits.\nhooks:\n  PreToolUse:\n    - hooks:\n        - type: command\n          command: echo skill-hook\n---\n\nRun checks.\n",
  );
  const added = engine.add(pack);
  allowAllHooks();
  engine.createProfile("Work");
  engine.addToProfile("Work", added.id);
  engine.on("Work");
  write(path.join(homes.claude, "settings.json"), JSON.stringify({
    hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "echo skill-hook" }] }] },
  }));

  // While the library skill still declares the same hook, Deduplicate writes it back.
  const kept = homeDedupe().activeDuplicates.filter((item) => item.harness === "claude" && item.kind === "hook");
  assert.equal(kept.length, 1);
  assert.equal(kept[0].fixable, undefined);
  assert.match(kept[0].detail, /Packdeck leaves both in place/);

  // Once the library skill no longer declares the hook, Deduplicate removes it from the generated copy.
  const skillFile = path.join(homes.packdeck, "library", added.id, "files", "skills", "checker", "SKILL.md");
  write(skillFile, "---\nname: checker\ndescription: Checks edits.\n---\n\nRun checks.\n");
  const removable = homeDedupe().activeDuplicates.filter((item) => item.harness === "claude" && item.kind === "hook");
  assert.equal(removable.length, 1);
  assert.equal(removable[0].fixable, true);
  assert.match(removable[0].detail, /run packdeck dedupe --fix to regenerate/);
  engine.dedupe({ fix: true });
  assert.equal(homeDedupe().activeDuplicates.filter((item) => item.harness === "claude" && item.kind === "hook").length, 0);
});
