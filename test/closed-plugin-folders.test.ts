// Intent: a report that a closed folder of one profile's plugin, such as ~/.grok/plugins/pd-daily, left the app showing only
// a raw permission error and no skill, and that packdeck dedupe --fix and Deduplicate changed agents' files before they
// failed on it. The app must keep showing everything it can read and name the folder; the check and the fix must name it in
// plain words, and a fix that refuses must change nothing. VISION.md: "When a file cannot be read or matched to Packdeck's
// record, Packdeck leaves it alone and says so."
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { grokCustodyOf, stillActive } from "../src/apply.ts";
import { computeBlindSpots } from "../src/blind-spots.ts";
import { agentName } from "../src/harness-registry.ts";
import { computeLoadout } from "../src/loadout.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { insideRoot } from "../src/paths.ts";
import { SOURCE_LIMITS } from "../src/plugin-parts.ts";
import { loadState, saveState } from "../src/store.ts";
import { tomlStringArrayItems } from "../src/toml-edit.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import type { CommandRunner } from "../src/types.ts";
import { agentFolders, closed, passesThrough } from "./agent-folders.ts";
import { tree } from "./build-draft-fixture.ts";
import { codexStandIn } from "./codex-stand-in.ts";
import { denyEntry, denyList, denyRead, readsEverything } from "./deny-read.ts";

const skip = readsEverything || passesThrough;
const GROK = ".grok/plugins/pd-daily";
const ABOVE_ANTIGRAVITY = ".gemini/config/plugins";
const ANTIGRAVITY = `${ABOVE_ANTIGRAVITY}/pd-daily`;
// The copy Packdeck writes in its own folder, which Claude Code reads there and Codex installs from there.
const OWN = ".packdeck/generated/marketplace/plugins/pd-daily";
// Codex keeps each version it installed of a plugin in a folder of its own.
const CODEX = ".codex/plugins/cache/packdeck/pd-daily";
const CODEX_VERSION = `${CODEX}/0.0.0`;
const ABOVE_CODEX = [".codex/plugins", ".codex/plugins/cache", ".codex/plugins/cache/packdeck"];

// The folders whose closing keeps Packdeck from checking what an agent loads, and that agent. Antigravity loads the copy an
// earlier version installed for it whether or not the profile is on. The fix writes the plugin in Packdeck's own folder again,
// which opens it, so there only the check has to stop. Codex's copy stops neither, and nor does a folder above that copy or
// Antigravity's: the check warns and goes on. Only listing the plugin's folder in Codex tells which version Codex runs, so one
// that can only be entered counts as closed too. A skills or subagents folder stops neither check and must be listed,
// except inside agents, where the check looks up agent.md by name. Codex reads no subagents from a plugin.
type Stop = { agent: string; off?: true; mends?: true; warns?: string; lists?: true };
const readsIn = (copy: string, agent: string, subagents: boolean, off?: true) => Object.fromEntries(["skills", "skills/sprint-notes", "skills/meeting-notes", "skills/meeting-notes/templates", ...subagents ? ["agents", "agents/review"] : []]
  .map((folder): [string, Stop] => [`${copy}/${folder}`, { agent, warns: `${copy}/${folder}`, ...folder === "agents/review" ? {} : { lists: true }, off }]));
const STOPS: Record<string, Stop> = {
  ".grok/plugins": { agent: "Grok Build terminal", off: true },
  [GROK]: { agent: "Grok Build terminal" },
  [`${GROK}/hooks`]: { agent: "Grok Build terminal" },
  [ANTIGRAVITY]: { agent: "Antigravity", off: true },
  [OWN]: { agent: "Claude Code", mends: true },
  [`${OWN}/.claude-plugin`]: { agent: "Claude Code", mends: true },
  [`${OWN}/.codex-plugin`]: { agent: "Codex", mends: true },
  [`${OWN}/hooks`]: { agent: "Claude Code", mends: true },
  ...Object.fromEntries([CODEX_VERSION, `${CODEX_VERSION}/.codex-plugin`, `${CODEX_VERSION}/hooks`].map((folder): [string, Stop] => [folder, { agent: "Codex", warns: CODEX_VERSION }])),
  ...Object.fromEntries(ABOVE_CODEX.map((folder): [string, Stop] => [folder, { agent: "Codex", warns: folder }])),
  [ABOVE_ANTIGRAVITY]: { agent: "Antigravity", off: true, warns: ABOVE_ANTIGRAVITY },
  [CODEX]: { agent: "Codex", warns: CODEX, lists: true },
  ...readsIn(GROK, "Grok Build terminal", true),
  ...readsIn(ANTIGRAVITY, "Antigravity", true, true),
  ...readsIn(OWN, "Claude Code", true),
  ...readsIn(CODEX_VERSION, "Codex", false),
};

// A profile Daily with a pack that has two skills, a hook a person said yes to and two subagents, its plugin in every place an
// agent loads it from, and a second copy of one of the skills, which the fix takes out of that plugin.
function daily(t: TestContext, on: boolean, also: (engine: ReturnType<typeof agentFolders>["engine"]) => void = () => {}, options?: Parameters<typeof agentFolders>[1]) {
  const { home, homes, engine, write, skill, snapshot } = agentFolders(t, options);
  const at = (file: string) => path.join(home, file);
  skill("team/skills/sprint-notes", "Writes the notes of a sprint");
  skill("team/skills/meeting-notes", "Writes the notes of a meeting");
  write("team/skills/meeting-notes/templates/weekly.md", "Decisions, then who does what.\n");
  write("team/.claude-plugin/plugin.json", JSON.stringify({ name: "team", version: "1.0.0", description: "The team's skills" }));
  write("team/hooks/hooks.json", JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/hooks/changed-files.sh" }] }] } }));
  write("team/hooks/changed-files.sh", "#!/bin/sh\ngit diff --name-only main\n");
  fs.chmodSync(at("team/hooks/changed-files.sh"), 0o755);
  write("team/agents/tester.md", "---\nname: tester\ndescription: Tests a change before it is merged\n---\n\nReport each failure.\n");
  write("team/agents/review/security.md", "---\nname: security\ndescription: Looks for secrets in a change\n---\n\nName each file you read.\n");
  snapshot();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", engine.add(at("team")).id);
  for (const part of engine.parts()) if ("hash" in part && part.hash) engine.allowPart(part.id, part.hash);
  engine.on("Daily");
  for (const copy of [ANTIGRAVITY, CODEX_VERSION]) fs.cpSync(at(OWN), at(copy), { recursive: true });
  if (!on) engine.off("Daily");
  fs.mkdirSync(at(".grok/plugins"), { recursive: true });
  skill(".claude/skills/sprint-notes", "Writes the notes of a sprint");
  also(engine);
  return { home, homes, engine, at, snapshot, requests: createPanelRequests(engine), files: () => tree(home) };
}

// A profile that was never on, whose plugin the fix then lists as off in the agents' settings.
const release: Parameters<typeof daily>[2] = (engine) => {
  engine.createProfile("Release");
  engine.addToProfile("Release", "installed:grok", "release-notes");
};
const folderAndThoseIn = (home: string, folder: string): string[] => [folder, ...fs.readdirSync(path.join(home, folder), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isDirectory()).map((entry) => path.relative(home, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, "/"))];
const cannotCheck = (folder: string, agent: string, outcome = "") => `Packdeck could not open ${folder} (EACCES), so it cannot check what ${agent} loads from there${outcome}. Once you can open that folder, try again.`;

// Bounded check of one rule on the real engine: whichever one folder is closed, of the folders above each agent's copy of a
// profile's plugin and each copy with every folder in it, the app shows every skill and hook, and names that folder exactly
// when it hides a known copy or some of its parts. Deduplicate then refuses by the same name and changes no file, or,
// where the check only warns and for a copy it writes again itself, goes through. Each folder is tried closed, listable only
// and enterable only, with the profile on and off. The app and check see every folder before the first successful fix,
// which removes a skill. The fix is then tried beside every folder that remains.
for (const on of [true, false]) test(`with a profile ${on ? "on" : "off"} and any one folder of its plugin closed, the app shows everything and names the folder that stops the duplicate check or hides something from it, and Deduplicate changes nothing when it refuses`, { skip }, (t) => {
  const { home, homes, engine, at, snapshot, requests, files } = daily(t, on, on ? undefined : release);
  const every = [".grok/plugins", ABOVE_ANTIGRAVITY, ...ABOVE_CODEX, ...[GROK, ANTIGRAVITY, OWN, CODEX].filter((folder) => fs.existsSync(at(folder))).flatMap((folder) => folderAndThoseIn(home, folder))];
  const stops = Object.keys(STOPS).filter((folder) => on || STOPS[folder].off);
  assert.deepEqual(stops.filter((folder) => !every.includes(folder)), [], "each of those folders is tried");
  // Codex goes by Packdeck's own folder only while it has no copy.
  const unused = (folder: string) => folder === `${OWN}/.codex-plugin` && fs.existsSync(at(ABOVE_CODEX[0]));
  const stopOf = (folder: string, how: string) => stops.includes(folder) && !unused(folder) && (how !== "enterable only" || STOPS[folder].lists) ? STOPS[folder] : undefined;
  const refuses = (folder: string, how: string) => {
    const stop = stopOf(folder, how);
    return stop !== undefined && !stop.mends && !stop.warns;
  };
  const cases = every.flatMap((folder) => Object.entries({ closed: denyRead, "listable only": denyEntry, "enterable only": denyList }).map(([how, deny]) => ({ folder, how, deny })));
  const shows = () => {
    const { installed, hooks, subagents, unopenedFolders } = snapshot();
    return { shown: { skills: installed.map((item) => item.name).sort(), hooks: hooks.map((hook) => hook.command).sort(), subagents: subagents.map((agent) => agent.name).sort() }, unopenedFolders };
  };
  const { shown: everything } = shows();
  assert.ok(everything.skills.length > 10 && everything.hooks.length > 2 && everything.subagents.length > 2);

  const tryOne = ({ folder, how, deny }: (typeof cases)[number], deduplicates: (label: string, agent?: string) => void) => {
    const label = `${folder}, ${how}`;
    const stop = stopOf(folder, how);
    const above = folder === ABOVE_ANTIGRAVITY || ABOVE_CODEX.includes(folder);
    const copyWarning = above || stop?.warns === CODEX || stop?.warns === CODEX_VERSION ? stop?.warns : undefined;
    const kind = folder === ".grok/plugins" ? { pluginFolder: true } : above ? { pluginFolder: true, switchesGoOn: true } : { profilePlugin: true };
    closed([at(folder)], () => {
      assert.deepEqual(shows(), { shown: everything, unopenedFolders: stop ? [{ path: at(folder), code: "EACCES", ...kind }] : [] }, `the app, ${label}`);
      if (stop && !stop.warns) assert.throws(() => engine.dedupe(), { message: cannotCheck(at(folder), stop.agent) }, `the check, ${label}`);
      else if (folder === ABOVE_ANTIGRAVITY && deny === denyList) {
        // The known copy opens by name, but finding copies of former profiles needs a listing.
        const warned = engine.dedupe().warnings.filter(({ code }) => code === "unreadable-path");
        assert.deepEqual(warned, [{ code: "unreadable-path", harness: "antigravity", path: at(folder), message: `${at(folder)} could not be listed (EACCES)` }], `the check, ${label}`);
      } else {
        const { warnings } = engine.dedupe();
        const unread = [ABOVE_ANTIGRAVITY, ...ABOVE_CODEX, CODEX, CODEX_VERSION].filter((copy) => warnings.some(({ message }) => message === `${at(copy)} could not be read (EACCES)`));
        assert.deepEqual(unread, copyWarning ? [copyWarning] : [], `the check, ${label}`);
        // Every agent that reads from there is warned of it once, or, for a folder that only lists, once for the file and once
        // for the folder in it. A warning of a part of a skill the check did find names no agent, so it is given once.
        const parts = how === "listable only" && /\/(meeting-notes|agents)$/.test(folder) ? 2 : 1;
        const shared = folder.endsWith("/templates") || (how === "listable only" && folder.includes("/skills/"));
        const warned = warnings.filter(({ code }) => code === "unreadable-path");
        const readers = stop?.warns ? [stop.agent, ...folder.startsWith(`${OWN}/skills`) && !fs.existsSync(at(ABOVE_CODEX[0])) ? ["Codex"] : []] : [];
        const told = shared ? readers.slice(0, 1) : readers;
        assert.deepEqual(warned.map(({ harness }) => agentName(harness!)), told.flatMap((agent) => Array<string>(parts).fill(agent)), `the check, ${label}`);
        for (const { path: place, message } of warned) assert.ok(insideRoot(place!, [at(stop!.warns!)]) && message.includes(at(stop!.warns!)) && message.includes("(EACCES)"), `${message}, ${label}`);
      }
      if (copyWarning) {
        const paths = computeBlindSpots(homes, homes.packdeck).warnings.map((warning) => warning.path);
        assert.equal(paths.filter((item) => item === at(folder)).length, 1, `blind-spots names it once, ${label}`);
      }
      deduplicates(label, stop?.agent);
    }, (closing) => {
      const open = deny(closing);
      // Writing the plugin again puts another folder in the place of a closed one.
      return () => { if (fs.existsSync(closing)) open(); };
    });
  };
  const deduplicate = () => requests["packdeck.dedupe"]({ fix: true });

  // All of these come before the first fix that goes through, which takes the folder of one skill out: a refusal has to leave
  // something unwritten, and that folder has to be tried too.
  const before = files();
  const refused = cases.filter(({ folder, how }) => refuses(folder, how));
  assert.equal(refused.length, on ? 8 : 4);
  for (const item of refused) {
    tryOne(item, (label, agent) => {
      const warned = computeBlindSpots(homes, homes.packdeck).warnings.filter((warning) => warning.path === at(item.folder));
      assert.deepEqual(warned.map(({ message }) => message), ["Could not open a plugins folder: EACCES: permission denied"], `blind-spots, ${label}`);
      assert.throws(deduplicate, { message: cannotCheck(at(item.folder), agent!, " and changed nothing") }, `Deduplicate, ${label}`);
    });
    assert.deepEqual(files(), before, `files once Deduplicate refused, ${item.folder}, ${item.how}`);
  }
  const goesOn = cases.filter(({ folder, how }) => !refuses(folder, how));
  for (const item of goesOn) tryOne(item, () => {});
  const own = cases.filter(({ folder }) => folder.startsWith(OWN));
  fs.renameSync(at(ABOVE_CODEX[0]), at("codex-plugins-aside"));
  for (const item of own) tryOne(item, () => {});
  fs.renameSync(at("codex-plugins-aside"), at(ABOVE_CODEX[0]));
  assert.deepEqual(files(), before, "the app and the check write nothing");
  const agentsBefore = tree(home, ".packdeck");
  deduplicate();
  assert.notDeepEqual(tree(home, ".packdeck"), agentsBefore, "with every folder open the fix changes an agent's file");
  const takenOut = every.filter((folder) => !fs.existsSync(at(folder)));
  assert.deepEqual(takenOut, [...on ? [GROK] : [], OWN].map((copy) => `${copy}/skills/sprint-notes`), "the fix goes through beside every other folder");
  const left = ({ folder }: (typeof cases)[number]) => !takenOut.includes(folder);
  for (const item of goesOn.filter(left)) tryOne(item, () => { deduplicate(); });
  fs.rmSync(at(ABOVE_CODEX[0]), { recursive: true });
  for (const item of own.filter(left)) tryOne(item, () => { deduplicate(); });
});

// Bounded check of one rule on the real engine: beside each closed copy of a profile's plugin, and beside Antigravity's or
// Codex's whole plugins folder closed, every switch, All off and Restore still go through, since none of them has to look
// inside. None answers with a raw system error.
test("beside a closed folder of one profile's plugin, or Antigravity's or Codex's whole plugins folder, every switch still goes through", { skip }, (t) => {
  for (const [folder, on] of [[GROK, true], [ANTIGRAVITY, true], [ANTIGRAVITY, false], [ABOVE_ANTIGRAVITY, true], [ABOVE_ANTIGRAVITY, false], [CODEX, true], [ABOVE_CODEX[0], true]] as const) {
    const switches: Record<string, (world: ReturnType<typeof daily>) => { effects: string[] }> = {
      "a profile on": ({ engine }) => engine.on("Release"),
      "the profile off": ({ engine }) => engine.off("Daily"),
      "the profile on": ({ engine }) => engine.on("Daily"),
      "a skill off": ({ engine }) => engine.toggleInstalledSkill({ packId: "installed:codex", relativePath: "deploy-checks", enabled: false }),
      "a hook off": ({ engine, snapshot }) => engine.toggleHook(snapshot().hooks.find((hook) => hook.command === "npm run lint")!.id, false),
      "All off": ({ engine }) => engine.allProfilesOff(),
      Restore: ({ engine }) => ({ effects: engine.restore() }),
    };
    for (const [name, turn] of Object.entries(switches)) {
      const world = daily(t, on, release);
      closed([world.at(folder)], () => {
        const { effects } = turn(world);
        assert.deepEqual(effects.filter((line) => /permission denied|lstat|readdir/i.test(line)), [], `${name} beside ${folder}, profile ${on ? "on" : "off"}`);
      });
    }
  }
});

// Intent: a report that a closed ~/.gemini/config/plugins repeated raw system errors per profile during switches,
// Deduplicate, All off and Restore, and that a closed Codex plugins folder repeated a long removal explanation for each
// copy location. Each closed folder must be named once in plain words while leaving it and Antigravity's plugin settings
// untouched.
// Bounded check of one rule on the real engine across closed Antigravity and Codex folders (and both together), two
// permission modes (plus enterable-only on cache/packdeck), populated and empty folders, on and off profile states, and
// all five actions (profile on, profile off, Deduplicate, All off, Restore).
test("with Antigravity's or Codex's plugins folder closed, switches, Deduplicate, All off and Restore name each closed folder once in plain words and change nothing in it", { skip }, (t) => {
  const assertSinglePlain = (lines: string[], targets: string[], label: string, listingOnly = false, enterableRestore = false) => {
    const joined = lines.join("\n");
    assert.doesNotMatch(joined, /permission denied|lstat|readdir/i, `${label}: raw error: ${joined}`);
    assert.doesNotMatch(joined, /remove that copy|reinstall the plugin there/i, `${label}: removal advice: ${joined}`);
    assert.doesNotMatch(joined, /copies Packdeck cannot check/i, `${label}: old copy-check notice: ${joined}`);
    for (const target of targets) {
      const prefix = listingOnly ? `Packdeck could not list ${target} (EACCES), so ` : `Packdeck could not open ${target} (EACCES), so `;
      const closedHits = lines.filter((line) => line.startsWith(prefix));
      assert.equal(closedHits.length, 1, `${label}: expected 1 closed-folder line (${prefix}), got ${closedHits.length}: ${JSON.stringify(lines)}`);
      if (listingOnly) assert.doesNotMatch(closedHits[0], /changed nothing there/i, `${label}: listing failure must not claim no write: ${closedHits[0]}`);
      if (enterableRestore) {
        // An enterable-only cache/packdeck cannot be listed, yet Restore still audits reachable copies inside it.
        assert.ok(lines.some((line) => line.includes(path.join(target, "pd-daily", "0.0.0"))), `${label}: reachable withdrawn hook still audited: ${joined}`);
      } else {
        const hits = lines.filter((line) => line.includes(target));
        assert.equal(hits.length, 1, `${label}: expected 1 line naming ${target}, got ${hits.length}: ${JSON.stringify(hits)}`);
        assert.ok(!lines.some((line) => line.includes(`${target}${path.sep}`)), `${label}: child path named inside ${target}: ${joined}`);
      }
    }
  };
  const actions: Array<[string, (world: ReturnType<typeof daily>) => string[]]> = [
    ["profile on", ({ engine }) => engine.on("Release").effects],
    ["profile off", ({ engine }) => engine.off("Daily").effects],
    ["Deduplicate", ({ engine }) => engine.dedupe({ fix: true }).applied?.effects ?? []],
    ["All off", ({ engine }) => engine.allProfilesOff().effects],
    ["Restore", ({ engine }) => engine.restore()],
  ];
  const targets: Array<{ label: string; folders: string[]; deny: typeof denyRead; empty: boolean; on: boolean }> = [
    ...[false, true].flatMap((empty) => [true, false].flatMap((on) => [
      { label: `antigravity closed (${empty ? "empty" : "copies"}, ${on ? "on" : "off"})`, folders: [ABOVE_ANTIGRAVITY], deny: denyRead, empty, on },
      { label: `antigravity listable (${empty ? "empty" : "copies"}, ${on ? "on" : "off"})`, folders: [ABOVE_ANTIGRAVITY], deny: denyEntry, empty, on },
    ])),
    ...ABOVE_CODEX.flatMap((folder) => [
      { label: `${folder} closed (copies)`, folders: [folder], deny: denyRead, empty: false, on: true },
      { label: `${folder} listable (empty)`, folders: [folder], deny: denyEntry, empty: true, on: true },
    ]),
    { label: `${ABOVE_CODEX[2]} enterable only (copies)`, folders: [ABOVE_CODEX[2]], deny: denyList, empty: false, on: true },
    { label: "antigravity and codex closed together", folders: [ABOVE_ANTIGRAVITY, ABOVE_CODEX[0]], deny: denyRead, empty: false, on: true },
  ];
  let tried = 0;
  for (const spec of targets) {
    for (const [actionName, runAction] of actions) {
      const world = daily(t, spec.on, release);
      if (spec.empty) {
        fs.rmSync(world.at(ANTIGRAVITY), { recursive: true, force: true });
        fs.rmSync(world.at(CODEX), { recursive: true, force: true });
      }
      const shut = spec.folders.map((folder) => world.at(folder));
      const beforeClosed = shut.map((folder) => tree(folder));
      const geminiConfigPath = path.join(world.homes.gemini, "config.json");
      const beforePlugins = JSON.parse(fs.readFileSync(geminiConfigPath, "utf8")).plugins ?? {};
      let lines: string[] = [];
      closed(shut, () => { lines = runAction(world); }, spec.deny);
      assertSinglePlain(lines, shut, `${spec.label} / ${actionName}`, spec.deny === denyList, spec.deny === denyList && actionName === "Restore");
      assert.deepEqual(shut.map((folder) => tree(folder)), beforeClosed, `${spec.label} / ${actionName}: closed folder unchanged`);
      if (spec.folders.includes(ABOVE_ANTIGRAVITY)) {
        const afterPlugins = fs.existsSync(geminiConfigPath) ? (JSON.parse(fs.readFileSync(geminiConfigPath, "utf8")).plugins ?? {}) : {};
        assert.deepEqual(afterPlugins, beforePlugins, `${spec.label} / ${actionName}: Antigravity config.json plugins unchanged`);
        if (actionName === "Restore") {
          const retried = world.engine.restore();
          assert.ok(!retried.some((line) => line.includes("could not open")), `${spec.label} / second Restore clean: ${retried.join("\n")}`);
          const cleanedPlugins = fs.existsSync(geminiConfigPath) ? (JSON.parse(fs.readFileSync(geminiConfigPath, "utf8")).plugins ?? {}) : {};
          if (spec.empty) assert.deepEqual(cleanedPlugins, {}, `${spec.label} / second Restore cleans deferred Antigravity entries`);
          else {
            assert.equal(cleanedPlugins["pd-release"], undefined, `${spec.label} / second Restore cleans absent plugin entry`);
            assert.ok(retried.some((line) => line.includes("is not the one Packdeck installed")), `${spec.label} / second Restore still guards foreign copy`);
          }
        }
      }
      tried += 1;
    }
  }
  assert.equal(tried, 80);
});

// Antigravity keeps a copy under the name of a deleted profile. Nothing Packdeck writes depends on it, so a closed one is
// named and stops nothing; the duplicate check warns on any closed pd-* copy it cannot inspect (even when disabled in
// config.json), while the app and packdeck hooks name it only when something outside it ties it to Packdeck and Antigravity
// still loads it, and Loadout and blind-spots list the tied copy once.
test("a closed copy that Antigravity keeps for a deleted profile is named in the app, by the duplicate check and by packdeck hooks, and Deduplicate goes on", { skip }, (t) => {
  const { homes, engine, at, snapshot, requests } = daily(t, false);
  engine.deleteProfile("Daily");
  const other = ".gemini/config/plugins/pd-other";
  fs.cpSync(at(ANTIGRAVITY), at(other), { recursive: true });
  const geminiWarnings = (warnings: readonly { path?: string; message: string }[]) =>
    warnings.filter(({ path: folder }) => folder?.startsWith(at(".gemini/config/plugins"))).map(({ message }) => message);
  const named = () => {
    const heard: string[] = [];
    engine.hooks(undefined, undefined, undefined, (folder) => heard.push(folder));
    const snap = snapshot();
    return {
      app: snap.unopenedFolders,
      snapshotWarnings: geminiWarnings(snap.dedupe?.warnings ?? []),
      check: geminiWarnings(engine.dedupe().warnings),
      hooks: [...new Set(heard)],
    };
  };
  const nothing = { app: [], snapshotWarnings: [], check: [], hooks: [] };
  const skills = snapshot().installed.length;
  assert.deepEqual(named(), nothing, "with every folder open");
  for (const [how, deny] of Object.entries({ closed: denyRead, "listable only": denyEntry })) closed([at(ANTIGRAVITY), at(other)], () => {
    const both = [`${at(ANTIGRAVITY)} could not be read (EACCES)`, `${at(other)} could not be read (EACCES)`];
    assert.deepEqual(named(), {
      app: [{ path: at(ANTIGRAVITY), code: "EACCES", profilePlugin: true }],
      snapshotWarnings: both,
      check: both,
      hooks: [at(ANTIGRAVITY)],
    }, how);
    assert.equal(computeLoadout(homes, homes.packdeck).warnings.filter((w) => w.path === at(ANTIGRAVITY)).length, 1, `loadout once for pd-daily, ${how}`);
    assert.equal(computeLoadout(homes, homes.packdeck).warnings.filter((w) => w.path === at(other)).length, 1, `loadout once for pd-other, ${how}`);
    assert.equal(computeBlindSpots(homes, homes.packdeck).warnings.filter((w) => w.path === at(ANTIGRAVITY)).length, 1, `blind-spots once for pd-daily, ${how}`);
    assert.equal(snapshot().installed.length, skills, how);
    requests["packdeck.dedupe"]({ fix: true });
  }, deny);
  const config = path.join(homes.gemini, "config.json");
  fs.writeFileSync(config, JSON.stringify({ plugins: { "pd-daily": { enabled: false } } }));
  closed([at(ANTIGRAVITY)], () => {
    const warning = [`${at(ANTIGRAVITY)} could not be read (EACCES)`];
    assert.deepEqual(named(), { app: [], snapshotWarnings: warning, check: warning, hooks: [] }, "Antigravity does not load it");
    assert.equal(engine.dedupe().clean, false, "a closed disabled copy keeps dedupe from reporting clean");
  });
});

test("a closed Antigravity plugins folder hides a deleted profile's plugin only while a generated plugin or install record still names it and Antigravity may load it", { skip }, (t) => {
  const { homes, engine, at, snapshot } = daily(t, false);
  engine.deleteProfile("Daily");
  const root = at(ABOVE_ANTIGRAVITY);
  const { key, custody } = grokCustodyOf(homes.packdeck, at(ANTIGRAVITY));
  assert.ok(custody);
  const check = (label: string, hidden: boolean, deny = denyRead) => closed([root], () => {
    const heard: string[] = [];
    engine.hooks(undefined, undefined, undefined, (folder) => heard.push(folder));
    assert.deepEqual(heard, hidden ? [root] : [], `hooks, ${label}`);
    assert.deepEqual(snapshot().unopenedFolders, hidden ? [{ path: root, code: "EACCES", pluginFolder: true, switchesGoOn: true }] : [], `Library, ${label}`);
    // Even without a name to check, dedupe still looks for unknown copies by listing the plugins folder.
    const warnings = engine.dedupe().warnings.filter(({ path }) => path === root);
    assert.deepEqual(warnings.map(({ message }) => message), [`${root} could not be ${hidden ? "read" : "listed"} (EACCES)`], `dedupe, ${label}`);
  }, deny);
  check("the generated plugin remains", true);
  closed([path.dirname(at(OWN))], () => {
    check("listable plugins folder with an enterable-only generated folder", true, denyEntry);
  }, denyList);
  fs.rmSync(at(OWN), { recursive: true });
  check("no name outside the folder", false);
  saveState(homes.packdeck, { ...loadState(homes.packdeck), antigravityCopies: { [key]: custody } });
  check("the install is recorded", true);
  check("listable plugins folder with the install recorded", true, denyEntry);
  const config = path.join(homes.gemini, "config.json");
  fs.writeFileSync(config, JSON.stringify({ plugins: { "pd-daily": { enabled: false } } }));
  check("the plugin is off in Antigravity", false);
  check("listable plugins folder while the plugin is off in Antigravity", false, denyEntry);
  fs.rmSync(config);
  fs.rmSync(at(ANTIGRAVITY), { recursive: true });
  check("listable empty plugins folder rules out the recorded install", false, denyEntry);
  saveState(homes.packdeck, { ...loadState(homes.packdeck), antigravityCopies: {} });
  fs.mkdirSync(at(OWN), { recursive: true });
  check("listable empty plugins folder rules out a stale generated plugin", false, denyEntry);
});

// Listing the hooks takes Claude Code's skills from that manifest, and a hook switch lists them before it writes.
test("a hook switch beside the closed manifest folder of a profile's plugin is refused by that folder's name and changes nothing", { skip }, (t) => {
  const { at, engine, snapshot, files } = daily(t, true);
  const manifest = at(`${OWN}/.claude-plugin`);
  const lint = snapshot().hooks.find((hook) => hook.command === "npm run lint")!;
  const before = files();
  closed([manifest], () => assert.throws(() => engine.toggleHook(lint.id, false), { message: cannotCheck(manifest, "Claude Code") }));
  assert.deepEqual(files(), before);
  engine.toggleHook(lint.id, false);
  assert.notDeepEqual(files(), before, "it goes through once the folder opens");
});

for (const explicit of [true, false]) test(`Deduplicate checks the agent folder ${explicit ? "named by" : "implicit in"} Antigravity's preferred manifest before changing any file`, { skip }, (t) => {
  const { at, engine, files } = daily(t, true, release);
  const manifest = at(`${ANTIGRAVITY}/.antigravity-plugin/plugin.json`);
  const folder = at(`${ANTIGRAVITY}/${explicit ? "review" : "agents/review"}`);
  fs.mkdirSync(path.dirname(manifest), { recursive: true });
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "agent.md"), "Review the changes.\n");
  fs.writeFileSync(manifest, JSON.stringify({ name: "pd-daily", ...(explicit ? { agents: ["review/agent.md"] } : {}) }));
  const before = files();
  closed([folder], () => {
    assert.throws(() => engine.dedupe(), { message: cannotCheck(folder, "Antigravity") });
    assert.throws(() => engine.dedupe({ fix: true }), { message: cannotCheck(folder, "Antigravity", " and changed nothing") });
  });
  assert.deepEqual(files(), before);
  engine.dedupe({ fix: true });
  assert.notDeepEqual(files(), before, "the same fix writes once the folder opens");
});

