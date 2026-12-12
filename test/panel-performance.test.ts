import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { indexSkillSwitches } from "../desktop/src/panel/skill-switches.ts";
import type { HarnessId, InstalledSkill, HarnessSkillStateKind } from "../desktop/src/panel/model.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { packDir } from "../src/paths.ts";
import { loadPack, savePack } from "../src/store.ts";

function library(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-reads-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "packdeck");
  const homes = {
    packdeck: home, claude: path.join(root, "claude"), codex: path.join(root, "codex"),
    gemini: path.join(root, "gemini"), grok: path.join(root, "grok"), skillRoots: [],
  };
  const read = createPanelRequests(openEngine({ home, homes, allowRoots: [root], registerWithCli: false }))["packdeck.read"];
  function add(id: string, count: number) {
    const source = path.join(root, id.replaceAll(":", "-"));
    const skills = Array.from({ length: count }, (_, index) => {
      const name = `skill-${index}`, directory = path.join(source, name);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, "SKILL.md"), `---\nname: ${name}\ndescription: ${id}\n---\n${"testing\n".repeat(510)}`);
      return { packId: id, name, author: "fixture", directory, relativePath: name, folderName: name };
    });
    savePack(home, { id, source, author: "fixture", skills, branch: null, defaultBranch: null, commit: null, installedPluginNames: [] });
    return skills.map(({ name }) => ({ pack: id, skill: name, relativePath: name, file: "SKILL.md" }));
  }
  return { home, root, add, read };
}

test("reading 500 skill descriptions only opens each requested pack's manifest", (t) => {
  const { add, read } = library(t);
  const inputs = Array.from({ length: 50 }, (_, i) => add(`local-${i}`, 10)).flat();
  const reads = t.mock.method(fs, "readFileSync");
  for (const input of inputs) assert.ok(read(input).text?.includes(`description: ${input.pack}\n`));
  const manifests = reads.mock.calls.filter(({ arguments: [file] }) => path.basename(String(file)) === "pack.json");
  assert.equal(manifests.length, inputs.length);
});

test("a direct read rechecks the saved identity, relative path and link boundaries", (t) => {
  const { home, root, add, read } = library(t);
  const [input] = add("installed:codex", 1);
  assert.ok(read(input).text?.includes(input.pack));
  assert.throws(() => read({ ...input, relativePath: "other" }), /no skill/);
  assert.throws(() => read({ ...input, pack: "installed--codex" }), /unknown pack/);
  const folder = packDir(home, input.pack);
  const renamed = packDir(home, "renamed");
  fs.renameSync(folder, renamed);
  assert.ok(read(input).text?.includes(input.pack));
  const moved = path.join(root, "elsewhere");
  fs.renameSync(renamed, moved);
  fs.symlinkSync(moved, folder, "junction");
  assert.throws(() => read(input), /unknown pack/);
});

test("switch lookups preserve installed overrides, duplicate names and global switch priority", () => {
  const packId = "installed:codex";
  function installed(name: string, status: HarnessSkillStateKind, relativePath = name): InstalledSkill {
    return {
      name, packId, relativePath, key: relativePath, rootId: "codex", folderName: relativePath,
      directory: relativePath, author: "fixture", quarantined: status === "quarantined",
      harnesses: ["codex"], states: [{ harness: "codex", status, canToggle: true }],
    };
  }
  const enabled = indexSkillSwitches({
    packs: [{ id: "other", author: "fixture", source: "other", skills: [{ name: "one", packId: "other", relativePath: "one", folderName: "one" }, { name: "two", packId: "other", relativePath: "two", folderName: "two" }] }],
    profiles: [], clashes: [],
    installed: [installed("one", "off-packdeck"), installed("one", "on", "copy"), installed("two", "off-external"), installed("three", "quarantined")],
    switches: [
      { packId, name: "two", enabled: false },
      { packId, name: "missing", enabled: false },
      { packId: "other", name: "one", enabled: false, harness: "codex" },
      { packId: "other", name: "two", enabled: false },
      { packId: "other", name: "two", enabled: true },
    ],
  });
  assert.equal(enabled(packId, "one"), false);
  assert.equal(enabled(packId, "two"), true);
  assert.equal(enabled(packId, "three"), false);
  assert.equal(enabled(packId, "missing"), false);
  assert.equal(enabled("other", "one"), true);
  assert.equal(enabled("other", "two"), false);
  assert.equal(enabled("other", "unknown"), true);
});

