// Bounded checks of the rules PACK-749 gives for the Grok Build desktop app: a skill never shows as off for it while a
// folder it reads or an enabled saved profile copy still holds it, and the notice counts only installed skills that every
// other agent has off and the app still reads from a folder. Each runs every case up to the stated bound on the real code.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { desktopLeftovers } from "../desktop/src/panel/home-model.ts";
import { installedOn, savedOnlySkills, withSavedCopies } from "../desktop/src/panel/hub-shared.ts";
import { canPick, hasStatus, keptOn, skillEntry } from "../desktop/src/panel/library-model.ts";
import type { CatalogSkill, HarnessSkillState, HarnessSkillStateKind, InstalledSkill } from "../desktop/src/panel/model.ts";
import { computeBlindSpots } from "../src/blind-spots.ts";
import { defaultHomes, skillLinkName } from "../src/paths.ts";
import { newlyBehindSavedCopyEffects, savedProfileCopies } from "../src/saved-copies.ts";
import type { HarnessId, SavedCopy } from "../src/types.ts";

const product = <T extends Record<string, readonly unknown[]>>(axes: T) =>
  Object.entries(axes).reduce<Record<string, unknown>[]>((all, [key, values]) => all.flatMap((one) => values.map((value) => ({ ...one, [key]: value }))), [{}]) as { [K in keyof T]: T[K][number] }[];