for (const kind of ["blank", "malformed"] as const) test(`Deduplicate follows a copy's own manifest while Antigravity's settings are ${kind}, before changing any file`, { skip }, (t) => {
  const { at, engine, files } = daily(t, true, release);
  const folder = at(`${ANTIGRAVITY}/review`);
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "agent.md"), "Review the changes.\n");
  const text = kind === "blank" ? " \t\n" : '{"plugins":{"pd-daily":{"enabled":false}},}';
  fs.writeFileSync(at(".gemini/config/config.json"), text);
  const manifest = (disabled: boolean) => fs.writeFileSync(at(`${ANTIGRAVITY}/plugin.json`), JSON.stringify({ name: "pd-daily", disabled, agents: ["review/agent.md"] }));
  for (const disabled of [false, true]) {
    manifest(disabled);
    const before = files();
    closed([folder], () => {
      if (disabled) assert.doesNotThrow(() => engine.dedupe(), "the copy stays disabled by its own manifest");
      else assert.throws(() => engine.dedupe(), { message: cannotCheck(folder, "Antigravity") });
      const fix = () => engine.dedupe({ fix: true });
      if (kind === "malformed") assert.throws(fix, /config\.json was not written/, "Packdeck cannot edit these settings");
      else if (disabled) assert.doesNotThrow(fix);
      else assert.throws(fix, { message: cannotCheck(folder, "Antigravity", " and changed nothing") });
    });
    if (kind === "malformed" || !disabled) assert.deepEqual(files(), before);
  }
});

test("Deduplicate checks a copy revealed by rewriting oversized Antigravity settings before changing any file", { skip }, (t) => {
  const { at, engine, files } = daily(t, true, release);
  const config = at(".gemini/config/config.json");
  const folder = at(`${ANTIGRAVITY}/review`);
  const manifest = at(`${ANTIGRAVITY}/plugin.json`);
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "agent.md"), "Review the changes.\n");
  const large = "x".repeat(300 * 1024);
  for (const revealed of [false, true]) {
    fs.writeFileSync(manifest, JSON.stringify({ name: "pd-daily", disabled: true, agents: ["review/agent.md"] }));
    fs.writeFileSync(config, JSON.stringify({ plugins: {
      "pd-daily": { enabled: true }, [revealed ? "pd-release" : "untouched"]: { padding: large },
    } }));
    const before = files();
    closed([folder], () => {
      const { warnings } = engine.dedupe();
      assert.ok(warnings.some((w) => w.path === at(ANTIGRAVITY) && w.message.includes("Could not read config.json")), "current load remains unknown");
      if (!revealed) assert.doesNotThrow(() => engine.dedupe({ fix: true }), "the settings stay oversized");
      else assert.throws(() => engine.dedupe({ fix: true }), { message: cannotCheck(folder, "Antigravity", " and changed nothing") });
    });
    if (!revealed) continue;
    assert.deepEqual(files(), before);
    engine.dedupe({ fix: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(config, "utf8")).plugins["pd-release"], { enabled: false });
    closed([folder], () => assert.throws(() => engine.dedupe(), { message: cannotCheck(folder, "Antigravity") }));
  }
});

test("Deduplicate refuses before a sibling edit makes a closed Antigravity copy's disable unreadable", { skip }, (t) => {
  const { at, engine, files } = daily(t, true, release);
  const config = at(".gemini/config/config.json");
  const text = JSON.stringify({ plugins: { "pd-daily": { enabled: false } } });
  const limit = 256 * 1024;
  fs.writeFileSync(config, text.padEnd(limit));
  const before = files();
  closed([at(ANTIGRAVITY)], () => {
    assert.doesNotThrow(() => engine.dedupe(), "the disable is readable at the limit");
    assert.throws(() => engine.dedupe({ fix: true }), { message: cannotCheck(at(ANTIGRAVITY), "Antigravity", " and changed nothing") });
  });
  assert.deepEqual(files(), before);
  engine.dedupe({ fix: true });
  assert.ok(fs.statSync(config).size > limit, "the same edit crosses the limit after reopening");

  fs.writeFileSync(config, text.padEnd(limit - 128));
  closed([at(ANTIGRAVITY)], () => engine.dedupe({ fix: true }));
  assert.deepEqual(JSON.parse(fs.readFileSync(config, "utf8")).plugins, { "pd-daily": { enabled: false }, "pd-release": { enabled: false } });
});

test("Deduplicate checks a copy that disabling an earlier Antigravity takeover will reveal before changing any file", { skip }, (t) => {
  const { at, engine, files } = daily(t, true);
  const earlier = at(".gemini/config/plugins/alpha");
  const config = at(".gemini/config/config.json");
  const folder = at(`${ANTIGRAVITY}/review`);
  fs.mkdirSync(earlier);
  fs.writeFileSync(path.join(earlier, "plugin.json"), JSON.stringify({ name: "pd-daily" }));
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "agent.md"), "Review the changes.\n");
  fs.writeFileSync(at(`${ANTIGRAVITY}/plugin.json`), JSON.stringify({ name: "pd-daily", agents: ["review/agent.md"] }));
  const enableBoth = () => fs.writeFileSync(config, JSON.stringify({ plugins: { alpha: { enabled: true }, "pd-daily": { enabled: true } } }));
  enableBoth();
  closed([folder], () => engine.dedupe({ fix: true }));
  assert.equal(JSON.parse(fs.readFileSync(config, "utf8")).plugins.alpha.enabled, true, "without a takeover the closed folder stays hidden");

  fs.mkdirSync(at("alpha/skills/helper"), { recursive: true });
  fs.writeFileSync(at("alpha/skills/helper/SKILL.md"), "---\nname: helper\ndescription: Helps with a review\n---\nReview.\n");
  engine.createProfile("Alpha");
  engine.addToProfile("Alpha", engine.add(at("alpha")).id);
  enableBoth();
  const before = files();
  closed([folder], () => {
    assert.doesNotThrow(() => engine.dedupe(), "the earlier plugin still wins on disk");
    assert.throws(() => engine.dedupe({ fix: true }), { message: cannotCheck(folder, "Antigravity", " and changed nothing") });
  });
  assert.deepEqual(files(), before);
  engine.dedupe({ fix: true });
  assert.equal(JSON.parse(fs.readFileSync(config, "utf8")).plugins.alpha.enabled, false, "the same fix reveals the copy once it can be checked");
});

test("Deduplicate names closed Antigravity skill links, keeps readable siblings and never matches a partial skill", { skip }, (t) => {
  const { at, engine } = daily(t, true);
  const root = at(`${ANTIGRAVITY}/published`);
  const held = at(`${ANTIGRAVITY}/held`);
  fs.writeFileSync(at(`${ANTIGRAVITY}/plugin.json`), JSON.stringify({ name: "pd-daily", skills: ["published"] }));
  fs.mkdirSync(held);
  fs.writeFileSync(path.join(held, "notes"), "Additional instructions.\n");
  const complete = path.join(root, "complete");
  const partial = path.join(root, "partial");
  for (const dir of [complete, partial]) fs.cpSync(at(".gemini/config/skills/screenshots"), dir, { recursive: true });
  const sibling = path.join(root, "unreadable");
  const nested = path.join(partial, "extra");
  fs.symlinkSync(path.join(held, "notes"), sibling);
  for (const target of [path.join(held, "notes"), held]) {
    fs.symlinkSync(target, nested);
    closed([held], () => {
      for (const fix of [false, true]) {
        const { activeDuplicates, warnings } = engine.dedupe({ fix });
        const copies = activeDuplicates.filter((item) => item.harness === "antigravity" && item.kind === "skill");
        assert.deepEqual(copies.map((item) => item.items[1].path), [complete]);
        for (const link of [sibling, nested]) assert.ok(warnings.some((w) => w.path === link && w.code === "unreadable-path" && w.message.includes("EACCES")), link);
      }
    });
    fs.unlinkSync(nested);
  }
});

// The look before the fix cannot see a folder that closes while the fix runs. The check after it still has to stop, and must
// not say that nothing changed.
test("a copy of a profile's plugin that closes while the duplicate fix runs still stops it by name, without a claim that nothing changed", { skip }, (t) => {
  let onWrite = () => {};
  const { engine, at } = daily(t, true, undefined, { beforeWrite: () => onWrite() });
  let reopen: (() => void) | undefined;
  onWrite = () => { reopen ??= denyRead(at(ANTIGRAVITY)); };
  try {
    assert.throws(() => engine.dedupe({ fix: true }), { message: cannotCheck(at(ANTIGRAVITY), "Antigravity") });
    assert.ok(reopen, "it closed during the fix");
  } finally {
    reopen?.();
  }
});

const command = (home: string) => (...args: string[]) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL("../src/bin.js", import.meta.url)), ...args], { env: { PATH: process.env.PATH ?? "", HOME: home }, encoding: "utf8", timeout: 30_000 });
  return { status, stdout, stderr };
};
const ids = (stdout: string) => (JSON.parse(stdout) as Array<{ id: string }>).map((hook) => hook.id).sort();

