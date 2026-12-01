import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";

const matt = fileURLToPath(new URL("fixtures/matt/", import.meta.url));

test("approved profile installs share one plugin with regular skill files", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-profile-plugin-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(matt);
  engine.createProfile("Matt Pocock");
  engine.addToProfile("Matt Pocock", pack.id, "tdd");
  engine.on("Matt Pocock");

  const market = path.join(homes.packdeck, "generated", "marketplace");
  const claude = JSON.parse(fs.readFileSync(path.join(market, ".claude-plugin", "marketplace.json"), "utf8"));
  const codex = JSON.parse(fs.readFileSync(path.join(market, ".agents", "plugins", "marketplace.json"), "utf8"));
  const plugin = path.resolve(market, claude.plugins[0].source);
  const skill = path.join(plugin, "skills", "tdd");
  assert.ok(fs.lstatSync(skill).isDirectory(), "the installer must not have to follow a junction or symlink");
  assert.ok(fs.lstatSync(path.join(skill, "SKILL.md")).isFile());
  assert.deepEqual(fs.readFileSync(path.join(skill, "SKILL.md")), fs.readFileSync(path.join(matt, "skills", "tdd", "SKILL.md")));
  assert.equal(path.resolve(market, codex.plugins[0].source.path), plugin);
});
