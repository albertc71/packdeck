import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { grokCustodyOf } from "../src/apply.ts";
import { newCommandRecord } from "../src/command-records.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { loadState, saveState } from "../src/store.ts";
import { agents, readJson } from "./agent-commands.ts";
import { seedAntigravityHookCopy } from "./antigravity-hook-copy.ts";
import { closed, passesThrough } from "./agent-folders.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles, contents } from "./link-swap.ts";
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

function seedAntigravityGuard(engine: ReturnType<typeof openEngine>, profile: string, folder: string, script: string) {
  const hook = engine.parts(profile).find((part) => part.kind === "hook");
  assert.ok(hook);
  seedAntigravityHookCopy(folder, script, hook);
}

function pluginAndSkillPack(dir: string, withSkillHook = true) {
  const pack = path.join(dir, "release");
  const command = 'node "${CLAUDE_PLUGIN_ROOT}/check.mjs" --strict';
  const declared = { hooks: { PreToolUse: [{ hooks: [{ type: "command", command }] }] } };
  write(path.join(pack, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "release", version: "1.0.0" }));
  write(path.join(pack, "check.mjs"), "#!/usr/bin/env node\nprocess.exit(0);\n");
  write(path.join(pack, "hooks", "hooks.json"), JSON.stringify(declared));
  const skillText = (include: boolean) => `---\nname: ship\ndescription: Ships a release.\n${include ? `hooks: ${JSON.stringify(declared.hooks)}\n` : ""}---\nShip it.\n`;
  writeSkill(path.join(pack, "skills"), "ship", skillText(withSkillHook));
  return { pack, skillText };
}

function makeSandbox(t: TestContext, registerWithCli = false, linkedHome = false) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-home-dedupe-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = { ...defaultHomes(path.join(root, "home")), packdeck: path.join(root, "packdeck") };
  for (const dir of [homes.claude, homes.codex, homes.gemini, homes.grok, homes.pi!]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (linkedHome) {
    fs.mkdirSync(path.join(root, "library"));
    fs.symlinkSync(path.join(root, "library"), homes.packdeck, "junction");
  }
  const sent: string[] = [];
  const refused: { agent?: string } = {};
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli, runner: agents(homes, refused, sent) });
  const requests = createPanelRequests(engine);
  const homeDedupe = () => (requests["packdeck.snapshot"]() as { dedupe: ReturnType<typeof engine.dedupe> }).dedupe;
  const allowAllHooks = () => {
    for (const part of engine.parts()) if (part.kind === "hook") engine.allowPart(part.id, part.hash);
  };
  return { root, homes, engine, requests, homeDedupe, allowAllHooks, sent, refused };
}

function offersDeduplicate(report: { activeDuplicates: { fixable?: true }[]; grokFallbacks: { leaked: boolean; fixable?: true }[]; warnings: { fixable?: true }[] }) {
  return (
    report.activeDuplicates.some((item) => item.fixable) ||
    report.grokFallbacks.some((item) => item.leaked && item.fixable) ||
    report.warnings.some((item) => item.fixable)
  );
}

type HomeReport = ReturnType<ReturnType<typeof makeSandbox>["homeDedupe"]>;

// A newly listed load does not repair an original one, and two identical rows must consume two matches.
function changedListedLoad(before: HomeReport, after: HomeReport) {
  const loads = (report: HomeReport) => [
    ...report.activeDuplicates.map(({ harness, kind, name, items }) => JSON.stringify([
      harness, kind, name, items.map(({ root, slug, path, identity }) => [root, slug, path, identity.sha256]),
    ])),
    ...report.grokFallbacks.filter((item) => item.leaked).map((item) => `leaked:${item.slug}`),
  ];
  const remaining = new Map<string, number>();
  for (const key of loads(after)) remaining.set(key, (remaining.get(key) ?? 0) + 1);
  for (const key of loads(before)) {
    const count = remaining.get(key) ?? 0;
    if (count === 0) return true;
    remaining.set(key, count - 1);
  }
  return false;
}

async function openDetails(doc: Document, refresh: () => void, waitFor?: RegExp) {
  if (doc.querySelector('[data-testid="dedupe-details"]')) {
    doc.querySelector<HTMLButtonElement>('[data-focus-key="dedupe-details-toggle"]')?.click();
  }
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
  const { doc, dir, service, requests, refresh } = await setup(t);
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
  seedAntigravityGuard(service, "Work", copy, own);
  requests["packdeck.profile.switch"]({ name: "Work", enabled: false });
  requests["packdeck.profile.rename"]({ name: "Work", nextName: "Daily" });
  requests["packdeck.profile.switch"]({ name: "Daily", enabled: true });

  const personal = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: `node ${JSON.stringify(own)}` }] }] } });
  write(path.join(dir, "gemini", "hooks.json"), personal);
  const details = await openDetails(doc, refresh, /Packdeck leaves that copy in place/);
  assert.equal(details.querySelectorAll('[data-focus-key="dedupe-fix"]').length, 0);

  fs.rmSync(path.join(dir, "gemini", "hooks.json"));
  requests["packdeck.profile.create"]({ name: "Second" });
  requests["packdeck.profile.add"]({ name: "Second", pack: "matt", skill: "tdd" });
  requests["packdeck.profile.add"]({ name: "Daily", pack: "matt", skill: "tdd" });
  requests["packdeck.profile.switch"]({ name: "Second", enabled: true });
  const clashDetails = await openDetails(doc, refresh, /emits the same skill tdd/);
  assert.equal(clashDetails.querySelectorAll('[data-focus-key="dedupe-fix"]').length, 0);

  requests["packdeck.profile.switch"]({ name: "Daily", enabled: false });
  requests["packdeck.profile.switch"]({ name: "Second", enabled: false });
  write(path.join(dir, "claude", "settings.json"), personal);
  write(path.join(dir, "grok", "hooks", "guard.json"), personal);
  const personalDetails = await openDetails(doc, refresh, /is active in both/);
  assert.equal(personalDetails.querySelectorAll('[data-focus-key="dedupe-fix"]').length, 0);

  fs.rmSync(path.join(dir, "grok", "hooks", "guard.json"));
  write(path.join(dir, "claude", "settings.json"), JSON.stringify({ enabledPlugins: { "pd-foreign@packdeck": true } }));
  fs.mkdirSync(path.join(dir, "grok", "plugins", "pd-foreign"), { recursive: true });
  const warningDetails = await openDetails(doc, refresh, /grok-foreign-plugin/);
  assert.equal(warningDetails.querySelectorAll('[data-focus-key="dedupe-fix"]').length, 0);

  const shadow = makeSandbox(t);
  writeSkill(shadow.homes.skillRoots.find((r) => r.id === "agents")!.path, "release-check");
  writeSkill(shadow.homes.skillRoots.find((r) => r.id === "pi")!.path, "release-check");
  const shadowReport = shadow.homeDedupe();
  assert.ok(shadowReport.shadowed.length > 0);
  assert.equal(shadowReport.activeDuplicates.length, 0);
  assert.equal(shadowReport.warnings.length, 0);
  assert.equal(offersDeduplicate(shadowReport), false);
});