test("packdeck dedupe and packdeck hooks name a closed plugins folder in plain words, and packdeck hooks still lists every hook", { skip }, (t) => {
  const { home, at, files } = daily(t, true);
  const packdeck = command(home);
  const everyHook = packdeck("hooks", "--json");
  assert.deepEqual({ status: everyHook.status, stderr: everyHook.stderr }, { status: 0, stderr: "" });
  assert.ok(ids(everyHook.stdout).length > 2);
  const before = files();
  for (const [folder, agent] of [[".grok/plugins", "Grok Build terminal"], [GROK, "Grok Build terminal"], [ANTIGRAVITY, "Antigravity"]]) {
    closed([at(folder)], () => {
      assert.deepEqual(packdeck("dedupe"), { status: 1, stdout: "", stderr: `${cannotCheck(at(folder), agent)}\n` }, `dedupe beside ${folder}`);
      assert.deepEqual(packdeck("dedupe", "--fix"), { status: 1, stdout: "", stderr: `${cannotCheck(at(folder), agent, " and changed nothing")}\n` }, `dedupe --fix beside ${folder}`);
      const stderr = `Packdeck could not open ${at(folder)} (EACCES), so this list may not show which agents load a pack's hook from there.\n`;
      const list = packdeck("hooks");
      assert.deepEqual({ status: list.status, stderr: list.stderr }, { status: 0, stderr }, `hooks beside ${folder}`);
      const json = packdeck("hooks", "--json");
      assert.deepEqual({ status: json.status, stderr: json.stderr, ids: ids(json.stdout) }, { status: 0, stderr, ids: ids(everyHook.stdout) }, `hooks --json beside ${folder}`);
      for (const id of ids(everyHook.stdout)) assert.ok(list.stdout.includes(id), `${id} beside ${folder}`);
    });
    assert.deepEqual(files(), before, `files beside ${folder}`);
  }
  for (const folder of [CODEX, `${CODEX}/0.0.0`, ...ABOVE_CODEX, ABOVE_ANTIGRAVITY]) closed([at(folder)], () => {
    const { status, stdout, stderr } = packdeck("dedupe");
    assert.deepEqual({ status, stderr }, { status: 1, stderr: "" }, "it goes on, and finds the copies made above");
    assert.ok(stdout.includes(`${at(folder)} could not be read (EACCES)`), `dedupe beside ${folder}`);
    assert.equal(stdout.split(`${at(folder)} could not be `).length - 1, 1, `one warning beside ${folder}`);
  });
  // Its manifest tells which hooks Codex runs from its copy, and which skills Claude Code reads hooks from.
  for (const folder of [CODEX, `${CODEX}/0.0.0`, ...ABOVE_CODEX, ABOVE_ANTIGRAVITY, `${CODEX}/0.0.0/.codex-plugin`, `${OWN}/.claude-plugin`]) closed([at(folder)], () => {
    const list = packdeck("hooks", "--json");
    assert.deepEqual({ status: list.status, stderr: list.stderr, ids: ids(list.stdout) }, { status: 0, stderr: `Packdeck could not open ${at(folder)} (EACCES), so this list may not show which agents load a pack's hook from there.\n`, ids: ids(everyHook.stdout) }, `hooks --json beside ${folder}`);
  });
});

// A profile switch as the app's Home applies it after its preview: as a checked set, which Undo can take back.
const switchSet = ({ engine }: Pick<ReturnType<typeof daily>, "engine">, name: string, enabled: boolean) => {
  const set = { operations: [{ op: "switch" as const, id: `profile:${name}`, enabled }] };
  const checked = engine.plugins.check(set);
  assert.deepEqual(checked.refusals, []);
  return engine.plugins.apply(set, checked.digest);
};
const enabledInGrok = (home: string) => tomlStringArrayItems(fs.readFileSync(path.join(home, ".grok/config.toml"), "utf8"), "plugins", "enabled").map((item) => item.value);
const custody = (home: string) => (JSON.parse(fs.readFileSync(path.join(home, ".packdeck/state.json"), "utf8")) as { grokPlugins?: Record<string, unknown> }).grokPlugins?.[path.join(home, GROK)];
const NOT_PACKDECKS = /did not publish|no longer exactly|is not one Packdeck published|is not a plain folder Packdeck made/;
const leftClosed = (place: string, retry: "switch" | "run Restore", slug = "pd-daily") => `Packdeck could not open ${place} (EACCES), so it left ${slug} in Grok Build terminal as it is. Once you can open it, ${retry} again.`;
const unchecked = (place: string) => `Packdeck could not check ${place}, since it cannot open it; it may still hold hooks or tool servers`;
const ADVICE = /remove that copy|reinstall the plugin/;
// The folders of a plugin whose files the check for hooks and tool servers opens by name, so it needs no listing of them.
const READ_BY_NAME = [GROK, `${GROK}/.claude-plugin`, `${GROK}/.codex-plugin`, `${GROK}/hooks`];

// Intent: a report that beside a closed ~/.grok/plugins/pd-daily, which Packdeck had published itself, a switch, All off and
// Restore said that Packdeck did not publish it or that it had changed. Bounded check of one rule on the real engine:
// whichever one folder or file of that plugin is closed, a switch and Restore name it as the one Packdeck could not open,
// once, say that Packdeck left the plugin, and leave its files, Packdeck's record of it and Grok's setting for it as they
// were. With the plugin's own folder closed, every kind of switch is tried; elsewhere in it, one that would take the
// plugin away and one that would write it.
// Also a report that each of them then ended with 17 lines, one for each part the check for hooks and tool servers looks for,
// that told the person to remove the plugin or reinstall it. The closed place is named once instead, unless nothing in it
// went unchecked. Restore took every yes back, so it still names each hook it can read.
test("a switch, All off and Restore name the closed part of a profile's plugin in Grok Build and leave the plugin, and finish once it opens", { skip }, (t) => {
  const world = daily(t, true, release);
  const { home, engine, at, snapshot } = world;
  const skill = (enabled: boolean) => engine.toggleInstalledSkill({ packId: "installed:codex", relativePath: "deploy-checks", enabled });
  const hook = (enabled: boolean) => engine.toggleHook(snapshot().hooks.find((item) => item.command === "npm run lint")!.id, enabled);
  // In this order no step needs the closed plugin to have moved, so one home serves every place.
  const steps: Record<string, () => { effects: string[] }> = {
    "the profile off": () => engine.off("Daily"),
    "another profile on": () => engine.on("Release"),
    "the profile on": () => engine.on("Daily"),
    "another profile off, previewed": () => switchSet(world, "Release", false),
    "the profile off, previewed": () => switchSet(world, "Daily", false),
    "the profile on, previewed": () => switchSet(world, "Daily", true),
    "a skill off": () => skill(false),
    "a skill on": () => skill(true),
    "a hook off": () => hook(false),
    "a hook on": () => hook(true),
    "All off": () => engine.allProfilesOff(),
  };
  const two = { "the profile on": steps["the profile on"], "the profile off, previewed": steps["the profile off, previewed"] };
  // Restore takes back the yes for the pack's hook, and a hook switch then has no profile to write, so it comes last.
  const restore = { Restore: () => ({ effects: engine.restore() }) };
  const plugin = () => tree(at(GROK));
  const templates = `${GROK}/skills/meeting-notes/templates`;
  const files = [...plugin()].filter(([, text]) => text !== "<folder>").map(([file]) => `${GROK}/${file}`);
  const places = [
    ...folderAndThoseIn(home, GROK).flatMap((folder) => [denyRead, denyList, denyEntry].map((deny) => ({ place: folder, deny }))),
    ...files.map((file) => ({ place: file, deny: denyRead })),
  ];
  assert.ok(places.length > 20 && files.some((file) => file.endsWith("SKILL.md")), "every folder and file of the plugin is tried");
  const published = { plugin: plugin(), custody: custody(home) };
  assert.ok(published.custody);
  const tries = [
    ...places.map((item) => ({ ...item, asked: item.place === GROK ? steps : two })),
    ...places.map((item) => ({ ...item, asked: restore })),
  ];
  for (const { place, deny, asked } of tries) {
    closed([at(place)], () => {
      for (const [name, step] of Object.entries(asked)) {
        const label = `${name} beside ${place}, ${deny.name}`;
        const { effects } = step();
        assert.deepEqual(effects.filter((line) => line.includes("could not open") || NOT_PACKDECKS.test(line) || /permission denied/.test(line)), [leftClosed(at(place), name === "Restore" ? "run Restore" : "switch")], label);
        const about = effects.filter((line) => line.includes(at(GROK)) && (name !== "Restore" || !line.includes(" is still in ")));
        // The hook check lists skill folders but only reads SKILL.md. The whole-copy check also reads the template.
        const readAll = (deny === denyList && READ_BY_NAME.includes(place)) || place === `${templates}/weekly.md` || (place === templates && deny === denyEntry);
        assert.deepEqual(about.slice(1), readAll ? [] : [unchecked(at(place))], label);
        assert.deepEqual(custody(home), published.custody, label);
        assert.ok(enabledInGrok(home).includes("pd-daily"), label);
      }
    }, deny);
    assert.deepEqual(plugin(), published.plugin, `the plugin's files after ${place}, ${deny.name}`);
  }
  engine.restore();
  assert.ok(!fs.existsSync(at(GROK)), "Restore takes the plugin away once it opens");
  assert.equal(custody(home), undefined);
});

// Intent: the same report for Grok Build's plugins folder itself, where a switch gave that advice once for each profile, one
// that was never on included.
test("beside Grok Build's closed plugins folder a switch, All off and Restore name that folder once as unchecked, and the list of parts names it for each profile", { skip }, (t) => {
  for (const deny of [denyRead, denyEntry]) {
    const { engine, at } = daily(t, true, release);
    const folder = at(".grok/plugins");
    closed([folder], () => {
      for (const profile of [undefined, "Daily", "Release"]) {
        const unknown = engine.parts(profile).filter((part) => part.kind === "unknown");
        assert.deepEqual(unknown, [{ id: "a file or folder Packdeck cannot open", kind: "unknown", status: "still-active", activeIn: [folder] }], `the parts of ${profile ?? "every pack"}`);
      }
      const steps = { "the profile off": () => engine.off("Daily").effects, "All off": () => engine.allProfilesOff().effects, Restore: () => engine.restore() };
      for (const [name, step] of Object.entries(steps)) {
        const effects = step();
        assert.deepEqual(effects.filter((line) => line.includes("could not check") || line.includes("cannot check") || ADVICE.test(line)), [unchecked(folder)], `${name}, ${deny.name}`);
      }
    }, deny);
  }
});

// The one line stands only for what is closed: a file somebody broke, and one whose name is longer than a disk holds, are
// still named with what to do about them.
test("beside a closed folder in Grok Build's copy of a plugin, a broken file in that copy and one its manifest names that cannot exist are still named on their own", { skip }, (t) => {
  const { engine, at } = daily(t, true);
  const broken = at(`${GROK}/.mcp.json`);
  fs.writeFileSync(broken, "{");
  const manifest = at(`${GROK}/.claude-plugin/plugin.json`);
  const missing = `${"changed-files-".repeat(25)}.json`;
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, "utf8")), mcpServers: `./${missing}` }));
  closed([at(`${GROK}/skills`)], () => {
    const { effects } = engine.off("Daily");
    assert.deepEqual(effects.filter((line) => line.includes("could not check") || ADVICE.test(line)), [
      ...[broken, at(`${GROK}/${missing}`)].map((file) => `hooks or tool servers Packdeck cannot read is still in ${file}; remove that copy or reinstall the plugin there to take it out`),
      unchecked(at(`${GROK}/skills`)),
      `a plugin manifest that points an agent elsewhere than Packdeck writes is still in ${manifest}; remove that copy or reinstall the plugin there to take it out`,
    ]);
  });
});

// Intent: "A copy is read without following links: a copy that is a link, or a file or folder in it reached through one, is
// named rather than read" (docs/plugin-parts.md). What a link in the copy leads to may be somebody else's, so when that is
// closed, or the link leads back to itself, the parts behind the link are named as behind any other link.
test("in Grok Build's copy of a plugin, a hooks folder that is a link is named the same whether the link leads to an open folder, a closed one or itself", { skip }, (t) => {
  const { engine, at } = daily(t, true);
  const hooks = at(`${GROK}/hooks`);
  const elsewhere = at("elsewhere/hooks");
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.rmSync(hooks, { recursive: true });
  for (const [what, to, shut] of [["an open folder", elsewhere, []], ["a closed folder", elsewhere, [elsewhere]], ["itself", hooks, []]] as const) {
    fs.symlinkSync(to, hooks);
    closed([...shut], () => {
      const { effects } = engine.off("Daily");
      assert.deepEqual(effects.filter((line) => line.includes("could not check") || ADVICE.test(line)), ["hooks.json", "codex-hooks.json"].map((file) =>
        `hooks or tool servers Packdeck cannot read is still in ${path.join(hooks, file)}; remove that copy or reinstall the plugin there to take it out`), what);
    });
    fs.unlinkSync(hooks);
  }
});

// Intent: a yes stays on record while a copy that Packdeck cannot check may still hold its hook. The one line for a closed
// copy must count as such a copy. Once the same failed save meets an open folder, the yes is taken back.
test("when a yes cannot be put in place beside a closed plugin of Grok Build, it stays on record and that folder is named once", { skip }, (t) => {
  let full = false;
  const { engine, homes, at } = daily(t, true, undefined, { beforeWrite: (file) => {
    if (!full || !file.endsWith(path.join(".claude", "settings.json"))) return;
    full = false;
    throw new Error("no space left on device");
  } });
  for (const copy of [ANTIGRAVITY, CODEX]) fs.rmSync(at(copy), { recursive: true });
  const hook = engine.parts().find((part) => part.kind === "hook") as { id: string; hash: string };
  const recorded = () => fs.readFileSync(path.join(homes.packdeck, "approvals.json"), "utf8").includes(hook.id);
  const allow = () => {
    full = true;
    let said = "";
    assert.throws(() => engine.allowPart(hook.id, hook.hash), (error: Error) => { said = error.message; return true; });
    return said;
  };
  engine.denyPart(hook.id);
  assert.equal(allow(), "no space left on device");
  assert.equal(recorded(), false);
  closed([at(GROK)], () => assert.equal(allow(), `no space left on device; the yes stays recorded while these copies hold it: ${unchecked(at(GROK))}`));
  assert.equal(recorded(), true);
});

test("a previewed switch made beside a closed plugin of Grok Build can be undone, and the next switch takes that plugin away", { skip }, (t) => {
  for (const [name, enabled] of [["Daily", false], ["Release", true]] as const) {
    const world = daily(t, true, release);
    const { home, engine, at } = world;
    const before = tree(at(GROK));
    closed([at(GROK)], () => { switchSet(world, name, enabled); });
    engine.plugins.undo();
    assert.deepEqual(tree(at(GROK)), before);
    assert.deepEqual(enabledInGrok(home), ["pd-daily"]);
    engine.off("Daily");
    assert.ok(!fs.existsSync(at(GROK)));
  }
});

// Undo keeps no copy of a folder that was closed when the switch began, so the switch must not touch one that opens meanwhile.
test("a closed plugin of Grok Build that opens while a previewed switch runs stops it, and nothing changes", { skip }, (t) => {
  let onWrite = () => {};
  const world = daily(t, true, release, { beforeWrite: () => onWrite() });
  const { home, at, files } = world;
  const agents = () => tree(home, ".packdeck");
  const before = { agents: agents(), custody: custody(home), profiles: files().get(".packdeck/profiles.json") };
  const reopen = denyRead(at(GROK));
  let opened = false;
  onWrite = () => { if (!opened) reopen(); opened = true; };
  try {
    assert.throws(() => switchSet(world, "Daily", false), /pd-daily was not captured for this change set; review this set again/);
    assert.ok(opened, "it opened during the switch");
    assert.deepEqual({ agents: agents(), custody: custody(home), profiles: files().get(".packdeck/profiles.json") }, before);
  } finally {
    reopen();
  }
});

test("of two closed parts of a Grok Build plugin a switch names the first by name, and it looks at no more of the plugin than Packdeck reads of a copy", { skip }, (t) => {
  for (const made of [["a-notes", "z-notes"], ["z-notes", "a-notes"]]) {
    const { engine, at } = daily(t, true);
    const parts = made.map((name) => at(`${GROK}/${name}`));
    for (const part of parts) fs.mkdirSync(part);
    closed(parts, () => { assert.deepEqual(engine.off("Daily").effects.filter((line) => line.includes("could not open")), [leftClosed(at(`${GROK}/a-notes`), "switch")]); });
  }
  const { engine, at } = daily(t, true);
  fs.mkdirSync(at(`${GROK}/many`));
  for (let file = 0; file < SOURCE_LIMITS.files; file++) fs.writeFileSync(at(`${GROK}/many/${file}`), "");
  fs.mkdirSync(at(`${GROK}/z-notes/closed`), { recursive: true });
  closed([at(`${GROK}/z-notes/closed`)], () => {
    const { effects } = engine.off("Daily");
    assert.deepEqual(effects.filter((line) => line.includes("could not open")), []);
    assert.ok(effects.some((line) => line.includes(at(GROK)) && line.includes("no longer exactly")), effects.join("\n"));
  });
});

// A closed folder is named only while Packdeck's record is of that very folder. Every other one stays foreign, and so does
// Packdeck's own once it was edited. No step changes the folder or the record, so one home serves them all. A previewed
// switch goes through beside each, since it needs no copy for Undo of what it leaves alone. A closed one may hold hooks all
// the same, so it is named once as unchecked, and nobody is told to remove a folder that may be their own.
test("a closed folder that is not Packdeck's, a link in its plugin's place, and an open one that was edited, are still left as not Packdeck's", { skip }, (t) => {
  const mine = (at: (file: string) => string) => {
    fs.rmSync(at(GROK), { recursive: true, force: true });
    fs.mkdirSync(at(GROK));
    fs.writeFileSync(path.join(at(GROK), "mine.txt"), "mine");
  };
  const cases: Record<string, { on: boolean; closes: boolean; change: (at: (file: string) => string) => void }> = {
    "a folder with no record": { on: false, closes: true, change: mine },
    "another folder in the plugin's place": { on: true, closes: true, change: mine },
    "a copy of the plugin in its place": { on: true, closes: true, change: (at) => { fs.cpSync(at(GROK), at("copy"), { recursive: true }); fs.rmSync(at(GROK), { recursive: true }); fs.renameSync(at("copy"), at(GROK)); } },
    "a link to the plugin in its place": { on: true, closes: false, change: (at) => { fs.renameSync(at(GROK), at("moved")); fs.symlinkSync(at("moved"), at(GROK)); } },
    "an edited plugin": { on: true, closes: false, change: (at) => fs.writeFileSync(path.join(at(GROK), "mine.txt"), "mine") },
  };
  for (const [what, { on, closes, change }] of Object.entries(cases)) {
    const world = daily(t, on, release);
    const { home, engine, at } = world;
    const steps: Record<string, () => { effects: string[] }> = {
      "the profile off": () => engine.off("Daily"),
      "the profile on": () => engine.on("Daily"),
      "another profile on, previewed": () => switchSet(world, "Release", true),
      "the profile off, previewed": () => switchSet(world, "Daily", false),
      "the profile on, previewed": () => switchSet(world, "Daily", true),
      "All off": () => engine.allProfilesOff(),
      // Restore looks only at what Packdeck has on record.
      ...(on ? { Restore: () => ({ effects: engine.restore() }) } : {}),
    };
    change(at);
    const found = () => ({ plugin: tree(at(GROK)), link: fs.lstatSync(at(GROK)).isSymbolicLink(), custody: custody(home) });
    const before = found();
    assert.equal(before.custody !== undefined, on);
    for (const [name, step] of Object.entries(steps)) {
      closed(closes ? [at(GROK)] : [], () => {
        const { effects } = step();
        assert.ok(effects.some((line) => line.includes(at(GROK)) && NOT_PACKDECKS.test(line)), `${name}, ${what}: ${effects.join("\n")}`);
        assert.deepEqual(effects.filter((line) => line.includes("could not open")), [], `${name}, ${what}`);
        if (closes) assert.deepEqual(effects.filter((line) => line.includes("could not check") || ADVICE.test(line)), [unchecked(at(GROK))], `${name}, ${what}`);
      });
      assert.deepEqual(found(), before, `${name}, ${what}`);
    }
    const mineElsewhere = [...tree(home, GROK).keys()].filter((file) => file.endsWith("/mine.txt"));
    assert.deepEqual(mineElsewhere, [], `Packdeck keeps no copy of ${what}`);
  }
});

