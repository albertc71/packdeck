import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { agentName } from "../src/harness-registry.ts";
import { indexSkillSwitches } from "../desktop/src/panel/skill-switches.ts";
import type { HarnessId, InstalledSkill, HarnessSkillStateKind } from "../desktop/src/panel/model.ts";
import { openEngine } from "../src/engine.ts";
import { nestedSkillParents } from "../src/harness-state.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { packDir } from "../src/paths.ts";
import { discoverSkills } from "../src/skills.ts";
import { createSnapshotHolder } from "../src/snapshot-parts.ts";
import { INSTALLED_AUTHOR, loadPack, savePack } from "../src/store.ts";
import type { SkillRecord } from "../src/types.ts";
import { chooseFilter, chooseMenu, closePanel, itemPanel, openAgentSwitches, openItem, openPart, setup, showDetails, waitForDom, waitForResults } from "./panel-setup.ts";

const GROK = agentName("grok");

// A standard Windows account cannot make file links; the linked pack.json cases then go and the rest still run.
function canLinkFiles(t: TestContext, root: string): boolean {
  try {
    fs.symlinkSync(path.join(root, "missing"), path.join(root, "link-probe"), "file");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    t.diagnostic("this account cannot make file links, so no case holds a linked pack.json");
    return false;
  }
}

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
  const fileLinks = canLinkFiles(t, root);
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
// writes that agent's setting, whatever switches are on: Claude and Grok by skill name, from any pack, and Grok also from
// an installed folder, whose switch leaves Claude the copy a profile gives; Codex by pack, name and copy path, where a
// switch without a path reaches every copy; Antigravity by the folder name of any copy the switch matched. While a folder
// Grok reads holds an installed skill of that name, the engine leaves a library switch off for Grok unwritten, so Grok's
// settings decide the name in every pack: off while they list it, as Packdeck's entry or another, and otherwise kept on
// where a switch asked for off, unless a switch saved for that installed folder writes it off. Its main switch stays on
// while any agent has it on that no switch asked to turn off.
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
            // decide it otherwise; the installed folder's switch is always written, and reaches Grok only from Claude's
            // folder.
            const grokAsked = isOff(whole) || isOff(scopeOf("grok")) || other === "other-pack-off";
            const settingsDecide = grokReads && !installedOff;
            const grokOff = grokReads ? installedOff || grokEntry !== "none" : grokAsked;
            const grokKept = settingsDecide && grokAsked && grokEntry === "none";
            const grokSettingsOff = settingsDecide && grokEntry !== "none" ? (grokEntry === "packdeck" ? "off-packdeck" : "off-external") : undefined;
            for (const copy of copies) {
              const inPack = copy.pack === packId;
              const codexReaches = (scope: Scope) => inPack && (scope === "off" || (scope === "off-first-copy" && copy.same === first));
              const off: Record<string, boolean> = {
                claude: isOff(whole) || isOff(scopeOf("claude")) || other === "other-pack-claude-off" || other === "other-pack-off",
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

function randomIndex(seed: number) {
  return (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 0x100000000) * n);
  };
}

function writeSkill(directory: string, name: string, author = "Review team") {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "SKILL.md"),
    `---\nname: ${name}\nauthor: ${author}\ndescription: Review changes in ${path.basename(directory)}.\n---\n\n# ${name}\nCheck the affected callers before merging.\n`);
}

type ExpectedSkill = {
  key: string; pack: string; folder: string; name: string; label: string; installed: boolean; on: boolean;
};

async function largePanel(t: TestContext, audits = 58) {
  const skills: ExpectedSkill[] = [];
  const add = (pack: string, folder: string, name: string, label = `Toggle ${name}`) =>
    skills.push({ key: `${pack}:${folder}`, pack, folder, name, label, installed: pack === "installed:codex", on: true });
  for (let i = 0; i < audits; i++) {
    const name = `audit-${String(i).padStart(3, "0")}`;
    add("installed:codex", name, name);
  }
  // The Codex copies share a name but switch independently. The library copies also share three agents' switches.
  add("installed:codex", "first-copy", "tdd");
  add("installed:codex", "second-copy", "tdd");
  add("matt", "skills/grill-with-docs", "grill-with-docs");
  add("matt", "skills/tdd", "tdd", `Toggle tdd, also tdd in pstack for Claude, Antigravity and ${GROK}`);
  add("pstack", "skills/blast-radius", "blast-radius");
  add("pstack", "skills/tdd", "tdd", `Toggle tdd, also tdd in matt for Claude, Antigravity and ${GROK}`);

  type Snapshot = ReturnType<ReturnType<typeof createPanelRequests>["packdeck.snapshot"]>;
  let snapshot!: Snapshot;
  const held = createSnapshotHolder<Snapshot>();
  const panel = await setup(t, (name, result) => {
    // The whole library as the panel now holds it, since an answer can carry only what changed.
    if (name === "packdeck.snapshot") snapshot = held.take(result)!;
    return result;
  }, (dir) => {
    const root = path.join(dir, "codex", "skills");
    for (const skill of skills) if (skill.installed) writeSkill(path.join(root, skill.folder), skill.name);
    return { homes: {
      packdeck: path.join(dir, "packdeck"), claude: path.join(dir, "claude"), codex: path.join(dir, "codex"),
      gemini: path.join(dir, "gemini"), grok: path.join(dir, "grok"),
      skillRoots: [{ id: "codex", path: root, harnesses: ["codex"], configHarnesses: ["codex"] }],
    } };
  });
  const { doc, dom } = panel;
  const calls: Array<{ name: string; input: unknown }> = [];
  const request = dom.window.packdeckRequest;
  dom.window.packdeckRequest = (name: string, input?: unknown) => {
    calls.push({ name, input: structuredClone(input) });
    return request(name, input);
  };

  // Supply layout before navigation so mounting the entire catalog even once is observable.
  const prototype = dom.window.HTMLDivElement.prototype;
  const measured = (node: Element) => node.matches('.library-list, .library-list [role="list"]');
  let width = 650, top = 0;
  let widthOnScroll: number | undefined;
  Object.defineProperties(prototype, {
    clientWidth: { get() { return measured(this) ? width : 0; } },
    clientHeight: { get() { return this.matches(".library-list") ? 300 : 0; } },
    scrollTop: {
      get() { return this.matches(".library-list") ? top : 0; },
      set(value: number) {
        if (!this.matches(".library-list")) return;
        top = value;
        if (widthOnScroll !== undefined) {
          width = widthOnScroll;
          widthOnScroll = undefined;
        }
      },
    },
  });
  const results = () => doc.querySelector<HTMLElement>(".library-list")!;
  const rows = () => [...results().querySelectorAll<HTMLElement>("[data-skill-key]")];
  // One line holds one row, or as many tiles as fit side by side, and every line is as high as the next.
  const lineOf = (item: Element) => item.closest<HTMLElement>('[role="presentation"]')!;
  const lineHeight = () => parseFloat(lineOf(rows()[0]).style.height);
  const lineNumber = (item: Element) => parseFloat(lineOf(item).style.top) / lineHeight() + 1;
  const lineCount = () => parseFloat(results().querySelector<HTMLElement>('[role="list"]')!.style.height) / lineHeight();
  const lineAt = (line: number) => [...results().querySelectorAll<HTMLElement>('[role="presentation"]')].find((node) => parseFloat(node.style.top) === (line - 1) * lineHeight());
  // How far the top edge of the list has gone into the line that holds this item.
  const offsetIn = (item: Element) => results().scrollTop - parseFloat(lineOf(item).style.top);
  const idle = () => waitForDom(doc, "the panel to finish its request", () => doc.querySelector('#app[aria-busy="false"]'));
  const search = async (query: string) => {
    const input = doc.querySelector<HTMLInputElement>("#skills-search")!;
    input.focus();
    panel.type(input, query);
    await waitForResults(doc);
    assert.equal(input.value, query);
  };
  const scroll = async (line: number, offset = 0) => {
    const node = results();
    assert.ok(lineHeight() > 0);
    node.scrollTop = (line - 1) * lineHeight() + offset;
    node.dispatchEvent(new dom.window.Event("scroll"));
    await waitForDom(doc, `line ${line}`, () => lineAt(line));
  };
  const resize = (value: number, nextWidth?: number) => {
    width = value;
    widthOnScroll = nextWidth;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
  };
  return { ...panel, skills, calls, snapshot: () => snapshot, results, rows, lineOf, lineHeight, lineNumber, lineCount, lineAt, offsetIn, idle, search, scroll, resize };
}