test("Home marks owned switched-off Antigravity copies fixable, names the qualifying copy, and leaves foreign copies alone", (t) => {
  const { root, homes, engine, homeDedupe, allowAllHooks } = makeSandbox(t);
  const own = path.join(root, "guard.mjs");
  write(own, "process.exit(0);\n");
  const pack = engine.add(hookPack(root, "guard"));
  allowAllHooks();
  engine.createProfile("Alpha");
  engine.addToProfile("Alpha", pack.id);
  engine.on("Alpha");

  const copy = path.join(homes.gemini, "plugins", "pd-alpha");
  seedAntigravityGuard(engine, "Alpha", copy, own);
  const personal = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: `node ${JSON.stringify(own)}` }] }] } });
  write(path.join(homes.gemini, "hooks.json"), personal);

  // Switch the profile off before recording ownership so the first check sees an unowned copy.
  engine.off("Alpha");
  write(path.join(homes.gemini, "config.json"), JSON.stringify({ plugins: { "pd-alpha": { enabled: true } } }));
  const foreign = homeDedupe().activeDuplicates.filter((item) => item.harness === "antigravity");
  assert.equal(foreign.length, 1);
  assert.equal(foreign[0].fixable, undefined);
  assert.match(foreign[0].detail, /Packdeck leaves that copy in place/);
  engine.dedupe({ fix: true });
  assert.equal(JSON.parse(fs.readFileSync(path.join(homes.gemini, "config.json"), "utf8")).plugins["pd-alpha"].enabled, true);

  const { key, custody } = grokCustodyOf(homes.packdeck, copy);
  assert.ok(custody);
  const current = loadState(homes.packdeck);
  saveState(homes.packdeck, { ...current, antigravityCopies: { ...current.antigravityCopies, [key]: custody } });
  const owned = homeDedupe().activeDuplicates.filter((item) => item.harness === "antigravity");
  assert.equal(owned.length, 1);
  assert.equal(owned[0].fixable, true);
  assert.match(owned[0].detail, /click Deduplicate to switch off pd-alpha in Antigravity/);
  const cli = engine.dedupe().activeDuplicates.filter((item) => item.harness === "antigravity");
  assert.equal(cli[0].fixable, undefined);
  assert.match(cli[0].detail, /Packdeck leaves that copy in place/);

  // When an owned off-profile copy loads before a former copy, the explanation names the copy Deduplicate switches off.
  fs.rmSync(path.join(homes.gemini, "hooks.json"));
  const former = path.join(homes.gemini, "plugins", "pd-beta");
  fs.cpSync(copy, former, { recursive: true });
  // Antigravity loads one copy for each manifest name.
  write(path.join(former, "plugin.json"), JSON.stringify({ name: "pd-beta" }));
  const paired = homeDedupe().activeDuplicates.filter((item) => item.harness === "antigravity");
  assert.equal(paired.length, 1);
  assert.equal(paired[0].fixable, true);
  assert.match(paired[0].detail, /The copy of pd-beta installed in Antigravity carries .*click Deduplicate to switch off pd-alpha in Antigravity/);
  engine.dedupe({ fix: true });
  assert.equal(JSON.parse(fs.readFileSync(path.join(homes.gemini, "config.json"), "utf8")).plugins["pd-alpha"].enabled, false);
  assert.equal(homeDedupe().activeDuplicates.filter((item) => item.harness === "antigravity").length, 0);
});

test("Home hides Deduplicate for Codex when commands are off, marketplace differs, or a foreign copy blocks; retries invoke Codex add", (t) => {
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

  const on = makeSandbox(t, true);
  const adds = () => on.sent.filter((line) => line === "codex add pd-work@packdeck").length;
  const onPack = on.engine.add(hookPack(on.root, "guard", "echo hi"));
  on.allowAllHooks();
  on.engine.createProfile("Work");
  on.engine.addToProfile("Work", onPack.id);
  on.engine.on("Work");
  assert.equal(adds(), 1);
  write(path.join(on.homes.codex, "hooks.json"), declared);
  on.refused.agent = "codex";
  assert.equal(on.homeDedupe().activeDuplicates.find((item) => item.harness === "codex")?.fixable, true);
  on.engine.dedupe({ fix: true });
  assert.equal(adds(), 2);
  assert.ok(on.homeDedupe().activeDuplicates.some((item) => item.harness === "codex"));

  // An extra key under [marketplaces.packdeck] survives upsertTable and makes registerCodex skip plugin add.
  const codexConfig = path.join(on.homes.codex, "config.toml");
  write(codexConfig, fs.readFileSync(codexConfig, "utf8").replace("[marketplaces.packdeck]\n", "[marketplaces.packdeck]\nextra = true\n"));
  const skipped = on.homeDedupe().activeDuplicates.find((item) => item.harness === "codex")!;
  assert.equal(skipped.fixable, undefined);
  assert.match(skipped.detail, /Packdeck leaves that copy in place/);
  on.engine.dedupe({ fix: true });
  assert.equal(adds(), 2);

  // Restore valid marketplace table and verify one unverified copy of another profile blocks both Codex and Claude.
  write(codexConfig, fs.readFileSync(codexConfig, "utf8").replace("extra = true\n", ""));
  write(path.join(on.homes.claude, "settings.json"), declared);
  on.engine.createProfile("Other");
  fs.mkdirSync(path.join(on.homes.codex, "plugins", "cache", "packdeck", "pd-other", "9.9.9"), { recursive: true });
  const blocked = on.homeDedupe().activeDuplicates;
  assert.ok(blocked.some((item) => item.harness === "codex"));
  assert.ok(blocked.some((item) => item.harness === "claude"));
  assert.ok(blocked.every((item) => !item.fixable));
  assert.ok(blocked.every((item) => !item.detail.includes("run packdeck dedupe --fix")));
});

