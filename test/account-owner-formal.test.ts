// Intent: on the built-in Windows Administrator account, Packdeck accepts the saved-accounts folder it makes itself,
// while still refusing folders another account owns. Windows writes that account as the letters LA in a folder's owner
// and access list, and as a full identifier everywhere else.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { judgeWindows, openAccounts, windowsDescriptorLines } from "../src/accounts.ts";
import { plainFolder } from "./scratch-folder.ts";

// Accounts as Windows knows them on one computer: the full identifier, and the letters Windows writes in its place.
// The last Administrator belongs to another domain, so Windows writes it out although it also ends in -500.
const ACCOUNTS = [
  { sid: "S-1-5-21-100-200-300-1001" },
  { sid: "S-1-5-21-100-200-300-500", letters: "LA" },
  { sid: "S-1-5-21-100-200-300-501", letters: "LG" },
  { sid: "S-1-5-21-900-800-700-500" },
  { sid: "S-1-5-18", letters: "SY" },
  { sid: "S-1-5-19", letters: "LS" },
  { sid: "S-1-5-20", letters: "NS" },
];
const GROUPS = [{ sid: "S-1-5-32-544", letters: "BA" }, { sid: "S-1-1-0", letters: "WD" }];
type Named = { sid: string; letters?: string };

// Formal verification (bounded check, every one of 17,010 cases): Packdeck uses a folder or file only when the signed-in
// account owns it and its access list lets in nobody else, whether Windows writes an account as letters or in full.
test("only what the signed-in Windows account owns and nobody else may open is accepted, however Windows writes accounts", (t) => {
  const root = plainFolder("packdeck-owner-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "grok.json");
  fs.writeFileSync(file, "{}");
  const everyone: Named[] = [...ACCOUNTS, ...GROUPS];
  const written = ({ sid, letters }: Named) => letters ?? sid;
  const accessLists = [...everyone.map((one) => [one]), ...everyone.flatMap((one) => everyone.map((two) => [one, two]))];
  const targets = [{ target: root, flags: "P", kept: true }, { target: root, flags: "", kept: false }, { target: file, flags: "", kept: true }];
  let cases = 0;
  for (const me of ACCOUNTS) for (const owner of everyone) for (const access of accessLists) for (const { target, flags, kept } of targets) {
    const sddl = `O:${written(owner)}G:${written(everyone[cases % everyone.length])}D:${flags}${access.map((one) => `(A;;FA;;;${written(one)})`).join("")}`;
    const answer = [sddl, ...(owner.letters ? [`${owner.letters}=${owner.sid}`] : []), ""].join("\r\n");
    const use = () => judgeWindows([[target, "the folder"]], windowsDescriptorLines([target], answer), me.sid);
    const told = `${me.sid} reading ${sddl}`;
    if (owner.sid !== me.sid) assert.throws(use, /the folder belongs to another account/, told);
    else if (!kept || access.some((one) => one.sid !== me.sid)) assert.throws(use, /the folder can be opened by other accounts/, told);
    else assert.doesNotThrow(use, told);
    cases++;
  }
  assert.equal(cases, 17_010);
  const unexplained = windowsDescriptorLines([root], "O:LAD:P(A;;FA;;;LA)\n");
  assert.throws(() => judgeWindows([[root, "the folder"]], unexplained, "S-1-5-21-100-200-300-500"), /belongs to another account/, "letters Windows did not explain name nobody");
});

// Windows' own folder of user profiles belongs to SYSTEM, which Windows writes as SY, and no account may use it. Both ways
// of reading an owner, one PowerShell for a single check and one shared by many, must give the account behind the letters.
test("on Windows, letters in an owner are read as the account Windows means by them", { skip: process.platform !== "win32" && "only Windows writes owners as letters" }, async () => {
  const seen: string[] = [];
  const drive = process.env.SystemDrive ?? "C:";
  // Only named, never made: the library must lie outside the accounts folder, and a temporary folder is inside this one.
  const store = openAccounts(path.join(drive, "\\Users"), path.join(drive, "\\packdeck-library"), { descriptor: (_, sddl) => { seen.push(sddl); return sddl; } });
  const refused = /belongs to another account|can be opened by other accounts/;
  assert.throws(() => store.check(), refused);
  await assert.rejects(store.readYielding("grok"), refused);
  assert.deepEqual(seen.map((sddl) => /^O:([^:]+)D:/.exec(sddl)?.[1]), ["S-1-5-18", "S-1-5-18"]);
});