type LargePanel = Awaited<ReturnType<typeof largePanel>>;

function verifyRows(panel: LargePanel, expected: ExpectedSkill[], grid: boolean, context: string) {
  const { rows, lineCount, lineNumber, snapshot, doc } = panel;
  const visible = expected.length ? rows() : [...doc.querySelectorAll<HTMLElement>("[data-skill-key]")];
  assert.equal(doc.querySelector("#messages .error")?.textContent ?? "", "", context);
  assert.equal(visible.length > 0, expected.length > 0, context);
  assert.ok(visible.length <= (grid ? 18 : 12), `${context}: only the viewport, overscan and the lines around the focused one`);
  if (!expected.length) {
    assert.match(doc.querySelector("#content")!.textContent!, /Nothing (here )?matches/);
    return;
  }
  const columns = grid ? 2 : 1;
  assert.equal(lineCount(), Math.ceil(expected.length / columns), context);
  const keys = new Set<string>();
  for (const row of visible) {
    const key = row.dataset.skillKey!;
    assert.ok(!keys.has(key), `${context}: duplicate ${key}`);
    keys.add(key);
    const place = Number(row.getAttribute("aria-posinset"));
    assert.equal(row.getAttribute("aria-setsize"), String(expected.length), context);
    assert.equal(lineNumber(row), Math.ceil(place / columns), `${context}: the line of place ${place}`);
    const skill = expected[place - 1];
    assert.equal(key, skill?.key, `${context}: place ${place}`);
    assert.equal(row.querySelector('[data-focus-key^="skill-inspect:"]')?.textContent, skill.name, context);
    const master = row.querySelector<HTMLButtonElement>('button[role="switch"]')!;
    assert.equal(master.getAttribute("aria-label"), skill.label, context);
    assert.equal(master.getAttribute("aria-checked"), String(skill.on), context);
    const engine = snapshot();
    if (skill.installed) {
      const copy = engine.installed.find((entry) => entry.key === key);
      assert.equal(copy?.name, skill.name, context);
      assert.equal(copy?.relativePath, skill.folder, context);
      assert.equal(copy?.states[0].status, skill.on ? "on" : "off-packdeck", context);
      assert.doesNotMatch(row.querySelector('[data-testid="row-details"]')?.textContent ?? "", /Codex (on|off)/, `${context}: Codex follows the switch`);
    } else {
      const pack = engine.packs.find((entry) => entry.id === skill.pack);
      assert.equal(pack?.skills.find((entry) => entry.relativePath === skill.folder)?.name, skill.name, context);
      assert.equal(engine.switches.some((s) => s.packId === skill.pack && s.name === skill.name && !s.enabled), !skill.on, context);
    }
  }
}

// The Library counts plugins, instruction files and, with Show details on, mods again after a refresh, for their type
// buttons, and the panel reads the sets a coding agent staged after every request.
const READS = ["packdeck.read", "packdeck.code.flags", "packdeck.doctor", "packdeck.snapshot", "packdeck.parts", "packdeck.draft.list", "packdeck.nativePlugins.list", "packdeck.instructions.list", "packdeck.plugins.staged", "packdeck.mods.list"];

// The request names one displayed identity. Its advertised scope can include same-name copies or a shared folder.
async function clickSwitch(panel: LargePanel, row: HTMLElement, agent: boolean) {
  const skill = panel.skills.find((s) => s.key === row.dataset.skillKey)!;
  const enabled = !skill.on;
  const expected = skill.installed
    ? { name: "packdeck.installed.toggle", input: { pack: skill.pack, path: skill.folder, enabled, ...(agent ? { harness: "codex" } : {}) } }
    : { name: "packdeck.skill.switch", input: { pack: skill.pack, name: skill.name, enabled } };
  const start = panel.calls.length;
  if (agent) {
    const control = (await openAgentSwitches(panel.doc, row)).find("Codex")!;
    assert.equal(control.getAttribute("aria-label"), `Toggle ${skill.name} for Codex`);
    assert.equal(control.getAttribute("aria-checked"), String(skill.on));
    control.click();
    await panel.idle();
    await closePanel(panel.doc);
  } else row.querySelector<HTMLButtonElement>('button[role="switch"]')!.click();
  await panel.idle();
  const writes = panel.calls.slice(start).filter(({ name }) => !READS.includes(name));
  assert.deepEqual(writes, [expected], skill.key);
  skill.on = enabled;
}

