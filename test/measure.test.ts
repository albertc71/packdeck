import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { compare } from "../desktop/scripts/measure/readings.mjs";
import { sandbox } from "../desktop/scripts/measure/sandbox.mjs";
import { removeTree } from "../src/remove-tree.ts";
import { plainFolder } from "./scratch-folder.ts";

// Intent, from the request for the speed check: compare two versions in one run instead of using a fixed time limit.
// The numbers are real readings of the app on a busy computer, in round order, in milliseconds and bytes.
test("the speed check names a slower version when every round agrees, however uneven the computer", () => {
  // The after version waited 400 ms longer in each snapshot. The slowest before reading is above four after readings.
  const result = compare([627, 2008, 1505, 864, 445, 879], [2521, 2040, 1510, 1401, 1890, 1681]);
  assert.equal(result.verdict, "higher");
  assert.equal(result.before, 871.5);
  assert.equal(result.after, 1785.5);
  assert.equal(result.change, 914);
});

test("the speed check does not call the same code slower or faster", () => {
  assert.equal(compare([2168, 866, 751, 1444, 1354, 1101], [1604, 1673, 707, 1162, 1688, 1612]).verdict, "no clear difference");
  const sent = [453584, 453903, 453584, 453903, 453584, 453903];
  assert.equal(compare(sent, sent).verdict, "same");
});

// Intent, from the same request: use made-up libraries and never the person's own Packdeck data.
test("nothing the speed check runs can reach the person's home, variables or network", { skip: unavailable() }, (t: TestContext) => {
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

function unavailable(): string | false {
  if (process.platform !== "linux") return "the speed check runs only on Linux";
  const { error, status } = spawnSync("bwrap", ["--unshare-net", "--unshare-pid", "--ro-bind", "/", "/", "--proc", "/proc", "true"]);
  if (error) return "Bubblewrap is not installed";
  return status === 0 ? false : "this computer refuses Bubblewrap's namespaces";
}
