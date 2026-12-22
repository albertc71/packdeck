// Intent: PACK-417 formal checks — longest-prefix canonical matching (seeded property test),
// zero repo writes and symlink canonicalization (bounded check), and profile lifecycle +
// exclusive-switch approval safety (bounded check).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  BINDINGS_FILE,
  loadBindings,
  resolveBindingFromList,
  setBinding,
  type FolderBinding,
} from "../src/bindings.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

// Deterministic xorshift32 PRNG with a fixed seed so every failure reproduces cleanly.
function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

function oracleLongestPrefix(bindings: readonly FolderBinding[], query: string): FolderBinding | null {
  const strip = (value: string) => {
    let end = value.length;
    while (end > 1 && value[end - 1] === "/") end -= 1;
    return value.slice(0, end);
  };
  const q = strip(query);
  let best: FolderBinding | null = null;
  let bestLen = -1;
  let bestBase = "";
  for (const b of bindings) {
    const base = strip(b.directory);
    const matches = base === "/" || q === base || q.startsWith(`${base}/`);
    if (!matches) continue;
    if (base.length > bestLen || (base.length === bestLen && base < bestBase)) {
      best = b;
      bestLen = base.length;
      bestBase = base;
    }
  }
  return best;
}

test("property test (seed 20261221, 300 cases): longest-prefix resolution matches oracle and ignores binding order", () => {
  const rng = makeRng(20261221);
  const segments = ["app", "app2", "app-api", "api", "web", "packages", "core", "src", "docs"];
  const paths: string[] = ["/"];
  for (const a of ["work", "work2"]) {
    paths.push(`/${a}`);
    for (const b of segments.slice(0, 4)) {
      paths.push(`/${a}/${b}`);
      for (const c of segments.slice(4, 7)) {
        paths.push(`/${a}/${b}/${c}`);
      }
    }
  }

  for (let i = 0; i < 300; i += 1) {
    const count = 1 + Math.floor(rng() * 8);
    const picked = new Set<string>();
    const bindings: FolderBinding[] = [];
    while (bindings.length < count) {
      const base = paths[Math.floor(rng() * paths.length)];
      if (picked.has(base)) continue;
      picked.add(base);
      const trailing = base !== "/" && rng() < 0.5 ? "/" : "";
      bindings.push({
        directory: `${base}${trailing}`,
        profile: `Profile-${bindings.length}`,
        updatedAt: "2026-12-21T00:00:00.000Z",
      });
    }
    const shuffled = [...bindings].sort(() => rng() - 0.5);
    const queryBase = paths[Math.floor(rng() * paths.length)];
    const query = queryBase !== "/" && rng() < 0.5 ? `${queryBase}/` : queryBase;
    const expected = oracleLongestPrefix(bindings, query);
    const actual = resolveBindingFromList(bindings, query, { platform: "linux" });
    const actualShuffled = resolveBindingFromList(shuffled, query, { platform: "linux" });
    assert.equal(actual?.profile ?? null, expected?.profile ?? null, `case ${i}: query=${query}`);
    assert.equal(actualShuffled?.profile ?? null, expected?.profile ?? null, `case ${i} shuffled: query=${query}`);
  }
});

test("bounded check: rebinding real path, trailing separator, and symlink alias keeps one canonical entry and writes zero repo files", (t) => {
  const root = scratchFolder(t, "packdeck-bind-canon-");
  const packdeck = path.join(root, ".packdeck");
  const repo = path.join(root, "real-repo");
  const link = path.join(root, "alias-repo");
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, "app.ts"), "export {};\n");
  fs.symlinkSync(repo, link, "junction");

  const profiles = [
    { name: "Daily", members: [], on: false },
    { name: "Review", members: [], on: false },
  ];
  const forms = [repo, `${repo}/`, `${repo}${path.sep}.`, link, `${link}/`];
  for (let i = 0; i < forms.length; i += 1) {
    const profileName = profiles[i % 2].name;
    setBinding(packdeck, forms[i], profileName, profiles);
    const saved = loadBindings(packdeck).bindings;
    assert.equal(saved.length, 1);
    assert.equal(saved[0].directory, fs.realpathSync(repo));
    assert.equal(saved[0].profile, profileName);
    assert.deepEqual(fs.readdirSync(repo), ["app.ts"]);
    assert.equal(fs.readFileSync(path.join(repo, "app.ts"), "utf8"), "export {};\n");
  }
});

