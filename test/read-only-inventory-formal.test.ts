import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { compareInstructionPair, scanInstructionsAndRules } from "../src/instructions-drift.ts";
import { computePluginProfileOverlaps, scanNativePlugins } from "../src/native-plugins.ts";
import { defaultHomes } from "../src/paths.ts";
import type { PackRecord, Profile, StateFile } from "../src/types.ts";

// Deterministic PRNG (mulberry32) so property checks are repeatable without extra packages.
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(items: T[], rand: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += 1) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const perm of permutations(rest)) out.push([items[i], ...perm]);
  }
  return out;
}

function sha(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function snapshot(root: string): string[] {
  const rows: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).replaceAll("\\", "/");
      if (entry.isSymbolicLink()) {
        rows.push(`L:${rel}:${fs.readlinkSync(full)}`);
      } else if (entry.isDirectory()) {
        rows.push(`D:${rel}`);
        walk(full);
      } else {
        const bytes = fs.readFileSync(full);
        rows.push(`F:${rel}:${bytes.length}:${createHash("sha256").update(bytes).digest("hex")}`);
      }
    }
  };
  walk(root);
  return rows;
}

// Rule 1: Scanning third-party plugins and instruction files never modifies any file on disk
// and never includes MCP secret values in output.
test("formal property: scanners are strictly read-only and never leak MCP secrets (seed 0x401a, 40 cases)", (t) => {
  const rand = mulberry32(0x401a);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-formal-ro-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  for (let c = 0; c < 40; c += 1) {
    const caseDir = path.join(root, `case-${c}`);
    const homes = defaultHomes(caseDir);
    const secret = `SECRET_VAL_${c}_${Math.floor(rand() * 1e9)}`;
    const serverName = `srv-${c}-${Math.floor(rand() * 99)}`;
    const pluginDir = path.join(homes.claude, "plugins", "cache", "mkt", `p${c}`, "1.0.0");
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          [serverName]: {
            command: "node",
            args: ["--secret", secret],
            env: { TOKEN: secret, API_KEY: secret },
            headers: { Authorization: `Bearer ${secret}` },
            url: `https://example.invalid/?key=${secret}`,
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(homes.claude, "settings.json"),
      JSON.stringify({ enabledPlugins: { [`p${c}@mkt`]: rand() > 0.5 } }),
    );
    fs.writeFileSync(
      path.join(homes.claude, "plugins", "installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: { [`p${c}@mkt`]: [{ scope: "user", installPath: pluginDir }] } }),
    );
    fs.writeFileSync(path.join(homes.claude, "CLAUDE.md"), `case ${c} line\n`);
    fs.mkdirSync(homes.codex, { recursive: true });
    fs.writeFileSync(path.join(homes.codex, "AGENTS.md"), rand() > 0.5 ? `case ${c} line\n` : `other ${c}\r\n`);

    const before = snapshot(caseDir);
    const pluginsReport = scanNativePlugins(homes, homes.packdeck);
    const instrReport = scanInstructionsAndRules(homes);
    const after = snapshot(caseDir);

    assert.deepEqual(after, before, `case ${c}: disk state changed`);
    const serialized = JSON.stringify(pluginsReport);
    assert.equal(serialized.includes(secret), false, `case ${c}: secret leaked`);
    const found = pluginsReport.plugins.find((p) => p.pluginId === `p${c}@mkt`);
    assert.ok(found?.parts.mcpServers.includes(serverName), `case ${c}: missing server name`);
    assert.equal(instrReport.readOnly, true);
  }
});

// Rule 2: Comparing any two instruction files is symmetric and order-independent,
// identical canonical paths yield shared-symlink (100%), and identical content yields identical (100%).
test("formal property: compareInstructionPair is symmetric across 200 seeded pairs (seed 0x401b)", () => {
  const rand = mulberry32(0x401b);
  const vocab = ["alpha", "beta", "gamma", "café", "# Heading", "Rule: always verify.", ""];
  const eols = ["\n", "\r\n", "\r"];
  const makeText = () => {
    const count = Math.floor(rand() * 8);
    const parts: string[] = [];
    for (let i = 0; i < count; i += 1) {
      parts.push(vocab[Math.floor(rand() * vocab.length)] + eols[Math.floor(rand() * eols.length)]);
    }
    return parts.join("");
  };

  for (let i = 0; i < 200; i += 1) {
    const textA = makeText();
    const textB = rand() < 0.25 ? textA : rand() < 0.5 ? textA.replace(/\r\n|\r|\n/g, "\r\n") : makeText();
    const sameCanonical = rand() < 0.15;
    const scope = rand() < 0.5 ? "global" : "rule-stem";
    const left = {
      id: `left-${i % 7}`,
      displayPath: `~/left-${i}.md`,
      canonicalPath: sameCanonical ? "/home/u/shared.md" : `/home/u/a-${i}.md`,
      sha256: sha(textA),
      text: textA,
    };
    const right = {
      id: `right-${(i + 3) % 7}`,
      displayPath: `~/right-${i}.md`,
      canonicalPath: sameCanonical ? "/home/u/shared.md" : `/home/u/b-${i}.md`,
      sha256: sha(textB),
      text: textB,
    };

    const ab = compareInstructionPair(left, right, scope);
    const ba = compareInstructionPair(right, left, scope);
    assert.deepEqual(ab, ba, `pair ${i}: comparison must be symmetric`);

    if (sameCanonical) {
      assert.equal(ab.status, "shared-symlink");
      assert.equal(ab.similarity, 100);
    } else if (textA === textB) {
      assert.equal(ab.status, "identical");
      assert.equal(ab.similarity, 100);
    } else if (textA.replace(/\r\n|\r/g, "\n") === textB.replace(/\r\n|\r/g, "\n")) {
      assert.equal(ab.status, "endings-only");
      assert.equal(ab.endingsOnly, true);
      assert.equal(ab.similarity, 100);
    }
    assert.ok(ab.similarity >= 0 && ab.similarity <= 100);
  }
});

// Rule 3: Overlap detection with Packdeck profiles is identical regardless of input order.
test("formal bounded+property: computePluginProfileOverlaps is invariant to profile, pack, and takeover order", () => {
  const rand = mulberry32(0x401c);
  const packs: PackRecord[] = [
    { id: "pack-a", source: "local", author: "a", commit: null, branch: null, defaultBranch: null, installedPluginNames: ["alpha"], skills: [{ packId: "pack-a", name: "s1", author: "a", directory: "/a" }] },
    { id: "pack-b", source: "local", author: "b", commit: null, branch: null, defaultBranch: null, installedPluginNames: [], skills: [{ packId: "pack-b", name: "s2", author: "b", directory: "/b" }] },
    { id: "pack-c", source: "local", author: "c", commit: null, branch: null, defaultBranch: null, installedPluginNames: [], skills: [{ packId: "pack-c", name: "s3", author: "c", directory: "/c" }] },
  ];
  const profiles: Profile[] = [
    { name: "Work", on: true, members: [{ packId: "pack-a" }] },
    { name: "Personal", on: false, members: [{ packId: "pack-b", skillName: "s2" }, { packId: "pack-b", kind: "agent", memberName: "helper" }] },
    { name: "Minimal", on: true, members: [{ packId: "pack-c", skillName: "s3" }] },
  ];
  const takeovers: StateFile["takeovers"] = [
    { agent: "claude", pluginId: "alpha@mkt", packId: "pack-a" },
    { agent: "codex", pluginId: "other@mkt", packId: "pack-b" },
  ];
  const plugin = {
    agent: "claude" as const,
    pluginId: "alpha@mkt",
    name: "alpha",
    origin: "third-party" as const,
    parts: {
      skills: ["s1", "s2"],
      hooks: { count: 0, events: [] },
      agents: ["helper"],
      commands: [],
      mcpServers: [],
      other: [],
    },
  };

  const baseline = computePluginProfileOverlaps(plugin, profiles, packs, takeovers);
  assert.ok(baseline.overlaps.length >= 3);

  // Bounded check over all 3! = 6 permutations of profiles x 6 permutations of packs = 36 combinations.
  for (const pPerm of permutations(profiles)) {
    for (const kPerm of permutations(packs)) {
      const actual = computePluginProfileOverlaps(plugin, pPerm, kPerm, [...takeovers].reverse());
      assert.deepEqual(actual, baseline);
    }
  }

  // Property check over 100 shuffled inputs with randomized skill/agent order.
  for (let i = 0; i < 100; i += 1) {
    const shuffledPlugin = {
      ...plugin,
      parts: {
        ...plugin.parts,
        skills: shuffle(plugin.parts.skills, rand),
        agents: shuffle(plugin.parts.agents, rand),
      },
    };
    const actual = computePluginProfileOverlaps(
      shuffledPlugin,
      shuffle(profiles, rand),
      shuffle(packs, rand),
      shuffle(takeovers, rand),
    );
    assert.deepEqual(actual, baseline);
  }
});