// Intent: Antigravity runs its copy of a profile that is off too, so a closed folder can hide a plugin in use while nothing
// in Packdeck is on or allowed.
test("with its one profile off and no pack hook allowed, packdeck hooks names a closed folder that may hold the profile's plugin once, and not Antigravity's when Antigravity has that plugin off", { skip }, (t) => {
  const { home, engine, write, snapshot } = agentFolders(t);
  const at = (file: string) => path.join(home, file);
  snapshot();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "installed:claude", "code-review");
  for (const folder of [ANTIGRAVITY, ".grok/plugins", ...ABOVE_CODEX]) fs.mkdirSync(at(folder), { recursive: true });
  const packdeck = command(home);
  const ways = [["hooks"], ["hooks", "list"], ["hooks", "--json"], ["hooks", "list", "--json"]];
  const answers = () => ways.map((way) => packdeck(...way));
  const open = answers();
  assert.ok(ids(open[2].stdout).length > 0);
  const says = (folder: string, stderr: string, label: string) => closed([at(folder)], () => assert.deepEqual(answers(), open.map((answer) => ({ ...answer, stderr })), `${folder}, ${label}`));
  assert.deepEqual(open.map(({ status, stderr }) => ({ status, stderr })), ways.map(() => ({ status: 0, stderr: "" })));
  for (const folder of [ABOVE_ANTIGRAVITY, ANTIGRAVITY, ".grok/plugins"]) says(folder, `Packdeck could not open ${at(folder)} (EACCES), so this list may not show which agents load a pack's hook from there.\n`, "Antigravity has the plugin on");
  says(ABOVE_CODEX[0], "", "Codex runs no plugin of a profile that is off");
  write(".gemini/config/config.json", JSON.stringify({ plugins: { "pd-daily": { enabled: false } } }));
  for (const folder of [ABOVE_ANTIGRAVITY, ANTIGRAVITY]) says(folder, "", "Antigravity has the plugin off");
});

// Intent: a report that with ~/.grok/plugins itself closed, turning a profile off and All off said that Grok Build has a plugin
// there which Packdeck did not publish, for a profile that was never on. Bounded check of one rule on the real engine: whatever
// lies in that folder, a direct switch that leaves no profile on names the closed folder once and nothing in it, Restore and its
// list name it for each plugin whose setting is left, and Packdeck's record, Grok's settings and the folder stay as they were.
// Tried with and without Packdeck's own plugin, a person's plugin under a profile's name and a plugin only Claude Code lists.
test("with Grok Build's plugins folder closed, a profile off, All off and Restore say Packdeck could not open it, whatever lies in it, and finish once it opens", { skip }, (t) => {
  const folder = ".grok/plugins";
  const person = `${folder}/pd-release`;
  for (const own of [true, false]) for (const persons of [true, false]) for (const listed of [true, false]) {
    const world = daily(t, own, release);
    const { home, engine, at } = world;
    if (listed) {
      const settings = JSON.parse(fs.readFileSync(at(".claude/settings.json"), "utf8")) as Record<string, unknown>;
      fs.writeFileSync(at(".claude/settings.json"), JSON.stringify({ ...settings, enabledPlugins: { "pd-retired@packdeck": true } }));
      if (own) engine.on("Daily");
      else engine.off("Daily");
    }
    if (persons) {
      fs.mkdirSync(at(person));
      fs.writeFileSync(at(`${person}/mine.txt`), "mine");
    }
    const lists = () => {
      const config = fs.readFileSync(at(".grok/config.toml"), "utf8");
      return ["enabled", "disabled"].map((key) => tomlStringArrayItems(config, "plugins", key).map((item) => item.value));
    };
    const skill = (enabled: boolean) => engine.toggleInstalledSkill({ packId: "installed:codex", relativePath: "deploy-checks", enabled });
    const steps: Record<string, () => { effects: string[] }> = {
      "the profile off": () => engine.off("Daily"),
      "a profile that was never on off": () => engine.off("Release"),
      "a skill off": () => skill(false),
      "a skill on": () => skill(true),
      "All off": () => engine.allProfilesOff(),
    };
    const restore = {
      "Restore's list": () => ({ effects: [...new Set(engine.restorePlan().changes.flatMap(({ reason }) => reason ?? []))] }),
      Restore: () => ({ effects: engine.restore() }),
    };
    const found = () => ({ files: tree(at(folder)), custody: custody(home), lists: lists() });
    const before = found();
    assert.equal(before.custody !== undefined, own);
    assert.equal(before.lists.flat().includes("pd-retired"), listed);
    const once = `Packdeck could not open ${at(folder)} (EACCES), so it left Grok Build terminal's plugins and their settings as they are. Once you can open it, switch again.`;
    for (const asked of [steps, restore]) for (const deny of [denyRead, denyEntry]) for (const [name, step] of Object.entries(asked)) {
      const label = `${name}, ${deny.name}, own ${own}, a person's ${persons}, listed ${listed}`;
      closed([at(folder)], () => {
        const { effects } = step();
        const said = effects.filter((line) => line.includes("could not open") || NOT_PACKDECKS.test(line) || /permission denied/.test(line));
        assert.deepEqual(said.sort(), name in restore ? ["pd-daily", ...(listed ? ["pd-retired"] : [])].map((slug) => leftClosed(at(folder), "run Restore", slug)) : [once], label);
      }, deny);
      assert.deepEqual(found(), before, label);
    }
    const { effects } = engine.allProfilesOff();
    assert.equal(effects.some((line) => line.includes(at(person)) && NOT_PACKDECKS.test(line)), persons, "with the folder open Packdeck names a person's plugin again");
    engine.restore();
    assert.deepEqual([...tree(at(folder)).keys()], persons ? ["pd-release", "pd-release/mine.txt"] : [], "only a person's plugin is left");
    assert.ok(!fs.existsSync(at(".grok/config.toml")), "Restore takes back the settings file Packdeck made");
  }
});

// Intent: the same report, of being sent to look for a plugin nobody made. With no profile Packdeck looks for none there, so a
// line about the folder would send the person to it for nothing.
test("with no profile, a skill switch beside Grok Build's closed plugins folder says nothing about it", { skip }, (t) => {
  const { home, engine, snapshot } = agentFolders(t);
  const plugins = path.join(home, ".grok/plugins");
  fs.mkdirSync(plugins);
  snapshot();
  closed([plugins], () => {
    const { effects } = engine.toggleInstalledSkill({ packId: "installed:codex", relativePath: "deploy-checks", enabled: false });
    assert.deepEqual(effects.filter((line) => line.includes(plugins)), []);
  });
});

// The look before a switch cannot see a folder that closes while the switch runs. A profile that is on has to be written there,
// so the switch must still stop, as it does when the folder was closed before.
test("Grok Build's plugins folder that closes while a profile is switched on stops the switch, and nothing changes", { skip }, (t) => {
  let onWrite = () => {};
  const { home, engine, at, snapshot } = daily(t, false, release, { beforeWrite: () => onWrite() });
  const state = () => ({ agents: tree(home, ".packdeck"), on: snapshot().profiles.map((profile) => [profile.name, profile.on]) });
  const before = state();
  let reopen: (() => void) | undefined;
  onWrite = () => { reopen ??= denyRead(at(".grok/plugins")); };
  try {
    assert.throws(() => engine.on("Release"), { message: cannotCheck(at(".grok/plugins"), "Grok Build terminal") });
    assert.ok(reopen, "it closed during the switch");
  } finally {
    reopen?.();
  }
  assert.deepEqual(state(), before);
});

// The report behind this one: with only the skills folder of a copy closed, the check stopped counting that agent's duplicate
// and gave no warning, so a person read that the agent loads the skill once.
test("packdeck dedupe names a closed skills folder in a copy of a profile's plugin, and --fix takes the duplicates out everywhere else", { skip }, (t) => {
  for (const [copy, agent] of [[GROK, "Grok Build terminal"], [ANTIGRAVITY, "Antigravity"], [CODEX_VERSION, "Codex"]]) {
    const { home, at } = daily(t, true);
    const folder = `${copy}/skills`, env = fileOnlyEnv(home);
    const packdeck = (...args: string[]) => {
      const { status, stdout, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL("../src/bin.js", import.meta.url)), ...args], { env, encoding: "utf8", timeout: 30_000 });
      return { status, stderr, lines: stdout.split("\n").map((line) => line.trim()) };
    };
    const warning = `warning   [unreadable-path]: Packdeck could not open ${at(folder)} (EACCES), so it cannot check which skills ${agent} loads from there`;
    const published = at(`${OWN}/skills/sprint-notes/SKILL.md`), kept = () => tree(at(folder)), before = tree(home, ".packdeck"), copied = kept();
    closed([at(folder)], () => {
      const check = packdeck("dedupe");
      assert.deepEqual({ status: check.status, stderr: check.stderr, warnings: check.lines.filter((line) => line.startsWith("warning")) }, { status: 1, stderr: "", warnings: [warning] }, `dedupe beside ${folder}`);
      assert.ok(check.lines.some((line) => line.startsWith("duplicate [claude/skill]")), "the duplicates it can see are still listed");
    });
    assert.deepEqual(tree(home, ".packdeck"), before, `the check beside ${folder} changes no agent's file`);
    assert.ok(fs.existsSync(published));
    closed([at(folder)], () => {
      const fix = packdeck("dedupe", "--fix");
      assert.deepEqual({ status: fix.status, warnings: fix.lines.filter((line) => line.startsWith("warning")) }, { status: 0, warnings: [warning] }, `dedupe --fix beside ${folder}`);
      assert.ok(!fix.lines.some((line) => line.startsWith("duplicate [claude/skill]")), "it takes out the duplicate it can see");
    });
    assert.ok(!fs.existsSync(published), "the plugin in Packdeck's own folder goes without the skill");
    assert.deepEqual(kept(), copied, `the closed ${folder} stays as it was`);
  }
});

test("a file that cannot be read in a copy of a profile's plugin is warned of by its own name, and the app names no folder for it", { skip }, (t) => {
  const { at, snapshot } = daily(t, true);
  for (const file of [`${GROK}/skills/meeting-notes/SKILL.md`, `${GROK}/agents/tester.md`, `${CODEX_VERSION}/skills/meeting-notes/SKILL.md`]) closed([at(file)], () => {
    const { dedupe, unopenedFolders } = snapshot();
    assert.deepEqual({ warned: dedupe.warnings.map(({ message }) => message), unopenedFolders }, { warned: [`${at(file)} could not be read (EACCES)`], unopenedFolders: [] }, file);
  });
});

// Packdeck lists a plugin's subagents in its manifest once the person has one of them for that agent alone, and the check then
// looks each listed file up by name instead of listing the folder.
test("a closed subagents folder in a copy whose manifest lists its subagents is named too, and stops neither the check nor Deduplicate", { skip }, (t) => {
  const { at, snapshot, requests, engine } = daily(t, true);
  fs.copyFileSync(at("team/agents/review/security.md"), at(".claude/agents/security.md"));
  fs.mkdirSync(at(".gemini/config/agents"), { recursive: true });
  fs.copyFileSync(at("team/agents/tester.md"), at(".gemini/config/agents/tester.md"));
  requests["packdeck.dedupe"]({ fix: true });
  fs.cpSync(at(OWN), at(ANTIGRAVITY), { recursive: true });
  for (const [copy, manifest, only, folders] of [[OWN, ".claude-plugin/plugin.json", "agents/tester.md", ["agents"]], [ANTIGRAVITY, "plugin.json", "agents/review/security.md", ["agents", "agents/review"]]] as const) {
    assert.deepEqual(JSON.parse(fs.readFileSync(at(`${copy}/${manifest}`), "utf8")).agents, [`./${only}`], manifest);
    for (const folder of folders) for (const [how, deny] of Object.entries({ closed: denyRead, "listable only": denyEntry, "enterable only": denyList })) closed([at(`${copy}/${folder}`)], () => {
      const hides = how !== "enterable only", label = `${copy}/${folder}, ${how}`;
      const warned = hides ? [`${at(`${copy}/${only}`)} could not be read (EACCES)`] : [];
      const unread = (warnings: ReturnType<typeof engine.dedupe>["warnings"]) => warnings.filter(({ code }) => code === "unreadable-path").map(({ message }) => message);
      assert.deepEqual(unread(engine.dedupe().warnings), warned, `the check, ${label}`);
      assert.deepEqual(snapshot().unopenedFolders, hides ? [{ path: at(`${copy}/${folder}`), code: "EACCES", profilePlugin: true }] : [], `the app, ${label}`);
      if (copy === ANTIGRAVITY) assert.deepEqual(unread(requests["packdeck.dedupe"]({ fix: true }).warnings), warned, `Deduplicate, ${label}`);
    }, deny);
  }
});

// Intent: packdeck on, off, dedupe --fix and restore beside a closed Antigravity or Codex plugins folder must name each
// closed folder once in plain words across stdout and stderr combined without dropping unrelated warnings or JSON fields,
// and leave the closed folder untouched.
test("packdeck on, off, dedupe --fix and restore name a closed Antigravity or Codex plugins folder once in plain words across stdout and stderr", { skip }, (t) => {
  const runCli = (home: string, ...args: string[]) => spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../src/bin.js", import.meta.url)), ...args],
    { env: { PATH: process.env.PATH ?? "", HOME: home, PACKDECK_REGISTER_CLI: "0" }, encoding: "utf8", timeout: 30_000 },
  );
  for (const [folder, empty, deny] of [
    [ABOVE_ANTIGRAVITY, false, denyRead],
    [ABOVE_ANTIGRAVITY, true, denyRead],
    [ABOVE_CODEX[0], false, denyRead],
    [ABOVE_CODEX[1], false, denyRead],
    [ABOVE_CODEX[2], false, denyRead],
    [ABOVE_CODEX[2], false, denyList],
  ] as const) {
    for (const args of [["on", "Release"], ["off", "Daily"], ["dedupe", "--fix"], ["restore"]]) {
      const world = daily(t, true, release);
      if (empty) fs.rmSync(world.at(ANTIGRAVITY), { recursive: true, force: true });
      const target = world.at(folder);
      const before = tree(target);
      let result!: ReturnType<typeof runCli>;
      closed([target], () => { result = runCli(world.home, ...args); }, deny);
      assert.equal(result.status, 0, `${args.join(" ")} beside ${folder}: stderr=${result.stderr}`);
      const checkLines = (lines: string[], stream: string) => {
        const text = lines.join("\n");
        assert.doesNotMatch(text, /permission denied|lstat|readdir/i, `${args.join(" ")} beside ${folder} (${stream}): ${text}`);
        assert.doesNotMatch(text, /remove that copy|reinstall the plugin there/i, `${args.join(" ")} beside ${folder} (${stream}): ${text}`);
        const prefix = deny === denyList ? `Packdeck could not list ${target} (EACCES), so ` : `Packdeck could not open ${target} (EACCES), so `;
        const closedHits = lines.filter((line) => line.startsWith(prefix));
        assert.equal(closedHits.length, 1, `${args.join(" ")} beside ${folder} (${stream}): ${JSON.stringify(lines)}`);
        if (deny === denyList) assert.doesNotMatch(closedHits[0], /changed nothing there/i, closedHits[0]);
        if (deny === denyList && args[0] === "restore") {
          assert.ok(lines.some((line) => line.includes(path.join(target, "pd-daily", "0.0.0"))), text);
        } else {
          const hits = lines.filter((line) => line.includes(target));
          assert.equal(hits.length, 1, `${args.join(" ")} beside ${folder} (${stream}): ${JSON.stringify(hits)}`);
          assert.ok(!lines.some((line) => line.includes(`${target}${path.sep}`)), text);
        }
      };
      if (args[0] === "on" || args[0] === "off") {
        // on and off emit JSON on stdout (including effects) and print the human-readable notices on stderr.
        const parsed = JSON.parse(result.stdout) as { effects: string[] };
        checkLines(parsed.effects, "stdout JSON effects");
        checkLines(result.stderr.split("\n").map((line) => line.trim()).filter(Boolean), "stderr");
      } else {
        const combined = [result.stdout, result.stderr].filter(Boolean).join("\n");
        checkLines(combined.split("\n").map((line) => line.trim()).filter(Boolean), "stdout+stderr");
      }
      assert.deepEqual(tree(target), before, `${args.join(" ")} left ${folder} unchanged`);
    }
  }
  // restore --dry-run beside a closed Antigravity plugins folder names the folder's explanation once and gives each plugin row a short reason.
  {
    const world = daily(t, true, release);
    world.engine.on("Release");
    const target = world.at(ABOVE_ANTIGRAVITY);
    let preview!: ReturnType<typeof runCli>;
    closed([target], () => { preview = runCli(world.home, "restore", "--dry-run"); });
    assert.equal(preview.status, 0, preview.stderr);
    assert.doesNotMatch(`${preview.stdout}\n${preview.stderr}`, /permission denied|lstat|readdir/i, preview.stdout);
    assert.equal(preview.stdout.split(target).length - 1, 1, `expected 1 occurrence of ${target} in restore --dry-run:\n${preview.stdout}`);
    assert.equal(preview.stdout.split("Packdeck could not open it (EACCES)").length - 1, 1, preview.stdout);
    assert.equal(preview.stdout.split("its copy could not be checked, so Packdeck leaves it and its settings").length - 1, 2, preview.stdout);
  }
  // Unrelated warnings (broken symlinks and unreadable skills folders inside plugin copies) stay printed on stdout during dedupe --fix, while --json keeps structured warnings intact.
  const world = daily(t, true, release);
  const brokenLink = path.join(world.homes.claude, "skills", "broken-link");
  fs.symlinkSync(path.join(world.home, "missing-skill-target"), brokenLink);
  const codexCopySkills = world.at(`${CODEX}/0.0.0/skills`);
  assert.ok(fs.existsSync(codexCopySkills), "Codex copy holds a skills folder");
  const shut = [world.at(ABOVE_ANTIGRAVITY), codexCopySkills];
  let plain!: ReturnType<typeof runCli>;
  let json!: ReturnType<typeof runCli>;
  closed(shut, () => {
    plain = runCli(world.home, "dedupe", "--fix");
    json = runCli(world.home, "dedupe", "--fix", "--json");
  });
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /^Warnings: 2$/m, plain.stdout);
  assert.ok(plain.stdout.includes(`warning   [broken-symlink]: ${brokenLink}`), plain.stdout);
  assert.ok(plain.stdout.includes(`warning   [unreadable-path]: Packdeck could not open ${codexCopySkills} (EACCES)`), plain.stdout);
  const combined = `${plain.stdout}\n${plain.stderr}`;
  assert.equal(combined.split("\n").filter((line) => line.includes(world.at(ABOVE_ANTIGRAVITY))).length, 1, combined);
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout) as { warnings: Array<{ code: string; path?: string }>; applied?: { effects: string[] } };
  assert.ok(parsed.warnings.some((warn) => warn.code === "broken-symlink" && warn.path === brokenLink), json.stdout);
  assert.ok(parsed.warnings.some((warn) => warn.code === "unreadable-path" && warn.path === codexCopySkills), json.stdout);
  assert.ok(parsed.warnings.some((warn) => warn.code === "unreadable-path" && warn.path === world.at(ABOVE_ANTIGRAVITY)), "Antigravity plugins folder kept in JSON warnings");
  assert.ok(parsed.applied?.effects.some((line) => line.startsWith(`Packdeck could not open ${world.at(ABOVE_ANTIGRAVITY)} (EACCES), so `)), "Antigravity plugins folder in JSON applied.effects");
  // Also verify closing both Antigravity and Codex whole plugins folders together keeps each named once across stdout and stderr.
  const bothShut = [world.at(ABOVE_ANTIGRAVITY), world.at(ABOVE_CODEX[0])];
  let bothPlain!: ReturnType<typeof runCli>;
  closed(bothShut, () => { bothPlain = runCli(world.home, "dedupe", "--fix"); });
  assert.equal(bothPlain.status, 0, bothPlain.stderr);
  assert.match(bothPlain.stdout, /^Warnings: 1$/m, bothPlain.stdout);
  const bothCombined = `${bothPlain.stdout}\n${bothPlain.stderr}`;
  for (const folder of bothShut) {
    assert.equal(bothCombined.split("\n").filter((line) => line.includes(folder)).length, 1, `${folder}: ${bothCombined}`);
  }
  // When Antigravity's and Codex's homes are reached through links, dedupe --fix still names each resolved closed folder once across stdout and stderr.
  {
    const linked = daily(t, true, release);
    const dotfiles = linked.at("dotfiles");
    fs.mkdirSync(dotfiles, { recursive: true });
    const realGemini = path.join(dotfiles, "gemini");
    const realCodex = path.join(dotfiles, "codex");
    fs.renameSync(linked.at(".gemini"), realGemini);
    fs.renameSync(linked.at(".codex"), realCodex);
    fs.symlinkSync(realGemini, linked.at(".gemini"), "dir");
    fs.symlinkSync(realCodex, linked.at(".codex"), "dir");
    const resolvedGeminiPlugins = path.join(realGemini, "config", "plugins");
    const resolvedCodexPlugins = path.join(realCodex, "plugins");
    let linkedPlain!: ReturnType<typeof runCli>;
    let linkedJson!: ReturnType<typeof runCli>;
    closed([resolvedGeminiPlugins, resolvedCodexPlugins], () => {
      linkedPlain = runCli(linked.home, "dedupe", "--fix");
      linkedJson = runCli(linked.home, "dedupe", "--fix", "--json");
    });
    assert.equal(linkedPlain.status, 0, linkedPlain.stderr);
    assert.match(linkedPlain.stdout, /^Warnings: 0$/m, linkedPlain.stdout);
    const linkedCombined = `${linkedPlain.stdout}\n${linkedPlain.stderr}`;
    assert.doesNotMatch(linkedCombined, /could not be read|could not be listed|permission denied|lstat/i, linkedCombined);
    assert.ok(!linkedCombined.includes(linked.at(ABOVE_ANTIGRAVITY)), `linked Antigravity path repeated: ${linkedCombined}`);
    assert.ok(!linkedCombined.includes(linked.at(ABOVE_CODEX[0])), `linked Codex path repeated: ${linkedCombined}`);
    for (const resolved of [resolvedGeminiPlugins, resolvedCodexPlugins]) {
      const hits = linkedCombined.split("\n").map((line) => line.trim()).filter((line) => line.includes(resolved));
      assert.equal(hits.length, 1, `${resolved}: ${linkedCombined}`);
      assert.ok(hits[0].startsWith(`Packdeck could not open ${resolved} (EACCES), so `), hits[0]);
    }
    assert.equal(linkedJson.status, 0, linkedJson.stderr);
    const linkedParsed = JSON.parse(linkedJson.stdout) as { warnings: Array<{ code: string; path?: string; inEffects?: boolean }> };
    assert.ok(linkedParsed.warnings.some((warn) => warn.code === "unreadable-path" && warn.path === linked.at(ABOVE_ANTIGRAVITY) && warn.inEffects === true), linkedJson.stdout);
    assert.ok(linkedParsed.warnings.some((warn) => warn.code === "unreadable-path" && warn.path === linked.at(ABOVE_CODEX[0]) && warn.inEffects === true), linkedJson.stdout);
  }
});

