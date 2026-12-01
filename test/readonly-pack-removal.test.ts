import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";

const matt = fileURLToPath(new URL("fixtures/matt/", import.meta.url));

test("approved pack removal handles read-only library files", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-readonly-"));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(matt);
  const skill = pack.skills.find((item) => item.name === "tdd")!;
  const file = path.join(skill.directory, "SKILL.md");
  t.after(() => {
    if (fs.existsSync(file)) fs.chmodSync(file, 0o644);
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.chmodSync(file, 0o444);
  engine.removePack(pack.id);
  assert.deepEqual(engine.list().packs, []);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(path.join(matt, "skills", "tdd", "SKILL.md")), true);
});