// Rule: reading a skill by its pack id returns a pack saved in the library under that id - the one in the folder
// Packdeck saves that id in whenever that folder holds it - never a pack saved under another id or reached through a
// link, and it finds one whenever the library holds a plain folder with a pack saved under that id.
test("every arrangement of two packs' folders, renamed copies and links up to the bound: a pack read returns only a pack saved under its id", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-pack-reads-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ids = ["owner/repo", "installed:codex"];
  const queries = [...ids, "local-a", "", ".", "..", "a\\b", "installed--codex", "owner__repo"];
  // A standard Windows account cannot make file links; the linked pack.json cases then go and the rest still run.
  const probe = path.join(root, "link-probe");
  let fileLinks = true;
  try {
    fs.symlinkSync(path.join(root, "missing"), probe, "file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    fileLinks = false;
    t.diagnostic("this account cannot make file links, so no arrangement holds a linked pack.json");
  }
  const ownFolder = (["none", "saved", "other-pack", "linked-folder", "linked-file"] as const).filter((state) => fileLinks || state !== "linked-file");
  const renamedCopy = ["none", "saved", "linked-folder"] as const;
  let made = 0;
  function saved(id: string, marker: string): string {
    const staging = path.join(root, `staging-${made++}`);
    savePack(staging, { id, source: marker, author: "fixture", skills: [], branch: null, defaultBranch: null, commit: null, installedPluginNames: [] });
    return packDir(staging, id);
  }
  let cases = 0;
  for (const linkedLibrary of [false, true])
    for (const own0 of ownFolder) for (const own1 of ownFolder)
      for (const copy0 of renamedCopy) for (const copy1 of renamedCopy) {
        const place = path.join(root, `case-${cases++}`);
        const home = path.join(place, "packdeck");
        const outside = path.join(place, "outside");
        const library = linkedLibrary ? path.join(outside, "library") : path.join(home, "library");
        fs.mkdirSync(outside, { recursive: true });
        fs.mkdirSync(home, { recursive: true });
        fs.mkdirSync(library, { recursive: true });
        if (linkedLibrary) fs.symlinkSync(library, path.join(home, "library"), "junction");
        // Plain folders holding a plain pack.json, by folder name: the saved id and the marker naming that copy.
        const plain = new Map<string, { id: string; marker: string }>();
        const arrangement = [[own0, copy0], [own1, copy1]] as const;
        arrangement.forEach(([own, copy], index) => {
          const id = ids[index]!, name = path.basename(packDir(home, id));
          if (own === "saved" || own === "other-pack") {
            const holds = own === "saved" ? id : ids[1 - index]!;
            fs.renameSync(saved(holds, `own-${index}`), path.join(library, name));
            plain.set(name, { id: holds, marker: `own-${index}` });
          } else if (own === "linked-folder") {
            fs.renameSync(saved(id, `own-${index}`), path.join(outside, name));
            fs.symlinkSync(path.join(outside, name), path.join(library, name), "junction");
          } else if (own === "linked-file") {
            const file = path.join(outside, `${name}.json`);
            fs.mkdirSync(path.join(library, name));
            fs.renameSync(path.join(saved(id, `own-${index}`), "pack.json"), file);
            fs.symlinkSync(file, path.join(library, name, "pack.json"), "file");
          }
          const renamed = `renamed-${index}`;
          if (copy === "saved") {
            fs.renameSync(saved(id, `copy-${index}`), path.join(library, renamed));
            plain.set(renamed, { id, marker: `copy-${index}` });
          } else if (copy === "linked-folder") {
            fs.renameSync(saved(id, `copy-${index}`), path.join(outside, renamed));
            fs.symlinkSync(path.join(outside, renamed), path.join(library, renamed), "junction");
          }
        });
        const arranged = `library ${linkedLibrary ? "linked" : "plain"}, ${arrangement.map(([own, copy], index) => `${ids[index]}: own ${own}, renamed ${copy}`).join("; ")}`;
        for (const query of queries) {
          const found = loadPack(home, query);
          const allowed = linkedLibrary ? [] : [...plain.values()].filter(({ id }) => id === query).map(({ marker }) => marker);
          const own = linkedLibrary ? undefined : plain.get(path.basename(packDir(home, query)));
          const expected = own?.id === query ? [own.marker] : allowed;
          const message = `${arranged}; read ${JSON.stringify(query)} returned ${found ? `${found.id} (${found.source})` : "nothing"}`;
          if (expected.length === 0) assert.equal(found, undefined, message);
          else {
            assert.equal(found?.id, query, message);
            assert.ok(expected.includes(String(found?.source)), `${message}; expected one of ${expected.join(", ")}`);
          }
        }
      }
  assert.equal(cases, 2 * ownFolder.length ** 2 * renamedCopy.length ** 2);
});