test("Home honors hard-link ownership refusals, edited Grok copies, unreadable switches, and duplicate-only compat drift", (t) => {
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
  write(path.join(homes.grok, "plugins", "pd-work", "hand-edited.txt"), "mine\n");
  const editedGrok = homeDedupe().activeDuplicates.find((item) => item.harness === "grok")!;
  assert.equal(editedGrok.fixable, undefined);
  assert.match(editedGrok.detail, /Packdeck leaves that copy in place/);
  assert.equal(homeDedupe().activeDuplicates.find((item) => item.harness === "claude")?.fixable, true);
  assert.equal(homeDedupe().grokFallbacks.find((item) => item.slug === "pd-leaked")?.fixable, true);

  // Hard-linked Codex and Grok configs cause checkProfileOwnership to refuse before any change.
  const linked = makeSandbox(t);
  const linkedPack = linked.engine.add(hookPack(linked.root, "guard", "echo hi"));
  linked.allowAllHooks();
  linked.engine.createProfile("Work");
  linked.engine.addToProfile("Work", linkedPack.id);
  linked.engine.on("Work");
  write(path.join(linked.homes.claude, "settings.json"), JSON.stringify({
    hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "echo hi" }] }] },
    enabledPlugins: { "pd-leaked@packdeck": true },
  }));
  write(path.join(linked.homes.packdeck, "settings.json"), JSON.stringify({ grokDedupeMode: "disable-compat" }));
  fs.rmSync(path.join(linked.homes.grok, "config.toml"), { force: true });
  fs.linkSync(path.join(linked.homes.codex, "config.toml"), path.join(linked.homes.grok, "config.toml"));
  const refused = linked.homeDedupe();
  assert.ok(refused.activeDuplicates.some((item) => item.harness === "claude"));
  assert.ok(refused.grokFallbacks.some((item) => item.slug === "pd-leaked" && item.leaked));
  assert.equal(offersDeduplicate(refused), false);
  assert.throws(() => linked.engine.dedupe({ fix: true }), /Grok.*settings.*protected/i);

  // Missing disable-compat settings alone are not offered when no listed duplicate depends on them.
  const driftOnly = makeSandbox(t);
  write(path.join(driftOnly.homes.grok, "config.toml"), '[cli]\ninstaller = "internal"\n');
  write(path.join(driftOnly.homes.packdeck, "settings.json"), JSON.stringify({ grokDedupeMode: "disable-compat" }));
  const idleDrift = driftOnly.homeDedupe();
  assert.equal(idleDrift.warnings.find((item) => item.code === "grok-compat-drift")?.fixable, undefined);
  assert.match(idleDrift.warnings.find((item) => item.code === "grok-compat-drift")!.message, /no listed duplicate depends on it/);
  assert.equal(offersDeduplicate(idleDrift), false);

  // Once a Claude hook duplicates a Grok hook under disable-compat, the drift warning is fixable and clears the duplicate.
  const driftHook = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "echo compat" }] }] } });
  write(path.join(driftOnly.homes.claude, "settings.json"), driftHook);
  write(path.join(driftOnly.homes.grok, "hooks", "compat.json"), driftHook);
  const activeDrift = driftOnly.homeDedupe();
  assert.equal(activeDrift.warnings.find((item) => item.code === "grok-compat-drift")?.fixable, true);
  assert.ok(activeDrift.activeDuplicates.some((item) => item.harness === "grok"));
  driftOnly.engine.dedupe({ fix: true });
  assert.equal(driftOnly.homeDedupe().warnings.some((item) => item.code === "grok-compat-drift"), false);
  assert.equal(driftOnly.homeDedupe().activeDuplicates.length, 0);

  if (canLinkFiles(t, root)) {
    const outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-outside-")));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    const outsideConfig = path.join(outside, "config.toml");
    write(outsideConfig, '[cli]\ninstaller = "internal"\n');
    const settingsFile = path.join(homes.packdeck, "settings.json");
    const savedSettings = fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, "utf8")) : {};
    write(settingsFile, JSON.stringify({ ...savedSettings, grokDedupeMode: "disable-compat" }));
    fs.rmSync(path.join(homes.grok, "config.toml"));
    fs.symlinkSync(outsideConfig, path.join(homes.grok, "config.toml"), "file");
    const blockedReport = homeDedupe();
    assert.ok(blockedReport.activeDuplicates.some((item) => item.harness === "claude"));
    assert.equal(offersDeduplicate(blockedReport), false, "the refused Grok write also blocks the Claude repair");
    assert.throws(() => engine.dedupe({ fix: true }), /writes no agent settings through a link/);
    const blockedDrift = blockedReport.warnings.find((item) => item.code === "grok-compat-drift")!;
    assert.equal(blockedDrift.fixable, undefined);
    assert.match(blockedDrift.message, /Packdeck leaves ~\/\.grok\/config\.toml as it is/);
    assert.equal(blockedReport.grokFallbacks.find((item) => item.slug === "pd-leaked")?.fixable, undefined);
    assert.match(blockedReport.warnings.find((item) => item.code === "claude-fallback-plugin")!.message, /Packdeck leaves its setting/);
  }

  if (!readsEverything) {
    fs.rmSync(path.join(homes.grok, "config.toml"), { force: true });
    write(path.join(homes.grok, "config.toml"), '[cli]\ninstaller = "internal"\n');
    const switches = path.join(homes.packdeck, "switches.json");
    write(switches, "[]\n");
    const reopen = denyRead(switches);
    try {
      assert.equal(offersDeduplicate(homeDedupe()), false);
    } finally {
      reopen();
    }
  }
});

