import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { saveApprovals } from "../src/approvals.ts";
import {
  applyPortableProfileImport,
  exportPortableProfiles,
  previewPortableProfileImport,
} from "../src/profile-sync.ts";
import { packFilesRoot } from "../src/paths.ts";
import { ensureHome, loadProfiles, savePack, saveProfiles, saveState, saveTags } from "../src/store.ts";
import type { PackRecord, Profile, ProfileMember } from "../src/types.ts";

// Formal verification property tests for portable profile export and import:
// Rule 1: Exporting the same portable packs, profiles, and tags produces byte-for-byte identical JSON
//         regardless of storage ordering.
// Rule 2: Exporting never leaks approvals.json, plugin-history.json, state.json, .code-views, local
//         machine paths, URL credentials, accounts, or the skills, MCP servers and slash commands installed
//         on this computer, for any generated state.
// Rule 3: Previewing or importing never fetches packs, never writes approvals.json, never turns on
//         imported profiles, and flags every unapproved executable part as requiring fresh local approval.
// Rule 4: Round-tripping export -> import into an empty home (with matching portable packs) -> export
//         preserves identical portable packs, profiles, and tags (excluding source-machine omitted counts).

const SCALE = Math.max(1, Number(process.env.PACKDECK_PROPERTY_SCALE ?? 1));
const CASES = 60 * SCALE;
const SEED = 0x5041434b;

function makeRng(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const int = (limit: number) => Math.floor(next() * limit);
  const pick = <T>(values: readonly T[]) => values[int(values.length)];
  const chance = (share = 0.5) => next() < share;
  const shuffle = <T>(values: readonly T[]): T[] => {
    const out = [...values];
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = int(i + 1);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };
  return { int, pick, chance, shuffle };
}

function makeHome(prefix: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const userHome = path.join(root, "home");
  const packdeckHome = path.join(root, "packdeck");
  const accountsHome = path.join(root, "accounts");
  fs.mkdirSync(userHome, { recursive: true });
  fs.mkdirSync(accountsHome, { recursive: true });
  ensureHome(packdeckHome);
  return { root, userHome, packdeckHome, accountsHome, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function createPackOnDisk(packdeckHome: string, id: string, source: string, commit: string | null, skills: string[], withHook: boolean): PackRecord {
  const filesDir = packFilesRoot(packdeckHome, id);
  fs.mkdirSync(path.join(filesDir, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(filesDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: id.split("/").pop() ?? id }));
  const skillRecords = skills.map((name) => {
    const directory = path.join(filesDir, name);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "SKILL.md"), `---\nname: ${name}\ndescription: desc-${name}\n---\n# ${name}\n`);
    return { packId: id, name, author: "org", directory, relativePath: name };
  });
  if (withHook) {
    fs.mkdirSync(path.join(filesDir, "hooks"), { recursive: true });
    fs.writeFileSync(path.join(filesDir, "run.js"), "console.log('hook');\n");
    fs.writeFileSync(
      path.join(filesDir, "hooks", "hooks.json"),
      JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/run.js" }] }] } }),
    );
  }
  const pack: PackRecord = {
    id,
    source,
    author: "org",
    commit,
    branch: commit ? "main" : null,
    defaultBranch: commit ? "main" : null,
    skills: skillRecords,
    installedPluginNames: [id.split("/").pop() ?? id],
  };
  savePack(packdeckHome, pack);
  return pack;
}

const REMOTE_TEMPLATES = [
  (slug: string, secret: string) => `https://github.com/org/${slug}`,
  (slug: string, secret: string) => `https://u:${secret}@github.com/org/${slug}?token=${secret}`,
  (slug: string, secret: string) => `git@github.com:org/${slug}.git`,
  (slug: string, secret: string) => `https://git.example.com/org/${slug}`,
];

const LOCAL_PATHS = [
  (secret: string) => `/home/alice/${secret}`,
  (secret: string) => `/Users/bob/${secret}`,
  (secret: string) => `C:\\Users\\carol\\${secret}`,
  (secret: string) => `file:///tmp/${secret}`,
  (secret: string) => `~/private/${secret}`,
];

