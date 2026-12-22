// Runs only through npm run test:measure, on Linux with Bubblewrap. The platform checks' own sandbox has no Bubblewrap and
// refuses a test skipped for a missing tool, so this stays out of the suites they run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { removeTree } from "../../src/remove-tree.ts";
import { plainFolder } from "../../test/scratch-folder.ts";
import { sandbox } from "../scripts/measure/sandbox.mjs";

// Intent, from the request for the speed check: use made-up libraries and never the person's own Packdeck data.
test("what the speed check runs in its sandbox cannot reach the person's home, variables or network", (t) => {
  // Outside /tmp, which the sandbox empties anyway, so only hiding the home itself keeps this library out of reach.
  const root = plainFolder("packdeck-measure-", "/var/tmp");
  t.after(() => removeTree(root, true));
  const home = path.join(root, "home");
  const scratch = path.join(root, "scratch");
  const library = path.join(home, ".packdeck", "profiles.json");
  fs.mkdirSync(path.dirname(library), { recursive: true });
  fs.mkdirSync(scratch);
  fs.writeFileSync(library, "{}\n");
  const probe = path.join(root, "probe.mjs");
  fs.writeFileSync(probe, `
    import fs from "node:fs";
    import os from "node:os";
    const attempt = (action) => { try { action(); return "allowed"; } catch (error) { return error.code; } };
    fs.writeFileSync("reading.json", JSON.stringify({
      library: attempt(() => fs.readFileSync(${JSON.stringify(library)})),
      system: attempt(() => fs.writeFileSync("/usr/packdeck-measure-probe", "")),
      packdeckHome: process.env.PACKDECK_HOME ?? null,
      network: Object.keys(os.networkInterfaces()).filter((name) => name !== "lo"),
    }));
  `);
  const realHome = process.env.HOME;
  t.after(() => { process.env.HOME = realHome; });
  process.env.HOME = home;
  const result = spawnSync("bwrap", [...sandbox(scratch, [probe]), process.execPath, probe], { encoding: "utf8", env: { ...process.env, PACKDECK_HOME: path.dirname(library) } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(scratch, "reading.json"), "utf8")), { library: "ENOENT", system: "EROFS", packdeckHome: null, network: [] });
});
