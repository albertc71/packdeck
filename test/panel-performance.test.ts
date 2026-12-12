import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { indexSkillSwitches } from "../desktop/src/panel/skill-switches.ts";
import type { InstalledSkill, HarnessSkillStateKind } from "../desktop/src/panel/model.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { packDir } from "../src/paths.ts";
import { savePack } from "../src/store.ts";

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