// approved plan: faster lists. Reordering and recycling must preserve the identity and scope advertised by each label.
test("seeded browsing and sorting send each switch request for the displayed skill at its labelled scope and no other target", async (t) => {
  const panel = await largePanel(t);
  const { nav, doc, button, skills, rows, requests, idle, search, scroll, refresh } = panel;
  const random = randomIndex(0x5464af);
  const tagged = new Set(["installed:codex:audit-005", "installed:codex:second-copy", "matt:skills/tdd"]);
  requests["packdeck.tags.batch"]({ keys: [...tagged], add: ["review"] });
  await refresh();
  await idle();
  // Show details names an agent that does not follow a skill's switch, which verifyRows reads.
  await showDetails(doc);
  nav("skills");
  let grid = false;
  let query = "", agent = "all", source = "all", status = "all", tag = "all";
  function expected() {
    const sharedOff = skills.some((s) => !s.installed && s.name === "tdd" && !s.on);
    return skills.filter((s) => {
      if (query && !s.name.includes(query) && !s.folder.includes(query)) return false;
      if (agent === "claude" && s.installed) return false;
      if (source !== "all" && source !== (s.installed ? "installed" : "local")) return false;
      if (tag !== "all" && tagged.has(s.key) !== (tag === "review")) return false;
      const shared = !s.installed && s.name === "tdd" && sharedOff;
      // No profile holds the library skills here, so their switch being on puts them in no agent.
      if (status === "on") return s.on && s.installed;
      if (status === "idle") return s.on && !s.installed;
      if (status === "off") return !s.on || (agent !== "codex" && shared);
      return status === "all";
    });
  }
  const verify = (step: string) => verifyRows(panel, expected(), grid, step);
  async function clear() {
    if (query || [agent, source, status, tag].some((value) => value !== "all")) {
      button("Clear filters").click();
      await waitForResults(doc);
    }
    query = "";
    agent = source = status = tag = "all";
    assert.equal(doc.querySelector<HTMLInputElement>("#skills-search")!.value, "");
  }
  verify("initial");
  await scroll(26);
  const retained = () => rows().map((row) => row.dataset.skillKey).filter((key) => key?.match(/:audit-02[678]$/));
  assert.deepEqual(retained(), ["installed:codex:audit-026", "installed:codex:audit-027", "installed:codex:audit-028"]);
  // One renamed folder passes two neighbours. The other now ties with a neighbour, so its path decides the order.
  for (const [folder, name] of [["audit-028", "audit-026"], ["audit-026", "audit-027"]] as const) {
    writeSkill(path.join(panel.dir, "codex", "skills", folder), name);
    const copy = skills.find((s) => s.folder === folder)!;
    copy.name = name;
    copy.label = `Toggle ${name}`;
  }
  const installed = skills.filter((s) => s.installed);
  installed.sort((a, b) => a.name.localeCompare(b.name) || a.folder.localeCompare(b.folder));
  skills.splice(0, installed.length, ...installed);
  await refresh();
  await idle();
  assert.deepEqual(retained(), ["installed:codex:audit-028", "installed:codex:audit-026", "installed:codex:audit-027"]);
  verify("refreshed names and order");
  for (const [folder, perAgent] of [["audit-026", false], ["audit-027", true]] as const) {
    await clickSwitch(panel, rows().find((row) => row.dataset.skillKey === `installed:codex:${folder}`)!, perAgent);
    verify(`reordered ${folder}`);
    assert.deepEqual(panel.snapshot().installed.filter((s) => s.states[0].status !== "on").map((s) => s.relativePath),
      installed.filter((s) => !s.on).map((s) => s.folder));
  }
  await search(query = "tdd");
  verify("same name in four places");
  for (const [key, perAgent] of [["installed:codex:second-copy", true], ["matt:skills/tdd", false],
    ["installed:codex:first-copy", false], ["pstack:skills/tdd", false], ["matt:skills/tdd", false]] as const) {
    await clickSwitch(panel, rows().find((row) => row.dataset.skillKey === key)!, perAgent);
    verify(key);
  }

  const installedRow = (row: HTMLElement) => row.dataset.skillKey!.startsWith("installed:");
  const pick = (values: string[]) => values[random(values.length)]!;
  for (let sequence = 0; sequence < 12; sequence++) {
    await clear();
    verify(`sequence ${sequence}`);
    const operations = ["scroll", "search", "clear", "agent", "source", "status", "tag", "layout", "master", "individual"];
    for (let step = 0; step < 18; step++) {
      const op = operations.length ? operations.splice(random(operations.length), 1)[0]!
        : pick(["search", "scroll", "layout", "master", "individual", "clear", "status"]);
      const message = `sequence ${sequence}, step ${step}, ${op}`;
      if ((!expected().length && ["scroll", "master", "individual"].includes(op)) ||
          (op === "individual" && !rows().some(installedRow))) {
        await clear();
        verify(`${message} after clear`);
      }
      switch (op) {
        case "search": await search(query = pick(["audit-0", "tdd", "second-copy", "audit-012", "absent-query", ""])); break;
        case "clear": await clear(); break;
        case "agent": await chooseFilter(doc, "Filter by agent", agent = pick(["codex", "claude", "all"])); break;
        case "source": await chooseFilter(doc, "Filter by source", source = pick(["local", "installed", "all"])); break;
        case "status": await chooseFilter(doc, "Filter by status", status = pick(["off", "on", "idle", "all"])); break;
        case "tag": await chooseFilter(doc, "Filter by tag", tag = pick(["review", "__untagged__", "all"])); break;
        case "layout": await chooseMenu(doc, "View", grid ? "List" : "Tiles"); grid = !grid; break;
        case "scroll": await scroll(1 + random(Math.ceil(expected().length / (grid ? 2 : 1)))); break;
        default: {
          const perAgent = op === "individual";
          if (perAgent && !rows().some(installedRow)) await scroll(1);
          const choices = rows().filter((row) => !perAgent || installedRow(row));
          assert.ok(choices.length, message);
          await clickSwitch(panel, choices[random(choices.length)]!, perAgent);
        }
      }
      verify(message);
    }
  }
});