test("bounded check: a saved copy is read exactly when Claude Code has its plugin on and installed for the user (144 cases)", (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-saved-rule-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // The last id would put a second command after the plugin's name in the commands a person pastes.
  const cases = product({ id: ["pd-work@packdeck", "pd-work@packdeck@;x"], enabled: [true, false, "absent"], scope: ["user", "project", "none"], copy: [true, false], generated: ["holds", "recased", "lacks", "gone"] } as const);
  assert.equal(cases.length, 144);
  const plugin = (folder: string, held: string[]) => {
    fs.mkdirSync(path.join(folder, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(path.join(folder, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pd-work", version: "0.0.0", skills: "./skills/" }));
    for (const name of held) {
      fs.mkdirSync(path.join(folder, "skills", name), { recursive: true });
      fs.writeFileSync(path.join(folder, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}.\n---\n`);
    }
  };
  for (const [index, one] of cases.entries()) {
    const home = path.join(root, String(index)), library = path.join(home, ".packdeck");
    const saved = path.join(home, ".claude", "plugins", "cache", "packdeck", "pd-work", "0.0.0");
    plugin(saved, one.copy ? ["alpha", "beta"] : ["beta"]);
    const now = { holds: ["alpha", "beta"], recased: ["Alpha", "beta"], lacks: ["beta"], gone: null }[one.generated];
    if (now) plugin(path.join(library, "generated", "marketplace", "plugins", "pd-work"), now);
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify(one.enabled === "absent" ? {} : { enabledPlugins: { [one.id]: one.enabled } }));
    fs.writeFileSync(path.join(home, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: one.scope === "none" ? {} : { [one.id]: [{ scope: one.scope, installPath: saved, version: "0.0.0" }] } }));

    const copies = savedProfileCopies(home, library, [{ name: "Work" }]);
    const which = JSON.stringify(one);
    const read = one.id === "pd-work@packdeck" && one.enabled === true && one.scope === "user";
    assert.equal(copies.length, read ? 1 : 0, which);
    if (!read) continue;
    assert.equal(copies[0].profile, "Work", which);
    assert.equal(copies[0].skills.includes("alpha"), one.copy, which);
    const behind = one.generated === "gone" ? (one.copy ? ["alpha", "beta"] : ["beta"]) : one.copy && one.generated === "lacks" ? ["alpha"] : [];
    assert.deepEqual(copies[0].behind, behind, which);
    assert.equal(copies[0].refresh.length, behind.length === 0 ? 0 : one.generated === "gone" ? 1 : 2, which);
  }
});

const DESKTOP: HarnessId = "cursor";
const copy = (profile: string, holds: boolean, behind: boolean, folder: string): SavedCopy => ({
  profile, skills: holds ? [folder] : ["other"], behind: behind && holds ? [folder] : [], refresh: behind && holds ? ["renew"] : [],
});
const state = (harness: HarnessId, status: HarnessSkillStateKind, canToggle = true): HarnessSkillState => ({ harness, status, canToggle, mode: harness === DESKTOP ? "quarantine" : "config" });

// A row as the Library builds it: a pack's skill has one state per switching agent, an installed copy one per agent that
// reads its folder.
function row(fields: Pick<CatalogSkill, "states" | "isOn" | "quarantined"> & Partial<CatalogSkill>, installed: boolean): CatalogSkill {
  return {
    key: "kit:alpha", name: "alpha", packId: installed ? "installed:claude" : "kit", packTitle: "kit", sourceKind: installed ? "installed" : "local", sourceLabel: "Local",
    sourceHarness: null, compactPath: "kit/alpha", harnesses: fields.states.map((s) => s.harness), system: false, isSymlink: false, canToggle: true, hasExternalOff: false,
    tags: [], copies: 1, reach: [], kept: [], searchText: "", signature: "", pack: { id: "kit" } as CatalogSkill["pack"], skill: { name: "alpha" } as CatalogSkill["skill"],
    ...(installed ? { installed: { name: "alpha", states: fields.states, quarantined: fields.quarantined } as InstalledSkill } : {}),
    ...fields,
  };
}

test("bounded check: the desktop app is never shown off for a skill a folder or a saved copy gives it (768 cases)", () => {
  // Whether each of up to two enabled saved copies holds the skill, and whether Claude Code's plugin still does.
  const COPIES = ["none", "lacks", "holds", "stale"] as const;
  const library = product({ first: COPIES, second: COPIES, off: ["none", "claude", "all"], inProfile: [true, false, "unread"] } as const).map((one) => ({ ...one, kind: "library" as const }));
  const installed = product({ first: COPIES, second: COPIES, folder: ["absent", "on", "quarantined", "on-elsewhere", "read-only"], claude: ["on", "off-packdeck", "quarantined"] } as const).map((one) => ({ ...one, kind: "installed" as const }));
  // The copy's folder can be written in another case than the skill's name.
  const cases = product({ folderName: ["alpha", "Alpha"] } as const).flatMap(({ folderName }) => [...library, ...installed].map((one) => ({ ...one, folderName })));
  assert.equal(cases.length, 768);
  for (const one of cases) {
    const copies = [one.first, one.second].flatMap((held, index) => held === "none" ? [] : [copy(index ? "Play" : "Work", held !== "lacks", held === "stale", one.folderName)]);
    let item: CatalogSkill;
    if (one.kind === "library") {
      const agents: HarnessId[] = ["claude", "codex", "antigravity", "grok"];
      const offFor = one.off === "all" ? agents : one.off === "claude" ? ["claude"] : [];
      const isOn = one.off !== "all";
      item = row({ states: agents.map((agent) => state(agent, offFor.includes(agent) ? "off-packdeck" : "on")), isOn, quarantined: false, activeInProfile: one.inProfile === "unread" ? undefined : isOn && one.inProfile }, false);
    } else {
      const states = [state("claude", one.claude), ...(one.folder === "absent" ? [] : [state(DESKTOP, one.folder, one.folder !== "read-only")])];
      const quarantined = one.claude === "quarantined" || one.folder === "quarantined";
      item = row({ states, isOn: installedOn({ states, quarantined }), quarantined }, true);
    }
    const shown = withSavedCopies(item, copies);
    const which = JSON.stringify(one);
    const held = [one.first, one.second].some((copy) => copy === "holds" || copy === "stale");
    const folder = one.kind === "installed" && (one.folder === "on" || one.folder === "on-elsewhere");
    if (!held) {
      // Nothing is claimed that neither gives.
      assert.deepEqual(shown, item, which);
      continue;
    }
    const entry = skillEntry(shown, undefined);
    const lines = shown.states.filter((s) => s.harness === DESKTOP);
    assert.equal(lines.length, 1, which);
    assert.ok(lines[0].status === "on" || lines[0].status === "on-elsewhere", `${which}: ${lines[0].status}`);
    for (const off of ["off", "quarantined", "external-off"]) assert.equal(hasStatus(entry, DESKTOP, off), false, `${off} ${which}`);
    assert.equal(hasStatus(entry, DESKTOP, "on"), true, which);
    // A row that reads as off, switched off or in no profile that is on, names the app as still having the skill.
    if (!entry.on) assert.match(keptOn(shown)?.text ?? "", /Grok Build desktop/, which);
    assert.equal(shown.saved?.only, !folder, which);
    assert.equal(shown.saved?.refresh.length, [one.first, one.second].filter((copy) => copy === "stale").length, which);
  }
});

test("bounded check: the notice counts exactly the skills every other agent has off and the app reads from a folder (4,096 cases)", () => {
  const OFF: HarnessSkillStateKind[] = ["off-packdeck", "off-external", "quarantined"];
  const cases = product({
    desktop: ["switchable", "locked", "quarantined", "absent"],
    claude: ["absent", "on", "custom-external", "off-packdeck", "off-external", "quarantined", "on-elsewhere", "read-only"],
    // Grok Build terminal's installed record says on even when its settings stop it reading the folder.
    grok: ["absent", "read", "not-read", "off-packdeck"],
    system: [false, true], moved: [false, true], elsewhere: [false, true], app: [true, false], listed: [true, false],
  } as const);
  assert.equal(cases.length, 4096);
  for (const one of cases) {
    const states = [
      ...(one.desktop === "absent" ? [] : [state(DESKTOP, one.desktop === "quarantined" ? "quarantined" : "on", one.desktop !== "locked")]),
      ...(one.claude === "absent" ? [] : [state("claude", one.claude)]),
      ...(one.grok === "absent" ? [] : [state("grok", one.grok === "off-packdeck" ? "off-packdeck" : "on")]),
    ];
    const item = { key: "a", packId: "installed:claude", relativePath: "alpha", name: "alpha", directory: "/x/alpha", harnesses: states.map((s) => s.harness), states, system: one.system, quarantined: one.moved } as InstalledSkill;
    // Another agent has it from a profile's plugin, which no installed record shows.
    // With the profiles unreadable there is no list at all.
    const loaded = one.listed ? { grok: one.grok === "read" ? ["alpha"] : [], codex: one.elsewhere ? ["alpha"] : [] } : undefined;
    const agents = one.app ? [{ id: DESKTOP, display: "Grok Build desktop", folderFound: true }] as Parameters<typeof desktopLeftovers>[2] : [];
    const others = [
      ...(one.claude === "absent" ? [] : [OFF.includes(one.claude as HarnessSkillStateKind)]),
      ...(one.grok === "absent" ? [] : [one.grok !== "read"]),
    ];
    const counted = one.listed && one.app && !one.system && !one.moved && one.desktop === "switchable" && others.length > 0 && others.every(Boolean) && !one.elsewhere;
    assert.deepEqual(desktopLeftovers([item], loaded, agents).map((skill) => skill.name), counted ? ["alpha"] : [], JSON.stringify(one));
  }
});

test("bounded check: the desktop app is never said to be unable to see a skill a folder it reads or a saved copy gives it (96 cases)", (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-unseen-rule-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // The second name cannot be a folder's, so the saved copy holds it under another one.
  const cases = product({ folder: [".codex/skills", ".pi/agent/skills"], name: ["alpha", "team:alpha"], copy: ["holds", "lacks", "disabled", "none"], written: ["same", "upper"], app: ["found", "paused", "absent"] } as const);
  assert.equal(cases.length, 96);
  const skill = (folder: string, name: string) => {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: Notes.\n---\n`);
  };
  for (const [index, one] of cases.entries()) {
    const home = path.join(root, String(index)), homes = defaultHomes(home);
    for (const folder of [".claude/plugins", ".codex", ...(one.app === "absent" ? [] : [".cursor"]), ".pi/agent"]) fs.mkdirSync(path.join(home, folder), { recursive: true });
    skill(path.join(home, one.folder, skillLinkName(one.name)), one.name);
    if (one.copy !== "none") {
      const saved = path.join(home, ".claude", "plugins", "cache", "packdeck", "pd-work", "0.0.0");
      const held = one.copy === "lacks" ? "other" : one.name;
      skill(path.join(saved, "skills", one.written === "upper" ? skillLinkName(held).toUpperCase() : skillLinkName(held)), held);
      fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "pd-work@packdeck": one.copy !== "disabled" } }));
      fs.writeFileSync(path.join(home, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "pd-work@packdeck": [{ scope: "user", installPath: saved, version: "0.0.0" }] } }));
    }

    const unseen = computeBlindSpots(one.app === "paused" ? { ...homes, inactiveAgents: [DESKTOP] } : homes, homes.packdeck).skippedFolders.filter((found) => found.harness === DESKTOP).flatMap((found) => found.skills);
    const given = one.folder === ".codex/skills" || one.copy === "holds";
    // An app that is not on this computer, or is paused, has no row at all.
    assert.deepEqual(unseen, given || one.app !== "found" ? [] : [one.name], JSON.stringify(one));
  }
});

