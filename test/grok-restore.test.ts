import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import type { StateFile } from "../src/types.ts";

test("captain's settings protection choice refuses a legacy Grok restore without altering it", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-grok-restore-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const config = path.join(homes.grok, "config.toml");
  const fixture = fs.readFileSync(new URL("fixtures/settings/grok-config.toml", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const otherFolder = "/home/developer/local-plugins";
  const packdeckFolder = "/home/developer/.packdeck/generated/marketplace/plugins";
  const original = `${fixture}\n[plugins]\npaths = ["${otherFolder}", "${packdeckFolder}"]\n`;
  fs.mkdirSync(homes.grok, { recursive: true });
  fs.writeFileSync(config, original);

  const saved: StateFile = {
    version: 1,
    files: {
      [config]: {
        path: config,
        backup: null,
        created: false,
        entries: [{ pointer: `tarray:plugins.paths/${packdeckFolder}`, before: "absent" }],
      },
    },
    takeovers: [],
  };
  fs.writeFileSync(path.join(homes.packdeck, "state.json"), JSON.stringify(saved));

  const journal = fs.readFileSync(path.join(homes.packdeck, "state.json"), "utf8");
  assert.throws(() => engine.restore(), /Grok.*restore.*unavailable/i);
  assert.equal(fs.readFileSync(config, "utf8"), original);
  assert.equal(fs.readFileSync(path.join(homes.packdeck, "state.json"), "utf8"), journal);
});
