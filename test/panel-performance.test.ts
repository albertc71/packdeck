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
    packs: [], profiles: [], clashes: [],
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

// Rule: a library skill switched off for some agents shows off for each of those agents and on for every other agent,
// unless the whole skill is switched off, and its main switch stays on while any agent still has it on. A switch saved
// for one folder path reaches only the copy at that path; one saved without a path reaches every copy.
test("every combination of per-agent and whole-skill switches, for the whole pack or one copy: a library skill shows off only where it was switched off", () => {
  const packId = "example-team/everyday-skills", name = "plan-first";
  const agents: HarnessId[] = ["claude", "codex", "antigravity", "grok"];
  const first = "skills/plan-first", second = "extra/plan-first";
  type Scope = "none" | "off" | "off-first-copy" | "on";
  const scopes: Scope[] = ["none", "off", "off-first-copy", "on"];
  const record = (scope: Scope, harness?: HarnessId) => scope === "none" ? [] : [{
    packId, name, enabled: scope === "on", ...(scope === "off-first-copy" ? { relativePath: first } : {}), ...(harness ? { harness } : {}),
  }];
  const reaches = (scope: Scope, copy: string | undefined) => scope === "off" || (scope === "off-first-copy" && copy === first);
  let cases = 0;
  for (let combination = 0; combination < scopes.length ** agents.length; combination++)
    for (const whole of scopes)
      for (const wholeFirst of [true, false]) {
        cases++;
        const states = agents.map((_, index) => scopes[Math.floor(combination / scopes.length ** index) % scopes.length]!);
        const agentSwitches = agents.flatMap((harness, index) => record(states[index]!, harness));
        const enabled = indexSkillSwitches({
          packs: [], profiles: [], clashes: [], installed: [],
          switches: [
            { packId: "example-labs/review-kit", name, enabled: false, harness: "claude" },
            { packId, name: "tidy-up", enabled: false },
            ...(wholeFirst ? [...record(whole), ...agentSwitches] : [...agentSwitches, ...record(whole)]),
          ],
        });
        for (const copy of [first, second, undefined]) {
          const wholeOff = reaches(whole, copy);
          const offFor = agents.filter((_, index) => reaches(states[index]!, copy));
          const message = `whole ${whole}, agents ${agents.map((agent, index) => `${agent} ${states[index]}`).join(", ")}, whole switch ${wholeFirst ? "first" : "last"}, copy ${copy ?? "without a path"}`;
          for (const harness of agents)
            assert.equal(enabled(packId, name, harness, copy), !wholeOff && !offFor.includes(harness), `${message}: ${harness}`);
          assert.equal(enabled(packId, name, undefined, copy), !wholeOff && offFor.length < agents.length, `${message}: main switch`);
          assert.equal(enabled("example-labs/review-kit", name, "codex", copy), true, `${message}: another pack's switch`);
          assert.equal(enabled(packId, "tidy-up", undefined, copy), false, `${message}: another skill's switch`);
        }
      }
  assert.equal(cases, scopes.length ** agents.length * scopes.length * 2);
});
