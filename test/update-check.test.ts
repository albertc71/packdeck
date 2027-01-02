import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { saveApprovals } from "../src/approvals.ts";
import { savePack, saveProfiles, ensureHome } from "../src/store.ts";
import { checkPackUpdates } from "../src/update-check.ts";
import type { PackRecord } from "../src/types.ts";
import { scratchFolder } from "./scratch-folder.ts";
import { stripAgentEnv } from "./agent-env.ts";

const previous = "1".repeat(40);
const latest = "2".repeat(40);
const packet = (line: string) => (Buffer.byteLength(line) + 4).toString(16).padStart(4, "0") + line;
const advertised = (refs: string) => `001e# service=git-upload-pack\n0000${refs}0000`;
const snapshot = (home: string) => fs.readdirSync(home, { recursive: true, withFileTypes: true }).map((entry) => {
  const file = path.join(entry.parentPath, entry.name);
  return [file, entry.isFile() ? fs.readFileSync(file).toString("base64") : null];
}).sort(([left], [right]) => left!.localeCompare(right!));

test("checking every pack leaves active profiles, approvals and all library bytes intact", async (t) => {
  const home = scratchFolder(t, "update-check-");
  ensureHome(home);
  const pack = (id: string, fields: Partial<PackRecord> = {}) => savePack(home, {
    id, source: `https://github.com/${id}`, author: "demo", commit: previous, branch: "main", defaultBranch: "main",
    refKind: "branch", skills: [], installedPluginNames: [], ...fields,
  });
  pack("demo/local", { source: path.join(home, "local"), commit: null });
  const cliBefore = snapshot(home);
  const cli = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../src/bin.js"), "update", "--check", "--json"], {
    env: { ...stripAgentEnv(process.env), HOME: home, USERPROFILE: home, PACKDECK_HOME: home, NODE_COMPILE_CACHE: undefined, NODE_DISABLE_COMPILE_CACHE: undefined }, encoding: "utf8",
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout), { readOnly: true, packs: [{ id: "demo/local", status: "not-tracked", reason: "No tracked Git revision" }] });
  assert.deepEqual(snapshot(home), cliBefore, "the command wrapper also writes nothing");

  pack("demo/branch", { source: "https://github.com/demo/branch/tree/release/skills", branch: "release" });
  pack("demo/current", { commit: latest });
  pack("demo/deleted", { source: "https://github.com/demo/branch/tree/stale", branch: "stale" });
  pack("demo/fail");
  pack("demo/pinned", { branch: null, refKind: "commit" });
  pack("demo/peeled", { source: "https://github.com/demo/branch/tree/release", branch: "release", refKind: "tag", commit: latest });
  pack("demo/malformed");
  const catalog = "https://github.com/demo/catalog/blob/main/.claude-plugin/marketplace.json";
  pack("demo/catalog/local", { source: `${catalog}#local`, refresh: { kind: "import", entry: "local", digest: previous } });
  pack("demo/external", { source: `${catalog}#entry`, refresh: { kind: "import", entry: "entry", digest: previous } });
  pack("demo/mismatched", { source: `${catalog}#other`, refresh: { kind: "import", entry: "entry", digest: previous } });
  pack("demo/recovery", { disabledOnSave: ["claude"] });
  const seen: string[] = [];
  for (const active of [false, true]) for (const approved of [false, true]) {
    saveProfiles(home, [{ name: "Daily", on: active, members: [{ packId: "demo/branch" }] }]);
    saveApprovals(home, approved ? [{ id: "demo-part", packId: "demo/branch", kind: "hook", config: "hooks.json", key: "start", hash: previous, command: "sample", at: "2026-01-01" }] : []);
    const before = snapshot(home);
    seen.length = 0;
    const reports = await checkPackUpdates(home, {
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      transport: async (url) => {
        seen.push(url.pathname);
        assert.equal(url.search, "?service=git-upload-pack");
        const status = url.pathname.includes("/fail.") ? 404 : 200;
        const refs = url.pathname.includes("/malformed.") ? "not a packet" : advertised(packet(`${latest} HEAD\0symref=HEAD:refs/heads/main\n`) +
          packet(`${latest} refs/heads/main\n`) + packet(`${latest} refs/heads/release\n`) + packet(`${previous} refs/tags/release\n`) + packet(`${latest} refs/tags/release^{}\n`));
        return { status, headers: {}, close() {}, body: (async function* () { yield Buffer.from(refs); })() };
      },
    });
    assert.deepEqual(reports.map(({ id, status }) => [id, status]), [
      ["demo/branch", "available"], ["demo/catalog/local", "available"], ["demo/current", "current"], ["demo/deleted", "unavailable"], ["demo/external", "not-tracked"], ["demo/fail", "unavailable"],
      ["demo/local", "not-tracked"], ["demo/malformed", "unavailable"], ["demo/mismatched", "not-tracked"], ["demo/peeled", "current"], ["demo/pinned", "pinned"], ["demo/recovery", "not-tracked"],
    ]);
    assert.equal(seen.length, 5, "one ref advertisement per remote, none for pins or folders");
    assert.deepEqual(snapshot(home), before);
  }
});
