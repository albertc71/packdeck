// The ask: importing, building or reading a plugin whose only manifest is .grok-plugin/plugin.json recognises it as a
// plugin, as the installed-plugins list already does, and no pack that Packdeck read before is read worse for it.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { describeTree } from "../src/import-draft.ts";
import { defaultHomes } from "../src/paths.ts";
import { readReplyFolder } from "../src/reply-folder.ts";
import { scratchFolder } from "./scratch-folder.ts";

const toolkit = path.join(import.meta.dirname, "fixtures", "toolkit");
const skill = (name: string) => `---\nname: ${name}\ndescription: Writes release notes from the git log. Use when preparing a release.\n---\n\nGroup the changes by what readers notice.\n`;

type Part = { kind: string; packId?: string; file?: string };

function workspace(t: TestContext) {
  const root = scratchFolder(t, "packdeck-grok-manifest-");
  const homes = defaultHomes(path.join(root, "home"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const folder = (name: string, files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, name, file)), { recursive: true });
      fs.writeFileSync(path.join(root, name, file), text);
    }
    return path.join(root, name);
  };
  // The toolkit plugin as its authors would ship it for Grok Build alone.
  const grokToolkit = () => {
    const made = path.join(root, "toolkit");
    fs.cpSync(toolkit, made, { recursive: true });
    fs.renameSync(path.join(made, ".claude-plugin"), path.join(made, ".grok-plugin"));
    return made;
  };
  const partsOf = (packId: string) => (engine.parts() as Part[]).filter((part) => part.packId === packId);
  return { engine, homes, folder, grokToolkit, partsOf };
}

const countByKind = (parts: Part[]) => {
  const counts: Record<string, number> = {};
  for (const { kind } of parts) counts[kind] = (counts[kind] ?? 0) + 1;
  return counts;
};
// What the toolkit fixture holds: three commands, one agent, three hooks and four tool servers.
const TOOLKIT_PARTS = { command: 3, agent: 1, hook: 3, server: 4 };

test("importing a plugin that has only Grok's manifest keeps its parts, its name and its author", (t) => {
  const { engine, grokToolkit, partsOf } = workspace(t);
  const draft = engine.stageFolder(grokToolkit()) as { id: string; pluginParts: { kept: string[] }; choices: { code: string }[] };
  assert.deepEqual(draft.pluginParts.kept, ["commands", "agents", "hooks", "mcpServers"]);
  engine.validateDraft(draft.id, { selection: draft.choices.map((choice) => choice.code) });
  const pack = engine.confirmDraft(draft.id) as { id: string; author: string; installedPluginNames: string[] };
  assert.equal(pack.author, "Toolkit Authors");
  assert.deepEqual(pack.installedPluginNames, ["toolkit"]);
  assert.deepEqual(countByKind(partsOf(pack.id)), TOOLKIT_PARTS);
});

// A link to one skill's folder brings the whole repository, whose top holds the manifest.
test("importing one skill from inside a plugin that has only Grok's manifest finds that manifest and its author", (t) => {
  const { homes, grokToolkit } = workspace(t);
  const id = "8c1f6f0e-3b52-4f0b-9a51-2d7c1f0e6a34";
  const files = path.join(homes.packdeck, "drafts", id, "files");
  fs.cpSync(grokToolkit(), files, { recursive: true });
  const draft = describeTree(homes.packdeck, id, "https://github.com/example/toolkit", true, null, "example/toolkit/skills/review-pr", "example", null, null, null, "skills/review-pr");
  assert.deepEqual(draft.manifests.map((file) => file.replaceAll("\\", "/")), [".grok-plugin/plugin.json"]);
  assert.equal(draft.author, "Toolkit Authors");
});

test("reading a library pack that has only Grok's manifest lists its parts and names its author", (t) => {
  const { engine, grokToolkit, partsOf } = workspace(t);
  const pack = engine.add(grokToolkit());
  assert.equal(pack.author, "Toolkit Authors");
  assert.deepEqual(countByKind(partsOf(pack.id)), TOOLKIT_PARTS);
});

test("a library pack whose Grok manifest is broken names that file", (t) => {
  const { engine, folder, partsOf } = workspace(t);
  const pack = engine.add(folder("release-kit", { ".grok-plugin/plugin.json": "{ \"name\": \"release-kit\",", "skills/release-notes/SKILL.md": skill("release-notes") }));
  assert.deepEqual(partsOf(pack.id).filter((part) => part.kind === "unread").map((part) => part.file), [".grok-plugin/plugin.json"]);
});

test("a build reply and a reply folder that have only Grok's manifest pass as a plugin", (t) => {
  const { engine, folder } = workspace(t);
  const files = {
    ".grok-plugin/plugin.json": JSON.stringify({ name: "release-kit", description: "Release helpers.", version: "0.1.0" }),
    "skills/release-notes/SKILL.md": skill("release-notes"),
    "commands/ship.md": "---\ndescription: Ship a release.\n---\n\nTag the release and publish its notes.\n",
  };
  const fromFolder = readReplyFolder(folder("reply", files), "plugin");
  assert.deepEqual([fromFolder.name, fromFolder.description], ["release-kit", "Release helpers."]);
  const reply = JSON.stringify({ name: "release-kit", description: "Release helpers.", files: Object.entries(files).map(([file, text]) => ({ path: file, text })) });
  const draft = engine.stageBuild("Release helpers for Grok Build", ["grok"], "plugin") as { id: string };
  engine.validateDraft(draft.id, reply);
  const pack = engine.confirmDraft(draft.id) as { installedPluginNames: string[] };
  assert.deepEqual(pack.installedPluginNames, ["release-kit"]);
});

test("files in .grok-plugin stay out of the skill files a review shares", (t) => {
  const { engine, folder } = workspace(t);
  const source = folder("release-notes", {
    "SKILL.md": skill("release-notes"),
    ".grok-plugin/marketplace.json": JSON.stringify({ name: "release-tools", plugins: [{ name: "release-notes", source: "./" }] }),
  });
  const draft = engine.stageFolder(source) as { id: string };
  const request = engine.draftRequest(draft.id, undefined, { review: "security" }) as { shared: { path: string }[] };
  assert.deepEqual(request.shared.map((file) => file.path), ["SKILL.md"]);
});

// Fork looks for every manifest in each skill's folder and stops at a limit on those lookups, so one more manifest to
// look for must not lower how many skills fit.
test("one skill of a 400-skill plugin can still be forked", (t) => {
  const { engine, folder } = workspace(t);
  const names = Array.from({ length: 400 }, (_, index) => `release-notes-${index + 1}`);
  const pack = engine.add(folder("big-kit", {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "big-kit", version: "1.0.0" }),
    ...Object.fromEntries(names.map((name) => [`skills/${name}/SKILL.md`, skill(name)])),
  }));
  const fork = engine.stageImprove({ pack: pack.id, skill: names[0], mode: "fork", name: "my-notes" }) as { preview: { files: { path: string }[] } };
  assert.deepEqual(fork.preview.files.map((file) => file.path), ["my-notes/SKILL.md"]);
});