// Intent: Undo and Restore must still protect unchecked Antigravity and Codex plugin settings while naming each closed
// plugins folder (including Claude Code's) once in plain words without removal advice, including when a later Restore write
// fails or when an enterable-only Codex cache allows removing a recorded install.
test("Undo, Restore with recorded Codex installs and closed Claude plugins folder keep safety guards and name each closed folder once in plain words", { skip }, (t) => {
  {
    const world = daily(t, true, release);
    fs.rmSync(world.at(ANTIGRAVITY), { recursive: true, force: true });
    const applied = world.engine.plugins.apply({ title: "Switch Daily off", operations: [{ op: "switch", id: "profile:Daily", enabled: false }] });
    const configPath = path.join(world.homes.gemini, "config.json");
    const before = JSON.parse(fs.readFileSync(configPath, "utf8")).plugins;
    const target = world.at(ABOVE_ANTIGRAVITY);
    let undone!: ReturnType<typeof world.engine.plugins.undo>;
    closed([target], () => { undone = world.engine.plugins.undo(applied.id); });
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, "utf8")).plugins, before, "Undo leaves Antigravity plugin settings unchanged");
    const hits = undone.effects.filter((line) => line.includes(target));
    assert.equal(hits.length, 1, undone.effects.join("\n"));
    assert.ok(hits[0].startsWith(`Packdeck could not open ${target} (EACCES), so `), hits[0]);
    assert.doesNotMatch(undone.effects.join("\n"), /permission denied|lstat/i);
  }
  {
    const world = daily(t, true, release);
    const applied = world.engine.plugins.apply({ title: "Switch Daily off", operations: [{ op: "switch", id: "profile:Daily", enabled: false }] });
    const target = world.at(ABOVE_CODEX[0]);
    let undone!: ReturnType<typeof world.engine.plugins.undo>;
    closed([target], () => { undone = world.engine.plugins.undo(applied.id); });
    const codexConfig = fs.readFileSync(path.join(world.homes.codex, "config.toml"), "utf8");
    assert.doesNotMatch(codexConfig, /\[plugins\."pd-daily@packdeck"\][\s\S]*?enabled\s*=\s*true/, "Undo does not turn an unchecked Codex plugin back on");
    const hits = undone.effects.filter((line) => line.includes(target));
    assert.equal(hits.length, 1, undone.effects.join("\n"));
    assert.ok(hits[0].startsWith(`Packdeck could not open ${target} (EACCES), so `), hits[0]);
    assert.doesNotMatch(undone.effects.join("\n"), /remove that copy|reinstall the plugin there/i);
  }
  {
    const world = daily(t, false, release);
    const sent: string[][] = [];
    const runner: CommandRunner = {
      run: (agent, args) => {
        if (agent === "codex") {
          sent.push(args);
          const slug = (args[2] ?? "").split("@")[0];
          const dest = path.join(world.homes.codex, "plugins", "cache", "packdeck", slug);
          if (args[1] === "add") {
            fs.cpSync(path.join(world.homes.packdeck, "generated", "marketplace", "plugins", slug), path.join(dest, "0.0.0"), { recursive: true });
          } else if (args[1] === "remove") {
            fs.rmSync(dest, { recursive: true, force: true });
          }
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    fs.rmSync(world.at(ABOVE_CODEX[0]), { recursive: true, force: true });
    fs.rmSync(world.at(ANTIGRAVITY), { recursive: true, force: true });
    const cliEngine = openEngine({ home: world.homes.packdeck, homes: world.homes, allowRoots: [world.home], registerWithCli: true, runner });
    cliEngine.on("Daily");
    cliEngine.on("Release");
    sent.length = 0;
    const target = world.at(ABOVE_CODEX[0]);
    let plan!: ReturnType<typeof cliEngine.restorePlan>;
    let first: string[] = [];
    let codexLeftovers: Parameters<NonNullable<Parameters<typeof cliEngine.restore>[1]>["leftovers"]>[0] | undefined;
    closed([target], () => {
      plan = cliEngine.restorePlan();
      first = cliEngine.restore(false, { leftovers: (detail) => { codexLeftovers = detail; } });
    });
    assert.ok(codexLeftovers, "Restore window summary names the closed Codex plugins folder");
    assert.deepEqual(codexLeftovers.folders.map(({ folder, removable }) => ({ folder, removable })), [{ folder: target, removable: false }], JSON.stringify(codexLeftovers));
    assert.deepEqual(codexLeftovers.other, [], JSON.stringify(codexLeftovers));
    assert.equal(codexLeftovers.details.filter((line) => line.includes(target)).length, 1, JSON.stringify(codexLeftovers));
    const folderRows = plan.changes.filter((change) => change.file === target);
    assert.equal(folderRows.length, 1, JSON.stringify(plan.changes));
    assert.match(folderRows[0].reason ?? "", /^Packdeck could not open it \(EACCES\), so /, JSON.stringify(folderRows[0]));
    const codexPluginRows = plan.changes.filter((change) => change.name.startsWith("Codex plugin pd-"));
    assert.equal(codexPluginRows.length, 2, JSON.stringify(plan.changes));
    for (const row of codexPluginRows) {
      assert.equal(row.reason, "its copy could not be checked, so Packdeck leaves it and its settings", JSON.stringify(row));
    }
    assert.deepEqual(sent, [], "Restore sends no codex remove while ~/.codex/plugins is closed");
    const hits = first.filter((line) => line.includes(target));
    assert.equal(hits.length, 1, first.join("\n"));
    assert.ok(hits[0].startsWith(`Packdeck could not open ${target} (EACCES), so `), hits[0]);
    assert.match(hits[0], /left the unchecked profile copies' Codex settings and records as they are/, hits[0]);
    assert.match(hits[0], /a later packdeck restore removes them only once Packdeck can open that folder and each copy is still the one Packdeck installed/, hits[0]);
    assert.ok(!first.some((line) => line.includes("Codex's copy of ")), first.join("\n"));
    const configPath = path.join(world.homes.codex, "config.toml");
    assert.match(fs.readFileSync(configPath, "utf8"), /pd-daily@packdeck/);
    assert.match(fs.readFileSync(configPath, "utf8"), /pd-release@packdeck/);
    const second = cliEngine.restore();
    assert.deepEqual(sent.map((args) => args.join(" ")).sort(), ["plugin remove pd-daily@packdeck", "plugin remove pd-release@packdeck"]);
    assert.ok(!second.some((line) => line.includes("could not open")), second.join("\n"));
  }
  {
    // Enterable-only cache/packdeck lets Restore remove a recorded Codex copy by name, so the audit reports only listing failure.
    const world = daily(t, false, release);
    const sent: string[][] = [];
    const runner: CommandRunner = {
      run: (agent, args) => {
        if (agent === "codex") {
          sent.push(args);
          const slug = (args[2] ?? "").split("@")[0];
          const dest = path.join(world.homes.codex, "plugins", "cache", "packdeck", slug);
          if (args[1] === "add") {
            fs.cpSync(path.join(world.homes.packdeck, "generated", "marketplace", "plugins", slug), path.join(dest, "0.0.0"), { recursive: true });
          } else if (args[1] === "remove") {
            fs.rmSync(dest, { recursive: true, force: true });
          }
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    fs.rmSync(world.at(ABOVE_CODEX[0]), { recursive: true, force: true });
    fs.rmSync(world.at(ANTIGRAVITY), { recursive: true, force: true });
    const cliEngine = openEngine({ home: world.homes.packdeck, homes: world.homes, allowRoots: [world.home], registerWithCli: true, runner });
    cliEngine.on("Daily");
    sent.length = 0;
    const cache = world.at(ABOVE_CODEX[2]);
    let notices: string[] = [];
    let listLeftovers: Parameters<NonNullable<Parameters<typeof cliEngine.restore>[1]>["leftovers"]>[0] | undefined;
    closed([cache], () => { notices = cliEngine.restore(false, { leftovers: (detail) => { listLeftovers = detail; } }); }, denyList);
    assert.deepEqual(sent, [["plugin", "remove", "pd-daily@packdeck"]]);
    const hits = notices.filter((line) => line.includes(cache));
    assert.equal(hits.length, 1, notices.join("\n"));
    assert.ok(hits[0].startsWith(`Packdeck could not list ${cache} (EACCES), so `), hits[0]);
    assert.doesNotMatch(hits[0], /changed nothing there/i, hits[0]);
    assert.ok(listLeftovers, "Restore window summary names an enterable-only cache folder");
    assert.deepEqual(listLeftovers.folders.map(({ folder, removable }) => ({ folder, removable })), [{ folder: cache, removable: false }], JSON.stringify(listLeftovers));
    assert.match(listLeftovers.folders[0].summary, /could not list/i, JSON.stringify(listLeftovers.folders[0]));
    assert.doesNotMatch(listLeftovers.folders[0].summary, /left it as it is/i, JSON.stringify(listLeftovers.folders[0]));
    assert.deepEqual(listLeftovers.other, [], JSON.stringify(listLeftovers));
  }
  {
    // Restore window summary names a closed Antigravity plugins folder once with removable: false and no child plugin paths.
    const world = daily(t, true, release);
    fs.rmSync(world.at(ABOVE_CODEX[0]), { recursive: true, force: true });
    world.engine.on("Release");
    const target = world.at(ABOVE_ANTIGRAVITY);
    let agyLeftovers: Parameters<NonNullable<Parameters<typeof world.engine.restore>[1]>["leftovers"]>[0] | undefined;
    closed([target], () => { world.engine.restore(false, { leftovers: (detail) => { agyLeftovers = detail; } }); });
    assert.ok(agyLeftovers, "Restore window summary names the closed Antigravity plugins folder");
    assert.equal(agyLeftovers.headline, "Restored settings, with 1 leftover folder.", JSON.stringify(agyLeftovers));
    assert.deepEqual(agyLeftovers.folders.map(({ folder, removable }) => ({ folder, removable })), [{ folder: target, removable: false }], JSON.stringify(agyLeftovers));
    assert.deepEqual(agyLeftovers.other, [], JSON.stringify(agyLeftovers));
    assert.equal(agyLeftovers.details.filter((line) => line.includes(target)).length, 1, JSON.stringify(agyLeftovers));
    assert.ok(!agyLeftovers.details.some((line) => line.includes(`${target}${path.sep}`)), JSON.stringify(agyLeftovers));
  }
  {
    // A later settings write failure during Restore must still name each closed folder once across collected notices and stillActive.
    let failOn: string | undefined;
    const world = daily(t, false, release);
    const sent: string[][] = [];
    const runner: CommandRunner = {
      run: (agent, args) => {
        if (agent === "codex") {
          sent.push(args);
          const slug = (args[2] ?? "").split("@")[0];
          const dest = path.join(world.homes.codex, "plugins", "cache", "packdeck", slug);
          if (args[1] === "add") {
            fs.cpSync(path.join(world.homes.packdeck, "generated", "marketplace", "plugins", slug), path.join(dest, "0.0.0"), { recursive: true });
          } else if (args[1] === "remove") {
            fs.rmSync(dest, { recursive: true, force: true });
          }
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    fs.rmSync(world.at(ABOVE_CODEX[0]), { recursive: true, force: true });
    fs.rmSync(world.at(ANTIGRAVITY), { recursive: true, force: true });
    const cliEngine = openEngine({
      home: world.homes.packdeck,
      homes: world.homes,
      allowRoots: [world.home],
      registerWithCli: true,
      runner,
      beforeWrite: (file) => { if (failOn && file === failOn) throw new Error("simulated write failure"); },
    });
    cliEngine.on("Daily");
    cliEngine.on("Release");
    failOn = Object.values(loadState(world.homes.packdeck).files).at(-1)!.path;
    const shut = [world.at(ABOVE_ANTIGRAVITY), world.at(ABOVE_CODEX[0])];
    let message = "";
    let errorDetail: { folders: Array<{ folder: string; removable: boolean }>; other: string[]; details: string[] } | undefined;
    closed(shut, () => {
      assert.throws(() => cliEngine.restore(), (error: unknown) => {
        assert.ok(error instanceof Error);
        message = error.message;
        errorDetail = (error as Error & { detail?: typeof errorDetail }).detail;
        return /simulated write failure/.test(message);
      });
    });
    for (const folder of shut) {
      assert.equal(message.split(folder).length - 1, 1, `${folder} repeated in Restore error: ${message}`);
    }
    assert.ok(errorDetail, "Restore write failure carries leftover summary detail");
    for (const folder of shut) {
      const rows = errorDetail.folders.filter((row) => row.folder === folder);
      assert.equal(rows.length, 1, `${folder} in error.detail.folders: ${JSON.stringify(errorDetail)}`);
      assert.equal(rows[0].removable, false, JSON.stringify(rows[0]));
      assert.ok(!errorDetail.folders.some((row) => row.folder.startsWith(`${folder}${path.sep}`)), JSON.stringify(errorDetail));
    }
    assert.deepEqual(errorDetail.other, [], JSON.stringify(errorDetail));
    assert.doesNotMatch(message, /permission denied|lstat/i, message);
    assert.match(message, /a later packdeck restore removes them only once Packdeck can open that folder/, message);
  }
  {
    // Direct stillActive callers (outside apply/cleanAll deduplication) also get one line per closed Codex plugins folder.
    const world = daily(t, true, release);
    const target = world.at(ABOVE_CODEX[0]);
    let lines: string[] = [];
    closed([target], () => { lines = stillActive(world.homes.packdeck, world.homes, []); });
    const hits = lines.filter((line) => line.includes(target));
    assert.equal(hits.length, 1, lines.join("\n"));
    assert.ok(hits[0].startsWith(`Packdeck could not open ${target} (EACCES), so `), hits[0]);
  }
  {
    const world = daily(t, true, release);
    const target = world.at(".claude/plugins");
    fs.mkdirSync(path.join(target, "cache", "packdeck"), { recursive: true });
    let effects: string[] = [];
    closed([target], () => { effects = world.engine.dedupe({ fix: true }).applied?.effects ?? []; });
    const hits = effects.filter((line) => line.includes(target));
    assert.equal(hits.length, 1, effects.join("\n"));
    assert.ok(hits[0].startsWith(`Packdeck could not open ${target} (EACCES), so `), hits[0]);
    assert.doesNotMatch(effects.join("\n"), /remove that copy|uninstall the plugin/i);
  }
});

// Intent: Restore reads Claude Code's own plugin and marketplace lists beside the copies, all in one folder, so closing that
// folder, or one above the copies, is one plain line too, and the lists are dealt with once the folder opens again.
test("Restore beside Claude Code's closed plugins or cache folder names it once in plain words and finishes its lists once it opens", { skip }, (t) => {
  const plugins = ".claude/plugins";
  for (const [folder, deny, lists] of [
    [plugins, denyRead, true],
    [plugins, denyEntry, true],
    [`${plugins}/cache`, denyRead, false],
    [`${plugins}/cache/packdeck`, denyRead, false],
    [`${plugins}/cache/packdeck`, denyEntry, false],
    [`${plugins}/cache/packdeck`, denyList, false],
  ] as const) {
    const world = daily(t, true, release);
    const target = world.at(folder);
    const marketplaces = world.at(`${plugins}/known_marketplaces.json`);
    fs.mkdirSync(world.at(`${plugins}/cache/packdeck/pd-daily/0.0.0`), { recursive: true });
    fs.writeFileSync(marketplaces, JSON.stringify({ packdeck: { source: { source: "directory", path: path.join(world.homes.packdeck, "generated", "marketplace") } } }));
    // Claude Code clears old copies by itself while it lists a plugin, so the copies matter only when it lists none.
    fs.writeFileSync(world.at(`${plugins}/installed_plugins.json`), JSON.stringify({ version: 2, plugins: lists ? { "pd-daily@packdeck": [{ scope: "user" }] } : {} }));
    const label = `${folder}, ${deny.name}`;
    let preview = "";
    let lines: string[] = [];
    let left: { folders: { folder: string; removable: boolean }[] } | undefined;
    closed([target], () => {
      preview = JSON.stringify(world.engine.restorePlan().changes);
      lines = world.engine.restore(false, { leftovers: (detail) => { left = detail; } });
    }, deny);
    const said = lines.join("\n");
    const hits = lines.filter((line) => line.includes(world.at(plugins)));
    assert.equal(hits.length, 1, `${label}: ${said}`);
    assert.ok(hits[0].startsWith(`Packdeck could not ${deny === denyList ? "list" : "open"} ${target} (EACCES), so `), hits[0]);
    assert.doesNotMatch(`${said}\n${preview}`, /permission denied|repair that file/, label);
    assert.deepEqual(left?.folders.filter((row) => row.folder.startsWith(world.at(plugins))).map((row) => [row.folder, row.removable]), [[target, false]], `${label}: ${JSON.stringify(left)}`);
    if (!lists) continue;
    assert.equal(preview.split(JSON.stringify(target).slice(1, -1)).length - 1, 1, `${label}: ${preview}`);
    assert.match(hits[0], /may still list Packdeck's plugins or marketplace; run packdeck restore again once Packdeck can open that folder$/);
    const again = world.engine.restore().join("\n");
    assert.match(again, /Claude Code still lists pd-daily@packdeck/, label);
    assert.deepEqual(JSON.parse(fs.readFileSync(marketplaces, "utf8")), {}, label);
  }
});

// Intent: packdeck parts and packdeck parts <profile> must still list whole closed Antigravity, Codex and Claude Code
// plugins/cache folders (while scoping a single profile's closed copy folder to that profile alone), and linked Codex or
// Claude Code plugin caches must keep their per-cache and per-plugin lines unchanged.
test("parts lists whole closed plugin folders for every profile while linked caches keep per-plugin lines", { skip }, (t) => {
  const unknownPlaces = (items: ReturnType<ReturnType<typeof daily>["engine"]["parts"]>) =>
    items.flatMap((item) => item.kind === "unknown" ? [...(item.activeIn ?? []), ...(item.oldCopies ?? [])] : []);
  for (const [folder, deny, claude] of [
    [ABOVE_ANTIGRAVITY, denyRead, false],
    [ABOVE_CODEX[0], denyRead, false],
    [ABOVE_CODEX[1], denyRead, false],
    [ABOVE_CODEX[2], denyRead, false],
    [ABOVE_CODEX[2], denyList, false],
    [".claude/plugins", denyRead, true],
  ] as const) {
    const world = daily(t, true, release);
    if (claude) fs.mkdirSync(world.at(".claude/plugins/cache/packdeck"), { recursive: true });
    const target = world.at(folder);
    closed([target], () => {
      for (const scope of [undefined, "Daily", "Release"] as const) {
        const places = unknownPlaces(world.engine.parts(scope));
        assert.equal(places.filter((place) => place === target).length, 1, `${folder} (${deny.name}) in parts(${scope ?? "all"}): ${JSON.stringify(places)}`);
      }
    }, deny);
  }
  // A single profile's closed copy folder appears for all packs and for that profile, not for an unrelated profile.
  {
    const world = daily(t, true, release);
    const target = world.at(CODEX);
    closed([target], () => {
      assert.ok(unknownPlaces(world.engine.parts()).includes(target), "all parts includes closed pd-daily copy");
      assert.ok(unknownPlaces(world.engine.parts("Daily")).includes(target), "Daily parts includes closed pd-daily copy");
      assert.ok(!unknownPlaces(world.engine.parts("Release")).includes(target), "Release parts omits closed pd-daily copy");
    });
  }
  // Linked Codex and Claude Code caches keep per-cache and per-plugin lines on switches and in packdeck parts <profile>.
  {
    const world = daily(t, true, release);
    const codexPlugins = world.at(ABOVE_CODEX[0]);
    const claudePlugins = world.at(".claude/plugins");
    fs.rmSync(codexPlugins, { recursive: true, force: true });
    fs.rmSync(claudePlugins, { recursive: true, force: true });
    const codexExt = world.at("codex-plugins-ext");
    const claudeExt = world.at("claude-plugins-ext");
    fs.mkdirSync(codexExt, { recursive: true });
    fs.mkdirSync(claudeExt, { recursive: true });
    fs.symlinkSync(codexExt, codexPlugins, "dir");
    fs.symlinkSync(claudeExt, claudePlugins, "dir");
    const codexCache = path.join(codexPlugins, "cache", "packdeck");
    const claudeCache = path.join(claudePlugins, "cache", "packdeck");
    const { effects } = world.engine.on("Release");
    for (const cache of [codexCache, claudeCache]) {
      for (const expected of [cache, path.join(cache, "pd-daily"), path.join(cache, "pd-release")]) {
        assert.ok(effects.some((line) => line.includes(expected)), `switch effects missing linked ${expected}:\n${effects.join("\n")}`);
      }
    }
    const dailyPlaces = unknownPlaces(world.engine.parts("Daily"));
    const releasePlaces = unknownPlaces(world.engine.parts("Release"));
    for (const cache of [codexCache, claudeCache]) {
      assert.ok(dailyPlaces.includes(path.join(cache, "pd-daily")), `Daily parts missing linked ${cache}/pd-daily: ${JSON.stringify(dailyPlaces)}`);
      assert.ok(releasePlaces.includes(path.join(cache, "pd-release")), `Release parts missing linked ${cache}/pd-release: ${JSON.stringify(releasePlaces)}`);
    }
  }
});

const CLAUDE = ".claude/plugins/cache/packdeck/pd-daily";
const COPY_ADVICE = /remove that copy|uninstall the plugin|reinstall the plugin|codex plugin remove|could not be checked, so Packdeck does not know/;
const readByNameIn = (copy: string) => [copy, `${copy}/.claude-plugin`, `${copy}/.codex-plugin`, `${copy}/hooks`];
const antigravityUnchecked = (folder: string) => path.basename(folder) === "plugins"
  ? `Packdeck could not open ${folder} (EACCES), so it changed nothing there and left Antigravity's settings for unchecked profile plugins as they are; any copy there may still run hooks or tool servers`
  : `Packdeck could not check ${folder}, since it cannot open it; the affected Antigravity plugin settings were left as they are, and it may still hold hooks or tool servers`;
const namesClosed = (line: string, folder: string) => line.startsWith(`Packdeck could not check ${folder}, since it cannot open it`)
  || line.startsWith(`Packdeck could not open ${folder} (EACCES), so `)
  || line.startsWith(`Packdeck could not list ${folder} (EACCES), so `);

// Intent: with a generated plugin copy that Codex, Claude Code, Antigravity or Packdeck itself keeps closed, turning a
// profile on or off, All off and Restore must name that closed folder or file once as what Packdeck could not check
// instead of printing a line for each part, and never tell the person to remove, uninstall or reinstall it because it is
// closed.
// Bounded check on the real engine: for Codex's, Claude Code's and Antigravity's copy, every folder closed three ways
// (denyRead, denyList, denyEntry) and every file closed with denyRead across switches, All off and Restore (with
// engine.parts() checked on the fully closed copy root); for Packdeck's own copy, the same folders and files across
// Restore (with engine.parts() on the fully closed copy root). Claude Code's cache copy stays in oldCopies rather than
// activeIn / still-active.
test("a switch, All off and Restore name any closed folder or file of Codex's, Claude Code's, Antigravity's or Packdeck's own plugin copy once, without removal advice", { skip }, (t) => {
  const agentCopies = [
    { name: "Codex", rel: `${CODEX}/0.0.0`, claude: false },
    { name: "Claude Code", rel: `${CLAUDE}/0.0.0`, claude: true },
    { name: "Antigravity", rel: ANTIGRAVITY, claude: false },
  ] as const;

  for (const { name: agent, rel, claude } of agentCopies) {
    const world = daily(t, true, release);
    const { home, engine, at } = world;
    // Keep only the agent copy under test beside Packdeck's own open folder so each assertion isolates that agent.
    for (const other of [ANTIGRAVITY, CODEX, CLAUDE]) {
      if (!rel.startsWith(other)) fs.rmSync(at(other), { recursive: true, force: true });
    }
    if (!fs.existsSync(at(rel))) fs.cpSync(at(OWN), at(rel), { recursive: true });
    // Keep an installed plugin entry for Claude Code so Restore exercises the copy audit without the 0-plugin GC note.
    if (claude) {
      fs.mkdirSync(at(".claude/plugins"), { recursive: true });
      fs.writeFileSync(at(".claude/plugins/installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "other@community": [{ scope: "user" }] } }));
    }
    const readByName = readByNameIn(rel);
    const files = [...tree(at(rel))].filter(([, text]) => text !== "<folder>").map(([file]) => `${rel}/${file}`);
    const places = [
      ...folderAndThoseIn(home, rel).flatMap((folder) => [denyRead, denyList, denyEntry].map((deny) => ({ place: folder, deny }))),
      ...files.map((file) => ({ place: file, deny: denyRead })),
    ];
    assert.ok(places.length > 20 && files.some((file) => file.endsWith("SKILL.md")), `${agent}: every folder and file is tried`);
    const rootSteps: Record<string, () => { effects: string[] }> = {
      "another profile on": () => engine.on("Release"),
      "the profile off": () => engine.off("Daily"),
      "the profile on": () => engine.on("Daily"),
      "the profile off, previewed": () => switchSet(world, "Daily", false),
      "the profile on, previewed": () => switchSet(world, "Daily", true),
      "All off": () => engine.allProfilesOff(),
    };
    const innerSteps = {
      "another profile on": rootSteps["another profile on"],
      "the profile off": rootSteps["the profile off"],
      "All off": rootSteps["All off"],
    };
    const restoreStep = { Restore: () => ({ effects: engine.restore() }) };
    const tries = [
      ...places.map((item) => ({ ...item, asked: item.place === rel ? rootSteps : innerSteps })),
      ...places.map((item) => ({ ...item, asked: restoreStep })),
    ];
    const templates = `${rel}/skills/meeting-notes/templates`;
    for (const { place, deny, asked } of tries) {
      // The copy audit lists skill folders but only reads SKILL.md, so an unreadable template or listable-only templates folder stays clean.
      const readAll = (deny === denyList && readByName.includes(place)) || place === `${templates}/weekly.md` || (place === templates && deny === denyEntry);
      closed([at(place)], () => {
        if (place === rel && deny === denyRead && asked === rootSteps) {
          for (const [profile, expects] of [[undefined, true], ["Daily", true], ["Release", false]] as const) {
            const unknown = engine.parts(profile).filter((part) => part.kind === "unknown");
            assert.deepEqual(
              unknown,
              expects
                ? [claude
                  ? { id: "a file or folder Packdeck cannot open", kind: "unknown", oldCopies: [at(place)] }
                  : { id: "a file or folder Packdeck cannot open", kind: "unknown", status: "still-active", activeIn: [at(place)] }]
                : [],
              `${agent} parts(${profile ?? "all"})`,
            );
          }
          // Claude Code's closed cache copy must never count as active in partSummaries either.
          if (claude) {
            const summaries = engine.mcpSnapshot().partSummaries;
            assert.deepEqual(summaries.filter((row) => row.activeIn?.some((where) => where.startsWith(at(".claude/plugins/cache/packdeck")))), [], "Claude cache never activeIn");
            assert.ok(summaries.some((row) => row.kind === "unknown" && row.oldCopies?.includes(at(place))), "Claude cache in oldCopies");
          }
        }
        for (const [stepName, step] of Object.entries(asked)) {
          const label = `${agent} ${stepName} beside ${place}, ${deny.name}`;
          const { effects } = step();
          const about = effects.filter((line) => line.includes(at(rel)));
          assert.deepEqual(about.filter((line) => COPY_ADVICE.test(line)), [], `${label}:\n${about.join("\n")}`);
          const checked = about.filter((line) => line.includes("Packdeck could not check "));
          assert.deepEqual(checked, readAll ? [] : [unchecked(at(place))], `${label}:\n${about.join("\n")}`);
          // In Restore, a copy with an unopened part must never get removal advice on its readable rows either.
          if (stepName === "Restore" && !readAll) {
            assert.deepEqual(about.filter((line) => /remove it to take it out/.test(line)), [], `${label}:\n${about.join("\n")}`);
          }
        }
      }, deny);
    }
  }

  // Packdeck's own generated plugin folder closed on Restore: names the closed place once instead of 17 'could not be checked' lines.
  const world = daily(t, true, release);
  const { home, engine, at } = world;
  for (const other of [ANTIGRAVITY, CODEX, CLAUDE]) fs.rmSync(at(other), { recursive: true, force: true });
  const readByName = readByNameIn(OWN);
  const ownFiles = [...tree(at(OWN))].filter(([, text]) => text !== "<folder>").map(([file]) => `${OWN}/${file}`);
  const ownPlaces = [
    ...folderAndThoseIn(home, OWN).flatMap((folder) => [denyRead, denyList, denyEntry].map((deny) => ({ place: folder, deny }))),
    ...ownFiles.map((file) => ({ place: file, deny: denyRead })),
  ];
  assert.ok(ownPlaces.length > 20, "every folder and file of Packdeck's own copy is tried");
  const ownTemplates = `${OWN}/skills/meeting-notes/templates`;
  for (const { place, deny } of ownPlaces) {
    const readAll = (deny === denyList && readByName.includes(place)) || place === `${ownTemplates}/weekly.md` || (place === ownTemplates && deny === denyEntry);
    closed([at(place)], () => {
      if (place === OWN && deny === denyRead) {
        for (const [profile, expects] of [[undefined, true], ["Daily", true], ["Release", false]] as const) {
          const unknown = engine.parts(profile).filter((part) => part.kind === "unknown");
          assert.deepEqual(
            unknown,
            expects ? [{ id: "a file or folder Packdeck cannot open", kind: "unknown", status: "still-active", activeIn: [at(place)] }] : [],
            `own parts(${profile ?? "all"})`,
          );
        }
      }
      const effects = engine.restore();
      const about = effects.filter((line) => line.includes(at(OWN)));
      const label = `own Restore beside ${place}, ${deny.name}`;
      assert.deepEqual(about.filter((line) => COPY_ADVICE.test(line) || /remove it to take it out/.test(line)), [], `${label}:\n${about.join("\n")}`);
      assert.deepEqual(about.filter((line) => line.includes("Packdeck could not check ")), readAll ? [] : [unchecked(at(place))], `${label}:\n${about.join("\n")}`);
    }, deny);
  }
  assert.deepEqual(engine.restore().filter((line) => line.includes(at(OWN))), [], "Restore cleans Packdeck's own folder once it opens");
});

// Intent: closed plain parent folders of Codex's, Claude Code's, Antigravity's and Packdeck's own copies must be named once
// as unchecked rather than repeating per-profile removal advice or 'copies Packdeck cannot list' lines.
test("beside a closed parent folder of Codex's, Claude Code's, Antigravity's or Packdeck's own copies, switches, All off, Restore and parts name that folder once", { skip }, (t) => {
  const cases: { label: string; folder: string; claude: boolean; forAllProfiles: boolean; modes: Array<typeof denyRead>; restoreOnly?: boolean; antigravity?: boolean }[] = [
    { label: "Codex slug folder", folder: CODEX, claude: false, forAllProfiles: false, modes: [denyRead, denyEntry, denyList] },
    { label: "Codex cache", folder: ".codex/plugins/cache/packdeck", claude: false, forAllProfiles: true, modes: [denyRead, denyEntry, denyList] },
    { label: "Codex plugins/cache", folder: ".codex/plugins/cache", claude: false, forAllProfiles: true, modes: [denyRead, denyEntry] },
    { label: "Codex plugins", folder: ".codex/plugins", claude: false, forAllProfiles: true, modes: [denyRead, denyEntry] },
    { label: "Claude slug folder", folder: CLAUDE, claude: true, forAllProfiles: false, modes: [denyRead, denyEntry, denyList] },
    { label: "Claude cache", folder: ".claude/plugins/cache/packdeck", claude: true, forAllProfiles: true, modes: [denyRead, denyEntry, denyList] },
    { label: "Claude plugins/cache", folder: ".claude/plugins/cache", claude: true, forAllProfiles: true, modes: [denyRead, denyEntry] },
    { label: "Claude plugins", folder: ".claude/plugins", claude: true, forAllProfiles: true, modes: [denyRead, denyEntry] },
    { label: "Antigravity plugins", folder: ".gemini/config/plugins", claude: false, forAllProfiles: true, modes: [denyRead, denyEntry], antigravity: true },
    { label: "Packdeck own plugins", folder: ".packdeck/generated/marketplace/plugins", claude: false, forAllProfiles: true, modes: [denyRead, denyEntry, denyList], restoreOnly: true },
  ];
  for (const item of cases) {
    for (const deny of item.modes) {
      const world = daily(t, true, release);
      const { engine, at } = world;
      for (const other of [ANTIGRAVITY, CODEX, CLAUDE]) fs.rmSync(at(other), { recursive: true, force: true });
      if (item.folder.startsWith(".codex/")) fs.cpSync(at(OWN), at(`${CODEX}/0.0.0`), { recursive: true });
      if (item.folder.startsWith(".claude/")) fs.cpSync(at(OWN), at(`${CLAUDE}/0.0.0`), { recursive: true });
      if (item.folder.startsWith(".gemini/")) fs.cpSync(at(OWN), at(ANTIGRAVITY), { recursive: true });
      const target = at(item.folder);
      closed([target], () => {
        for (const [profile, expects] of [[undefined, true], ["Daily", true], ["Release", item.forAllProfiles]] as const) {
          const unknown = engine.parts(profile).filter((part) => part.kind === "unknown");
          assert.equal(unknown.length, expects ? 1 : 0, `${item.label} (${deny.name}) parts(${profile ?? "all"})`);
          if (expects) {
            assert.match(unknown[0].id, /^(?:a file or folder Packdeck cannot open|copies Packdeck cannot (?:check, since the folder could not be opened|list))$/);
            assert.deepEqual(unknown[0].oldCopies, item.claude ? [target] : undefined);
            assert.deepEqual(unknown[0].activeIn, item.claude ? undefined : [target]);
            assert.equal(unknown[0].status, item.claude ? undefined : "still-active");
          }
        }
        const steps = item.restoreOnly
          ? { Restore: () => engine.restore() }
          : {
            "Release on": () => engine.on("Release").effects,
            "Daily off": () => engine.off("Daily").effects,
            "All off": () => engine.allProfilesOff().effects,
            Restore: () => engine.restore(),
          };
        for (const [stepName, step] of Object.entries(steps)) {
          const effects = step();
          const label = `${item.label} (${deny.name}) ${stepName}`;
          const auditLines = effects.filter((line) =>
            line.includes("Packdeck could not check ")
            || line.includes("copies Packdeck cannot ")
            || line.includes("Antigravity's copy at ")
            || (/EACCES|permission denied/i.test(line)
              && !(item.folder === ".claude/plugins" && stepName === "Restore" && /installed_plugins\.json|known_marketplaces\.json/.test(line))
              && !(item.restoreOnly && line.startsWith("Packdeck did not look for plugins of deleted profiles")))
            || COPY_ADVICE.test(line),
          );
          assert.equal(auditLines.length, 1, `${label}:\n${effects.join("\n")}`);
          assert.ok(namesClosed(auditLines[0], target), `${label}: ${auditLines[0]}`);
          assert.doesNotMatch(auditLines[0], COPY_ADVICE, label);
          if (item.antigravity) assert.equal(auditLines[0], antigravityUnchecked(target), label);
        }
      }, deny);
    }
  }
});

// The one line stands only for what is closed: broken files, impossible names, symlinks inside the copy (even to a closed
// target or to itself) and linked cache/plugins folders keep their existing lines and advice.
test("beside a closed folder in Codex's, Claude Code's or Antigravity's copy, broken files, links and linked parents keep their own lines", { skip }, (t) => {
  for (const { name: agent, rel, advice } of [
    { name: "Codex", rel: `${CODEX}/0.0.0`, advice: "; remove that copy or reinstall the plugin there to take it out" },
    { name: "Claude Code", rel: `${CLAUDE}/0.0.0`, advice: "; remove that copy, or uninstall the plugin in Claude Code and install it again, to take it out" },
    { name: "Antigravity", rel: ANTIGRAVITY, advice: " could not be checked, so Packdeck does not know what it holds" },
  ]) {
    const { engine, at } = daily(t, true);
    for (const other of [ANTIGRAVITY, CODEX, CLAUDE]) fs.rmSync(at(other), { recursive: true, force: true });
    fs.cpSync(at(OWN), at(rel), { recursive: true });
    const broken = at(`${rel}/.mcp.json`);
    fs.writeFileSync(broken, "{");
    const manifest = at(`${rel}/.claude-plugin/plugin.json`);
    const missing = `${"changed-files-".repeat(25)}.json`;
    fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, "utf8")), mcpServers: `./${missing}` }));
    const expectUnread = (what: string, where: string) => agent === "Antigravity" ? `${what} at ${where}${advice}` : `${what} is still in ${where}${advice}`;
    closed([at(`${rel}/skills`)], () => {
      const { effects } = engine.off("Daily");
      const about = effects.filter((line) => line.includes(at(rel)) && !line.startsWith("Antigravity's copy at "));
      assert.deepEqual(about, [
        ...[broken, at(`${rel}/${missing}`)].map((file) => expectUnread("hooks or tool servers Packdeck cannot read", file)),
        unchecked(at(`${rel}/skills`)),
        ...(agent === "Claude Code" ? [] : [
          agent === "Antigravity"
            ? `a plugin manifest that points an agent elsewhere than Packdeck writes is still in ${manifest}; Antigravity may still use it`
            : `a plugin manifest that points an agent elsewhere than Packdeck writes is still in ${manifest}${advice}`,
        ]),
      ], `${agent} broken beside closed`);
    });

    // Links inside the copy keep the same unreadable lines whether they point to an open folder, a closed folder or itself.
    const world2 = daily(t, true);
    for (const other of [ANTIGRAVITY, CODEX, CLAUDE]) fs.rmSync(world2.at(other), { recursive: true, force: true });
    fs.cpSync(world2.at(OWN), world2.at(rel), { recursive: true });
    const hooks = world2.at(`${rel}/hooks`);
    const elsewhere = world2.at("elsewhere/hooks");
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.rmSync(hooks, { recursive: true });
    for (const [what, to, shut] of [["an open folder", elsewhere, []], ["a closed folder", elsewhere, [elsewhere]], ["itself", hooks, []]] as const) {
      fs.symlinkSync(to, hooks);
      closed([...shut], () => {
        const { effects } = world2.engine.off("Daily");
        const about = effects.filter((line) => line.includes(world2.at(rel)) && !line.startsWith("Antigravity's copy at "));
        assert.deepEqual(about, ["hooks.json", "codex-hooks.json"].map((file) => expectUnread("hooks or tool servers Packdeck cannot read", path.join(hooks, file))), `${agent} symlink to ${what}`);
      });
      fs.unlinkSync(hooks);
    }
  }

  // A linked plugins folder pointing to a closed folder is still reported as a link, never as a plain closed folder.
  for (const agentDir of [".codex", ".claude"]) {
    const { engine, at } = daily(t, true);
    for (const other of [ANTIGRAVITY, CODEX, CLAUDE]) fs.rmSync(at(other), { recursive: true, force: true });
    const outside = at("outside-plugins");
    fs.mkdirSync(outside, { recursive: true });
    const link = at(`${agentDir}/plugins`);
    fs.rmSync(link, { recursive: true, force: true });
    fs.symlinkSync(outside, link);
    closed([outside], () => {
      const { effects } = engine.off("Daily");
      assert.ok(effects.some((line) => line.includes("copies Packdeck cannot check, since a folder on the way to them is a link or cannot be read") && line.includes(link)), `${agentDir}:\n${effects.join("\n")}`);
      assert.deepEqual(effects.filter((line) => line.includes("Packdeck could not check ")), [], `${agentDir} link not called unopened`);
    });
  }
});

// Intent: safety invariants — a failed allowPart keeps the yes on record beside a closed copy of Codex, Claude Code or
// Antigravity (naming it once), and Undo keeps Codex/Antigravity plugins off when their copy or a parent folder above
// their cache is closed.
test("approval rollback and Undo keep safety holds beside closed Codex, Claude Code and Antigravity copies and closed parent folders", { skip }, (t) => {
  for (const rel of [`${CODEX}/0.0.0`, `${CLAUDE}/0.0.0`, ANTIGRAVITY]) {
    let full = false;
    const { engine, homes, at } = daily(t, true, undefined, { beforeWrite: (file) => {
      if (!full || !file.endsWith(path.join(".claude", "settings.json"))) return;
      full = false;
      throw new Error("no space left on device");
    } });
    for (const other of [ANTIGRAVITY, CODEX, CLAUDE]) fs.rmSync(at(other), { recursive: true, force: true });
    fs.cpSync(at(OWN), at(rel), { recursive: true });
    const hook = engine.parts().find((part) => part.kind === "hook") as { id: string; hash: string };
    const recorded = () => fs.readFileSync(path.join(homes.packdeck, "approvals.json"), "utf8").includes(hook.id);
    const allow = () => {
      full = true;
      let said = "";
      assert.throws(() => engine.allowPart(hook.id, hook.hash), (error: Error) => { said = error.message; return true; });
      return said;
    };
    engine.denyPart(hook.id);
    closed([at(rel)], () => assert.equal(allow(), `no space left on device; the yes stays recorded while these copies hold it: ${unchecked(at(rel))}`), denyRead);
    assert.equal(recorded(), true, `yes stays recorded beside closed ${rel}`);
  }

  for (const shut of [`${CODEX}/0.0.0`, CODEX, ".codex/plugins/cache/packdeck", ".codex/plugins/cache", ".codex/plugins"]) {
    const world = daily(t, true);
    const { engine, at } = world;
    fs.rmSync(at(ANTIGRAVITY), { recursive: true, force: true });
    switchSet(world, "Daily", false);
    const codexConfig = at(".codex/config.toml");
    assert.match(fs.readFileSync(codexConfig, "utf8"), /\[plugins\."pd-daily@packdeck"\][\s\S]*enabled = false/);
    closed([at(shut)], () => {
      const undone = engine.plugins.undo();
      assert.ok(undone.effects.includes("Codex: left pd-daily off because its installed copy still holds withdrawn parts or could not be checked"), `${shut}:\n${undone.effects.join("\n")}`);
      assert.match(fs.readFileSync(codexConfig, "utf8"), /\[plugins\."pd-daily@packdeck"\][\s\S]*enabled = false/, `${shut}: Codex stayed off`);
    });
  }

  for (const shut of [ANTIGRAVITY, ".gemini/config/plugins"]) {
    const world = daily(t, true);
    const { engine, at } = world;
    for (const other of [ANTIGRAVITY, CODEX, CLAUDE]) fs.rmSync(at(other), { recursive: true, force: true });
    switchSet(world, "Daily", false);
    fs.cpSync(at(OWN), at(ANTIGRAVITY), { recursive: true });
    const agyConfig = at(".gemini/config/config.json");
    assert.equal(JSON.parse(fs.readFileSync(agyConfig, "utf8")).plugins["pd-daily"].enabled, false);
    closed([at(shut)], () => {
      const undone = engine.plugins.undo();
      assert.equal(JSON.parse(fs.readFileSync(agyConfig, "utf8")).plugins["pd-daily"].enabled, false, `${shut}: Antigravity stayed off`);
      if (shut === ".gemini/config/plugins") {
        assert.deepEqual(
          undone.effects.filter((line) => line.includes("Packdeck could not check ") || line.includes("Antigravity's copy at ") || /EACCES|permission denied/i.test(line)),
          [antigravityUnchecked(at(shut))],
          `${shut}:\n${undone.effects.join("\n")}`,
        );
      } else {
        assert.ok(undone.effects.some((line) => line.includes("Antigravity's copy at ") && line.includes("is not the one Packdeck installed")), `${shut}:\n${undone.effects.join("\n")}`);
        assert.deepEqual(undone.effects.filter((line) => line.includes("Packdeck could not check ")), [unchecked(at(shut))], `${shut}:\n${undone.effects.join("\n")}`);
      }
    });
  }
});

// Intent: with agent commands on, closing a recorded Codex plugin's cache folder or a parent keeps the refusal stop
// without writing or sending commands, names the closed folder once, and never advises running codex plugin remove.
test("with agent commands on, a closed Codex cache folder or parent refuses switches and installs without removal advice", { skip }, (t) => {
  const sent: string[][] = [];
  let onCodexRun: ((args: string[]) => void) | undefined;
  const setup = () => {
    const world = agentFolders(t, {
      registerWithCli: true,
      runner: {
        run: (agent, args) => {
          if (agent === "codex") {
            sent.push(args);
            const result = codexStandIn(world.homes, args);
            onCodexRun?.(args);
            return result;
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    });
    const at = (file: string) => path.join(world.home, file);
    world.skill("team/skills/sprint-notes", "Writes the notes of a sprint");
    world.snapshot();
    world.engine.createProfile("Daily");
    world.engine.addToProfile("Daily", world.engine.add(at("team")).id);
    world.engine.createProfile("Release");
    world.engine.addToProfile("Release", "installed:grok", "release-notes");
    world.engine.on("Daily");
    return { ...world, at };
  };

  for (const { folder, modes } of [
    { folder: CODEX, modes: [denyRead, denyList, denyEntry] },
    { folder: ".codex/plugins/cache/packdeck", modes: [denyRead, denyEntry] },
    { folder: ".codex/plugins/cache", modes: [denyRead, denyEntry] },
    { folder: ".codex/plugins", modes: [denyRead, denyEntry] },
  ]) {
    for (const deny of modes) {
      sent.length = 0;
      const { engine, at } = setup();
      const target = at(folder);
      const config = at(".codex/config.toml");
      const before = fs.readFileSync(config, "utf8");
      sent.length = 0;
      closed([target], () => {
        const expected = `Packdeck could not check ${target}, since it cannot open it`;
        const check = engine.plugins.check({ operations: [{ op: "switch", id: "profile:Daily", enabled: false }] });
        assert.equal(check.refusals.length, 1, `${folder} (${deny.name}) check refusals`);
        assert.ok(check.refusals[0].text.includes(expected), check.refusals[0].text);
        assert.doesNotMatch(check.refusals[0].text, COPY_ADVICE, check.refusals[0].text);
        for (const [stepName, run] of [
          ["previewed switch", () => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: false }] })],
          ["Daily off", () => engine.off("Daily")],
          ["Release on", () => engine.on("Release")],
          ["All off", () => engine.allProfilesOff()],
        ] as const) {
          assert.throws(
            run,
            (error: Error) => error.message.includes(expected) && !COPY_ADVICE.test(error.message),
            `${folder} (${deny.name}) ${stepName}`,
          );
        }
        assert.deepEqual(sent, [], `${folder} (${deny.name}) sends no codex command`);
        assert.equal(fs.readFileSync(config, "utf8"), before, `${folder} (${deny.name}) writes nothing to Codex config`);
      }, deny);
      assert.doesNotThrow(() => engine.off("Daily"), `${folder} (${deny.name}) recovers once opened`);
      assert.doesNotThrow(() => engine.restore(), `${folder} (${deny.name}) restores once opened`);
    }
  }

  for (const closeAtRead of [1, 2] as const) {
    sent.length = 0;
    const { engine, at } = setup();
    engine.off("Daily");
    const cache = at(CODEX);
    const read = fs.readFileSync;
    let reads = 0;
    let reopen: (() => void) | undefined;
    // Remove the cached copy before the switch so assertCodexCopiesOwned sees none, then recreate and close it during registerCodex.
    fs.rmSync(cache, { recursive: true, force: true });
    const spy = t.mock.method(fs, "readFileSync", (target: fs.PathOrFileDescriptor, options?: unknown) => {
      const value = read(target, options as never);
      const stack = new Error().stack ?? "";
      if (stack.includes("readCodexSettings") && stack.includes("registerCodex") && ++reads === closeAtRead) {
        fs.mkdirSync(path.join(cache, "0.0.0"), { recursive: true });
        reopen = denyRead(cache);
      }
      return value;
    });
    sent.length = 0;
    try {
      const { effects } = engine.on("Daily");
      assert.equal(reads, closeAtRead, `branch ${closeAtRead} triggered`);
      assert.deepEqual(sent, [], `branch ${closeAtRead} did not run codex plugin add`);
      const checked = effects.filter((line) => line.includes("Packdeck could not check ") || COPY_ADVICE.test(line));
      assert.deepEqual(checked, [`Packdeck could not check ${cache}, since it cannot open it; Packdeck did not install pd-daily@packdeck over it, and it may still hold hooks or tool servers`], `branch ${closeAtRead}:\n${effects.join("\n")}`);
    } finally {
      spy.mock.restore();
      reopen?.();
    }
  }

  {
    sent.length = 0;
    let reopen: (() => void) | undefined;
    const { engine, at } = setup();
    engine.off("Daily");
    const cache = at(CODEX);
    fs.rmSync(cache, { recursive: true, force: true });
    onCodexRun = (args) => {
      if (args[1] === "add") reopen = denyRead(cache);
    };
    sent.length = 0;
    try {
      const { effects } = engine.on("Daily");
      assert.deepEqual(sent, [["plugin", "add", "pd-daily@packdeck"]], "post-install branch ran codex plugin add");
      const checked = effects.filter((line) => line.includes("Packdeck could not check ") || COPY_ADVICE.test(line));
      assert.deepEqual(checked, [`Codex: installed pd-daily@packdeck, but Packdeck could not check ${cache}, since it cannot open it, so Packdeck could not record that copy and switches nothing with agent commands on while it stays closed; it may still hold hooks or tool servers, and once you can open it, try again so Packdeck can check it`], `post-install:\n${effects.join("\n")}`);
    } finally {
      onCodexRun = undefined;
      reopen?.();
    }
    // Because no version identity could be recorded while the cache was closed, reopening still trips the ownership check.
    assert.throws(() => engine.off("Daily"), /this Packdeck library cannot verify it installed that copy.*codex plugin remove pd-daily@packdeck/);
  }

  for (const kind of ["file", "symlink", "foreign"] as const) {
    sent.length = 0;
    const { engine, at } = setup();
    const cache = at(CODEX);
    let reopen: (() => void) | undefined;
    try {
      if (kind === "file") {
        fs.rmSync(cache, { recursive: true, force: true });
        fs.writeFileSync(cache, "not a folder");
      } else if (kind === "symlink") {
        const outside = at("codex-outside-plugins");
        fs.mkdirSync(outside, { recursive: true });
        fs.rmSync(at(".codex/plugins"), { recursive: true, force: true });
        fs.symlinkSync(outside, at(".codex/plugins"));
        reopen = denyRead(outside);
      } else {
        const moved = at("codex-moved-version");
        fs.renameSync(path.join(cache, "0.0.0"), moved);
        fs.cpSync(moved, path.join(cache, "0.0.0"), { recursive: true });
        fs.rmSync(moved, { recursive: true, force: true });
      }
      assert.throws(() => engine.off("Daily"), /codex plugin remove pd-daily@packdeck/, `${kind} keeps removal advice`);
    } finally {
      reopen?.();
    }
  }
});

// Intent: in a hook-less generated Codex copy, closing an empty hooks folder or hooks/hooks.json must not flag
// .codex-plugin/plugin.json with removal advice, while a readable broken hooks file or symlinked hooks folder still does.
test("a closed empty hooks folder in a hook-less Codex copy names only hooks without flagging the Codex manifest", { skip }, (t) => {
  const makeHookless = () => {
    const world = agentFolders(t);
    const at = (file: string) => path.join(world.home, file);
    world.skill("team/skills/sprint-notes", "Writes the notes of a sprint");
    world.snapshot();
    world.engine.createProfile("Daily");
    world.engine.addToProfile("Daily", world.engine.add(at("team")).id);
    release(world.engine);
    world.engine.on("Daily");
    const copy = at(`${CODEX}/0.0.0`);
    fs.cpSync(at(OWN), copy, { recursive: true });
    return { ...world, at, copy };
  };

  for (const { label, setup, shut, modes } of [
    {
      label: "closed empty hooks folder",
      setup: (copy: string) => fs.mkdirSync(path.join(copy, "hooks"), { recursive: true }),
      shut: (copy: string) => path.join(copy, "hooks"),
      modes: [denyRead, denyEntry],
    },
    {
      label: "closed hooks/hooks.json",
      setup: (copy: string) => {
        fs.mkdirSync(path.join(copy, "hooks"), { recursive: true });
        fs.writeFileSync(path.join(copy, "hooks", "hooks.json"), "{}\n");
      },
      shut: (copy: string) => path.join(copy, "hooks", "hooks.json"),
      modes: [denyRead],
    },
  ]) {
    for (const deny of modes) {
      const { engine, copy } = makeHookless();
      setup(copy);
      const target = shut(copy);
      closed([target], () => {
        for (const [stepName, run] of [
          ["Release on", () => engine.on("Release").effects],
          ["Daily off", () => engine.off("Daily").effects],
          ["All off", () => engine.allProfilesOff().effects],
          ["Restore", () => engine.restore()],
        ] as const) {
          const effects = run();
          const about = effects.filter((line) => line.includes(copy));
          assert.deepEqual(about, [unchecked(target)], `${label} (${deny.name}) ${stepName}:\n${about.join("\n")}`);
          assert.deepEqual(about.filter((line) => COPY_ADVICE.test(line)), [], `${label} (${deny.name}) ${stepName} no advice`);
        }
      }, deny);
    }
  }

  for (const kind of ["broken", "symlink"] as const) {
    const { engine, at, copy } = makeHookless();
    const hooks = path.join(copy, "hooks");
    const outside = at("outside-hooks");
    let reopen: (() => void) | undefined;
    try {
      if (kind === "broken") {
        fs.mkdirSync(hooks, { recursive: true });
        fs.writeFileSync(path.join(hooks, "hooks.json"), "{");
      } else {
        fs.mkdirSync(outside, { recursive: true });
        fs.symlinkSync(outside, hooks);
        reopen = denyRead(outside);
      }
      const { effects } = engine.off("Daily");
      const manifest = path.join(copy, ".codex-plugin", "plugin.json");
      assert.ok(effects.some((line) => line.includes(manifest) && line.includes("points an agent elsewhere")), `${kind}:\n${effects.join("\n")}`);
    } finally {
      reopen?.();
    }
  }
});

// Intent: closing a recorded Antigravity copy (or a part inside it) or its shared plugins parent with two profiles must
// emit one combined permission notice per closed path across switches, All off, Undo and Restore, keep settings protected,
// and recover cleanly once reopened. An unrecorded foreign copy still reports its independent ownership notice.
test("a recorded Antigravity copy or closed plugins parent combines ownership and audit permission notices into one line", { skip }, (t) => {
  const seedRecorded = () => {
    const world = daily(t, true, release);
    const { homes, engine, at } = world;
    for (const other of [ANTIGRAVITY, CODEX, CLAUDE]) fs.rmSync(at(other), { recursive: true, force: true });
    engine.on("Release");
    const state = loadState(homes.packdeck);
    for (const slug of ["pd-daily", "pd-release"]) {
      const src = at(`.packdeck/generated/marketplace/plugins/${slug}`);
      const copy = at(`.gemini/config/plugins/${slug}`);
      fs.cpSync(src, copy, { recursive: true });
      const { key, custody } = grokCustodyOf(homes.packdeck, copy);
      assert.ok(custody, `custody for ${slug}`);
      state.antigravityCopies = { ...state.antigravityCopies, [key]: custody };
    }
    saveState(homes.packdeck, state);
    return world;
  };

  for (const { label, targetRel, modes } of [
    { label: "recorded copy root", targetRel: ANTIGRAVITY, modes: [denyRead, denyList, denyEntry] },
    { label: "recorded copy skills folder", targetRel: `${ANTIGRAVITY}/skills`, modes: [denyRead, denyList, denyEntry] },
    { label: "recorded copy SKILL.md", targetRel: `${ANTIGRAVITY}/skills/meeting-notes/SKILL.md`, modes: [denyRead] },
    { label: "shared plugins parent", targetRel: ".gemini/config/plugins", modes: [denyRead, denyEntry] },
  ]) {
    for (const deny of modes) {
      const world = seedRecorded();
      const { engine, at } = world;
      const target = at(targetRel);
      const config = at(".gemini/config/config.json");
      const before = JSON.parse(fs.readFileSync(config, "utf8")) as { plugins?: Record<string, { enabled?: boolean }> };
      assert.equal(before.plugins?.["pd-daily"]?.enabled, true);
      assert.equal(before.plugins?.["pd-release"]?.enabled, true);
      closed([target], () => {
        const sharedParent = targetRel === ".gemini/config/plugins";
        const plan = engine.restorePlan();
        assert.deepEqual(plan.changes.filter((change) => change.file?.includes(`${path.sep}config${path.sep}config${path.sep}plugins`)), [], `${label} (${deny.name}) preview has no doubled config folder`);
        const closedNotes = plan.changes.filter((change) => change.group === "kept" && change.file === target);
        assert.equal(closedNotes.length, 1, `${label} (${deny.name}) preview has one closed-path explanation: ${JSON.stringify(plan.changes)}`);
        assert.match(closedNotes[0].reason ?? "", sharedParent ? /^Packdeck could not open it \(EACCES\), so / : /^Packdeck cannot open it, so /, `${label} (${deny.name}) preview explains why that path was left`);
        const heldSettings = plan.changes.filter((change) => change.group === "kept" && change.file === config);
        assert.deepEqual(heldSettings.map((change) => change.name).sort(), sharedParent ? ["Antigravity plugin pd-daily", "Antigravity plugin pd-release"] : ["Antigravity plugin pd-daily"], `${label} (${deny.name}) preview keeps affected settings`);
        for (const change of heldSettings) {
          assert.equal(change.reason, "its copy could not be checked, so Packdeck leaves it and its settings", `${label} (${deny.name}) preview held settings do not repeat closed-path reason`);
        }
        if (!sharedParent) {
          assert.ok(plan.changes.some((change) => change.group === "removed" && change.name === "plugins.pd-release" && change.file === config), `${label} (${deny.name}) preview still removes open Release setting`);
        }

        const readPlugins = () => JSON.parse(fs.readFileSync(config, "utf8")) as { plugins?: Record<string, { enabled?: boolean }> };
        for (const [stepName, run, expectRelease] of [
          ["Daily off", () => engine.off("Daily").effects, true],
          ["Release off", () => engine.off("Release").effects, sharedParent],
          ["All off", () => engine.allProfilesOff().effects, sharedParent],
          ["Restore", () => engine.restore(), sharedParent ? true : undefined],
        ] as const) {
          const effects = run();
          const about = effects.filter((line) =>
            line.includes("Packdeck could not check ")
            || line.includes("Antigravity's copy at ")
            || line.includes("could not be read to confirm")
            || /EACCES|permission denied/i.test(line)
            || COPY_ADVICE.test(line),
          );
          assert.deepEqual(about, [antigravityUnchecked(target)], `${label} (${deny.name}) ${stepName}:\n${effects.join("\n")}`);
          const after = readPlugins();
          assert.equal(after.plugins?.["pd-daily"]?.enabled, true, `${label} (${deny.name}) ${stepName} kept pd-daily setting`);
          assert.equal(after.plugins?.["pd-release"]?.enabled, expectRelease, `${label} (${deny.name}) ${stepName} pd-release setting`);
        }
      }, deny);
      const restored = engine.restore();
      const restoredCfg = fs.existsSync(config) ? JSON.parse(fs.readFileSync(config, "utf8")) as { plugins?: Record<string, unknown> } : {};
      assert.equal(restoredCfg.plugins?.["pd-daily"], undefined, `${label} (${deny.name}) Restore removes pd-daily setting once opened`);
      if (targetRel === ".gemini/config/plugins") {
        assert.equal(restoredCfg.plugins?.["pd-release"], undefined, `${label} (${deny.name}) Restore removes pd-release setting once opened`);
      }
      assert.deepEqual(
        restored.filter((line) => line.includes("Packdeck could not check ") || line.includes("could not be read to confirm") || line.includes("is not the one Packdeck installed") || /EACCES|permission denied/i.test(line)),
        [],
        `${label} (${deny.name}) Restore leaves no permission or ownership refusal once opened:\n${restored.join("\n")}`,
      );
    }
  }

  {
    const world = seedRecorded();
    const { engine, at } = world;
    switchSet(world, "Daily", false);
    const config = at(".gemini/config/config.json");
    assert.equal(JSON.parse(fs.readFileSync(config, "utf8")).plugins["pd-daily"].enabled, false);
    const target = at(ANTIGRAVITY);
    closed([target], () => {
      const undone = engine.plugins.undo();
      assert.equal(JSON.parse(fs.readFileSync(config, "utf8")).plugins["pd-daily"].enabled, false, "Undo keeps recorded copy's setting protected");
      const about = undone.effects.filter((line) =>
        line.includes("Packdeck could not check ")
        || line.includes("Antigravity's copy at ")
        || line.includes("could not be read to confirm")
        || /EACCES|permission denied/i.test(line),
      );
      assert.deepEqual(about, [antigravityUnchecked(target)], `Undo recorded copy:\n${undone.effects.join("\n")}`);
    }, denyRead);
  }

  {
    const { engine, at } = daily(t, true);
    for (const other of [CODEX, CLAUDE]) fs.rmSync(at(other), { recursive: true, force: true });
    closed([at(ANTIGRAVITY)], () => {
      const { effects } = engine.off("Daily");
      assert.ok(effects.includes(`Antigravity's copy at ${at(ANTIGRAVITY)} is not the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`), effects.join("\n"));
      assert.deepEqual(effects.filter((line) => line.includes("Packdeck could not check ")), [unchecked(at(ANTIGRAVITY))], effects.join("\n"));
    }, denyRead);
  }

  // When Restore stops mid-way on another agent after recording a closed Antigravity copy, its error keeps the stop
  // reason and emits only one denial notice for that closed path.
  {
    const world = agentFolders(t, {
      registerWithCli: true,
      runner: {
        run: (agent, args) => (agent === "codex" ? codexStandIn(world.homes, args) : { code: 0, stdout: "", stderr: "" }),
      },
    });
    const at = (file: string) => path.join(world.home, file);
    world.skill("team/skills/sprint-notes", "Writes the notes of a sprint");
    world.engine.createProfile("Daily");
    world.engine.addToProfile("Daily", world.engine.add(at("team")).id);
    world.engine.on("Daily");
    const agyCopy = at(ANTIGRAVITY);
    fs.cpSync(at(OWN), agyCopy, { recursive: true });
    const state = loadState(world.homes.packdeck);
    const { key, custody } = grokCustodyOf(world.homes.packdeck, agyCopy);
    assert.ok(custody, "custody for recorded Antigravity copy");
    state.antigravityCopies = { ...state.antigravityCopies, [key]: custody };
    saveState(world.homes.packdeck, state);
    // Add an unrelated key inside Codex's plugin table so restoreCodex stops before finishing.
    const codexConfig = at(".codex/config.toml");
    fs.writeFileSync(codexConfig, fs.readFileSync(codexConfig, "utf8").replace(/(\[plugins\."pd-daily@packdeck"\][^\[]*)/, '$1custom = "keep"\n'));
    closed([agyCopy], () => {
      let errMsg = "";
      assert.throws(() => world.engine.restore(), (error: Error) => { errMsg = error.message; return true; });
      assert.ok(errMsg.includes("restore would remove other Codex settings for pd-daily@packdeck"), errMsg);
      const matches = errMsg.match(/Packdeck could not check /g) ?? [];
      assert.equal(matches.length, 1, `expected one denial notice on stopped Restore, got ${matches.length}:\n${errMsg}`);
      assert.ok(errMsg.includes(antigravityUnchecked(agyCopy)), errMsg);
    }, denyRead);
  }
});

// Intent: probing closedPart for repeated unreadable entries in the same readable manifest must cache negative results
// per file within a copy instead of reopening the manifest once per bad route entry.
test("closedPart probes a readable manifest with many bad route entries at most once per copy", { skip }, (t) => {
  const { engine, at } = daily(t, true);
  for (const other of [ANTIGRAVITY, CLAUDE]) fs.rmSync(at(other), { recursive: true, force: true });
  const copy = at(`${CODEX}/0.0.0`);
  const manifest = path.join(copy, ".claude-plugin", "plugin.json");
  const current = JSON.parse(fs.readFileSync(manifest, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(manifest, JSON.stringify({ ...current, commands: Array.from({ length: 200 }, () => ".") }));
  const open = fs.openSync;
  let manifestOpens = 0;
  const spy = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    if (path.resolve(String(args[0])) === path.resolve(manifest)) manifestOpens += 1;
    return open(...args);
  });
  try {
    const { effects } = engine.off("Daily");
    assert.ok(effects.some((line) => line.includes(manifest)), "bad route entries are still reported");
    // Expect 1 open for readPayload and at most 1 open for closedPart across all 200 bad route entries.
    assert.ok(manifestOpens <= 2, `expected <= 2 openSync calls on ${manifest}, got ${manifestOpens}`);
  } finally {
    spy.mock.restore();
  }
});

// Intent: Restore's structured leftover summary must classify closed recorded Antigravity copies/parents and closed
// Claude Code cache folders/copies as unverified (non-removable), cover the combined Antigravity denial notice without
// leaking it into other notices, and supersede any earlier Claude cache deletion advice.
test("Restore leftover summary marks closed recorded Antigravity and Claude cache places unverified without removal advice", { skip }, (t) => {
  for (const [label, pickTarget, expectFolder] of [
    ["recorded copy root", (at: (p: string) => string) => at(ANTIGRAVITY), (at: (p: string) => string) => at(ANTIGRAVITY)],
    ["recorded copy inner folder", (at: (p: string) => string) => at(`${ANTIGRAVITY}/skills`), (at: (p: string) => string) => at(ANTIGRAVITY)],
    ["shared Antigravity plugins parent", (at: (p: string) => string) => at(ABOVE_ANTIGRAVITY), (at: (p: string) => string) => at(ABOVE_ANTIGRAVITY)],
  ] as const) {
    const world = daily(t, true, release);
    const { engine, homes, at } = world;
    for (const other of [CODEX, CLAUDE]) fs.rmSync(at(other), { recursive: true, force: true });
    engine.on("Release");
    const state = loadState(homes.packdeck);
    for (const slug of ["pd-daily", "pd-release"]) {
      const dst = at(`${ABOVE_ANTIGRAVITY}/${slug}`);
      if (!fs.existsSync(dst)) fs.cpSync(at(`.packdeck/generated/marketplace/plugins/${slug}`), dst, { recursive: true });
      const { key, custody: rec } = grokCustodyOf(homes.packdeck, dst);
      state.antigravityCopies = { ...state.antigravityCopies, [key]: rec };
    }
    saveState(homes.packdeck, state);
    const target = pickTarget(at);
    const wantFolder = expectFolder(at);
    closed([target], () => {
      const { leftovers } = createPanelRequests(engine)["packdeck.restore"]({});
      assert.ok(leftovers, `${label}: leftovers returned`);
      const row = leftovers.folders.find((item) => item.folder === wantFolder);
      assert.ok(row, `${label}: folder row for ${wantFolder} in ${JSON.stringify(leftovers.folders)}`);
      assert.equal(row.removable, false, `${label}: not removable`);
      assert.match(row.summary, /Packdeck could not check or verify this folder and left it as it is/, `${label}: ${row.summary}`);
      assert.doesNotMatch(row.summary, /\b(?:remove|delete|uninstall|reinstall)\b/i, `${label}: ${row.summary}`);
      assert.deepEqual(leftovers.other, [], `${label}: combined denial covered by folder row`);
      assert.equal(leftovers.details.filter((line) => line === antigravityUnchecked(target)).length, 1, `${label}: exact combined notice once`);
    }, denyRead);
  }

  // Claude Code cache with zero other plugins installed: closed copy supersedes cache delete advice; closed cache emits none.
  for (const [label, rel, expectSuperseded] of [
    ["closed Claude cache copy", `${CLAUDE}/0.0.0`, true],
    ["closed Claude cache parent", ".claude/plugins/cache/packdeck", false],
  ] as const) {
    const world = daily(t, true, release);
    const { engine, at } = world;
    for (const other of [ANTIGRAVITY, CODEX]) fs.rmSync(at(other), { recursive: true, force: true });
    fs.cpSync(at(OWN), at(`${CLAUDE}/0.0.0`), { recursive: true });
    fs.mkdirSync(at(".claude/plugins"), { recursive: true });
    fs.writeFileSync(at(".claude/plugins/installed_plugins.json"), JSON.stringify({ version: 2, plugins: {} }));
    const target = at(rel);
    const cacheDir = at(".claude/plugins/cache/packdeck");
    closed([target], () => {
      const { leftovers } = createPanelRequests(engine)["packdeck.restore"]({});
      assert.ok(leftovers, `${label}: leftovers returned`);
      for (const row of leftovers.folders) {
        assert.equal(row.removable, false, `${label}: ${row.folder} must not be removable`);
        assert.doesNotMatch(row.summary, /\b(?:remove|delete|uninstall|reinstall)\b/i, `${label}: ${row.summary}`);
      }
      assert.ok(leftovers.folders.some((row) => row.folder === target), `${label}: names ${target}`);
      assert.equal(leftovers.details.filter((line) => namesClosed(line, target)).length, 1, `${label}: names closed target once`);
      assert.ok(!leftovers.details.some((line) => line.includes("installed_plugins.json")), `${label}: closed cache must not blame installed_plugins.json`);
      assert.deepEqual(leftovers.other.filter((line) => line.includes(".claude") || line.includes("installed_plugins.json") || line.includes("Packdeck could not check ")), [], `${label}: closed Claude cache/copy leaves no ungrouped notice in other`);
      if (expectSuperseded) {
        assert.ok(leftovers.superseded?.some((line) => line.includes(cacheDir) && line.includes("you can delete that folder")), `${label}: supersedes cache delete advice`);
      } else {
        assert.ok(!leftovers.details.some((line) => line.includes("you can delete that folder")), `${label}: closed cache omits delete advice`);
      }
    }, denyRead);
  }
});

// Intent: when Packdeck installed Codex plugins itself (agent commands on) and Codex's cache slug folder or a parent
// folder above it is closed, Restore must emit one combined permission notice and one non-removable leftover row at the
// closed path (never N+1 notices or rows), keep affected Codex settings deferred, preserve today's line for links, and
// finish removing deferred installs once the folder opens.
test("Restore with recorded Codex installs names a closed slug folder or shared parent once across notices, preview and leftover rows", { skip }, (t) => {
  const codexRestoreUnchecked = (place: string, sharedParent: boolean) => sharedParent
    ? `Packdeck could not open ${place} (EACCES), so it changed nothing there and left the unchecked profile copies' Codex settings and records as they are; any copy there may still hold hooks or tool servers, and a later packdeck restore removes them only once Packdeck can open that folder and each copy is still the one Packdeck installed`
    : `Packdeck could not check ${place}, since it cannot open it; the affected Codex plugin settings were left as they are, and it may still hold hooks or tool servers`;
  const closedDetails = (details: string[], place: string) => details.filter((line) =>
    namesClosed(line, place) || line.includes("could not be checked") || COPY_ADVICE.test(line));
  const setupRegistered = (twoProfiles: boolean) => {
    const sent: string[][] = [];
    const world = agentFolders(t, {
      registerWithCli: true,
      runner: {
        run: (agent, args) => {
          sent.push([agent, ...args]);
          if (agent === "codex") return codexStandIn(world.homes, args);
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    });
    const at = (file: string) => path.join(world.home, file);
    world.skill("team/skills/sprint-notes", "Writes the notes of a sprint");
    world.snapshot();
    const pack = world.engine.add(at("team")).id;
    world.engine.createProfile("Daily");
    world.engine.addToProfile("Daily", pack);
    world.engine.on("Daily");
    if (twoProfiles) {
      world.engine.createProfile("Release");
      world.engine.addToProfile("Release", "installed:grok", "release-notes");
      world.engine.on("Release");
    }
    sent.length = 0;
    return { ...world, at, sent };
  };

  for (const [label, rel, modes] of [
    ["one install, closed slug folder", CODEX, [denyRead, denyList, denyEntry]],
    ["one install, closed shared cache parent", ".codex/plugins/cache/packdeck", [denyRead, denyEntry]],
  ] as const) {
    for (const deny of modes) {
      const { engine, at, sent } = setupRegistered(false);
      const target = at(rel);
      const configPath = at(".codex/config.toml");
      closed([target], () => {
        const plan = engine.restorePlan();
        const closedNotes = plan.changes.filter((change) => change.group === "kept" && change.file === target);
        assert.equal(closedNotes.length, 1, `${label} (${deny.name}) preview closed-path note: ${JSON.stringify(plan.changes)}`);
        assert.ok(plan.changes.some((change) => change.group === "kept" && change.name === "Codex plugin pd-daily@packdeck" && change.file === configPath), `${label} (${deny.name}) preview held setting`);
        const { leftovers } = createPanelRequests(engine)["packdeck.restore"]({});
        assert.ok(leftovers, `${label} (${deny.name}): leftovers returned`);
        assert.deepEqual(leftovers.folders.map((row) => ({ folder: row.folder, removable: row.removable })), [{ folder: target, removable: false }], `${label} (${deny.name}): exactly one unverified leftover row`);
        assert.match(leftovers.folders[0].summary, /Packdeck could not check or verify this folder and left it as it is/, `${label} (${deny.name}): summary`);
        assert.doesNotMatch(leftovers.folders[0].summary, /\b(?:remove|delete|uninstall|reinstall)\b/i, `${label} (${deny.name}): no removal advice in summary`);
        assert.deepEqual(leftovers.other, [], `${label} (${deny.name}): combined denial covered by folder row`);
        assert.deepEqual(closedDetails(leftovers.details, target), [codexRestoreUnchecked(target, rel !== CODEX)], `${label} (${deny.name}): exactly one combined notice`);
        assert.equal(sent.length, 0, `${label} (${deny.name}): zero codex commands while closed`);
        assert.match(fs.readFileSync(configPath, "utf8"), /\[plugins\."pd-daily@packdeck"\]/, `${label} (${deny.name}): pd-daily setting stays held`);
      }, deny);
      const afterOpen = engine.restore();
      assert.deepEqual(afterOpen.filter((line) => line.includes("Packdeck could not check ") || line.includes("could not be checked")), [], `${label} (${deny.name}): clean after reopen`);
      assert.ok(sent.some((cmd) => cmd[0] === "codex" && cmd.includes("pd-daily@packdeck")), `${label} (${deny.name}): codex uninstall ran once reopened`);
      assert.ok(!fs.existsSync(configPath) || !fs.readFileSync(configPath, "utf8").includes("pd-daily@packdeck"), `${label} (${deny.name}): pd-daily setting cleared once reopened`);
    }
  }

  for (const [label, rel, sharedParent, modes] of [
    ["two installs, closed pd-daily slug", CODEX, false, [denyRead]],
    ["two installs, closed shared cache parent", ".codex/plugins/cache/packdeck", true, [denyRead, denyEntry]],
  ] as const) {
    for (const deny of modes) {
      const { engine, at, sent } = setupRegistered(true);
      const target = at(rel);
      const configPath = at(".codex/config.toml");
      closed([target], () => {
        const plan = engine.restorePlan();
        const closedNotes = plan.changes.filter((change) => change.group === "kept" && change.file === target);
        assert.equal(closedNotes.length, 1, `${label} (${deny.name}) preview names closed path once: ${JSON.stringify(plan.changes)}`);
        assert.ok(plan.changes.some((change) => change.group === "kept" && change.name === "Codex plugin pd-daily@packdeck" && change.file === configPath));
        assert.ok(plan.changes.some((change) => change.group === (sharedParent ? "kept" : "removed") && change.name === "Codex plugin pd-release@packdeck" && change.file === configPath));
        const { leftovers } = createPanelRequests(engine)["packdeck.restore"]({});
        assert.ok(leftovers, `${label} (${deny.name}): leftovers returned`);
        assert.deepEqual(leftovers.folders.map((row) => ({ folder: row.folder, removable: row.removable })), [{ folder: target, removable: false }], `${label} (${deny.name}): one leftover row, never N+1`);
        assert.deepEqual(leftovers.other, [], `${label} (${deny.name}): no ungrouped notice in other`);
        assert.deepEqual(closedDetails(leftovers.details, target), [codexRestoreUnchecked(target, sharedParent)], `${label} (${deny.name}): one combined notice, never N+1`);
        const cfg = fs.readFileSync(configPath, "utf8");
        assert.match(cfg, /\[plugins\."pd-daily@packdeck"\]/, `${label} (${deny.name}): pd-daily setting stays held`);
        if (sharedParent) {
          assert.match(cfg, /\[plugins\."pd-release@packdeck"\]/, `${label} (${deny.name}): pd-release setting stays held behind closed parent`);
          assert.equal(sent.length, 0, `${label} (${deny.name}): zero codex commands behind closed parent`);
        } else {
          assert.doesNotMatch(cfg, /\[plugins\."pd-release@packdeck"\]/, `${label} (${deny.name}): open pd-release setting restored`);
          assert.ok(sent.some((cmd) => cmd[0] === "codex" && cmd.includes("pd-release@packdeck")) && !sent.some((cmd) => cmd.includes("pd-daily@packdeck")), `${label} (${deny.name}): only open pd-release removed`);
        }
      }, deny);
      const afterOpen = engine.restore();
      assert.deepEqual(afterOpen.filter((line) => line.includes("Packdeck could not check ") || line.includes("could not be checked")), [], `${label} (${deny.name}): clean after reopen`);
      assert.ok(!fs.existsSync(configPath) || !fs.readFileSync(configPath, "utf8").includes("@packdeck"), `${label} (${deny.name}): all deferred installs cleared once reopened`);
    }
  }

  // A linked Codex cache is not a permission error and keeps today's unchecked-copy line.
  {
    const { engine, at } = setupRegistered(false);
    const slugDir = at(CODEX);
    const elsewhere = at("elsewhere-codex-daily");
    fs.renameSync(slugDir, elsewhere);
    fs.symlinkSync(elsewhere, slugDir);
    const notices = engine.restore();
    assert.ok(notices.some((line) => line.startsWith("Codex's copy of pd-daily@packdeck could not be checked, since the Codex home now leads elsewhere")), notices.join("\n"));
    assert.ok(!notices.some((line) => line.includes("Packdeck could not check ")), notices.join("\n"));
  }
});