test(`property: determinism, zero leakage, import safety, and round-trip (${CASES} cases, seed 0x${SEED.toString(16)})`, () => {
  const rng = makeRng(SEED);
  const tagPool = ["Core", "core", "writing", "review", "alpha", "beta", "ops"];

  for (let i = 0; i < CASES; i += 1) {
    const a = makeHome("packdeck-prop-a-");
    const b = makeHome("packdeck-prop-b-");
    const c = makeHome("packdeck-prop-c-");
    try {
      const secret = `SEC_${i}_${rng.int(1_000_000)}`;
      const localPath = rng.pick(LOCAL_PATHS)(secret);
      const packCount = 1 + rng.int(4);
      const portableSpecs: Array<{ id: string; source: string; commit: string | null; skills: string[]; withHook: boolean }> = [];

      for (let p = 0; p < packCount; p += 1) {
        const isLocal = rng.chance(0.25);
        const slug = `pack-${p}`;
        const id = isLocal ? `local-${slug}` : `org/${slug}`;
        const source = isLocal ? path.join(a.userHome, `local-${secret}-${p}`) : rng.pick(REMOTE_TEMPLATES)(slug, secret);
        const commit = isLocal || rng.chance(0.2) ? null : `${i.toString(16).padStart(4, "0")}${p.toString(16).padStart(4, "0")}`.repeat(5);
        const skillCount = 1 + rng.int(3);
        const skills = Array.from({ length: skillCount }, (_, s) => `p${p}-skill-${s}`);
        const withHook = rng.chance(0.5);
        portableSpecs.push({ id, source, commit, skills, withHook });
      }

      // Create packs in A and B (B receives shuffled skill order), and C stays empty (missing packs case).
      for (const spec of rng.shuffle(portableSpecs)) {
        createPackOnDisk(a.packdeckHome, spec.id, spec.source, spec.commit, spec.skills, spec.withHook);
        createPackOnDisk(b.packdeckHome, spec.id, spec.source, spec.commit, rng.shuffle(spec.skills), spec.withHook);
      }

      // Seed installed machine-local inventory in both A and B (different local paths) so omission counts match.
      savePack(a.packdeckHome, {
        id: "installed:claude",
        source: path.join(a.userHome, ".claude", "skills"),
        author: "already on this computer",
        commit: null,
        branch: null,
        defaultBranch: null,
        origin: "installed",
        skills: [],
        installedPluginNames: [],
      });
      savePack(b.packdeckHome, {
        id: "installed:claude",
        source: path.join(b.userHome, ".claude", "skills"),
        author: "already on this computer",
        commit: null,
        branch: null,
        defaultBranch: null,
        origin: "installed",
        skills: [],
        installedPluginNames: [],
      });
      saveApprovals(a.packdeckHome, [{
        id: `org/pack-0:.:hook:hooks/hooks.json:PostToolUse:0:0`,
        packId: "org/pack-0",
        kind: "hook",
        config: "hooks/hooks.json",
        key: "PostToolUse:0:0",
        hash: "f".repeat(64),
        command: `CMD_${secret}`,
        at: "2026-01-01T00:00:00.000Z",
      }]);
      fs.writeFileSync(path.join(a.packdeckHome, "plugin-history.json"), JSON.stringify({ version: 1, keep: 10, sets: [{ id: `HIST_${secret}`, targets: [] }] }));
      saveState(a.packdeckHome, { version: 1, files: { [localPath]: { path: localPath, backup: localPath, created: false, entries: [] } }, takeovers: [] });
      fs.mkdirSync(path.join(a.packdeckHome, ".code-views"), { recursive: true });
      fs.writeFileSync(path.join(a.packdeckHome, ".code-views", "view.js"), `CODE_${secret}`);
      fs.writeFileSync(path.join(a.accountsHome, "accounts.json"), JSON.stringify({ grok: { access: `TOK_${secret}` } }));

      // Build shuffled profiles & tags for A and B (same semantic portable content).
      const profileCount = rng.int(4);
      const profilesA: Profile[] = [];
      for (let pr = 0; pr < profileCount; pr += 1) {
        const members: ProfileMember[] = [];
        for (const spec of portableSpecs) {
          if (rng.chance(0.5)) members.push({ packId: spec.id });
          else if (rng.chance(0.5)) members.push({ packId: spec.id, skillName: rng.pick(spec.skills) });
          else if (rng.chance(0.5)) {
            members.push(rng.chance(0.5)
              ? { packId: spec.id, kind: "mcp", memberId: `server-${(i * 64 + pr * 8 + portableSpecs.indexOf(spec)).toString(16).padStart(12, "0")}`, memberName: "helper" }
              : { packId: spec.id, kind: "command", memberId: `library:${spec.id}:.:commands/review.md`, memberName: "review" });
          }
        }
        if (rng.chance(0.4)) members.push({ packId: "installed:claude", skillName: `inst-${secret}` });
        if (rng.chance(0.3)) members.push({ packId: "installed:claude", kind: "command", memberId: `claude:command:${secret}.md`, memberName: secret });
        profilesA.push({ name: `Profile-${pr}`, on: rng.chance(0.5), members });
      }
      const tagsA: Record<string, string[]> = {};
      for (const spec of portableSpecs) {
        if (rng.chance(0.7)) {
          const picked = Array.from({ length: 1 + rng.int(3) }, () => rng.pick(tagPool));
          if (rng.chance(0.3)) picked.push(localPath);
          tagsA[`${spec.id}:${spec.skills[0]}`] = picked;
        }
      }
      if (rng.chance(0.5)) tagsA[localPath] = ["leak"];
      if (rng.chance(0.5)) tagsA[`installed:claude:${secret}`] = ["leak"];
      if (rng.chance(0.5)) tagsA[`mcp:claude-json:mcp:${secret}`] = ["leak"];
      if (rng.chance(0.5)) tagsA[`command:claude:command:${secret}.md`] = ["leak"];
      if (rng.chance(0.5)) tagsA[`mcp:server-${i.toString(16).padStart(12, "0")}`] = [rng.pick(tagPool)];
      if (rng.chance(0.5)) tagsA[`command:library:${portableSpecs[0].id}:.:commands/review.md`] = [rng.pick(tagPool)];

      saveProfiles(a.packdeckHome, profilesA);
      // Write tags.json directly so shuffled case variants test export canonicalization itself (not saveTags order).
      fs.writeFileSync(path.join(a.packdeckHome, "tags.json"), JSON.stringify(tagsA, null, 2) + "\n");

      // Build equivalent reordered state in B (without local-only files).
      saveProfiles(b.packdeckHome, rng.shuffle(profilesA).map((profile) => ({
        name: profile.name,
        on: !profile.on,
        members: rng.shuffle(profile.members),
      })));
      const tagsBEntries = rng.shuffle(Object.entries(tagsA)).map(([k, v]) => [k, rng.shuffle(v)] as const);
      fs.writeFileSync(path.join(b.packdeckHome, "tags.json"), JSON.stringify(Object.fromEntries(tagsBEntries), null, 2) + "\n");

      const exportA = exportPortableProfiles(a.packdeckHome, { accountsHome: a.accountsHome });
      const exportB = exportPortableProfiles(b.packdeckHome, { accountsHome: b.accountsHome });

      // Rule 1: Byte-for-byte determinism across shuffled ordering.
      assert.equal(exportA.json, exportB.json, `case ${i}: export order mismatch`);
      assert.equal(exportA.digest, exportB.digest, `case ${i}: digest mismatch`);

      // Rule 2: Zero local-only leakage.
      assert.equal(exportA.json.includes(secret), false, `case ${i}: leaked secret canary`);
      assert.equal(exportA.json.includes(a.userHome), false, `case ${i}: leaked userHome`);
      assert.equal(exportA.json.includes(a.packdeckHome), false, `case ${i}: leaked packdeckHome`);
      assert.equal(exportA.json.includes(a.accountsHome), false, `case ${i}: leaked accountsHome`);
      assert.equal(exportA.json.includes("approvals.json"), false, `case ${i}: leaked approvals.json`);
      assert.equal(exportA.json.includes("plugin-history.json"), false, `case ${i}: leaked plugin-history.json`);
      assert.equal(exportA.json.includes("state.json"), false, `case ${i}: leaked state.json`);
      assert.equal(exportA.json.includes(".code-views"), false, `case ${i}: leaked .code-views`);
      assert.equal(exportA.json.includes("accounts.json"), false, `case ${i}: leaked accounts.json`);

      // Rule 3: Import safety on empty home C (missing packs + fresh approvals).
      const previewC = previewPortableProfileImport(c.packdeckHome, exportA.json);
      assert.equal(previewC.missingPacks.length, portableSpecs.length, `case ${i}: expected all packs missing in C`);
      assert.equal(
        previewC.executablePartsNeedingApproval.every((part) => part.requiresFreshApproval),
        true,
        `case ${i}: every executable part on empty home must require fresh approval`,
      );
      assert.equal(fs.existsSync(path.join(c.packdeckHome, "approvals.json")), false, `case ${i}: preview created approvals.json`);
      applyPortableProfileImport(c.packdeckHome, exportA.json, { digest: previewC.digest });
      assert.equal(fs.existsSync(path.join(c.packdeckHome, "approvals.json")), false, `case ${i}: apply created approvals.json`);
      assert.equal(loadProfiles(c.packdeckHome).every((p) => p.on === false), true, `case ${i}: imported profile turned on`);
      assert.equal(fs.readdirSync(path.join(c.packdeckHome, "library")).length, 0, `case ${i}: import fetched a pack`);

      // Rule 4: Round-trip into a home with matching portable packs produces identical JSON (ignoring omitted counts from A).
      const r = makeHome("packdeck-prop-r-");
      try {
        for (const spec of portableSpecs) {
          createPackOnDisk(r.packdeckHome, spec.id, spec.source, spec.commit, spec.skills, spec.withHook);
        }
        const previewR = previewPortableProfileImport(r.packdeckHome, exportA.json);
        assert.equal(
          previewR.executablePartsNeedingApproval.every((part) => part.requiresFreshApproval),
          true,
          `case ${i}: unapproved parts in R must require fresh approval`,
        );
        applyPortableProfileImport(r.packdeckHome, exportA.json, { digest: previewR.digest });
        const exportR = exportPortableProfiles(r.packdeckHome, { accountsHome: r.accountsHome });
        assert.deepEqual(exportR.bundle.packs, exportA.bundle.packs, `case ${i}: round-trip packs mismatch`);
        assert.deepEqual(exportR.bundle.profiles, exportA.bundle.profiles, `case ${i}: round-trip profiles mismatch`);
        assert.deepEqual(exportR.bundle.tags, exportA.bundle.tags, `case ${i}: round-trip tags mismatch`);
      } finally {
        r.cleanup();
      }
    } finally {
      a.cleanup();
      b.cleanup();
      c.cleanup();
    }
  }
});
