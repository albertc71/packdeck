import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { scratchFolder } from "./scratch-folder.ts";

const matt = fileURLToPath(new URL("fixtures/matt/", import.meta.url));

// Intent: removing a pack also takes the read-only files its library copy holds.
test("approved pack removal handles read-only library files", (t) => {
  const root = scratchFolder(t, "packdeck-readonly-");
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(matt);
  const skill = pack.skills.find((item) => item.name === "tdd")!;
  const file = path.join(skill.directory, "SKILL.md");
  fs.chmodSync(file, 0o444);
  engine.removePack(pack.id);
  assert.deepEqual(engine.list().packs, []);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(path.join(matt, "skills", "tdd", "SKILL.md")), true);
});

// A pack whose source holds a read-only subfolder, added to a scratch library. Node 24 and later keep that mode in the
// library copy and Node 22.18 drops it, so the copy's folder is made read-only here for every version to meet it.
function addReadOnlyFolderPack(t: TestContext) {
  const root = scratchFolder(t, "packdeck-readonly-folder-");
  const source = path.join(root, "locked");
  fs.cpSync(matt, source, { recursive: true });
  const assets = path.join(source, "skills", "tdd", "assets");
  fs.mkdirSync(assets);
  fs.writeFileSync(path.join(assets, "example.txt"), "example\n");
  fs.chmodSync(assets, 0o555);
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(source);
  const copy = path.join(pack.skills.find((item) => item.name === "tdd")!.directory, "assets");
  fs.chmodSync(copy, 0o555);
  return { engine, homes, pack, assets, library: path.join(homes.packdeck, "library", pack.id) };
}

// Intent: "packdeck remove takes away a pack added from a folder that holds a read-only subfolder, on every Node version
// Packdeck supports."
test("a pack added from a folder with a read-only subfolder is removed and its source stays", (t) => {
  const { engine, pack, assets, library } = addReadOnlyFolderPack(t);
  const sourceMode = fs.statSync(assets).mode;
  engine.removePack(pack.id);
  assert.deepEqual(engine.list().packs, []);
  assert.equal(fs.existsSync(library), false);
  assert.equal(fs.statSync(assets).mode, sourceMode);
  assert.equal(fs.readFileSync(path.join(assets, "example.txt"), "utf8"), "example\n");
});

// Intent: the same removal through a change set, as the app's Apply makes it. It sets the library copy aside before it
// deletes it, and a copy it cannot delete stops every later write.
test("Apply removes a pack with a read-only folder, and later writes still work", (t) => {
  const { engine, homes, pack, library } = addReadOnlyFolderPack(t);
  engine.plugins.apply({ operations: [{ op: "remove", id: `pack:${pack.id}` }] });
  assert.equal(fs.existsSync(library), false);
  assert.deepEqual(fs.readdirSync(homes.packdeck).filter((entry) => entry.startsWith(".plugin-backup-")), []);
  engine.plugins.undo();
  assert.deepEqual(engine.list().packs.map((item) => item.id), [pack.id]);
});