test("Home offers Deduplicate for a leaked Grok fallback when allowed and hides it on a blocked Grok config in the UI", async (t) => {
  const { doc, dir, requests, refresh } = await setup(t);
  write(path.join(dir, "claude", "settings.json"), JSON.stringify({ enabledPlugins: { "pd-work@packdeck": true } }));
  requests["packdeck.profile.create"]({ name: "Work" });

  let details = await openDetails(doc, refresh, /Click Deduplicate to sync its plugin list\./);
  assert.ok(details.querySelector('[data-focus-key="dedupe-fix"]'));

  if (canLinkFiles(t, dir)) {
    const outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-outside-ui-")));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    const outsideConfig = path.join(outside, "config.toml");
    write(outsideConfig, '[cli]\ninstaller = "internal"\n');
    fs.rmSync(path.join(dir, "grok", "config.toml"));
    fs.symlinkSync(outsideConfig, path.join(dir, "grok", "config.toml"), "file");
    details = await openDetails(doc, refresh, /Packdeck leaves this plugin setting in place\./);
    assert.equal(details.querySelectorAll('[data-focus-key="dedupe-fix"]').length, 0);
  }
});

test("Home keeps Deduplicate hidden for a retained plugin-plus-skill hook and offers it once stale", (t) => {
  const { root, homes, engine, homeDedupe, allowAllHooks } = makeSandbox(t);
  const { pack, skillText } = pluginAndSkillPack(root, true);
  const added = engine.add(pack);
  allowAllHooks();
  engine.createProfile("Work");
  engine.addToProfile("Work", added.id);
  engine.on("Work");

  const kept = homeDedupe().activeDuplicates.filter((item) => item.harness === "claude" && item.kind === "hook");
  assert.equal(kept.length, 1);
  assert.equal(kept[0].fixable, undefined);
  assert.match(kept[0].detail, /Packdeck leaves both in place/);
  assert.equal(offersDeduplicate(homeDedupe()), false);

  const skillFile = path.join(homes.packdeck, "library", added.id, "files", "skills", "ship", "SKILL.md");
  write(skillFile, skillText(false));
  const removable = homeDedupe().activeDuplicates.filter((item) => item.harness === "claude" && item.kind === "hook");
  assert.equal(removable.length, 1);
  assert.equal(removable[0].fixable, true);
  assert.match(removable[0].detail, /run packdeck dedupe --fix to regenerate/);
  engine.dedupe({ fix: true });
  assert.equal(homeDedupe().activeDuplicates.filter((item) => item.harness === "claude" && item.kind === "hook").length, 0);
});