test("bounded check: every skill in an enabled saved copy stays visible as on for the desktop app without duplicating existing rows (144 cases)", () => {
  const cases = product({
    existing: ["none", "same", "recased", "colon"] as const,
    first: ["none", "holds", "stale"] as const,
    second: ["none", "holds", "stale"] as const,
    kind: ["plain", "colon"] as const,
    recasedFolder: [false, true] as const,
  });
  assert.equal(cases.length, 144);
  for (const one of cases) {
    const folder = one.kind === "colon"
      ? (one.recasedFolder ? "Team-Notes" : "team-notes")
      : (one.recasedFolder ? "Alpha" : "alpha");
    const declared = one.kind === "colon" ? "team:notes" : undefined;
    const expectedName = declared ?? folder;
    const makeCopy = (profile: string, stateKind: "none" | "holds" | "stale"): SavedCopy[] => stateKind === "none" ? [] : [{
      profile,
      skills: [folder],
      behind: stateKind === "stale" ? [folder] : [],
      refresh: stateKind === "stale" ? [`claude plugin uninstall pd-${profile.toLowerCase()}@packdeck --scope user --keep-data`] : [],
      ...(declared ? { names: { [folder]: declared } } : {}),
    }];
    const copies = [...makeCopy("Work", one.first), ...makeCopy("Play", one.second)];
    const existingName = one.existing === "none" ? null
      : one.existing === "same" ? (one.kind === "colon" ? "team:notes" : "alpha")
      : one.existing === "recased" ? (one.kind === "colon" ? "TEAM:NOTES" : "ALPHA")
      : (one.kind === "colon" ? "team-notes" : "other");
    const existing = existingName ? [{ name: existingName }] : [];
    const added = savedOnlySkills(existing, copies);
    const which = JSON.stringify(one);
    const held = one.first !== "none" || one.second !== "none";
    const alreadyCovered = existingName !== null && !(one.kind === "plain" && one.existing === "colon");
    if (!held || alreadyCovered) {
      assert.deepEqual(added, [], which);
      continue;
    }
    assert.equal(added.length, 1, which);
    const record = { ...added[0], signature: "", searchText: "" } as CatalogSkill;
    assert.equal(record.name, expectedName, which);
    assert.equal(record.savedOnly, true, which);
    const entry = skillEntry(record, undefined);
    assert.equal(entry.on, true, which);
    assert.equal(canPick(entry), false, which);
    assert.equal(hasStatus(entry, DESKTOP, "on"), true, which);
    assert.equal(hasStatus(entry, "all", "on"), true, which);
    for (const off of ["off", "quarantined", "external-off", "idle"]) {
      assert.equal(hasStatus(entry, DESKTOP, off), false, `${off} ${which}`);
      assert.equal(hasStatus(entry, "all", off), false, `all ${off} ${which}`);
    }
    const staleCount = [one.first, one.second].filter((s) => s === "stale").length;
    assert.equal(record.saved?.refresh.length, staleCount, which);
  }
});

