import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadHeldNames, settleHeldNames } from "../src/store.ts";
import { scratchFolder } from "./scratch-folder.ts";

const advice = "fix it or put back a working copy in the Packdeck folder";
const entry = { profile: "Daily", packId: "installed:claude", names: ["code-review"] };
const profiles = [{ name: entry.profile, on: false, members: [{ packId: entry.packId }] }];

test("bounded check: a damaged held-names.json is named with recovery advice and left alone", async (t) => {
  const home = scratchFolder(t, "packdeck-held-names-damage-");
  const file = path.join(home, "held-names.json");
  const saved = JSON.stringify([entry]);
  const notText = [null, false, 0, {}, []];
  const notList = [null, false, 0, "text", {}];
  const notRecord = [null, false, 0, "text", []];
  const wrongShape = [
    ...notList.slice(1),
    ...notRecord.map((value) => [entry, value]),
    ...["profile", "packId"].flatMap((field) => [...notText, undefined].map((value) => [{ ...entry, [field]: value }])),
    ...[...notList, undefined].map((names) => [{ ...entry, names }]),
    ...notText.map((value) => [{ ...entry, names: ["code-review", value] }]),
  ];
  const rejects = (text: string, message: string) => {
    fs.writeFileSync(file, text);
    const error = { name: "PackdeckError", message };
    assert.throws(() => settleHeldNames(home, []), error, text);
    assert.throws(() => loadHeldNames(home, profiles), error, text);
    assert.equal(fs.readFileSync(file, "utf8"), text);
  };
  await t.test("truncated or empty JSON", () => {
    for (const text of ["", "[", saved.slice(0, -1)]) rejects(text, `held-names.json is not valid JSON; ${advice}`);
  });
  await t.test("JSON with the wrong shape", () => {
    for (const value of wrongShape) rejects(JSON.stringify(value), `held-names.json is not a list of held skill names; ${advice}`);
  });
  await t.test("a link that leads nowhere", () => {
    const away = path.join(home, "away.json");
    fs.rmSync(file);
    try { fs.symlinkSync(away, file); } catch (error) { if (process.platform === "win32") return; throw error; }
    const error = { name: "PackdeckError", message: `held-names.json is reached through a link that leads nowhere; ${advice}` };
    assert.throws(() => settleHeldNames(home, []), error);
    assert.throws(() => loadHeldNames(home, profiles), error);
    assert.equal(fs.readlinkSync(file), away);
  });
  await t.test("missing, empty and working records still load", () => {
    const noNames = [{ ...entry, names: [] }];
    fs.rmSync(file, { force: true });
    assert.deepEqual(loadHeldNames(home, profiles), noNames);
    for (const text of ["null", "[]"]) {
      fs.writeFileSync(file, text);
      assert.deepEqual(loadHeldNames(home, profiles), noNames);
    }
    fs.writeFileSync(file, saved);
    assert.deepEqual(loadHeldNames(home, profiles), [entry]);
  });
});