// approved plan: faster lists. The first paint, not just the settled view, must have bounded DOM size.
test("both layouts mount a window, number every item and reach every skill", async (t) => {
  const panel = await largePanel(t);
  const { nav, doc, dom, skills, rows, lineCount, lineNumber, scroll, search, results, resize } = panel;
  const changes: MutationRecord[] = [];
  const firstMount = new dom.window.MutationObserver((records) => { changes.push(...records); });
  firstMount.observe(doc, { childList: true, subtree: true });
  nav("skills");
  const mounted = new Set<Element>();
  for (const change of [...changes, ...firstMount.takeRecords()]) {
    for (const node of [...change.addedNodes, ...change.removedNodes]) {
      if (!(node instanceof dom.window.Element)) continue;
      if (node.matches("[data-skill-key]")) mounted.add(node);
      for (const row of node.querySelectorAll("[data-skill-key]")) mounted.add(row);
    }
  }
  firstMount.disconnect();
  assert.ok(mounted.size > 0 && mounted.size <= 8, `no initial full mount: ${mounted.size} of ${skills.length} rows drawn`);
  for (const grid of [false, true]) {
    if (grid) {
      await chooseMenu(doc, "View", "Tiles");
      resize(800);
      await waitForDom(doc, "three columns", () => lineCount() === 22);
      assert.equal(lineNumber(rows()[2]), 1);
      resize(650);
      await waitForDom(doc, "two columns", () => lineCount() === 32);
    }
    const count = grid ? 32 : 64;
    assert.equal(lineCount(), count);
    const seen = new Set<string>();
    for (let row = 1; row <= count; row += 2) {
      await scroll(row);
      verifyRows(panel, skills, grid, `row ${row}`);
      for (const item of rows()) seen.add(item.dataset.skillKey!);
    }
    await scroll(count);
    for (const item of rows()) seen.add(item.dataset.skillKey!);
    assert.deepEqual(seen, new Set(skills.map((skill) => skill.key)));
    await search("AUDIT-007");
    assert.deepEqual(rows().map((row) => row.dataset.skillKey), ["installed:codex:audit-007"]);
    assert.equal(results().scrollTop, 0);
    await search("");
    await scroll(count);
    await chooseFilter(doc, "Filter by source", "local");
    assert.deepEqual(rows().map((row) => row.dataset.skillKey), [
      "matt:skills/grill-with-docs", "matt:skills/tdd", "pstack:skills/blast-radius", "pstack:skills/tdd",
    ]);
    await chooseFilter(doc, "Filter by source", "all");
  }
});

// approved plan: faster lists. A tag shown on a row above the viewport must leave a partially visible row in place.
test("refreshing the first tag preserves the first visible skill and its partial row offset", async (t) => {
  const { doc, nav, scroll, results, rows, offsetIn, lineHeight, requests, idle, refresh } = await largePanel(t);
  await showDetails(doc);
  nav("skills");
  await chooseMenu(doc, "View", "Tiles");
  await scroll(21, 37);
  function firstVisible() {
    const first = rows().find((row) => offsetIn(row) < lineHeight())!;
    return { key: first.dataset.skillKey, offset: offsetIn(first) };
  }
  assert.deepEqual(firstVisible(), { key: "installed:codex:audit-040", offset: 37 });
  requests["packdeck.tags.set"]({ key: "installed:codex:audit-000", tags: ["review"] });
  await refresh();
  await idle();
  assert.deepEqual(firstVisible(), { key: "installed:codex:audit-040", offset: 37 });
  results().scrollTop = 0;
  results().dispatchEvent(new doc.defaultView!.Event("scroll"));
  await waitForDom(doc, "the tag on the first tile", () => rows()[0].querySelector('[data-testid="row-details"]')?.textContent?.includes("review"));
});

// approved plan: faster lists. The focused skill stays in place while a window resize arrives in several steps.
test("a second width during scroll correction keeps the focused card at its original offset", async (t) => {
  const { doc, nav, scroll, results, resize, lineCount, lineNumber, offsetIn } = await largePanel(t);
  nav("skills");
  await chooseMenu(doc, "View", "Tiles");
  resize(800);
  await waitForDom(doc, "three columns", () => lineCount() === 22);
  await scroll(12, 23);
  const control = () => results().querySelector<HTMLButtonElement>('[data-focus-key="skill-terminal:installed:codex:audit-033"]')!;
  control().focus();
  resize(650, 420);
  await waitForDom(doc, "the final single-column layout", () => lineCount() === 64);
  assert.ok(doc.activeElement === control());
  assert.equal(lineNumber(control()), 34);
  assert.equal(offsetIn(control()), 23);
});

