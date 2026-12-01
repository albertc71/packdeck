import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import type { StateFile } from "../src/types.ts";

test("Grok Build restore removes Packdeck's forward-slash plugins folder without removing another folder", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-grok-restore-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const config = path.join(homes.grok, "config.toml");
  const fixture = fs.readFileSync(new URL("fixtures/settings/grok-config.toml", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const otherFolder = "/home/developer/local-plugins";
  const packdeckFolder = "/home/developer/.packdeck/generated/marketplace/plugins";
  const original = `${fixture}\n[plugins]\npaths = ["${otherFolder}"]\n`;
  fs.mkdirSync(homes.grok, { recursive: true });
  fs.writeFileSync(config, `${fixture}\n[plugins]\npaths = ["${otherFolder}", "${packdeckFolder}"]\n`);

  // Replay the Linux journal on every host, including Windows where apply records backslashes.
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

  engine.restore();
  assert.equal(fs.readFileSync(config, "utf8"), original);
});