test("Home keeps a removable Claude hook visible but offers no repair while another loaded plugin is closed", { skip: readsEverything || passesThrough }, (t) => {
  const { root, homes, engine, requests, homeDedupe, allowAllHooks } = makeSandbox(t);
  const pack = engine.add(hookPack(root, "guard", "echo hi"));
  allowAllHooks();
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work"), copy, { recursive: true });
  write(path.join(homes.claude, "settings.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "echo hi" }] }] } }));
  const removable = homeDedupe();
  assert.ok(removable.activeDuplicates.some((row) => row.harness === "claude" && row.fixable));
  for (const folder of [copy, path.join(homes.grok, "plugins", "pd-work")]) {
    closed([folder], () => {
      const snapshot = requests["packdeck.snapshot"]();
      assert.ok(snapshot.unopenedFolders.some((item) => item.path === folder && item.profilePlugin));
      assert.ok(snapshot.dedupe.activeDuplicates.some((row) => row.harness === "claude"));
      assert.equal(offersDeduplicate(snapshot.dedupe), false, `closed plugin blocks repair: ${folder}`);
      assert.throws(() => engine.dedupe({ fix: true }), /cannot check what .* loads from there and changed nothing/);
      assert.equal(changedListedLoad(snapshot.dedupe, homeDedupe()), false);
    });
  }
  assert.equal(offersDeduplicate(homeDedupe()), true);
  engine.dedupe({ fix: true });
  assert.equal(changedListedLoad(removable, homeDedupe()), true);
});

test("a new unrelated duplicate in a mixed list is not a repair, but losing one repeated load is", (t) => {
  const { homes, homeDedupe } = makeSandbox(t);
  const personal = (commands: string[]) => JSON.stringify({ hooks: { PreToolUse: [{ hooks: commands.map((command) => ({ type: "command", command })) }] } });
  const claude = path.join(homes.claude, "settings.json");
  const grok = path.join(homes.grok, "hooks", "guard.json");
  const commands = ["echo one", "echo two"];
  write(claude, personal(commands));
  write(grok, personal(commands));
  const before = homeDedupe();
  assert.equal(before.activeDuplicates.length, 2);
  const more = personal([...commands, "echo three"]);
  write(claude, more);
  write(grok, more);
  const after = homeDedupe();
  assert.equal(after.activeDuplicates.length, 3);
  assert.equal(changedListedLoad(before, after), false);
  assert.equal(changedListedLoad({ ...before, activeDuplicates: [...before.activeDuplicates, before.activeDuplicates[0]] }, after), true);
});

test("bounded check: Home offers Deduplicate exactly when running it changes a listed duplicate or leak", (t) => {
  const hooks = { PreToolUse: [{ hooks: [{ type: "command", command: "echo hi" }] }] };
  const declared = JSON.stringify({ hooks });
  const cases: Array<{ name: string; expected: boolean; refusal?: RegExp; setupCase: (box: ReturnType<typeof makeSandbox>, t: TestContext) => boolean | void }> = [
    {
      name: "former-antigravity-only",
      expected: false,
      setupCase(box) {
        const pack = box.engine.add(hookPack(box.root, "guard"));
        box.allowAllHooks();
        box.engine.createProfile("Work");
        box.engine.addToProfile("Work", pack.id);
        box.engine.on("Work");
        const own = path.join(box.root, "guard.mjs");
        write(own, "process.exit(0);\n");
        seedAntigravityGuard(box.engine, "Work", path.join(box.homes.gemini, "plugins", "pd-work"), own);
        box.engine.off("Work");
        box.engine.renameProfile("Work", "Daily");
        box.engine.on("Daily");
        write(path.join(box.homes.gemini, "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: 'node "' + own + '"' }] }] } }));
      },
    },
    {
      name: "personal-only-claude-grok",
      expected: false,
      setupCase(box) {
        write(path.join(box.homes.claude, "settings.json"), declared);
        write(path.join(box.homes.grok, "hooks", "guard.json"), declared);
      },
    },
    {
      name: "two-profile-skill-clash",
      expected: false,
      setupCase(box) {
        const pack = path.join(box.root, "skills-pack");
        writeSkill(pack, "shared");
        const added = box.engine.add(pack);
        for (const name of ["One", "Two"]) {
          box.engine.createProfile(name);
          box.engine.addToProfile(name, added.id, "shared");
          box.engine.on(name);
        }
      },
    },
    {
      name: "retained-plugin-plus-skill",
      expected: false,
      setupCase(box) {
        const { pack } = pluginAndSkillPack(box.root, true);
        const added = box.engine.add(pack);
        box.allowAllHooks();
        box.engine.createProfile("Work");
        box.engine.addToProfile("Work", added.id);
        box.engine.on("Work");
      },
    },
    {
      name: "stale-plugin-plus-skill",
      expected: true,
      setupCase(box) {
        const { pack, skillText } = pluginAndSkillPack(box.root, true);
        const added = box.engine.add(pack);
        box.allowAllHooks();
        box.engine.createProfile("Work");
        box.engine.addToProfile("Work", added.id);
        box.engine.on("Work");
        write(path.join(box.homes.packdeck, "library", added.id, "files", "skills", "ship", "SKILL.md"), skillText(false));
      },
    },
    {
      name: "removable-claude-hook",
      expected: true,
      setupCase(box) {
        const pack = box.engine.add(hookPack(box.root, "guard", "echo hi"));
        box.allowAllHooks();
        box.engine.createProfile("Work");
        box.engine.addToProfile("Work", pack.id);
        box.engine.on("Work");
        write(path.join(box.homes.claude, "settings.json"), declared);
      },
    },
    ...[
      { name: "owned-off-antigravity", on: false, owned: true, expected: true },
      { name: "ignored-antigravity-switch", on: false, owned: true, ignored: true, expected: false },
      { name: "repeated-antigravity-key", on: false, owned: true, expected: false,
        config: '{"plugins":{"pd-work":{"enabled":true},"team-lint":{"enabled":true},"team-lint":{"enabled":true}}}' },
      { name: "repeated-antigravity-setting-replaced", on: false, owned: true, expected: true,
        config: '{"plugins":{"pd-work":{"enabled":true,"enabled":true}}}' },
      { name: "foreign-off-antigravity", on: false, owned: false, expected: false },
      { name: "active-antigravity", on: true, owned: true, expected: false },
      { name: "active-antigravity-takeover", on: true, owned: true, native: true, expected: true },
      { name: "foreign-antigravity-takeover", on: true, owned: false, native: true, expected: false },
    ].map(({ name, on, owned, ignored, native, config, expected }) => ({
      name, expected,
      setupCase(box: ReturnType<typeof makeSandbox>) {
        const pack = box.engine.add(hookPack(box.root, "guard", "echo hi"));
        box.allowAllHooks();
        box.engine.createProfile("Work");
        box.engine.addToProfile("Work", pack.id);
        box.engine.on("Work");
        const copy = path.join(box.homes.gemini, "plugins", "pd-work");
        fs.cpSync(path.join(box.homes.packdeck, "generated", "marketplace", "plugins", "pd-work"), copy, { recursive: true });
        if (!on) box.engine.off("Work");
        if (owned) {
          const { key, custody } = grokCustodyOf(box.homes.packdeck, copy);
          assert.ok(custody);
          const current = loadState(box.homes.packdeck);
          saveState(box.homes.packdeck, { ...current, antigravityCopies: { ...current.antigravityCopies, [key]: custody } });
        }
        const plugins = {
          "pd-work": { enabled: !ignored },
          ...(ignored && { "team-lint": false }),
          ...(native && { guard: { enabled: true } }),
        };
        write(path.join(box.homes.gemini, "config.json"), config ?? JSON.stringify({ plugins }));
        write(path.join(box.homes.gemini, "hooks.json"), declared);
      },
    })),
    {
      name: "edited-grok-copy-only",
      expected: false,
      setupCase(box) {
        const pack = box.engine.add(hookPack(box.root, "guard", "echo hi"));
        box.allowAllHooks();
        box.engine.createProfile("Work");
        box.engine.addToProfile("Work", pack.id);
        box.engine.on("Work");
        write(path.join(box.homes.grok, "plugins", "pd-work", "mine.txt"), "edited\n");
        write(path.join(box.homes.grok, "hooks", "guard.json"), declared);
      },
    },
    {
      name: "shadowed-only",
      expected: false,
      setupCase(box) {
        writeSkill(box.homes.skillRoots.find((r) => r.id === "agents")!.path, "check");
        writeSkill(box.homes.skillRoots.find((r) => r.id === "pi")!.path, "check");
      },
    },
    {
      name: "grok-foreign-warning-only",
      expected: false,
      setupCase(box) {
        write(path.join(box.homes.claude, "settings.json"), JSON.stringify({ enabledPlugins: { "pd-foreign@packdeck": true } }));
        fs.mkdirSync(path.join(box.homes.grok, "plugins", "pd-foreign"), { recursive: true });
      },
    },
    {
      name: "leaked-grok-fallback",
      expected: true,
      setupCase(box) {
        write(path.join(box.homes.claude, "settings.json"), JSON.stringify({ enabledPlugins: { "pd-leaked@packdeck": true } }));
      },
    },
    {
      name: "drift-without-grok-duplicate",
      expected: false,
      setupCase(box) {
        write(path.join(box.homes.grok, "config.toml"), '[cli]\ninstaller = "internal"\n');
        write(path.join(box.homes.packdeck, "settings.json"), JSON.stringify({ grokDedupeMode: "disable-compat" }));
      },
    },
    {
      name: "drift-with-claude-hook-in-grok",
      expected: true,
      setupCase(box) {
        write(path.join(box.homes.grok, "config.toml"), '[cli]\ninstaller = "internal"\n');
        write(path.join(box.homes.packdeck, "settings.json"), JSON.stringify({ grokDedupeMode: "disable-compat" }));
        write(path.join(box.homes.claude, "settings.json"), declared);
        write(path.join(box.homes.grok, "hooks", "guard.json"), declared);
      },
    },
    {
      name: "codex-stale-agent-commands-off",
      expected: false,
      setupCase(box) {
        const pack = box.engine.add(hookPack(box.root, "guard", "echo hi"));
        box.allowAllHooks();
        box.engine.createProfile("Work");
        box.engine.addToProfile("Work", pack.id);
        box.engine.on("Work");
        fs.cpSync(path.join(box.homes.packdeck, "generated", "marketplace", "plugins", "pd-work"), path.join(box.homes.codex, "plugins", "cache", "packdeck", "pd-work", "1.0.0"), { recursive: true });
        write(path.join(box.homes.codex, "hooks.json"), declared);
      },
    },
    {
      name: "hardlinked-codex-grok-global-refusal",
      refusal: /Grok.*settings.*protected/i,
      expected: false,
      setupCase(box) {
        const pack = box.engine.add(hookPack(box.root, "guard", "echo hi"));
        box.allowAllHooks();
        box.engine.createProfile("Work");
        box.engine.addToProfile("Work", pack.id);
        box.engine.on("Work");
        write(path.join(box.homes.claude, "settings.json"), JSON.stringify({
          hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "echo hi" }] }] },
          enabledPlugins: { "pd-leaked@packdeck": true },
        }));
        fs.rmSync(path.join(box.homes.grok, "config.toml"), { force: true });
        fs.linkSync(path.join(box.homes.codex, "config.toml"), path.join(box.homes.grok, "config.toml"));
      },
    },
    {
      name: "grok-setting-linked-to-backup",
      expected: false,
      refusal: /another hard link/,
      setupCase({ homes, root }) {
        write(path.join(homes.claude, "settings.json"), JSON.stringify({ enabledPlugins: { "pd-leaked@packdeck": true } }));
        const config = path.join(homes.grok, "config.toml");
        write(config, '[cli]\ninstaller = "internal"\n');
        fs.linkSync(config, path.join(root, "backup.toml"));
      },
    },
    {
      name: "unchanged-linked-settings-allow-repair",
      expected: true,
      setupCase({ homes, root, engine, allowAllHooks }) {
        const pack = engine.add(hookPack(root, "guard", "echo hi"));
        allowAllHooks();
        engine.createProfile("Work");
        engine.addToProfile("Work", pack.id);
        engine.on("Work");
        fs.linkSync(path.join(homes.codex, "config.toml"), path.join(root, "backup.toml"));
        write(path.join(homes.claude, "settings.json"), declared);
      },
    },
    {
      name: "unresolved-command",
      expected: false,
      refusal: /may still be running/,
      setupCase({ homes }) {
        write(path.join(homes.claude, "settings.json"), JSON.stringify({ enabledPlugins: { "pd-leaked@packdeck": true } }));
        write(path.join(newCommandRecord(homes.packdeck), process.platform === "win32" ? "job" : "group"), "");
      },
    },
    ...[
      { name: "marketplace-link", place: "." },
      { name: "plugins-link", place: "plugins" },
      { name: "other-profile-plugin-link", place: "plugins/pd-other" },
      { name: "staging-link", place: "plugins/pd-work.next" },
    ].map(({ name, place }) => ({
      name,
      expected: false,
      refusal: /reached through a link/,
      setupCase(box: ReturnType<typeof makeSandbox>) {
        const pack = box.engine.add(hookPack(box.root, "guard", "echo hi"));
        box.allowAllHooks();
        box.engine.createProfile("Other");
        box.engine.createProfile("Work");
        box.engine.addToProfile("Work", pack.id);
        box.engine.on("Work");
        write(path.join(box.homes.claude, "settings.json"), JSON.stringify({ hooks, enabledPlugins: { "pd-leaked@packdeck": true } }));
        assert.equal(offersDeduplicate(box.homeDedupe()), true, "the same setup offers a repair before the link");
        const link = path.join(box.homes.packdeck, "generated", "marketplace", place);
        const moved = path.join(box.root, "moved");
        if (fs.existsSync(link)) fs.renameSync(link, moved);
        else fs.mkdirSync(moved);
        fs.symlinkSync(moved, link, "junction");
      },
    })),
    {
      name: "blocked-grok-config-symlink",
      refusal: /writes no agent settings through a link/,
      expected: false,
      setupCase(box, ctx) {
        if (!canLinkFiles(ctx, box.root)) return false;
        const outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-bound-out-")));
        ctx.after(() => fs.rmSync(outside, { recursive: true, force: true }));
        const outsideConfig = path.join(outside, "config.toml");
        write(outsideConfig, '[cli]\ninstaller = "internal"\n');
        write(path.join(box.homes.claude, "settings.json"), JSON.stringify({ enabledPlugins: { "pd-leaked@packdeck": true } }));
        fs.symlinkSync(outsideConfig, path.join(box.homes.grok, "config.toml"), "file");
      },
    },
  ];

  const check = (box: ReturnType<typeof makeSandbox>, name: string, expected: boolean | "observe", refusal?: RegExp) => {
    // The panel normally indexes installed skills before the report. Only the forecast must leave that inventory alone.
    box.engine.installed();
    const original = contents(box.root);
    const { dedupe: before, hooks, subagents } = box.requests["packdeck.snapshot"]();
    assert.deepEqual(contents(box.root), original, `${name}: Home must not write or claim a command`);
    assert.ok(before.activeDuplicates.length > 0 || before.grokFallbacks.some((f) => f.leaked) || before.shadowed.length > 0 || before.warnings.length > 0, `${name}: setup must produce a finding`);
    const fix = () => box.engine.dedupe({ fix: true });
    if (refusal) assert.throws(fix, refusal, name);
    else fix();
    const changed = changedListedLoad(before, box.homeDedupe());
    if (expected !== "observe") assert.equal(changed, expected, `${name}: expected change ${expected}`);
    assert.equal(offersDeduplicate(before), changed, `${name}: actual change must match offer`);
    if (refusal) assert.ok(![...hooks, ...subagents].some(({ canDeduplicate }) => canDeduplicate), `${name}: an Inspector offers a refused fix`);
    return before;
  };
  for (const item of cases) for (const linkedHome of item.name.endsWith("plugin-plus-skill") ? [false, true] : [false]) {
    const box = makeSandbox(t, false, linkedHome);
    if (item.setupCase(box, t) === false) continue;
    const before = check(box, `${item.name}${linkedHome ? "-linked-home" : ""}`, item.expected, item.refusal);
    if (item.name === "retained-plugin-plus-skill") {
      const approved = (report: HomeReport) => report.activeDuplicates.some((row) => row.harness === "claude" &&
        row.items.some((load) => load.declaredBySkill === "ship"));
      assert.ok(approved(before));
      assert.ok(approved(box.homeDedupe()), "the approved whole pack keeps its skill hook");
    }
    if (item.name === "ignored-antigravity-switch") {
      assert.ok(before.activeDuplicates.some((row) => row.harness === "antigravity"));
      assert.equal(readJson(path.join(box.homes.gemini, "config.json")).plugins["team-lint"], false);
    }
    if (item.name.endsWith("antigravity-takeover")) {
      const row = before.activeDuplicates.find((row) => row.harness === "antigravity");
      assert.ok(row);
      if (item.expected) assert.match(row.detail, /click Deduplicate to switch off pd-work in Antigravity/);
      const { plugins } = readJson(path.join(box.homes.gemini, "config.json"));
      assert.equal(plugins["pd-work"].enabled, !item.expected);
      assert.equal(plugins.guard.enabled, true);
    }
  }

  for (const { kind, input, published, personalFile, text } of [
    { kind: "agent", input: "agents/reviewer.md", published: "agents/reviewer.md", personalFile: "agents/reviewer.md",
      text: "---\nname: reviewer\ndescription: Reviews changes.\ntools: Read, Grep\n---\nReview the changes.\n" },
    { kind: "command", input: "commands/draft-notes.md", published: "command-skills/draft-notes/SKILL.md", personalFile: "skills/draft-notes/SKILL.md",
      text: "---\ndescription: Draft release notes.\n---\nSummarize the changes.\n" },
    { kind: "skill", input: "skills/ship/SKILL.md", published: "skills/ship/SKILL.md", personalFile: "skills/ship/SKILL.md",
      text: `---\nname: ship\ndescription: Ship a release.\nhooks: ${JSON.stringify(hooks)}\n---\nShip it.\n` },
  ]) {
    const box = makeSandbox(t);
    const { root, homes, engine } = box;
    const source = path.join(root, "notes");
    const agent = kind === "agent";
    write(path.join(source, ".claude-plugin/plugin.json"), JSON.stringify({ name: "notes" }));
    write(path.join(source, input), text);
    const helper = "skills/ship/examples.txt";
    if (kind === "skill") write(path.join(source, helper), "First release.\n");
    const pack = engine.add(source);
    engine.createProfile("Work");
    engine.addToProfile("Work", pack.id);
    engine.on("Work");
    const plugin = path.join(homes.packdeck, "generated/marketplace/plugins/pd-work");
    const output = path.join(plugin, published);
    const personal = path.join(agent ? homes.claude : homes.codex, personalFile);
    const rendered = fs.readFileSync(output, "utf8");
    assert.notEqual(rendered, text);
    write(personal, rendered);
    if (kind === "skill") fs.copyFileSync(path.join(plugin, helper), path.join(homes.codex, helper));
    const listed = (report: HomeReport) => report.activeDuplicates.some((row) => row.kind === (agent ? "agent" : "skill") && row.harness === (agent ? "claude" : "codex"));
    assert.ok(listed(check(box, `rendered-${kind}-retained`, false)));
    assert.equal(fs.readFileSync(output, "utf8"), rendered);
    fs.appendFileSync(path.join(homes.packdeck, "library", pack.id, "files", kind === "skill" ? helper : input), "Include examples.\n");
    assert.ok(listed(check(box, `rendered-${kind}-stale`, true)));
    assert.equal(listed(box.homeDedupe()), false);
    assert.equal(fs.readFileSync(personal, "utf8"), rendered);
  }

  const pair = makeSandbox(t);
  const guard = pair.engine.add(hookPack(pair.root, "guard", 'echo "${CLAUDE_PLUGIN_ROOT}/guard.mjs"'));
  pair.allowAllHooks();
  for (const name of ["One", "Two"]) {
    pair.engine.createProfile(name);
    pair.engine.addToProfile(name, guard.id);
    pair.engine.on(name);
  }
  const codexPair = (report: HomeReport) => report.activeDuplicates.find((row) => row.harness === "codex" && row.kind === "hook" &&
    row.items.every((item) => item.sourceKind === "profile" && path.basename(item.path) === "codex-hooks.json"));
  const retained = codexPair(check(pair, "codex-hook-pair-retained", false));
  assert.ok(retained);
  assert.match(retained.name, /\$PLUGIN_ROOT/);
  assert.deepEqual(retained.items.map(({ slug }) => slug).sort(), ["pd-one", "pd-two"]);
  // Stale only in Codex: both copies still match each other, and the repair changes the listed command, not the count.
  for (const item of retained.items) write(item.path, declared);
  const stale = codexPair(check(pair, "codex-hook-pair-stale", true));
  assert.ok(stale?.fixable);
  assert.notEqual(stale.name, retained.name);
  assert.equal(codexPair(pair.homeDedupe())?.name, retained.name);

  for (const kind of ["skill", "hook", "script"]) {
    const box = makeSandbox(t);
    const { root, homes, engine } = box;
    const source = path.join(root, "manual");
    const nested = "skills/guide/chapter";
    write(path.join(source, ".claude-plugin/plugin.json"), JSON.stringify({ name: "manual" }));
    writeSkill(path.join(source, "skills"), "guide");
    const script = "process.exit(0);\n";
    const command = 'node "${CLAUDE_PLUGIN_ROOT}/skills/guide/chapter/check.mjs"';
    const chapterHooks = kind === "script" ? { PreToolUse: [{ hooks: [{ type: "command", command }] }] } : hooks;
    const chapter = `---\nname: chapter\ndescription: Read a chapter.\n${kind === "skill" ? "" : `hooks: ${JSON.stringify(chapterHooks)}\n`}---\nRead it.\n`;
    if (kind === "script") write(path.join(source, nested, "check.mjs"), script);
    write(path.join(source, nested, "SKILL.md"), chapter);
    write(path.join(source, nested, "notes.txt"), "Notes.\n");
    const pack = engine.add(source);
    engine.createProfile("Work");
    engine.addToProfile("Work", pack.id, "guide");
    engine.on("Work");
    const child = path.join(homes.packdeck, "generated/marketplace/plugins/pd-work", nested);
    const library = path.join(homes.packdeck, "library", pack.id, "files", nested);
    const legacy = path.join(child, "SKILL.md");
    if (kind === "skill") fs.cpSync(child, path.join(homes.codex, "skills/chapter"), { recursive: true });
    else {
      const own = path.join(root, "check.mjs");
      if (kind === "script") write(own, script);
      const personal = kind === "script" ? { PreToolUse: [{ hooks: [{ type: "command", command: `node ${JSON.stringify(own)}` }] }] } : hooks;
      write(path.join(homes.claude, "settings.json"), JSON.stringify({ hooks: personal }));
      // A legacy copy may carry a declaration that a single-skill profile does not publish. Seed it before
      // each attempt: the writer may strip it even when only the body changed in the library.
      write(legacy, chapter);
      fs.appendFileSync(path.join(library, "SKILL.md"), "Extra notes.\n");
    }
    const listed = (report: HomeReport) => report.activeDuplicates.some((row) => row.kind === (kind === "skill" ? "skill" : "hook") &&
      row.harness === (kind === "skill" ? "codex" : "claude") && row.items.some(({ path: file }) => file === (kind === "skill" ? child : legacy)));
    if (kind === "skill") {
      assert.ok(listed(check(box, "nested-skill-retained", false)));
      write(path.join(library, "notes.txt"), "Revised.\n");
    } else {
      assert.ok(listed(check(box, `nested-${kind}-body`, "observe")));
      fs.copyFileSync(path.join(library, "SKILL.md"), legacy);
      if (kind === "script") {
        assert.equal(fs.readFileSync(path.join(child, "check.mjs"), "utf8"), script);
        write(path.join(library, "check.mjs"), "process.exit(1);\n");
      } else writeSkill(path.dirname(library), "chapter");
    }
    assert.ok(listed(check(box, `nested-${kind}-stale`, true)));
    assert.equal(listed(box.homeDedupe()), false);
    if (kind === "script") {
      assert.equal(fs.readFileSync(path.join(child, "check.mjs"), "utf8"), "process.exit(1);\n");
      assert.equal(fs.readFileSync(path.join(root, "check.mjs"), "utf8"), script);
    }
  }

  const malformed = makeSandbox(t);
  const leak = JSON.stringify({ enabledPlugins: { "pd-leaked@packdeck": true } });
  write(path.join(malformed.homes.claude, "settings.json"), leak);
  write(path.join(malformed.homes.claude, "plugins", "installed_plugins.json"), "{broken");
  const invalid = /installed_plugins\.json could not be read: invalid JSON/;
  const partial = check(malformed, "invalid-claude-catalog", false, invalid);
  assert.ok(partial.grokFallbacks.some((item) => item.leaked));
  assert.match(malformed.requests["packdeck.snapshot"]().settingsError ?? "", invalid);

  if (!readsEverything && process.platform !== "win32") {
    for (const scenario of ["replacement", "creation", "unchanged"]) {
      const box = makeSandbox(t);
      const unchanged = scenario === "unchanged";
      // Codex already has the required settings; this leak needs a write only in the other homes.
      if (unchanged) box.engine.dedupe({ fix: true });
      write(path.join(box.homes.claude, "settings.json"), leak);
      const folder = unchanged ? box.homes.codex : box.homes.grok;
      const config = path.join(folder, "config.toml");
      if (scenario === "replacement") write(config, '[cli]\ninstaller = "internal"\n');
      const { mode } = fs.statSync(folder);
      fs.chmodSync(folder, 0o555);
      try {
        if (scenario !== "creation") fs.accessSync(config, fs.constants.W_OK);
        const report = check(box, `read-only-folder-${scenario}`, unchanged, unchanged ? undefined : /EACCES.*mkdtemp/);
        assert.ok(report.grokFallbacks.some((item) => item.leaked));
      } finally {
        fs.chmodSync(folder, mode);
      }
    }
  }

  for (const linkedHome of [false, true]) for (const scenario of ["rebuild", "marketplace-extra-key", "current", "switch"] as const) {
    const box = makeSandbox(t, true, linkedHome);
    const pack = box.engine.add(hookPack(box.root, "guard", "echo hi"));
    box.allowAllHooks();
    box.engine.createProfile("Work");
    box.engine.addToProfile("Work", pack.id);
    box.engine.on("Work");
    const config = path.join(box.homes.codex, "config.toml");
    const generated = path.join(box.homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
    const { version } = readJson(path.join(generated, ".codex-plugin", "plugin.json"));
    const cached = path.join(box.homes.codex, "plugins", "cache", "packdeck", "pd-work", version, "hooks", "codex-hooks.json");
    let personal = declared;
    if (scenario === "current" || scenario === "switch") {
      // Only the installed copy matches. Its folder identity and the generated version both stay the same.
      personal = declared.replace("echo hi", "echo local");
      write(cached, personal);
      if (scenario === "switch") write(config, fs.readFileSync(config, "utf8").replace("enabled = true", "enabled = false"));
    }
    if (scenario === "marketplace-extra-key") write(config, fs.readFileSync(config, "utf8").replace("[marketplaces.packdeck]\n", "[marketplaces.packdeck]\nextra = true\n"));
    write(path.join(box.homes.codex, "hooks.json"), personal);
    const expected = scenario === "rebuild" || scenario === "switch";
    box.sent.length = 0;
    const name = `codex-${scenario}${linkedHome ? "-linked-home" : ""}`;
    const before = check(box, name, expected);
    assert.deepEqual(before.activeDuplicates.map((row) => row.harness), ["codex"], name);
    assert.deepEqual(box.sent.filter((line) => line.startsWith("codex add")), expected ? ["codex add pd-work@packdeck"] : [], name);
  }
});