// approved plan: faster lists. The two cards in this row split across different rows at three columns.
test("grid reflow keeps the exact focused control and anchors the focused or inspected card", async (t) => {
  const { doc, nav, scroll, results, resize, lineCount, lineNumber, offsetIn, button, type, idle } = await largePanel(t);
  nav("skills");
  await chooseMenu(doc, "View", "Tiles");
  await scroll(17, 23);
  const key = "skill-terminal:installed:codex:audit-033";
  const control = () => results().querySelector<HTMLButtonElement>(`[data-focus-key="${key}"]`)!;
  assert.equal(lineNumber(control()), 17);
  control().focus();
  // A shrinking scroll range can change the DOM position before ResizeObserver reports the new width.
  results().scrollTop = 0;
  resize(800);
  await waitForDom(doc, "three columns after reflow", () => lineCount() === 22);
  assert.equal(lineNumber(control()), 12);
  assert.ok(doc.activeElement === control(), "the exact Test button regains focus");
  assert.equal(offsetIn(control()), 23);

  // Opening from the palette leaves no list control focused. On returning to two columns, 034 splits from 033.
  const opener = button("Search or ask");
  opener.focus();
  opener.click();
  const input = doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!;
  type(input, "audit-034");
  input.dispatchEvent(new doc.defaultView!.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await idle();
  assert.equal(itemPanel(doc)?.querySelector("h2")?.textContent, "audit-034");
  resize(650);
  await waitForDom(doc, "two columns beside the panel", () => lineCount() === 32);
  const inspected = results().querySelector('[data-skill-key="installed:codex:audit-034"]')!;
  assert.equal(lineNumber(inspected), 18);
  assert.equal(offsetIn(inspected), 23);
});

// approved plan: faster lists, and the new Library, whose rows never move. Show details adds one line of 24px to each row
// and tile whatever it holds; every tag is in the skill's panel. The calm look keeps every row at 57px or less.
test("a skill with many tags is no higher than the next, and its panel shows them all", async (t) => {
  const { doc, nav, rows, requests, idle, lineOf, refresh } = await largePanel(t);
  const tags = ["documentation-review", "cross-platform-tests", "backward-compatibility", "deployment-readiness"];
  requests["packdeck.tags.set"]({ key: "installed:codex:audit-000", tags });
  await refresh();
  await idle();
  const sameHeight = () => {
    const [tagged, next] = [rows()[0], rows()[3]].map((row) => parseFloat(lineOf(row).style.height));
    assert.equal(tagged, next);
    return tagged;
  };
  nav("skills");
  const plain = sameHeight();
  assert.ok(plain <= 57, `a row is ${plain}px`);
  assert.ok(!rows()[0].querySelector('[data-testid="row-details"]'), "a row names no tag until Show details is on");
  await showDetails(doc);
  await nav("skills");
  for (const grid of [false, true]) {
    if (grid) await chooseMenu(doc, "View", "Tiles");
    const details = rows()[0].querySelector<HTMLElement>('[data-testid="row-details"]')!;
    assert.deepEqual([...details.querySelectorAll('[data-slot="badge"]')].map((badge) => badge.textContent), tags);
    const height = sameHeight();
    if (!grid) assert.equal(height, plain + 24);
  }
  await openItem(doc, rows()[0]);
  const shown = [...(await openPart(doc, "tags")).querySelectorAll('ul[aria-label="Tags"] li')].map((node) => node.textContent);
  assert.deepEqual(shown, tags);
});

// approved plan: faster lists. A disabled switch can lose focus to body while the replacement snapshot is pending.
test("focus, adjacent tab stops and the inspector trigger survive distant scrolling in both layouts", async (t) => {
  const panel = await largePanel(t);
  const { doc, nav, button, results, scroll, lineAt, holdSnapshot, idle } = panel;
  nav("skills");
  for (const grid of [false, true]) {
    if (grid) await chooseMenu(doc, "View", "Tiles");
    await scroll(1);
    const second = lineAt(2)!;
    const toggle = second.querySelector<HTMLButtonElement>('button[role="switch"]')!;
    toggle.focus();
    await scroll(grid ? 32 : 64);
    assert.ok(toggle.isConnected && doc.activeElement === toggle);
    for (const line of [1, 3]) assert.ok(lineAt(line)?.querySelector("button"));
    assert.ok(!lineAt(10));

    const release = holdSnapshot();
    try {
      toggle.click();
      assert.ok(toggle.disabled);
      doc.body.tabIndex = -1;
      doc.body.focus();
      assert.ok(doc.activeElement === doc.body);
      await scroll(15);
      assert.ok(toggle.isConnected, "the disabled button is still mounted");
    } finally { release(); }
    await idle();
    assert.ok(doc.activeElement === toggle && !toggle.disabled);
    assert.equal(toggle.getAttribute("aria-checked"), "false");

    const title = second.querySelector<HTMLButtonElement>('[data-focus-key^="skill-inspect:"]')!;
    title.focus();
    title.click();
    await idle();
    assert.ok(doc.querySelector("[data-item-panel]"));
    await scroll(25);
    assert.ok(title.isConnected);
    await closePanel(doc);
    assert.ok(title.isConnected);
    assert.ok(doc.activeElement === title, "closing returns focus to the original row");
  }

  // A palette result has no focused row to keep it mounted. Only the inspector key identifies this copy.
  await scroll(1);
  const opener = button("Search or ask");
  opener.focus();
  opener.click();
  const input = doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!;
  const inspected = () => results().querySelector('[data-skill-key="installed:codex:audit-047"]');
  assert.ok(!inspected());
  panel.type(input, "audit-047");
  input.dispatchEvent(new doc.defaultView!.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await idle();
  assert.ok(inspected());
  await scroll(1);
  assert.ok(inspected());
});

// approved plan: faster lists. A switch changed outside the panel must be fresh before the reader accepts a write.
test("the inspector shows the file during refresh and reverses an outside switch on the next press", async (t) => {
  const { doc, nav, requests, calls, rows, search, holdSnapshot, idle } = await largePanel(t);
  nav("skills");
  await search("grill-with-docs");
  assert.equal(rows()[0].querySelector('[role="switch"]')?.getAttribute("aria-checked"), "true");
  requests["packdeck.skill.switch"]({ pack: "matt", name: "grill-with-docs", enabled: false });
  const release = holdSnapshot();
  const start = calls.length;
  const toggle = () => doc.querySelector<HTMLButtonElement>('[data-item-panel] [role="switch"]')!;
  try {
    rows()[0].querySelector<HTMLButtonElement>('[data-focus-key^="skill-inspect:"]')!.click();
    await openPart(doc, "says");
    await waitForDom(doc, "file text before the snapshot answers", () =>
      doc.querySelector("[data-item-panel]")?.textContent?.includes("Read the docs, then ask what is still unclear."));
    assert.ok(toggle().disabled, "the pending snapshot locks the inspector switch");
  } finally { release(); }
  await idle();
  // Home's look for problems comes a second after the library settles, at any point of a slow run.
  assert.deepEqual(calls.slice(start).map(({ name }) => name).filter((name) => !["packdeck.read", "packdeck.code.flags", "packdeck.doctor", "packdeck.nativePlugins.list", "packdeck.instructions.list", "packdeck.plugins.staged"].includes(name)),
    ["packdeck.snapshot", "packdeck.draft.list"]);
  assert.equal(toggle().getAttribute("aria-checked"), "false");
  toggle().click();
  await idle();
  assert.deepEqual(calls.slice(start).filter(({ name }) => name === "packdeck.skill.switch"), [
    { name: "packdeck.skill.switch", input: { pack: "matt", name: "grill-with-docs", enabled: true } },
  ]);
  assert.equal(toggle().getAttribute("aria-checked"), "true");
});

// approved plan: faster lists. A late refresh failure must not replace a successful file read with an error.
test("the inspector retains its text if the snapshot after reading fails", async (t) => {
  let fail = false;
  const { doc, nav } = await setup(t, (name, result) => {
    if (fail && name === "packdeck.snapshot") throw new Error("Snapshot unavailable");
    return result;
  });
  nav("skills");
  fail = true;
  doc.querySelector<HTMLButtonElement>('[data-focus-key="skill-inspect:matt:skills/grill-with-docs"]')!.click();
  await waitForDom(doc, "the failed refresh to settle", () => doc.querySelector('#app[aria-busy="false"]'));
  assert.match(doc.querySelector("#messages")!.textContent!, /Snapshot unavailable/);
  assert.match((await openPart(doc, "says")).textContent!, /Read the docs, then ask what is still unclear\./);
});

// React replaces the root props object on a render even if all attributes keep their previous values.
function rowProps(row: HTMLElement) {
  const key = Object.keys(row).find((name) => name.startsWith("__reactProps$"));
  assert.ok(key, "React attached props to the skill root");
  return Reflect.get(row, key);
}

// approved plan: faster lists. The lock belongs to controls, so unrelated rows should not render even transiently.
test("an independent switch renders one row and inspecting it leaves other rows untouched in both layouts", async (t) => {
  const panel = await largePanel(t);
  const { nav, rows, doc, dom, results } = panel;
  nav("skills");
  for (const grid of [false, true]) {
    if (grid) await chooseMenu(doc, "View", "Tiles");
    const before = rows();
    await waitForDom(doc, "the mounted descriptions", () => before.every((row) => row.querySelector('[title^="Review changes in "]')));
    const writeControls = before.flatMap((row) => [...row.querySelectorAll<HTMLElement>('[data-focus-key^="skill-switch:"]')]);
    const readControls = before.flatMap((row) => [...row.querySelectorAll<HTMLElement>('[data-focus-key^="skill-select:"], [data-focus-key^="skill-inspect:"], [data-focus-key^="skill-terminal:"]')]);
    const controls = [...writeControls, ...readControls];
    const props = before.map(rowProps);
    const rendered = () => rows().filter((row, i) => rowProps(row) !== props[i]).map((row) => row.dataset.skillKey);
    const changed = new Set<string>();
    const observer = new dom.window.MutationObserver((records) => {
      for (const { target } of records) {
        const element = target instanceof dom.window.Element ? target : target.parentElement;
        changed.add(element?.closest<HTMLElement>("[data-skill-key]")?.dataset.skillKey ?? "outside row");
      }
    });
    observer.observe(results(), { subtree: true, characterData: true, childList: true, attributeFilter: ["aria-checked", "aria-pressed", "aria-label"] });
    const switched = clickSwitch(panel, before[0], false);
    assert.ok(writeControls.every((control) => control.matches(':disabled, [aria-disabled="true"], [data-disabled]')),
      "the pending switch disables writing controls on every row");
    assert.ok(readControls.every((control) => !control.matches(':disabled, [aria-disabled="true"], [data-disabled]')),
      "read and selection controls stay usable while a switch is pending");
    await switched;
    await Promise.resolve();
    observer.disconnect();
    assert.deepEqual([...changed], ["installed:codex:audit-000"]);
    assert.deepEqual(rendered(), ["installed:codex:audit-000"]);
    assert.ok(before.every((row, index) => row === rows()[index]), "unchanged controls stay mounted");
    assert.ok(controls.every((control) => control.isConnected && !control.matches(':disabled, [aria-disabled="true"], [data-disabled]')));
    verifyRows(panel, panel.skills, grid, "after switch");
    before[0].querySelector<HTMLButtonElement>('[data-focus-key^="skill-inspect:"]')!.click();
    await panel.idle();
    assert.deepEqual(rendered().filter((key) => key !== "installed:codex:audit-000"), []);
    await closePanel(doc);
    assert.deepEqual(rendered().filter((key) => key !== "installed:codex:audit-000"), []);
    assert.ok(controls.every((control) => control.isConnected));
  }
});

// approved plan: faster lists. Enter before the deferred commit must never activate an earlier command.
test("palette caps broad matches and immediate Enter opens the newly typed skill", async (t) => {
  const { doc, button, type, idle, calls } = await largePanel(t);
  button("Search or ask").click();
  const input = doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!;
  const options = () => [...doc.querySelectorAll('.command-palette [role="option"]')];
  assert.equal(options().length, 20);
  type(input, "audit");
  await waitForResults(doc);
  assert.equal(options().length, 25);
  assert.equal(options()[0].querySelector(".font-semibold")?.textContent, "audit-000");
  const start = calls.length;
  type(input, "audit-047");
  input.dispatchEvent(new doc.defaultView!.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await idle();
  assert.ok(!doc.querySelector(".command-palette"));
  assert.equal(itemPanel(doc)?.querySelector("h2")?.textContent, "audit-047");
  assert.deepEqual(calls.slice(start).filter(({ name }) => name === "packdeck.read"), [
    { name: "packdeck.read", input: { pack: "installed:codex", skill: "audit-047", relativePath: "audit-047", studioKey: undefined } },
    { name: "packdeck.read", input: { pack: "installed:codex", skill: "audit-047", relativePath: "audit-047", file: "SKILL.md", studioKey: undefined } },
  ]);
});

// approved plan: faster lists. An empty previous ranking would swallow the first arrow if it supplied the count.
test("typing, ArrowDown and Enter in one turn opens the second current palette match", async (t) => {
  const { doc, button, type, idle } = await largePanel(t);
  button("Search or ask").click();
  const input = doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!;
  type(input, "no-such-command");
  await waitForResults(doc);
  assert.equal(doc.querySelectorAll('.command-palette [role="option"]').length, 0);
  type(input, "audit-04");
  input.dispatchEvent(new doc.defaultView!.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  input.dispatchEvent(new doc.defaultView!.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await idle();
  assert.equal(itemPanel(doc)?.querySelector("h2")?.textContent, "audit-041");
});

// approved plan: faster lists. The pointer can still be over the previous results when the input changes.
test("a stale palette option cannot change the new highlight or activate its old command", async (t) => {
  const { doc, button, type } = await largePanel(t);
  button("Search or ask").click();
  const input = doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!;
  type(input, "audit");
  await waitForResults(doc);
  const stale = doc.querySelectorAll<HTMLButtonElement>('.command-palette [role="option"] button')[3];
  type(input, "audit-04");
  stale.dispatchEvent(new doc.defaultView!.MouseEvent("mousemove", { bubbles: true }));
  stale.click();
  await waitForResults(doc);
  assert.equal(doc.querySelector('.command-palette [aria-selected="true"] .font-semibold')?.textContent, "audit-040");
  assert.ok(!doc.querySelector("[data-item-panel]"));
});

// approved plan: faster lists. Report individual edits so a slow deletion cannot hide in an average.
test("report Skills, query and palette times with 400 skills", async (t) => {
  const { nav, rows, search, button, doc, lineCount, requests, idle, type } = await largePanel(t, 394);
  const times: string[] = [];
  const record = (what: string, start: number) => times.push(`${what} ${(performance.now() - start).toFixed(1)}`);
  let start = performance.now();
  nav("skills");
  record("Skills", start);
  assert.equal(lineCount(), 400);
  for (const [layout, lines] of [["Tiles", 200], ["List", 400]] as const) {
    start = performance.now();
    await chooseMenu(doc, "View", layout);
    record(layout, start);
    assert.equal(lineCount(), lines);
  }
  const query = "audit-319";
  for (let i = 1; i <= query.length; i++) {
    start = performance.now();
    await search(query.slice(0, i));
    record(`search +${query[i - 1]}`, start);
  }
  assert.deepEqual(rows().map((row) => row.dataset.skillKey), ["installed:codex:audit-319"]);
  const open = rows()[0].querySelector<HTMLButtonElement>('[data-focus-key^="skill-inspect:"]')!;
  start = performance.now();
  open.click();
  await waitForDom(doc, "audit-319 file text", () =>
    doc.querySelector("[data-item-panel]")?.textContent?.includes("Review changes in audit-319."));
  record("inspector text", start);
  await idle();
  record("inspector ready", start);
  button("Close panel").click();
  for (let i = query.length - 1; i >= 0; i--) {
    start = performance.now();
    await search(query.slice(0, i));
    record(`search delete ${query[i]}`, start);
  }
  assert.equal(lineCount(), 400);
  start = performance.now();
  requests["packdeck.snapshot"]();
  record("snapshot request", start);
  const shortcut = button("Search or ask");
  start = performance.now();
  shortcut.click();
  record("palette", start);
  assert.equal(doc.querySelectorAll('.command-palette [role="option"]').length, 20);
  const input = doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!;
  for (let i = 1; i <= query.length; i++) {
    start = performance.now();
    type(input, query.slice(0, i));
    await waitForResults(doc);
    record(`palette +${query[i - 1]}`, start);
  }
  assert.equal(doc.querySelector('.command-palette [aria-selected="true"] .font-semibold')?.textContent, query);
  t.diagnostic(`400 skills, jsdom times in ms, not input-to-paint. ${times.join(", ")}`);
});

// approved plan: faster lists. A skill folder is marked as holding other skills exactly when it is
// the root folder, or it is a real folder (not a link) with another skill somewhere inside it,
// whatever order the folders are found in.
test("nested parents match the rule on every subset of a tree of real folders and links", (t) => {
  const { root } = library(t);
  const base = path.join(root, "installed");
  const folders = [".", "a", "a-b", "a b", "a/child", "a/child/deep", "s", "s-other", "links"];
  for (const folder of folders) {
    writeSkill(path.join(base, folder), folder === "." ? "root" : path.basename(folder));
  }
  const target = path.join(root, "external");
  writeSkill(target, "linked-parent");
  writeSkill(path.join(target, "nested"), "linked-child");
  fs.symlinkSync(target, path.join(base, "links", "external"), "junction");
  const pool = discoverSkills(base, "installed:codex", "local", true);
  assert.deepEqual(pool.map((skill) => skill.relativePath).sort(),
    [...folders, "links/external", "links/external/nested"].sort());
  const expected = (skills: SkillRecord[]) => {
    const parents = new Set<string>();
    for (const skill of skills) {
      const rel = skill.relativePath ?? path.basename(skill.directory);
      const key = `${skill.packId}:${rel}`;
      if (rel === ".") parents.add(key);
      else if (!skill.isSymlink) {
        for (const other of skills) {
          const child = path.relative(skill.directory, other.directory);
          if (child && child !== ".." && !child.startsWith(".." + path.sep) && !path.isAbsolute(child)) {
            parents.add(key);
            break;
          }
        }
      }
    }
    return parents;
  };
  assert.deepEqual([...nestedSkillParents(pool)].sort(), [
    "installed:codex:.", "installed:codex:a", "installed:codex:a/child", "installed:codex:links",
  ]);
  const n = pool.length;
  let cases = 0;
  function check(skills: SkillRecord[]) {
    const parents = [...expected(skills)];
    assert.deepEqual([...nestedSkillParents(skills)], parents, `folder set ${cases}`);
    cases++;
  }
  for (let mask = 0; mask < 2 ** n; mask++) {
    const subset = pool.filter((_, i) => (mask & (1 << i)) !== 0);
    for (const ordered of [subset, [...subset].reverse()]) {
      check(ordered);
      for (const copy of ordered) {
        check([{ ...copy, packId: "installed:agents", relativePath: undefined }, ...ordered]);
      }
    }
  }
  // Each candidate for duplication belongs to exactly half the subsets in each order.
  assert.equal(cases, 2 * (2 ** n + n * 2 ** (n - 1)));
});

// approved plan: faster lists. Resolving a linked ancestor must preserve the first visit and suppress the loop.
test("discovery preserves linked paths, field fallbacks and one visit per real directory", (t) => {
  const { root } = library(t);
  const base = path.join(root, "catalog"), outside = path.join(root, "tools");
  writeSkill(path.join(base, "plain"), "audit", "'Quality team' # owner");
  writeSkill(outside, "lint");
  writeSkill(path.join(outside, "more", "check"), "review");
  const invalid = path.join(base, "fallback");
  fs.mkdirSync(invalid);
  fs.writeFileSync(path.join(invalid, "SKILL.md"), "---\nname: first\nname: second\nauthor: [one, two]\n---\n");
  fs.symlinkSync(outside, path.join(base, "linked"), "junction");
  fs.symlinkSync(base, path.join(outside, "more", "back"), "junction");
  const read = (links: boolean) => discoverSkills(base, "local-tools", "Local", links).map((skill) =>
    [skill.name, skill.author, skill.relativePath, skill.isSymlink, skill.symlinkTarget]);
  const plain = [
    ["audit", "Quality team", "plain", false, undefined],
    ["fallback", "Local", "fallback", false, undefined],
  ];
  assert.deepEqual(read(false), plain);
  assert.deepEqual(read(true), [
    ...plain,
    ["lint", "Review team", "linked", true, fs.realpathSync(outside)],
    ["review", "Review team", "linked/more/check", true, fs.realpathSync(path.join(outside, "more", "check"))],
  ]);
});

// approved plan: faster lists, snapshot in 40 ms or less. A scan may reuse what it parsed and saved last
// time, but an edited SKILL.md must still show at once.
test("a scan leaves an unchanged pack record alone and picks up a same-size edit with an old timestamp", (t) => {
  const { root, home } = library(t);
  const installed = path.join(root, "installed");
  const skill = path.join(installed, "audit", "SKILL.md");
  writeSkill(path.dirname(skill), "audit");
  const engine = openEngine({ home, registerWithCli: false, allowRoots: [root], homes: {
    packdeck: home, claude: path.join(root, "claude"), codex: path.join(root, "codex"),
    gemini: path.join(root, "gemini"), grok: path.join(root, "grok"),
    skillRoots: [{ id: "codex", path: installed, harnesses: ["codex"] }],
  } });
  const names = () => engine.installed().map((item) => item.name);
  const record = path.join(packDir(home, "installed:codex"), "pack.json");
  const then = new Date("2026-01-01T00:00:00Z");
  assert.deepEqual(names(), ["audit"]);
  fs.utimesSync(record, then, then);
  fs.utimesSync(skill, then, then);
  assert.deepEqual(names(), ["audit"]);
  assert.equal(fs.statSync(record).mtimeMs, then.getTime());
  fs.writeFileSync(skill, fs.readFileSync(skill, "utf8").replace("name: audit", "name: adopt"));
  fs.utimesSync(skill, then, then);
  assert.deepEqual(names(), ["adopt"]);
  assert.deepEqual(loadPack(home, "installed:codex")?.skills.map((item) => item.name), ["adopt"]);
});

// approved plan: faster lists. Whatever a scan reuses from the last one, it shows and saves what is on disk now.
test("after any seeded run of skill and record changes, a scan shows and saves what is on disk", (t) => {
  const { root, home } = library(t);
  const installed = path.join(root, "installed");
  fs.mkdirSync(installed);
  const engine = openEngine({ home, registerWithCli: false, allowRoots: [root], homes: {
    packdeck: home, claude: path.join(root, "claude"), codex: path.join(root, "codex"),
    gemini: path.join(root, "gemini"), grok: path.join(root, "grok"),
    skillRoots: [{ id: "codex", path: installed, harnesses: ["codex"] }],
  } });
  const record = path.join(packDir(home, "installed:codex"), "pack.json");
  const fileLinks = canLinkFiles(t, root);
  const random = randomIndex(0x1df75f);
  const then = new Date("2026-01-01T00:00:00Z");
  const model = new Map<string, { name: string; author: string }>();
  // Equal lengths, so an edit can keep a file's size.
  const words = ["audit", "adopt", "build", "check", "merge"];
  const write = (folder: string) => {
    const { name, author } = model.get(folder)!;
    writeSkill(path.join(installed, folder), name, author);
    fs.utimesSync(path.join(installed, folder, "SKILL.md"), then, then);
  };
  const add = () => {
    const folder = ["one", "two", "six", "ten"][random(4)];
    model.set(folder, { name: words[random(words.length)], author: words[random(words.length)] });
    write(folder);
  };
  const sorted = (items: { folder: string; name: string; author: string }[]) =>
    items.map((item) => `${item.folder} ${item.name} ${item.author}`).sort();
  const shown = (items: { directory: string; name: string; author: string }[]) =>
    sorted(items.map((item) => ({ folder: path.basename(item.directory), name: item.name, author: item.author })));
  for (let run = 0; run < 400; run++) {
    const folders = [...model.keys()];
    const folder = folders[random(folders.length)];
    const change = random(7);
    if (change === 0 || !folder) add();
    else if (change === 1) { model.get(folder)!.name = words[random(words.length)]; write(folder); }
    else if (change === 2) { model.get(folder)!.author = words[random(words.length)]; write(folder); }
    else if (change === 3) { model.delete(folder); fs.rmSync(path.join(installed, folder), { recursive: true }); }
    else if (change === 4 && fs.existsSync(record)) {
      fs.writeFileSync(record, fs.readFileSync(record, "utf8").replace(/"author": "./, '"author": "~'));
      fs.utimesSync(record, then, then);
    } else if (change === 5 && fileLinks && fs.existsSync(record)) {
      const copy = path.join(root, "record-copy.json");
      fs.renameSync(record, copy);
      fs.symlinkSync(copy, record);
      // A scan refuses a linked record and leaves it for the person to sort out.
      assert.throws(() => engine.installed(), /conflicts with an existing library folder/, `step ${run}`);
      fs.rmSync(record);
      fs.renameSync(copy, record);
    }
    const expected = sorted([...model].map(([folder, skill]) => ({ folder, ...skill })));
    assert.deepEqual(shown(engine.installed()), expected, `step ${run}`);
    if (model.size === 0) {
      assert.equal(fs.existsSync(record), false, `step ${run}`);
      continue;
    }
    assert.ok(fs.lstatSync(record).isFile(), `step ${run}`);
    const saved = loadPack(home, "installed:codex")!;
    assert.equal(saved.author, INSTALLED_AUTHOR, `step ${run}`);
    assert.deepEqual(shown(saved.skills), expected, `step ${run}`);
    fs.utimesSync(record, then, then);
    assert.deepEqual(shown(engine.installed()), expected, `step ${run}`);
    assert.equal(fs.statSync(record).mtimeMs, then.getTime(), `step ${run} rewrote an unchanged record`);
  }
});

// approved plan: faster lists. Filtering out the skill with the most to say must not change the row geometry.
test("a seven-agent folder names every agent that does not follow its switch, on a row as high as any other", async (t) => {
  const { doc, nav, requests, refresh } = await setup(t, undefined, (dir) => {
    const root = path.join(dir, "shared");
    writeSkill(path.join(root, "check-api-compatibility-before-release"), "check-api-compatibility-before-release");
    for (const agent of ["pi", "copilot", "kimi", "opencode"]) fs.mkdirSync(path.join(dir, agent));
    return { homes: {
      packdeck: path.join(dir, "packdeck"), claude: path.join(dir, "claude"), codex: path.join(dir, "codex"),
      gemini: path.join(dir, "gemini"), grok: path.join(dir, "grok"), pi: path.join(dir, "pi"),
      copilot: path.join(dir, "copilot"), kimi: path.join(dir, "kimi"), opencode: path.join(dir, "opencode"),
      skillRoots: [{ id: "agents", path: root, harnesses: ["codex", "antigravity", "grok", "pi", "copilot", "kimi", "opencode"],
        configHarnesses: ["codex", "grok", "pi"] }],
    } };
  });
  // User request (fewer controls on Skills): only agents that do not follow the skill's main switch are named on it.
  const off = ["codex", "grok", "pi"];
  for (const harness of off) requests["packdeck.installed.toggle"]({ pack: "installed:agents", path: "check-api-compatibility-before-release", enabled: false, harness });
  await refresh();
  await showDetails(doc);
  nav("skills");
  const results = doc.querySelector<HTMLElement>(".library-list")!;
  for (const grid of [false, true]) {
    if (grid) await chooseMenu(doc, "View", "Tiles");
    const shared = results.querySelector<HTMLElement>('[data-skill-key="installed:agents:check-api-compatibility-before-release"]')!;
    const details = shared.querySelector<HTMLElement>('[data-testid="row-details"]')!;
    assert.deepEqual([...details.querySelectorAll('[data-slot="badge"]')].map((node) => node.textContent), ["Codex off", `${GROK} off`, "Pi off"]);
    assert.match(details.textContent!, /4\/7 on/);
    const height = () => results.querySelector<HTMLElement>('[role="presentation"]')!.style.height;
    const before = height();
    await chooseFilter(doc, "Filter by source", "local");
    assert.ok(!shared.isConnected);
    assert.equal(height(), before);
    await chooseFilter(doc, "Filter by source", "all");
  }
  const { switches } = await openAgentSwitches(doc, results.querySelector('[data-skill-key="installed:agents:check-api-compatibility-before-release"]')!);
  assert.deepEqual(switches().map((node) => node.getAttribute("aria-label")!.split(". ")[0]!.split(" for ")[1]), [
    "Codex", "Antigravity", GROK, "Pi", "Copilot", "Kimi", "OpenCode",
  ]);
  assert.deepEqual(switches().filter((node) => /moves a shared folder\. Moves shared folder; also turns off /.test(node.getAttribute("aria-label")!)).map((node) => node.getAttribute("aria-label")!.split(". ")[0]!.split(" for ")[1]),
    ["Antigravity", "Copilot", "Kimi", "OpenCode"], "a switch that moves the folder names the agents it reaches");
});