// Rule: a library skill shows off for an agent exactly when a saved switch that is off reaches it the way the engine
// writes that agent's setting, whatever switches are on: Claude and Grok by skill name, from any pack or installed
// folder; Codex by pack, name and copy path, where a switch without a path reaches every copy; Antigravity by the folder
// name of any copy the switch matched. While a folder Grok reads holds an installed skill of that name, the engine leaves
// a library switch off for Grok unwritten, so Grok's settings decide the name in every pack: off while they list it, as
// Packdeck's entry or another, and otherwise kept on where a switch asked for off, unless a switch saved for that
// installed folder writes it off. Its main switch stays on while any agent has it on that no switch asked to turn off.
test("every combination of per-agent, whole-skill, other-pack and installed switches, with and without a Grok-read copy and Grok entry, for every copy: a library skill shows off exactly where the engine switches it off", () => {
  const packId = "example-team/everyday-skills", otherPack = "example-labs/review-kit", name = "plan-first";
  const agents: HarnessId[] = ["claude", "codex", "antigravity", "grok"];
  const first = "skills/plan-first", second = "extra/plan-first", renamed = "alt/planning";
  // The installed copy sits in Claude's folder, which Claude and Grok read and switch in their settings, or in Codex's,
  // which Grok does not read and only Codex switches.
  const installedCopy = (grokReads: boolean) => {
    const root = grokReads ? "claude" : "codex";
    const installedPack = `installed:${root}`;
    const settings: HarnessId[] = grokReads ? ["claude", "grok"] : ["codex"];
    const installed: InstalledSkill = {
      name, packId: installedPack, relativePath: "plan-first", key: `${installedPack}:plan-first`, rootId: root, folderName: "plan-first",
      directory: "plan-first", author: "already on this computer", quarantined: false, harnesses: [...settings, "kimi"],
      states: [...settings.map((harness) => ({ harness, status: "on" as const, canToggle: true, mode: "config" as const })), { harness: "kimi", status: "on", canToggle: true, mode: "quarantine" }],
    };
    return { installedPack, installed };
  };
  type Scope = "none" | "off" | "off-first-copy" | "on";
  const scopes: Scope[] = ["none", "off", "off-first-copy", "on"];
  type Elsewhere = "none" | "other-pack-claude-off" | "other-pack-off" | "installed-off";
  const elsewhere: Elsewhere[] = ["none", "other-pack-claude-off", "other-pack-off", "installed-off"];
  const record = (scope: Scope, harness?: HarnessId) => scope === "none" ? [] : [{
    packId, name, enabled: scope === "on", ...(scope === "off-first-copy" ? { relativePath: first } : {}), ...(harness ? { harness } : {}),
  }];
  const elsewhereSwitches = (other: Elsewhere, installedPack: string) =>
    other === "other-pack-claude-off" ? [{ packId: otherPack, name, enabled: false, harness: "claude" as const }]
    : other === "other-pack-off" ? [{ packId: otherPack, name, enabled: false }]
    : other === "installed-off" ? [{ packId: installedPack, name, enabled: false }]
    : [];
  const isOff = (scope: Scope) => scope === "off" || scope === "off-first-copy";
  // Grok's own settings: no entry for the name, one Packdeck's switch wrote, or one it did not.
  type GrokEntry = "none" | "packdeck" | "external";
  const grokEntries: GrokEntry[] = ["none", "packdeck", "external"];
  // Each copy checked, and the folder Antigravity knows it by. A lookup without a path stands for the pack's first copy.
  const copies = [
    { pack: packId, path: first, folder: "plan-first", same: first },
    { pack: packId, path: second, folder: "plan-first", same: second },
    { pack: packId, path: renamed, folder: "planning", same: renamed },
    { pack: packId, path: undefined, folder: "plan-first", same: first },
    { pack: otherPack, path: "plan-first", folder: "plan-first", same: "plan-first" },
  ];
  let cases = 0;
  for (let combination = 0; combination < scopes.length ** agents.length; combination++)
    for (const whole of scopes)
      for (const other of elsewhere)
        for (const grokReads of [true, false])
          for (const grokEntry of grokEntries)
          for (const wholeFirst of [true, false]) {
            cases++;
            const states = agents.map((_, index) => scopes[Math.floor(combination / scopes.length ** index) % scopes.length]!);
            const scopeOf = (agent: HarnessId) => states[agents.indexOf(agent)]!;
            const agentSwitches = agents.flatMap((harness, index) => record(states[index]!, harness));
            const { installedPack, installed } = installedCopy(grokReads);
            const packs = [
              { id: packId, author: "example-team", source: "everyday-skills", skills: [
                { name, packId, relativePath: first, folderName: "plan-first" },
                { name, packId, relativePath: second, folderName: "plan-first" },
                { name, packId, relativePath: renamed, folderName: "planning" },
                { name: "tidy-up", packId, relativePath: "skills/tidy-up", folderName: "tidy-up" },
              ] },
              { id: otherPack, author: "example-labs", source: "review-kit", skills: [{ name, packId: otherPack, relativePath: "plan-first", folderName: "plan-first" }] },
              { id: installedPack, author: "already on this computer", source: installed.rootId!, skills: [{ name, packId: installedPack, relativePath: "plan-first", folderName: "plan-first" }] },
            ];
            const enabled = indexSkillSwitches({
              packs, profiles: [], clashes: [], installed: [installed],
              grokSkillsOff: grokEntry === "none" ? [] : [{ name, packdeck: grokEntry === "packdeck" }],
              switches: [
                { packId, name: "tidy-up", enabled: false },
                ...elsewhereSwitches(other, installedPack),
                ...(wholeFirst ? [...record(whole), ...agentSwitches] : [...agentSwitches, ...record(whole)]),
              ],
            });
            // The folders Antigravity excludes: each off switch's matched copies in its own pack.
            const excluded = new Set<string>();
            for (const scope of [whole, scopeOf("antigravity")]) {
              if (scope === "off") excluded.add("plan-first").add("planning");
              if (scope === "off-first-copy") excluded.add("plan-first");
            }
            if (other === "other-pack-off") excluded.add("plan-first");
            const installedOff = other === "installed-off";
            // Grok: a library switch off is written only while no folder Grok reads holds the name, and Grok's settings
            // decide it otherwise; the installed folder's switch is always written, and reaches Claude and Grok only from
            // Claude's folder.
            const grokAsked = isOff(whole) || isOff(scopeOf("grok")) || other === "other-pack-off";
            const settingsDecide = grokReads && !installedOff;
            const grokOff = grokReads ? installedOff || grokEntry !== "none" : grokAsked;
            const grokKept = settingsDecide && grokAsked && grokEntry === "none";
            const grokSettingsOff = settingsDecide && grokEntry !== "none" ? (grokEntry === "packdeck" ? "off-packdeck" : "off-external") : undefined;
            for (const copy of copies) {
              const inPack = copy.pack === packId;
              const codexReaches = (scope: Scope) => inPack && (scope === "off" || (scope === "off-first-copy" && copy.same === first));
              const off: Record<string, boolean> = {
                claude: isOff(whole) || isOff(scopeOf("claude")) || other === "other-pack-claude-off" || other === "other-pack-off" || (installedOff && grokReads),
                grok: grokOff,
                codex: inPack ? codexReaches(whole) || codexReaches(scopeOf("codex")) : other === "other-pack-off",
                antigravity: excluded.has(copy.folder),
              };
              const message = `whole ${whole}, agents ${agents.map((agent, index) => `${agent} ${states[index]}`).join(", ")}, elsewhere ${other}, installed copy ${grokReads ? "Grok reads" : "Grok does not read"}, Grok entry ${grokEntry}, whole switch ${wholeFirst ? "first" : "last"}, ${copy.pack} copy ${copy.path ?? "without a path"}`;
              for (const harness of agents)
                assert.equal(enabled(copy.pack, name, harness, copy.path), !off[harness], `${message}: ${harness}`);
              assert.deepEqual(enabled.kept(copy.pack, name), grokKept ? ["grok"] : [], `${message}: kept on`);
              assert.equal(enabled.grokSettingsOff(copy.pack, name), grokSettingsOff, `${message}: Grok's settings`);
              assert.equal(enabled(copy.pack, name, undefined, copy.path), agents.some((agent) => !off[agent] && !(agent === "grok" && grokKept)), `${message}: main switch`);
            }
            assert.equal(enabled(packId, "tidy-up", undefined, "skills/tidy-up"), false, "another skill's switch");
          }
  assert.equal(cases, scopes.length ** agents.length * scopes.length * elsewhere.length * 2 * grokEntries.length * 2);
});