test("bounded check: newlyBehindSavedCopyEffects reports only skills newly behind or newly enabled per profile (180 cases)", () => {
  const cases = product({
    before: ["off", "fresh", "behind-a", "behind-ab"] as const,
    after: ["off", "fresh", "behind-a", "behind-b", "behind-ab"] as const,
    second: ["none", "already-behind", "newly-behind"] as const,
    naming: ["folder", "declared", "known"] as const,
  });
  assert.equal(cases.length, 180);
  const toBehind = (stateKind: "off" | "fresh" | "behind-a" | "behind-b" | "behind-ab"): string[] | null =>
    stateKind === "off" ? null
      : stateKind === "fresh" ? []
      : stateKind === "behind-a" ? ["team-a"]
      : stateKind === "behind-b" ? ["plain-b"]
      : ["team-a", "plain-b"];
  const makeCopy = (profile: string, behind: string[] | null, declared: boolean): SavedCopy[] => behind === null ? [] : [{
    profile,
    skills: ["team-a", "plain-b"],
    behind,
    refresh: behind.length ? [`claude plugin uninstall pd-${profile.toLowerCase()}@packdeck --scope user --keep-data`] : [],
    ...(declared ? { names: { "team-a": "team:a" } } : {}),
  }];
  for (const one of cases) {
    const declared = one.naming === "declared";
    const known = one.naming === "known" ? ["team:a"] : [];
    const before = [
      ...makeCopy("Daily", toBehind(one.before), declared),
      ...(one.second === "already-behind" ? makeCopy("Review", ["plain-b"], declared) : []),
    ];
    const after = [
      ...makeCopy("Daily", toBehind(one.after), declared),
      ...(one.second === "none" ? [] : makeCopy("Review", ["plain-b"], declared)),
    ];
    const effects = newlyBehindSavedCopyEffects(before, after, known);
    const which = JSON.stringify(one);
    const nameA = one.naming === "folder" ? "team-a" : "team:a";
    const beforeDaily = new Set(toBehind(one.before) ?? []);
    const afterDaily = toBehind(one.after) ?? [];
    const expectedDaily = afterDaily.filter((f) => !beforeDaily.has(f)).map((f) => f === "team-a" ? nameA : f);
    const expected: string[] = [];
    if (expectedDaily.length) {
      expected.push(`Grok Build desktop still loads ${expectedDaily.join(", ")} from Claude Code's saved copy of Daily. To take ${expectedDaily.length === 1 ? "it" : "them"} out, run \`claude plugin uninstall pd-daily@packdeck --scope user --keep-data\`.`);
    }
    if (one.second === "newly-behind") {
      expected.push("Grok Build desktop still loads plain-b from Claude Code's saved copy of Review. To take it out, run `claude plugin uninstall pd-review@packdeck --scope user --keep-data`.");
    }
    assert.deepEqual(effects, expected, which);
  }
});