test("bounded check: profile rename/delete keep bindings consistent, active profiles refuse, and exclusive use leaves unapproved parts unapproved", (t) => {
  for (const active of [false, true]) {
    for (const op of ["rename", "delete"] as const) {
      const root = scratchFolder(t, "packdeck-bind-life-");
      const homes = {
        packdeck: path.join(root, ".packdeck"),
        claude: path.join(root, ".claude"),
        codex: path.join(root, ".codex"),
        gemini: path.join(root, ".gemini", "config"),
        grok: path.join(root, ".grok"),
        skillRoots: [],
      };
      for (const dir of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(path.join(fixtures, "settings", "claude-settings.json"), path.join(homes.claude, "settings.json"));
      const projectA = path.join(root, "proj-a");
      const projectB = path.join(root, "proj-b");
      fs.mkdirSync(projectA, { recursive: true });
      fs.mkdirSync(projectB, { recursive: true });

      const api = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }));
      api["packdeck.add"]({ source: path.join(fixtures, "matt"), folders: [] });
      api["packdeck.profile.create"]({ name: "Daily" });
      api["packdeck.profile.create"]({ name: "Other" });
      api["packdeck.profile.add"]({ name: "Daily", pack: "matt", skill: "tdd" });
      api["packdeck.bindings.set"]({ profile: "Daily", directory: projectA });
      api["packdeck.bindings.set"]({ profile: "Other", directory: projectB });
      if (active) api["packdeck.profile.switch"]({ name: "Daily", enabled: true });

      const beforeProfiles = fs.readFileSync(path.join(homes.packdeck, "profiles.json"), "utf8");
      const beforeBindings = fs.readFileSync(path.join(homes.packdeck, BINDINGS_FILE), "utf8");

      if (active) {
        assert.throws(() =>
          op === "rename"
            ? api["packdeck.profile.rename"]({ name: "Daily", nextName: "Work" })
            : api["packdeck.profile.delete"]({ name: "Daily" }),
        /turn off Daily/);
        assert.equal(fs.readFileSync(path.join(homes.packdeck, "profiles.json"), "utf8"), beforeProfiles);
        assert.equal(fs.readFileSync(path.join(homes.packdeck, BINDINGS_FILE), "utf8"), beforeBindings);
      } else if (op === "rename") {
        api["packdeck.profile.rename"]({ name: "Daily", nextName: "Work" });
        const after = api["packdeck.bindings.list"]();
        assert.deepEqual(after.map((b) => [path.basename(b.directory), b.profile]), [
          ["proj-a", "Work"],
          ["proj-b", "Other"],
        ]);
      } else {
        api["packdeck.profile.delete"]({ name: "Daily" });
        const after = api["packdeck.bindings.list"]();
        assert.deepEqual(after.map((b) => [path.basename(b.directory), b.profile]), [["proj-b", "Other"]]);
      }
    }
  }

  // Corrupt bindings.json refuses rename/delete without altering profiles.json.
  {
    const root = scratchFolder(t, "packdeck-bind-corrupt-life-");
    const homes = {
      packdeck: path.join(root, ".packdeck"),
      claude: path.join(root, ".claude"),
      codex: path.join(root, ".codex"),
      gemini: path.join(root, ".gemini", "config"),
      grok: path.join(root, ".grok"),
      skillRoots: [],
    };
    for (const dir of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(dir, { recursive: true });
    const api = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }));
    api["packdeck.profile.create"]({ name: "Daily" });
    const beforeProfiles = fs.readFileSync(path.join(homes.packdeck, "profiles.json"), "utf8");
    fs.writeFileSync(path.join(homes.packdeck, BINDINGS_FILE), "not-json");
    assert.throws(() => api["packdeck.profile.rename"]({ name: "Daily", nextName: "Work" }), /not valid JSON/);
    assert.throws(() => api["packdeck.profile.delete"]({ name: "Daily" }), /not valid JSON/);
    assert.equal(fs.readFileSync(path.join(homes.packdeck, "profiles.json"), "utf8"), beforeProfiles);
  }

  // A symlinked Packdeck home folder still permits profile rename and delete while refusing a symlinked bindings.json.
  {
    const root = scratchFolder(t, "packdeck-bind-linked-home-");
    const realPackdeck = path.join(root, "real-packdeck");
    const linkedPackdeck = path.join(root, "linked-packdeck");
    fs.mkdirSync(realPackdeck, { recursive: true });
    fs.symlinkSync(realPackdeck, linkedPackdeck, "junction");
    const homes = {
      packdeck: linkedPackdeck,
      claude: path.join(root, ".claude"),
      codex: path.join(root, ".codex"),
      gemini: path.join(root, ".gemini", "config"),
      grok: path.join(root, ".grok"),
      skillRoots: [],
    };
    for (const dir of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(dir, { recursive: true });
    const api = createPanelRequests(openEngine({ home: linkedPackdeck, homes, allowRoots: [root], registerWithCli: false }));
    const repo = path.join(root, "linked-repo");
    fs.mkdirSync(repo, { recursive: true });
    api["packdeck.profile.create"]({ name: "Daily" });
    api["packdeck.bindings.set"]({ profile: "Daily", directory: repo });
    api["packdeck.profile.rename"]({ name: "Daily", nextName: "Work" });
    assert.deepEqual(api["packdeck.snapshot"]().profiles.map((p) => p.name), ["Work"]);
    assert.deepEqual(
      api["packdeck.bindings.list"]().map((b) => [path.basename(b.directory), b.profile]),
      [["linked-repo", "Work"]],
    );
    api["packdeck.profile.delete"]({ name: "Work" });
    assert.deepEqual(api["packdeck.snapshot"]().profiles, []);
    assert.deepEqual(api["packdeck.bindings.list"](), []);

    api["packdeck.profile.create"]({ name: "Linked" });
    const profilesFile = path.join(linkedPackdeck, "profiles.json");
    const beforeProfiles = fs.readFileSync(profilesFile, "utf8");
    const bindingsFile = path.join(realPackdeck, BINDINGS_FILE);
    for (const kind of ["folder link", "file link"] as const) {
      if (kind === "file link" && !canLinkFiles(t, root)) continue;
      const external = path.join(root, `external ${kind}`);
      if (kind === "folder link") fs.mkdirSync(external);
      else fs.writeFileSync(external, JSON.stringify({ version: 1, bindings: [] }));
      fs.rmSync(bindingsFile, { force: true });
      fs.symlinkSync(external, bindingsFile, kind === "folder link" ? "junction" : "file");
      assert.throws(
        () => api["packdeck.profile.rename"]({ name: "Linked", nextName: "Renamed" }),
        /must be a plain file, not a link or folder/,
        kind,
      );
      assert.throws(
        () => api["packdeck.profile.delete"]({ name: "Linked" }),
        /must be a plain file, not a link or folder/,
        kind,
      );
      assert.equal(fs.readFileSync(profilesFile, "utf8"), beforeProfiles, kind);
    }
  }

  // Exclusive use leaves unapproved hook/MCP parts unapproved and preserves exact-byte restore and bindings.json.
  {
    const root = scratchFolder(t, "packdeck-bind-approve-");
    const homes = {
      packdeck: path.join(root, ".packdeck"),
      claude: path.join(root, ".claude"),
      codex: path.join(root, ".codex"),
      gemini: path.join(root, ".gemini", "config"),
      grok: path.join(root, ".grok"),
      skillRoots: [],
    };
    for (const dir of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(dir, { recursive: true });
    const claudeSettings = path.join(homes.claude, "settings.json");
    const originalClaude = fs.readFileSync(path.join(fixtures, "settings", "claude-settings.json"), "utf8");
    fs.writeFileSync(claudeSettings, originalClaude);
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo, { recursive: true });

    const api = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }));
    api["packdeck.add"]({ source: path.join(fixtures, "toolkit"), folders: [] });
    api["packdeck.profile.create"]({ name: "WithMcp" });
    api["packdeck.profile.add"]({ name: "WithMcp", pack: "toolkit" });
    api["packdeck.bindings.set"]({ profile: "WithMcp", directory: repo });

    const used = api["packdeck.profile.use"]({ name: "WithMcp", exclusive: true });
    assert.equal(used.profile, "WithMcp");
    assert.equal(used.activated, true);
    // Approvals file is never created by useProfile.
    assert.equal(fs.existsSync(path.join(homes.packdeck, "approvals.json")), false);
    const parts = api["packdeck.parts"]({}) as Array<{ status?: string }>;
    assert.ok(parts.some((part) => part.status === "needs-yes"));
    assert.ok(api["packdeck.switch.receipts"]().receipts.some((r) => r.action === "Use profile WithMcp"));

    const beforeRestoreBindings = fs.readFileSync(path.join(homes.packdeck, BINDINGS_FILE), "utf8");
    api["packdeck.restore"]();
    assert.equal(fs.readFileSync(claudeSettings, "utf8"), originalClaude);
    assert.equal(fs.readFileSync(path.join(homes.packdeck, BINDINGS_FILE), "utf8"), beforeRestoreBindings);
  }
});
