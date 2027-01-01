import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { buildSkillDuplicateMap } from "../desktop/src/panel/hub-shared.ts";
import type { CatalogSkill, Profile } from "../desktop/src/panel/model.ts";
import { saveApprovals } from "../src/approvals.ts";
import { draftDedupeFix, grokCustodyOf, previewDedupeApply } from "../src/apply.ts";
import { runDedupeCheck, type DedupeOverlap, type DedupeReport } from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, packDir } from "../src/paths.ts";
import { PARTS_RECORD } from "../src/plugin-parts.ts";
import { loadSettings, loadState, saveSettings, saveState } from "../src/store.ts";
import { agents, writeJson } from "./agent-commands.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { closePanel, openItem, setup, skillRow, waitForDom } from "./panel-setup.ts";
import { scratchFolder } from "./scratch-folder.ts";

function writeSkill(dir: string, name: string, body: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} skill.\n---\n${body}\n`);
}

function writeRawSkill(dir: string, markdown: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), markdown);
}

function linkedGrokHomes(scratch: string) {
  fs.renameSync(path.join(scratch, "grok"), path.join(scratch, "grok-elsewhere"));
  fs.symlinkSync(path.join(scratch, "grok-elsewhere"), path.join(scratch, "grok"), "junction");
  const base = defaultHomes(scratch);
  const custom = {
    claude: path.join(scratch, "claude"),
    codex: path.join(scratch, "codex"),
    gemini: path.join(scratch, "gemini"),
    grok: path.join(scratch, "grok"),
  } as const;
  return {
    homes: {
      ...base,
      packdeck: path.join(scratch, "packdeck"),
      ...custom,
      skillRoots: base.skillRoots.map((r) => (r.id in custom ? { ...r, path: path.join(custom[r.id as keyof typeof custom], "skills") } : r)),
    },
  };
}

function skillWarnings(requests: ReturnType<typeof createPanelRequests>, loads?: DedupeOverlap[]): Map<string, { status: string; detail: string; canDeduplicate: boolean }> {
  const snap = requests["packdeck.snapshot"]();
  loads?.push(...snap.dedupe.activeDuplicates, ...snap.dedupe.shadowed, ...snap.dedupe.symlinkAliases);
  const catalog: CatalogSkill[] = [
    ...snap.installed.map((item) => ({
      key: item.key,
      name: item.name,
      packId: item.packId,
      installed: item,
      skill: { name: item.name, packId: item.packId, relativePath: item.relativePath },
    })),
    ...snap.packs.filter((p) => !p.id.startsWith("installed:")).flatMap((p) =>
      p.skills.map((s) => ({
        key: `${p.id}:${s.relativePath ?? s.name}`,
        name: s.name,
        packId: p.id,
        skill: s,
      })),
    ),
  ] as unknown as CatalogSkill[];
  const map = buildSkillDuplicateMap(snap.dedupe, catalog, snap.profiles);
  return new Map([...map].map(([key, value]) => [key, { status: value.status, detail: value.detail ?? "", canDeduplicate: Boolean(value.canDeduplicate) }]));
}

// The warning ends by saying whether the fix would change that copy. Running the fix settles that, and the loads stay.
const withoutAdvice = (detail = "") =>
  detail.replaceAll(/; (?:run packdeck dedupe --fix to regenerate|Packdeck leaves that copy in place)/g, "");

// In these fixtures each profile publishes at most one copy of each name. Use the actual plugin counts:
// emittedProfileItems in the report describes what another write would do, not what this one left on disk.
function lostLoad(key: string, status: string, before: DedupeOverlap[], after: DedupeReport): boolean {
  return before.some((load) => {
    if (load.kind !== "skill" || load.classification !== status) return false;
    if (!load.items.some((item) => key.startsWith("installed:")
      ? item.id === key.replace(/^installed:([^:]+):/, "root:$1:skill:")
      : item.sourceKind === "profile" && item.name.toLowerCase() === path.posix.basename(key).toLowerCase())) return false;
    const agent = after.harnesses.find((h) => h.harness === load.harness);
    assert.ok(agent);
    const roots = status === "active-duplicate" ? agent.activeItems
      : [...agent.activeItems, ...agent.shadowed.flatMap((o) => o.items), ...agent.symlinkAliases.flatMap((o) => o.items)];
    return load.items.some((item) => {
      const matches = (name: string) => name.toLowerCase() === item.name.toLowerCase();
      if (item.sourceKind === "root") return !roots.some((entry) => entry.id === item.id && matches(entry.name));
      const copies = load.items.filter((other) => other.sourceKind === "profile" && matches(other.name));
      return (agent.publishedSkills ?? []).filter(matches).length < copies.length;
    });
  });
}

async function offersInPanel(doc: Document, key: string, detail: string): Promise<boolean> {
  const panel = await openItem(doc, skillRow(doc, key));
  const box = () => panel.querySelector('[data-testid="duplicate-status"]');
  await waitForDom(doc, `warning detail for ${key}`, () => box()?.textContent?.includes(detail));
  const offered = [...panel.querySelectorAll("button")].some((item) => item.textContent?.trim() === "Deduplicate");
  await closePanel(doc);
  return offered;
}

// README Skills rule: a skill's panel offers Deduplicate only when pressing it removes at least one duplicate load from
// the warning shown. Each offer in the drawn panel is checked against the warning left after a real packdeck dedupe --fix
// run.
test("bounded check: a skill's panel offers Deduplicate only when regeneration removes a shown load (without Grok Build desktop)", async (t) => {
  const { dir, doc, nav, refresh, requests, until } = await setup(t, undefined, linkedGrokHomes);
  const home = path.join(dir, "packdeck");
  const config = path.join(dir, "grok/config.toml");

  const putInstalled = (root: string, folder: string, name: string, body: string) => {
    writeSkill(path.join(dir, root, "skills", folder), name, body);
    return `installed:${root.replace(/^\./, "")}:${folder}`;
  };
  const putRaw = (root: string, folder: string, markdown: string) => {
    writeRawSkill(path.join(dir, root, "skills", folder), markdown);
    return `installed:${root.replace(/^\./, "")}:${folder}`;
  };

  const toolsPack = path.join(dir, "tools");
  writeJson(path.join(toolsPack, ".claude-plugin/plugin.json"), { name: "tools", version: "1.0.0" });
  writeSkill(path.join(toolsPack, "skills", "helper-claude"), "helper-claude", "Claude helper checks.");
  writeSkill(path.join(toolsPack, "skills", "helper-codex"), "helper-codex", "Codex helper checks.");
  writeSkill(path.join(toolsPack, "skills", "helper-grok"), "helper-grok", "Grok helper checks.");
  writeSkill(path.join(toolsPack, "skills", "shared-lib"), "shared-lib", "Shared across two profiles.");
  requests["packdeck.add"]({ source: toolsPack, folders: [] });

  requests["packdeck.profile.create"]({ name: "Work" });
  requests["packdeck.profile.add"]({ name: "Work", pack: "tools" });
  requests["packdeck.profile.switch"]({ name: "Work", enabled: true });

  requests["packdeck.profile.create"]({ name: "Home" });
  requests["packdeck.profile.add"]({ name: "Home", pack: "tools", skill: "shared-lib" });
  requests["packdeck.profile.switch"]({ name: "Home", enabled: true });

  // The saved pack still calls this skill shared-lib. A header edit changes both copies, not their number.
  const source = path.join(packDir(home, "tools"), "files/skills/shared-lib/SKILL.md");
  const revised = fs.readFileSync(source, "utf8").replace("name: shared-lib", "name: Shared-Lib");
  fs.writeFileSync(source, revised);
  const copies = ["pd-work", "pd-home"].map((slug) => path.join(home, "generated/marketplace/plugins", slug, "skills/shared-lib/SKILL.md"));
  for (const file of copies) assert.match(fs.readFileSync(file, "utf8"), /name: shared-lib/);

  // Place installed skills after profiles are published so stale plugin copies stay on disk until dedupe --fix.
  const cases = {
    "two Claude Code skills with one name": [
      putInstalled("claude", "alpha-one", "alpha", "First alpha instructions."),
      putInstalled("claude", "alpha-two", "alpha", "Second alpha instructions."),
    ],
    "one skill in both Claude Code and Grok Build": [
      putInstalled("claude", "pair", "pair", "Claude pair instructions."),
      putInstalled("grok", "pair", "pair", "Grok pair instructions."),
    ],
    "same-content skills with different names in Claude Code and Grok Build": [
      putRaw("claude", "left", "# Twin\nIdentical twin instructions.\n"),
      putRaw("grok", "right", "# Twin\nIdentical twin instructions.\n"),
    ],
    "Codex and shared .agents shadow": [
      putInstalled(".agents", "shared-root", "shared-root", "Shared agents instructions."),
      putInstalled("codex", "shared-root", "shared-root", "Codex root instructions."),
    ],
    "directory symlink alias across Claude Code and Grok Build": [
      putInstalled("claude", "link-src", "linked", "Linked Claude instructions."),
      (() => {
        fs.symlinkSync(path.join(dir, "claude/skills/link-src"), path.join(dir, "grok/skills/link-alias"), "junction");
        return "installed:grok:link-alias";
      })(),
    ],
    "stale profile plugin copies matching installed Claude, Codex and Grok skills": [
      putInstalled("claude", "helper-claude", "helper-claude", "Claude helper checks."),
      putInstalled("codex", "helper-codex", "helper-codex", "Codex helper checks."),
      putInstalled("grok", "helper-grok", "helper-grok", "Grok helper checks."),
      "tools:skills/helper-claude",
      "tools:skills/helper-codex",
      "tools:skills/helper-grok",
    ],
    "two separate active profiles emitting the same library skill": [
      "tools:skills/shared-lib",
    ],
  };

  nav("skills");

  const stages: Array<[string, () => void, Set<string>]> = [
    [
      "compatibility stays on (with stale profile plugin copies)",
      () => {},
      new Set(cases["stale profile plugin copies matching installed Claude, Codex and Grok skills"]),
    ],
    [
      "a dotted key Packdeck leaves alone",
      () => {
        saveSettings(home, { ...loadSettings(home), grokDedupeMode: "disable-compat" });
        fs.writeFileSync(config, "compat.claude.skills = true\n");
      },
      new Set(),
    ],
    [
      "not yet written",
      () => {
        fs.writeFileSync(config, "[compat.claude]\nskills = true\n");
      },
      new Set([
        ...cases["two Claude Code skills with one name"],
        ...cases["one skill in both Claude Code and Grok Build"],
        ...cases["same-content skills with different names in Claude Code and Grok Build"],
        ...cases["directory symlink alias across Claude Code and Grok Build"],
      ]),
    ],
    [
      "edited by hand since",
      () => {
        fs.writeFileSync(config, fs.readFileSync(config, "utf8").replace(/(\[compat\.claude\][^[]*skills = )false/, "$1true"));
      },
      new Set(),
    ],
    [
      "deleted since, in a Grok home reached through a link",
      () => fs.rmSync(config),
      new Set(),
    ],
  ];

  const persistentKeys = Object.entries(cases)
    .filter(([label]) => label !== "stale profile plugin copies matching installed Claude, Codex and Grok skills")
    .flatMap(([, keys]) => keys);

  let checkedCases = 0;
  for (const [stageIndex, [stage, arrange, expectedFixable]] of stages.entries()) {
    arrange();
    await refresh();
    await until(`refreshed skills at ${stage}`, () => doc.querySelector('#app[aria-busy="false"] [data-skill-key]'));
    const previous: DedupeOverlap[] = [];
    const before = skillWarnings(requests, previous);
    const activeKeys = stageIndex === 0 ? Object.values(cases).flat() : persistentKeys;
    const offers = new Map<string, boolean>();
    for (const key of activeKeys) {
      const entry = before.get(key);
      assert.ok(entry, `${stage}: ${key} should have a duplicate warning`);
      offers.set(key, await offersInPanel(doc, key, entry.detail));
      checkedCases++;
    }
    const remaining = requests["packdeck.dedupe"]({ fix: true });
    if (stageIndex === 0) {
      const key = "tools:skills/shared-lib";
      for (const file of copies) assert.equal(fs.readFileSync(file, "utf8"), revised);
      const pair = remaining.activeDuplicates.find((o) => o.harness === "claude" && o.name === "shared-lib");
      assert.deepEqual(pair?.items.map((item) => item.profileName).sort(), ["Home", "Work"]);
      assert.equal(skillWarnings(requests).get(key)?.detail, before.get(key)?.detail);
      assert.equal(offers.get(key), false, "a case-only rewrite keeps both profile loads");
    }
    for (const key of activeKeys) {
      const changed = lostLoad(key, before.get(key)!.status, previous, remaining);
      assert.equal(changed, expectedFixable.has(key), `${stage}: regeneration removed a shown load on ${key}`);
      assert.equal(offers.get(key), changed, `${stage}: the offer matches regeneration on ${key}`);
    }
  }
  assert.equal(checkedCases, 61);
});

// With Grok Build desktop (formerly Cursor) present, loadsEveryCopy rank-5 active-duplicate warnings mask
// rank-4 Grok Build terminal shadows, while same-content different-name pairs and Cursor symlink aliases still change.
test("bounded check: a skill's panel matches regeneration with Grok Build desktop present and rank masking", async (t) => {
  const { dir, doc, nav, refresh, requests, until } = await setup(t, undefined, linkedGrokHomes);
  const home = path.join(dir, "packdeck");
  const config = path.join(dir, "grok/config.toml");

  const putInstalled = (root: string, folder: string, name: string, body: string) => {
    writeSkill(path.join(dir, root, "skills", folder), name, body);
    return `installed:${root.replace(/^\./, "")}:${folder}`;
  };
  const putRaw = (root: string, folder: string, markdown: string) => {
    writeRawSkill(path.join(dir, root, "skills", folder), markdown);
    return `installed:${root.replace(/^\./, "")}:${folder}`;
  };

  const cases = {
    "Claude Code and Cursor same-name pair masked by rank-5 active duplicate": [
      putInstalled("claude", "masked", "masked", "Claude masked instructions."),
      putInstalled(".cursor", "masked", "masked", "Cursor masked instructions."),
    ],
    "Grok Build and Cursor same-content pair with different names": [
      putRaw("grok", "left", "# Cursor Twin\nIdentical cursor twin body.\n"),
      putRaw(".cursor", "right", "# Cursor Twin\nIdentical cursor twin body.\n"),
    ],
    "directory symlink alias across Claude Code and Cursor": [
      putInstalled("claude", "link-src", "linked", "Linked cross-root instructions."),
      (() => {
        fs.symlinkSync(path.join(dir, "claude/skills/link-src"), path.join(dir, ".cursor/skills/link-alias"), "junction");
        return "installed:cursor:link-alias";
      })(),
    ],
  };

  nav("skills");

  const stages: Array<[string, () => void, Set<string>]> = [
    ["compatibility stays on", () => {}, new Set()],
    [
      "a dotted key Packdeck leaves alone",
      () => {
        saveSettings(home, { ...loadSettings(home), grokDedupeMode: "disable-compat" });
        fs.writeFileSync(config, "compat.claude.skills = true\ncompat.cursor.skills = true\n");
      },
      new Set(),
    ],
    [
      "not yet written",
      () => {
        fs.writeFileSync(config, "[compat.claude]\nskills = true\n[compat.cursor]\nskills = true\n");
      },
      new Set([
        ...cases["Grok Build and Cursor same-content pair with different names"],
        ...cases["directory symlink alias across Claude Code and Cursor"],
      ]),
    ],
    [
      "already written (pure Symlink alias remains in Cursor)",
      () => {},
      new Set(),
    ],
    [
      "edited by hand since",
      () => {
        const text = fs.readFileSync(config, "utf8")
          .replace(/(\[compat\.claude\][^[]*skills = )false/, "$1true")
          .replace(/(\[compat\.cursor\][^[]*skills = )false/, "$1true");
        fs.writeFileSync(config, text);
      },
      new Set(),
    ],
    [
      "deleted since, in a Grok home reached through a link",
      () => fs.rmSync(config),
      new Set(),
    ],
  ];

  const allKeys = Object.values(cases).flat();
  let checkedCases = 0;
  for (const [stage, arrange, expectedFixable] of stages) {
    arrange();
    await refresh();
    await until(`refreshed skills at ${stage}`, () => doc.querySelector('#app[aria-busy="false"] [data-skill-key]'));
    const previous: DedupeOverlap[] = [];
    const before = skillWarnings(requests, previous);
    const offers = new Map<string, boolean>();
    for (const key of allKeys) {
      const entry = before.get(key);
      assert.ok(entry, `${stage}: ${key} should have a duplicate warning`);
      offers.set(key, await offersInPanel(doc, key, entry.detail));
      checkedCases++;
    }
    const remaining = requests["packdeck.dedupe"]({ fix: true });
    for (const key of allKeys) {
      const changed = lostLoad(key, before.get(key)!.status, previous, remaining);
      assert.equal(changed, expectedFixable.has(key), `${stage}: regeneration removed a shown load on ${key}`);
      assert.equal(offers.get(key), changed, `${stage}: the offer matches regeneration on ${key}`);
    }
  }
  assert.equal(checkedCases, 36);
});

// VISION.md ownership and README Codex retry: a cached Codex plugin copy needs agent commands on and
// an owned copy; a foreign Codex copy stops the whole switch across every agent.
test("Deduplicate on a cached Codex skill needs agent commands and ownership, even after the pack is removed", (t) => {
  const root = scratchFolder(t, "packdeck-skill-codex-");
  const homes = defaultHomes(root);
  for (const folder of [homes.codex, homes.claude]) fs.mkdirSync(folder, { recursive: true });
  const pack = path.join(root, "tools");
  writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name: "tools", version: "1.0.0" });
  writeSkill(path.join(pack, "skills", "helper"), "helper", "Run project checks.");
  const refused: { agent?: string } = {};
  const open = (registerWithCli: boolean) => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli, runner: agents(homes, refused, []) });

  const engine = open(true);
  const { id } = engine.add(pack);
  engine.createProfile("Work");
  engine.addToProfile("Work", id);
  engine.on("Work");

  writeSkill(path.join(homes.codex, "skills", "helper"), "helper", "Run project checks.");
  const cache = path.join(homes.codex, "plugins/cache/packdeck/pd-work");
  const copy = path.join(cache, fs.readdirSync(cache)[0]);

  for (const removed of [false, true]) {
    if (removed) {
      refused.agent = "codex";
      engine.removeFromProfile("Work", id);
      engine.removePack(id);
      delete refused.agent;
    }
    for (const owned of [true, false]) {
      const original = path.join(root, `original-${removed}`);
      if (!owned) {
        fs.renameSync(copy, original);
        fs.cpSync(original, copy, { recursive: true });
      }
      for (const commands of [false, true]) {
        const map = skillWarnings(createPanelRequests(open(commands)));
        const where = JSON.stringify({ removed, owned, commands });
        const installed = map.get("installed:codex:helper");
        assert.ok(installed, `${where}: installed codex skill is marked`);
        assert.equal(installed.status, "active-duplicate", where);
        assert.equal(installed.canDeduplicate, owned && commands, `${where}: codex installed`);
        if (!removed) {
          const lib = map.get("tools:skills/helper");
          assert.ok(lib, `${where}: library skill is marked`);
          assert.equal(lib.canDeduplicate, owned && commands, `${where}: library skill`);
        }
      }
      if (!owned && !removed) {
        // With agent commands on, one unverified Codex copy blocks the entire switch, even for Claude Code.
        writeSkill(path.join(homes.claude, "skills", "helper"), "helper", "Run project checks.");
        assert.throws(() => engine.dedupe({ fix: true }), /cannot verify it installed/);
        for (const commands of [false, true]) {
          const map = skillWarnings(createPanelRequests(open(commands)));
          const claude = map.get("installed:claude:helper");
          assert.ok(claude, `Claude skill marked with commands=${commands}`);
          assert.equal(claude.canDeduplicate, !commands, `Claude offer with unverified Codex copy and commands=${commands}`);
        }
        fs.rmSync(path.join(homes.claude, "skills", "helper"), { recursive: true, force: true });
      }
      if (!owned) {
        fs.renameSync(copy, path.join(root, `replacement-${removed}`));
        fs.renameSync(original, copy);
      }
    }
  }
  engine.dedupe({ fix: true });
  assert.equal(skillWarnings(createPanelRequests(open(true))).get("installed:codex:helper"), undefined);
});

// VISION.md ownership rule: Packdeck leaves hand-edited Grok Build plugin folders alone; pending
// disable-compat still offers Deduplicate when stopping Grok Build terminal from reading Claude's root clears the warning.
test("Deduplicate respects hand-edited Grok Build plugin folders and pending disable-compat", (t) => {
  const root = scratchFolder(t, "packdeck-skill-grok-plugin-");
  const homes = defaultHomes(root);
  for (const folder of [homes.grok, homes.claude]) fs.mkdirSync(folder, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = path.join(root, "tools");
  writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name: "tools", version: "1.0.0" });
  writeSkill(path.join(pack, "skills", "helper"), "helper", "Grok helper instructions.");
  const { id } = engine.add(pack);
  engine.createProfile("Work");
  engine.addToProfile("Work", id);
  engine.on("Work");

  writeSkill(path.join(homes.grok, "skills", "helper"), "helper", "Grok helper instructions.");
  const panel = createPanelRequests(engine);
  assert.equal(skillWarnings(panel).get("installed:grok:helper")?.canDeduplicate, true);

  const noteFile = path.join(homes.grok, "plugins", "pd-work", "notes.txt");
  fs.writeFileSync(noteFile, "Reviewed locally\n");
  assert.equal(skillWarnings(panel).get("installed:grok:helper")?.canDeduplicate, false);
  engine.dedupe({ fix: true });
  assert.equal(fs.readFileSync(noteFile, "utf8"), "Reviewed locally\n");
  assert.equal(skillWarnings(panel).get("installed:grok:helper")?.status, "active-duplicate");

  fs.rmSync(path.join(homes.grok, "skills", "helper"), { recursive: true, force: true });
  writeSkill(path.join(homes.claude, "skills", "helper"), "helper", "Grok helper instructions.");
  // Clear Claude's generated copy first so only the hand-edited Grok Build plugin copy remains.
  engine.dedupe({ fix: true });
  assert.equal(skillWarnings(panel).get("installed:claude:helper")?.status, "active-duplicate");
  assert.equal(skillWarnings(panel).get("installed:claude:helper")?.canDeduplicate, false, "edited Grok plugin cannot be replaced under smart-omission");

  // Pending disable-compat stops Grok Build terminal from reading Claude's skill even while the Grok plugin stays untouched.
  saveSettings(homes.packdeck, { ...loadSettings(homes.packdeck), grokDedupeMode: "disable-compat" });
  assert.equal(skillWarnings(panel).get("installed:claude:helper")?.canDeduplicate, true);
  assert.equal(skillWarnings(panel).get("tools:skills/helper")?.canDeduplicate, true);
  engine.dedupe({ fix: true });
  assert.equal(fs.readFileSync(noteFile, "utf8"), "Reviewed locally\n");
  assert.equal(skillWarnings(panel).get("installed:claude:helper"), undefined);
  assert.equal(skillWarnings(panel).get("tools:skills/helper"), undefined);
});

// The skill helper in Antigravity twice: in its own skills folder and in the plugin copy of Work, which is on.
function antigravityTwins(t: TestContext) {
  const root = scratchFolder(t, "packdeck-skill-agy-");
  const homes = defaultHomes(root);
  for (const folder of [homes.gemini, homes.claude]) fs.mkdirSync(folder, { recursive: true });
  writeJson(path.join(homes.gemini, "config.json"), { plugins: { "pd-work": { enabled: true } } });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = path.join(root, "tools");
  writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name: "tools", version: "1.0.0" });
  writeSkill(path.join(pack, "skills", "helper"), "helper", "Antigravity helper.");
  const { id } = engine.add(pack);
  engine.createProfile("Work");
  engine.addToProfile("Work", id);
  engine.on("Work");

  const agyPlugin = path.join(homes.gemini, "plugins", "pd-work");
  writeJson(path.join(agyPlugin, "plugin.json"), { name: "pd-work", skills: "./skills/" });
  writeSkill(path.join(agyPlugin, "skills", "helper"), "helper", "Antigravity helper.");
  fs.writeFileSync(path.join(agyPlugin, PARTS_RECORD), '{"parts":[]}');
  writeSkill(path.join(homes.gemini, "skills", "helper"), "helper", "Antigravity helper.");

  return {
    homes, engine, panel: createPanelRequests(engine),
    // Turns Work off without applying, so Antigravity's config still enables its copy.
    turnOff() {
      const profilesFile = path.join(homes.packdeck, "profiles.json");
      const profiles = JSON.parse(fs.readFileSync(profilesFile, "utf8"));
      profiles[0].on = false;
      writeJson(profilesFile, profiles);
    },
    // Records the copy as an earlier Packdeck install does, so apply() may turn it off in config.json.
    own(copy = agyPlugin) {
      const { custody } = grokCustodyOf(homes.packdeck, copy);
      assert.ok(custody);
      const state = loadState(homes.packdeck);
      state.antigravityCopies = { [fs.realpathSync.native(copy)]: custody };
      saveState(homes.packdeck, state);
    },
  };
}

// Packdeck never edits Antigravity plugin folders, so an active Antigravity copy cannot be deduplicated;
// an off profile's owned Antigravity copy can still be disabled in config.json, while a foreign copy stays untouched.
test("Deduplicate distinguishes active, owned-off, and foreign Antigravity plugin copies and malformed settings", (t) => {
  const { homes, engine, panel, turnOff, own } = antigravityTwins(t);
  assert.equal(skillWarnings(panel).get("installed:gemini:helper")?.status, "active-duplicate");
  assert.equal(skillWarnings(panel).get("installed:gemini:helper")?.canDeduplicate, false);
  engine.dedupe({ fix: true });
  assert.equal(skillWarnings(panel).get("installed:gemini:helper")?.status, "active-duplicate");

  turnOff();
  assert.equal(skillWarnings(panel).get("installed:gemini:helper")?.canDeduplicate, false, "unowned Antigravity copy stays protected");
  engine.dedupe({ fix: true });
  assert.equal(skillWarnings(panel).get("installed:gemini:helper")?.status, "active-duplicate");

  own();
  assert.equal(skillWarnings(panel).get("installed:gemini:helper")?.canDeduplicate, true, "owned off Antigravity copy can be disabled");

  // Malformed Claude settings rolls back the whole apply() transaction, suppressing offers across every agent.
  const claudeSettings = path.join(homes.claude, "settings.json");
  const priorClaude = fs.readFileSync(claudeSettings, "utf8");
  fs.writeFileSync(claudeSettings, "{ broken json");
  assert.equal(skillWarnings(panel).get("installed:gemini:helper")?.canDeduplicate, false, "malformed settings blocks apply");
  fs.writeFileSync(claudeSettings, priorClaude);
  assert.equal(skillWarnings(panel).get("installed:gemini:helper")?.canDeduplicate, true);

  engine.dedupe({ fix: true });
  assert.equal(skillWarnings(panel).get("installed:gemini:helper"), undefined);
});

// Antigravity follows its preferred manifest, and Packdeck reads nothing a link leads to outside a copy. The offer must take
// both as the warning does: no button for a skill that stays loaded, and still one for a copy the fix turns off.
test("Deduplicate follows the manifest Antigravity prefers in a copy that stays on, past a skill link leading out of it", (t) => {
  const { homes, engine, panel, own } = antigravityTwins(t);
  const away = path.join(homes.packdeck, "..", "away");
  writeSkill(away, "away", "Kept elsewhere.");
  const work = path.join(homes.gemini, "plugins", "pd-work");
  writeJson(path.join(work, ".antigravity-plugin", "plugin.json"), { name: "pd-work", skills: "./own/" });
  fs.renameSync(path.join(work, "skills"), path.join(work, "own"));
  const link = path.join(work, "own", "away");
  fs.symlinkSync(away, link, "junction");
  engine.createProfile("Old");
  const old = path.join(homes.gemini, "plugins", "pd-old");
  writeJson(path.join(old, "plugin.json"), { name: "pd-old", skills: "./skills/" });
  fs.writeFileSync(path.join(old, PARTS_RECORD), '{"parts":[]}');
  for (const folder of [old, homes.gemini]) writeSkill(path.join(folder, "skills", "spare"), "spare", "Spare notes.");
  writeJson(path.join(homes.gemini, "config.json"), { plugins: { "pd-work": { enabled: true }, "pd-old": { enabled: true } } });
  own(old);

  const offers = () => ["helper", "spare"].map((name) => skillWarnings(panel).get(`installed:gemini:${name}`)?.canDeduplicate);
  assert.deepEqual(offers(), [false, true]);
  assert.ok(engine.dedupe({ fix: false }).warnings.some(({ path: place, message }) => place === link && /links outside/.test(message)));
  engine.dedupe({ fix: true });
  assert.deepEqual(offers(), [false, undefined]);
});

// The README offers Deduplicate only where the fix removes a load. A folder that closes during the scan only hides one.
test("Deduplicate is not offered over a skill whose agent folder closes during the scan", { skip: readsEverything && "this account reads every folder" }, (t) => {
  for (const closes of ["claude", "grok"] as const) {
    const root = scratchFolder(t, "packdeck-skill-closes-");
    const homes = defaultHomes(root);
    for (const folder of closes === "claude" ? [homes.grok, homes.claude] : [homes.claude, homes.cursor!]) {
      writeSkill(path.join(folder, "skills", "notes"), "notes", "Compare notes.");
    }
    for (const folder of [homes.grok, homes.packdeck]) fs.mkdirSync(folder, { recursive: true });
    // The draft already turns Grok's copies from other agents off, in a settings file the fix then passes over.
    if (closes === "grok") saveSettings(homes.packdeck, { ...loadSettings(homes.packdeck), grokDedupeMode: "disable-compat" });
    const options = { homes, allowRoots: [root], registerWithCli: false };
    const offers = (closing: boolean) => {
      const fix = draftDedupeFix(homes.packdeck, options);
      let reopen = () => {};
      try {
        const { activeDuplicates, shadowed } = runDedupeCheck(homes.packdeck, homes, {
          previewFix: () => {
            if (closing) reopen = denyRead(homes[closes]);
            const preview = previewDedupeApply(homes.packdeck, options, fix);
            // The scan itself reads Grok's settings again after the preview.
            if (closes === "grok") reopen();
            return preview;
          },
        });
        return [...activeDuplicates, ...shadowed].filter(({ harness, kind }) => harness === "grok" && kind === "skill")
          .map(({ name, removable }) => [name, Boolean(removable)]);
      } finally {
        reopen();
      }
    };
    if (closes === "grok") assert.deepEqual(offers(false), [["notes", true]]);
    assert.deepEqual(offers(true), [["notes", false]], closes);
  }
});

// Renaming or deleting a profile leaves its copy in Antigravity, and no fix touches that copy again.
test("Deduplicate is not offered beside a skill copy a former profile left in Antigravity", (t) => {
  const { homes, engine, panel } = antigravityTwins(t);
  engine.off("Work");
  for (const change of [() => void engine.renameProfile("Work", "Daily"), () => void engine.deleteProfile("Daily")]) {
    change();
    writeJson(path.join(homes.gemini, "config.json"), { plugins: { "pd-work": { enabled: true } } });
    const before = skillWarnings(panel).get("installed:gemini:helper");
    assert.equal(before?.status, "active-duplicate");
    assert.match(before.detail, /pd-work/);
    assert.equal(before.canDeduplicate, false);
    engine.dedupe({ fix: true });
    assert.deepEqual(skillWarnings(panel).get("installed:gemini:helper"), before);
  }
});

// Antigravity ignores its whole plugin list while any name in config.json repeats, so turning a copy off there changes
// nothing until the person corrects the file.
test("Deduplicate is not offered where Antigravity ignores its plugin list over a repeated name", (t) => {
  const { homes, engine, panel, turnOff, own } = antigravityTwins(t);
  turnOff();
  own();
  const config = path.join(homes.gemini, "config.json");
  const entry = (id: string) => `${JSON.stringify(id)}: { "enabled": true }`;
  for (const [repeated, offered] of [["pd-other", true], ["github", false]] as const) {
    fs.writeFileSync(config, `{ "plugins": { ${["pd-work", "github", repeated].map(entry).join(", ")} } }\n`);
    const before = skillWarnings(panel).get("installed:gemini:helper");
    assert.equal(before?.status, "active-duplicate", repeated);
    assert.equal(before?.canDeduplicate, offered, repeated);
  }
  engine.dedupe({ fix: true });
  assert.equal(skillWarnings(panel).get("installed:gemini:helper")?.status, "active-duplicate");
});

// README Skills rule and snapshot resilience: any apply() refusal (a lost pack on an active profile,
// an unconfirmed running command record, or malformed Claude installed_plugins.json) withholds Deduplicate
// offers without breaking the Library snapshot.
test("Deduplicate withholds offers without breaking snapshot on lost packs, running command records, and malformed installed_plugins.json", (t) => {
  const root = scratchFolder(t, "packdeck-skill-refusals-");
  const homes = defaultHomes(root);
  for (const folder of [homes.claude, homes.codex, homes.grok]) fs.mkdirSync(folder, { recursive: true });
  const toolsPack = path.join(root, "tools");
  writeJson(path.join(toolsPack, ".claude-plugin/plugin.json"), { name: "tools", version: "1.0.0" });
  writeSkill(path.join(toolsPack, "skills", "helper"), "helper", "Run project checks.");
  const cmdPack = path.join(root, "cmd-pack");
  writeJson(path.join(cmdPack, ".claude-plugin/plugin.json"), { name: "cmd-pack", version: "1.0.0" });
  fs.mkdirSync(path.join(cmdPack, "commands"), { recursive: true });
  fs.writeFileSync(path.join(cmdPack, "commands", "deploy.md"), "---\ndescription: Deploy command.\n---\nDeploy now.\n");

  const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner: agents(homes, {}, []) });
  const engine = open();
  const { id: toolsId } = engine.add(toolsPack);
  const { id: cmdId } = engine.add(cmdPack);
  engine.createProfile("Work");
  engine.addToProfile("Work", toolsId);
  engine.addToProfile("Work", cmdId, undefined, undefined, { kind: "command", memberName: "deploy" });
  engine.on("Work");

  // Create both a removable stale Codex plugin duplicate and a pending Grok disable-compat shadow.
  writeSkill(path.join(homes.codex, "skills", "helper"), "helper", "Run project checks.");
  writeSkill(path.join(homes.claude, "skills", "pair"), "pair", "Claude pair.");
  writeSkill(path.join(homes.grok, "skills", "pair"), "pair", "Grok pair.");
  saveSettings(homes.packdeck, { ...loadSettings(homes.packdeck), grokDedupeMode: "disable-compat" });

  const panel = () => createPanelRequests(open());
  assert.equal(skillWarnings(panel()).get("installed:codex:helper")?.canDeduplicate, true);
  assert.equal(skillWarnings(panel()).get("installed:claude:pair")?.canDeduplicate, true);

  // 1. Active profile whose command pack disappears: snapshot stays intact, warnings remain, offers drop to false.
  const cmdPackDir = packDir(homes.packdeck, cmdId);
  const movedCmdPackDir = path.join(root, "moved-cmd-pack");
  fs.renameSync(cmdPackDir, movedCmdPackDir);
  assert.throws(() => open().dedupe({ fix: true }), /unknown pack/);
  const lostMap = skillWarnings(panel());
  assert.equal(lostMap.get("installed:codex:helper")?.status, "active-duplicate");
  assert.equal(lostMap.get("installed:codex:helper")?.canDeduplicate, false, "lost pack suppresses Codex offer");
  assert.equal(lostMap.get("installed:claude:pair")?.status, "shadowed");
  assert.equal(lostMap.get("installed:claude:pair")?.canDeduplicate, false, "lost pack suppresses pending disable-compat offer");
  // With no shown profile copy, the preview rebuilds no plugin, yet the fix still stops at the lost pack.
  const codexHelper = path.join(homes.codex, "skills", "helper"), aside = path.join(root, "aside");
  fs.renameSync(codexHelper, aside);
  const alone = skillWarnings(panel());
  assert.equal(alone.has("installed:codex:helper"), false);
  assert.equal(alone.get("installed:claude:pair")?.canDeduplicate, false, "lost pack suppresses an offer that reads no plugin");
  fs.renameSync(aside, codexHelper);
  fs.renameSync(movedCmdPackDir, cmdPackDir);
  assert.equal(skillWarnings(panel()).get("installed:codex:helper")?.canDeduplicate, true);

  // 2. Unconfirmed running command record: apply() refuses, so snapshot withholds all offers.
  const cmdRecord = path.join(homes.packdeck, "commands", "command-abc123");
  fs.mkdirSync(cmdRecord, { recursive: true });
  fs.writeFileSync(path.join(cmdRecord, "started"), "1\n");
  assert.throws(() => open().dedupe({ fix: true }));
  const cmdMap = skillWarnings(panel());
  assert.equal(cmdMap.get("installed:codex:helper")?.canDeduplicate, false, "running command record suppresses Codex offer");
  assert.equal(cmdMap.get("installed:claude:pair")?.canDeduplicate, false, "running command record suppresses disable-compat offer");
  fs.rmSync(cmdRecord, { recursive: true, force: true });
  assert.equal(skillWarnings(panel()).get("installed:claude:pair")?.canDeduplicate, true);

  // 3. Malformed Claude installed_plugins.json: Library snapshot stays tolerant, but strict preview withholds offers.
  const installedPlugins = path.join(homes.claude, "plugins", "installed_plugins.json");
  fs.mkdirSync(path.dirname(installedPlugins), { recursive: true });
  fs.writeFileSync(installedPlugins, "{ broken json");
  assert.throws(() => open().dedupe({ fix: true }));
  const badJsonMap = skillWarnings(panel());
  assert.equal(badJsonMap.get("installed:codex:helper")?.status, "active-duplicate");
  assert.equal(badJsonMap.get("installed:codex:helper")?.canDeduplicate, false, "malformed installed_plugins.json suppresses Codex offer");
  assert.equal(badJsonMap.get("installed:claude:pair")?.status, "shadowed");
  assert.equal(badJsonMap.get("installed:claude:pair")?.canDeduplicate, false, "malformed installed_plugins.json suppresses disable-compat offer");
  fs.rmSync(installedPlugins, { force: true });
  assert.equal(skillWarnings(panel()).get("installed:claude:pair")?.canDeduplicate, true);

  // 4. Unreadable settings file during post-state inventory fails the preview boundary atomically
  // instead of swallowing read errors or falling back to stale pre-apply root states.
  const piHome = homes.pi!;
  writeSkill(path.join(piHome, "skills", "pi-check"), "pi-check", "Pi skill.");
  const piSettings = path.join(piHome, "settings.json");
  fs.mkdirSync(piSettings, { recursive: true });
  const boundaryMap = skillWarnings(panel());
  assert.equal(boundaryMap.get("installed:codex:helper")?.status, "active-duplicate");
  assert.equal(boundaryMap.get("installed:codex:helper")?.canDeduplicate, false, "unreadable Pi settings fails preview boundary atomically");
  fs.rmSync(piSettings, { recursive: true, force: true });
  fs.rmSync(path.join(piHome, "skills", "pi-check"), { recursive: true, force: true });
  assert.equal(skillWarnings(panel()).get("installed:codex:helper")?.canDeduplicate, true);
});

// README Skills rule: a library skill whose unapproved front-matter hook is stripped on publish
// emits the same filtered bytes again on regeneration, so Deduplicate stays off until approving the hook
// makes regeneration remove the duplicate load.
test("Deduplicate stays off when regenerating a profile plugin puts back the same filtered skill after stripping an unapproved hook", (t) => {
  const root = scratchFolder(t, "packdeck-skill-filtered-");
  const homes = defaultHomes(root);
  for (const folder of [homes.claude, homes.codex, homes.grok]) fs.mkdirSync(folder, { recursive: true });
  const toolsPack = path.join(root, "tools");
  writeJson(path.join(toolsPack, ".claude-plugin/plugin.json"), { name: "tools", version: "1.0.0" });
  const writeGuarded = (name: string, withHelper = false) => {
    const dir = path.join(toolsPack, "skills", name);
    writeRawSkill(
      dir,
      `---\nname: ${name}\ndescription: ${name} skill.\nhooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks:\n        - type: command\n          command: echo ${name}-hook\n---\nGuarded instructions for ${name}.\n`,
    );
    if (withHelper) {
      fs.mkdirSync(path.join(dir, "references"), { recursive: true });
      fs.writeFileSync(path.join(dir, "references", "guide.md"), "Helper notes.\n");
    }
  };
  writeGuarded("guarded-claude", true);
  writeGuarded("guarded-codex");
  writeGuarded("guarded-grok");
  writeSkill(path.join(toolsPack, "skills", "plain"), "plain", "Plain skill instructions.");

  const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner: agents(homes, {}, []) });
  const engine = open();
  const { id: packId } = engine.add(toolsPack);
  engine.createProfile("Work");
  engine.addToProfile("Work", packId);
  engine.on("Work");

  // Copy each stripped published skill folder (including helper file) into its own installed root so no
  // installed-vs-installed shadow masks or outlives the profile plugin duplicate.
  const publishedRoot = path.join(homes.packdeck, "generated/marketplace/plugins/pd-work/skills");
  for (const [name, agentHome] of [
    ["guarded-claude", homes.claude],
    ["guarded-codex", homes.codex],
    ["guarded-grok", homes.grok],
  ] as const) {
    const src = path.join(publishedRoot, name);
    assert.ok(!fs.readFileSync(path.join(src, "SKILL.md"), "utf8").includes(`echo ${name}-hook`), `${name} hook stripped on publish`);
    fs.cpSync(src, path.join(agentHome, "skills", name), { recursive: true });
  }
  // Also place a removable ordinary duplicate beside them to verify selective offers in the same profile.
  writeSkill(path.join(homes.claude, "skills", "plain"), "plain", "Plain skill instructions.");

  const guardedKeys = [
    "installed:claude:guarded-claude",
    "installed:codex:guarded-codex",
    "installed:grok:guarded-grok",
    `${packId}:skills/guarded-claude`,
    `${packId}:skills/guarded-codex`,
    `${packId}:skills/guarded-grok`,
  ];
  const panel = () => createPanelRequests(open());
  const before = skillWarnings(panel());
  for (const key of guardedKeys) {
    assert.equal(before.get(key)?.status, "active-duplicate", `${key} has active-duplicate warning`);
    assert.equal(before.get(key)?.canDeduplicate, false, `${key} offers no Deduplicate when regeneration re-emits filtered bytes`);
  }
  assert.equal(before.get("installed:claude:plain")?.canDeduplicate, true);
  assert.equal(before.get(`${packId}:skills/plain`)?.canDeduplicate, true);

  // Global dedupe removes plain, while all guarded skills keep the exact same warnings and zero Deduplicate offers.
  open().dedupe({ fix: true });
  const after = skillWarnings(panel());
  assert.equal(after.get("installed:claude:plain"), undefined);
  assert.equal(after.get(`${packId}:skills/plain`), undefined);
  for (const key of guardedKeys) {
    assert.equal(after.get(key)?.status, "active-duplicate", `${key} persists after dedupe --fix`);
    assert.equal(after.get(key)?.detail, before.get(key)?.detail, `${key} detail unchanged after dedupe --fix`);
    assert.equal(after.get(key)?.canDeduplicate, false, `${key} stays without Deduplicate`);
  }

  // Once the hooks are approved (without applying yet), regeneration will write them back, changing the published
  // bytes so they no longer duplicate the stripped installed copies.
  const pendingHooks = open().parts().filter(
    (part): part is Extract<ReturnType<ReturnType<typeof open>["parts"]>[number], { kind: "hook"; hash: string }> =>
      "packId" in part && part.packId === packId && part.kind === "hook" && "hash" in part,
  );
  assert.equal(pendingHooks.length, 3, "all three guarded front-matter hooks appear in parts");
  saveApprovals(
    homes.packdeck,
    pendingHooks.map((hook) => ({
      id: hook.id,
      packId: hook.packId,
      kind: "hook",
      config: hook.config,
      key: hook.label,
      hash: hook.hash,
      command: hook.command ?? "",
      at: new Date().toISOString(),
    })),
  );
  const approvedBefore = skillWarnings(panel());
  for (const key of guardedKeys) {
    assert.equal(approvedBefore.get(key)?.canDeduplicate, true, `${key} offers Deduplicate once approval changes projected bytes`);
  }
  open().dedupe({ fix: true });
  const approvedAfter = skillWarnings(panel());
  for (const key of guardedKeys) {
    assert.equal(approvedAfter.get(key), undefined, `${key} duplicate clears after dedupe --fix with approval`);
  }
});

// README Skills rule and Codex ownership rules: mirror registerCodex's marketplaceAsWritten and
// holdsCodexVersion guards, and project Codex command skills strictly from .codex-plugin/plugin.json roots
// (excluding antigravity-skills/).
test("Deduplicate mirrors registerCodex marketplace guards, in-place cache edits, and Codex command-skill roots", (t) => {
  // 1. Extra key under [marketplaces.packdeck] survives drafting but prevents registerCodex from installing.
  {
    const root = scratchFolder(t, "packdeck-skill-codex-mkt-");
    const homes = defaultHomes(root);
    fs.mkdirSync(homes.codex, { recursive: true });
    const pack = path.join(root, "tools");
    writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name: "tools", version: "1.0.0" });
    writeSkill(path.join(pack, "skills", "helper"), "helper", "Marketplace guard skill.");
    const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner: agents(homes, {}, []) });
    const engine = open();
    const { id } = engine.add(pack);
    engine.createProfile("Work");
    engine.addToProfile("Work", id);
    engine.on("Work");

    writeSkill(path.join(homes.codex, "skills", "helper"), "helper", "Marketplace guard skill.");
    const panel = () => createPanelRequests(open());
    assert.equal(skillWarnings(panel()).get("installed:codex:helper")?.canDeduplicate, true);

    const codexConfig = path.join(homes.codex, "config.toml");
    const priorConfig = fs.readFileSync(codexConfig, "utf8");
    const withExtra = priorConfig.replace("[marketplaces.packdeck]\n", '[marketplaces.packdeck]\nextra = "keep"\n');
    assert.notEqual(withExtra, priorConfig);
    fs.writeFileSync(codexConfig, withExtra);

    assert.equal(skillWarnings(panel()).get("installed:codex:helper")?.canDeduplicate, false, "extra marketplace key blocks registerCodex");
    assert.equal(skillWarnings(panel()).get(`${id}:skills/helper`)?.canDeduplicate, false);
    open().dedupe({ fix: true });
    assert.equal(skillWarnings(panel()).get("installed:codex:helper")?.status, "active-duplicate", "warning stays after dedupe --fix");

    fs.writeFileSync(codexConfig, priorConfig);
    assert.equal(skillWarnings(panel()).get("installed:codex:helper")?.canDeduplicate, true);
  }

  // 2. Recorded current Codex version with an in-place cache edit keeps holdsCodexVersion true, skipping reinstall, also
  // where Packdeck's own folder is a link and the fix writes into the folder it leads to.
  for (const linked of [false, true]) {
    const root = scratchFolder(t, "packdeck-skill-codex-inplace-");
    const homes = defaultHomes(root);
    fs.mkdirSync(homes.codex, { recursive: true });
    if (linked) {
      fs.mkdirSync(path.join(root, "library"));
      fs.symlinkSync(path.join(root, "library"), homes.packdeck, "junction");
    }
    const pack = path.join(root, "tools");
    writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name: "tools", version: "1.0.0" });
    writeSkill(path.join(pack, "skills", "helper"), "helper", "Library body v1.");
    const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner: agents(homes, {}, []) });
    const engine = open();
    const { id } = engine.add(pack);
    engine.createProfile("Work");
    engine.addToProfile("Work", id);
    engine.on("Work");

    const cache = path.join(homes.codex, "plugins/cache/packdeck/pd-work");
    const cachedSkill = path.join(cache, fs.readdirSync(cache)[0], "skills/helper/SKILL.md");
    const edited = "---\nname: helper\ndescription: helper skill.\n---\nIn-place edited body.\n";
    fs.writeFileSync(cachedSkill, edited);
    writeRawSkill(path.join(homes.codex, "skills", "helper"), edited);

    const panel = () => createPanelRequests(open());
    assert.equal(skillWarnings(panel()).get("installed:codex:helper")?.status, "active-duplicate");
    assert.equal(skillWarnings(panel()).get("installed:codex:helper")?.canDeduplicate, false, "recorded version skips reinstall on in-place cache edit");
    open().dedupe({ fix: true });
    assert.equal(fs.readFileSync(cachedSkill, "utf8"), edited, "in-place edited cache file stays untouched");
    assert.equal(skillWarnings(panel()).get("installed:codex:helper")?.status, "active-duplicate");

    // A permission-only change on a generated file makes writeProfilePlugin forget the install (sameModes),
    // restoring the Codex cache retry even though version and file hashes match.
    if (process.platform !== "win32") {
      const generatedSkill = path.join(homes.packdeck, "generated/marketplace/plugins/pd-work/skills/helper/SKILL.md");
      fs.chmodSync(generatedSkill, 0o755);
      assert.equal(skillWarnings(panel()).get("installed:codex:helper")?.canDeduplicate, true, "permission-only generated change restores Codex retry");
      open().dedupe({ fix: true });
      assert.equal(skillWarnings(panel()).get("installed:codex:helper"), undefined, "Codex reinstall clears in-place edited cache duplicate");
    }
  }

  // 3. Codex command-skill scope: retained when in command-skills/, removable when displaced to antigravity-skills/.
  {
    const root = scratchFolder(t, "packdeck-skill-codex-cmd-");
    const homes = defaultHomes(root);
    for (const folder of [homes.codex, homes.gemini]) fs.mkdirSync(folder, { recursive: true });
    const cmdPack = path.join(root, "cmd-tools");
    writeJson(path.join(cmdPack, ".claude-plugin/plugin.json"), { name: "cmd-tools", version: "1.0.0" });
    fs.mkdirSync(path.join(cmdPack, "commands"), { recursive: true });
    fs.writeFileSync(path.join(cmdPack, "commands", "deploy.md"), "---\ndescription: Deploy command.\n---\nRun deploy steps.\n");
    const refused: { agent?: string } = {};
    const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner: agents(homes, refused, []) });

    const engine = open();
    const { id: cmdId } = engine.add(cmdPack);
    engine.createProfile("Work");
    engine.addToProfile("Work", cmdId);
    engine.on("Work");

    const cache = path.join(homes.codex, "plugins/cache/packdeck/pd-work");
    const cachedCmdSkill = path.join(cache, fs.readdirSync(cache)[0], "command-skills/deploy/SKILL.md");
    assert.ok(fs.existsSync(cachedCmdSkill), "Codex cache holds command-skills/deploy/SKILL.md");
    writeRawSkill(path.join(homes.codex, "skills", "deploy"), fs.readFileSync(cachedCmdSkill, "utf8"));

    // Clear agent-installs.json so registerCodex would reinstall if invoked; Deduplicate still stays off because
    // the regenerated Codex manifest still loads command-skills/deploy/SKILL.md.
    fs.rmSync(path.join(homes.packdeck, "agent-installs.json"), { force: true });
    const panel = () => createPanelRequests(open());
    assert.equal(skillWarnings(panel()).get("installed:codex:deploy")?.status, "active-duplicate");
    assert.equal(skillWarnings(panel()).get("installed:codex:deploy")?.canDeduplicate, false, "command-skill still in Codex roots stays off");
    open().dedupe({ fix: true });
    assert.equal(skillWarnings(panel()).get("installed:codex:deploy")?.status, "active-duplicate");

    // Add a same-named skill deploy switched off for Antigravity while codex CLI is offline: the generated plugin
    // moves the command to antigravity-skills/deploy/SKILL.md (out of Codex's manifest roots) while Codex's cache
    // still holds the stale command-skills/deploy/SKILL.md.
    const skillPack = path.join(root, "skill-tools");
    writeJson(path.join(skillPack, ".claude-plugin/plugin.json"), { name: "skill-tools", version: "1.0.0" });
    writeSkill(path.join(skillPack, "skills", "deploy"), "deploy", "Codex-only deploy skill body.");
    const { id: skillId } = open().add(skillPack);
    refused.agent = "codex";
    open().addToProfile("Work", skillId);
    open().skillSwitch("deploy", false, skillId, { harness: "antigravity" });
    delete refused.agent;

    assert.ok(
      fs.existsSync(path.join(homes.packdeck, "generated/marketplace/plugins/pd-work/antigravity-skills/deploy/SKILL.md")),
      "command skill survives only under antigravity-skills/",
    );
    assert.equal(skillWarnings(panel()).get("installed:codex:deploy")?.status, "active-duplicate");
    assert.equal(skillWarnings(panel()).get("installed:codex:deploy")?.canDeduplicate, true, "displaced Codex command-skill offers Deduplicate");
    open().dedupe({ fix: true });
    assert.equal(skillWarnings(panel()).get("installed:codex:deploy"), undefined, "Codex cache update clears displaced command-skill duplicate");
  }
});

// Without a readable plugin.json the check counts the plugin's usual folders. With agent commands off the fix leaves
// Codex's copy alone, so the preview has to count them too.
test("Deduplicate stays off over a Codex copy with an unreadable plugin.json that the fix leaves alone", (t) => {
  const root = scratchFolder(t, "packdeck-skill-unread-manifest-");
  const homes = defaultHomes(root);
  for (const folder of [homes.claude, homes.codex]) fs.mkdirSync(folder, { recursive: true });
  const pack = path.join(root, "tools");
  writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name: "tools", version: "1.0.0" });
  writeSkill(path.join(pack, "skills", "helper"), "helper", "Helper checks.");
  // Claude Code has its own copy, so the plugin keeps this skill in a folder for Codex alone.
  writeSkill(path.join(homes.claude, "skills", "helper"), "helper", "Helper checks.");
  const open = (registerWithCli: boolean) => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli, runner: agents(homes, {}, []) });
  const engine = open(true);
  const { id } = engine.add(pack);
  engine.createProfile("Work");
  engine.addToProfile("Work", id);
  engine.on("Work");
  const cache = path.join(homes.codex, "plugins/cache/packdeck/pd-work");
  const copy = path.join(cache, fs.readdirSync(cache)[0]);
  assert.ok(fs.existsSync(path.join(copy, "codex-skills/helper/SKILL.md")));
  assert.ok(!fs.existsSync(path.join(copy, "skills/helper")));
  const manifest = path.join(copy, ".codex-plugin/plugin.json");
  fs.writeFileSync(manifest, "{");
  writeSkill(path.join(homes.codex, "skills", "helper"), "helper", "Helper checks.");

  const warning = () => skillWarnings(createPanelRequests(open(false))).get("installed:codex:helper");
  const before = warning();
  assert.equal(before?.status, "active-duplicate");
  assert.equal(before?.canDeduplicate, false);
  open(false).dedupe({ fix: true });
  assert.equal(fs.readFileSync(manifest, "utf8"), "{");
  assert.deepEqual(warning(), before);
});

// README Skills rule: an unscoped command-only Grok plugin keeps command-skills in plugin.json,
// a Grok source over SOURCE_LIMITS.bytes cannot replace the Grok plugin, and an installed symlink into
// a rewritten plugin folder still aliases that rewritten skill after regeneration.
test("Deduplicate withholds offers for unscoped Grok command plugins, over-budget Grok sources, and links to rewritten plugin skills", (t) => {
  // 1. Command-only profile keeps unscoped plugin.json naming ./command-skills/ in Grok Build terminal.
  {
    const root = scratchFolder(t, "packdeck-skill-grok-cmd-");
    const homes = defaultHomes(root);
    fs.mkdirSync(homes.grok, { recursive: true });
    const cmdPack = path.join(root, "cmd-only");
    writeJson(path.join(cmdPack, ".claude-plugin/plugin.json"), { name: "cmd-only", version: "1.0.0" });
    fs.mkdirSync(path.join(cmdPack, "commands"), { recursive: true });
    fs.writeFileSync(path.join(cmdPack, "commands", "deploy.md"), "---\ndescription: Deploy command.\n---\nRun deploy.\n");
    const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const engine = open();
    const { id } = engine.add(cmdPack);
    engine.createProfile("Work");
    engine.addToProfile("Work", id);
    engine.on("Work");

    const grokCmdSkill = path.join(homes.grok, "plugins/pd-work/command-skills/deploy/SKILL.md");
    assert.ok(fs.existsSync(grokCmdSkill), "Grok published plugin carries command-skills/deploy/SKILL.md");
    writeRawSkill(path.join(homes.grok, "skills", "deploy"), fs.readFileSync(grokCmdSkill, "utf8"));

    const panel = () => createPanelRequests(open());
    const before = skillWarnings(panel()).get("installed:grok:deploy");
    assert.equal(before?.status, "active-duplicate");
    assert.equal(before?.canDeduplicate, false, "unscoped Grok command-only plugin keeps command-skills after regeneration");
    open().dedupe({ fix: true });
    const after = skillWarnings(panel()).get("installed:grok:deploy");
    assert.equal(after?.status, "active-duplicate");
    assert.equal(after?.detail, before?.detail);
    assert.equal(after?.canDeduplicate, false);
  }

  // 2. Three 26 MiB skills fit under 100 MiB initially (78 MiB), but omitting one for Grok alone writes three
  // scoped copies and pushes the generated source to 130 MiB (> SOURCE_LIMITS.bytes), leaving Grok's copy untouched.
  {
    const root = scratchFolder(t, "packdeck-skill-grok-budget-");
    const homes = defaultHomes(root);
    for (const folder of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(folder, { recursive: true });
    const bigPack = path.join(root, "big-pack");
    writeJson(path.join(bigPack, ".claude-plugin/plugin.json"), { name: "big-pack", version: "1.0.0" });
    const blobSize = 26 * 1024 * 1024;
    for (const name of ["big-one", "big-two", "big-three"]) {
      const dir = path.join(bigPack, "skills", name);
      writeSkill(dir, name, `Instructions for ${name}.`);
      const blob = path.join(dir, "payload.bin");
      fs.writeFileSync(blob, "");
      fs.truncateSync(blob, blobSize);
    }
    const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const engine = open();
    const { id } = engine.add(bigPack);
    engine.createProfile("Work");
    engine.addToProfile("Work", id);
    engine.on("Work");

    const grokBigOne = path.join(homes.grok, "plugins/pd-work/skills/big-one");
    assert.ok(fs.existsSync(path.join(grokBigOne, "SKILL.md")), "initial 78 MiB plugin published to Grok");
    const installedDir = path.join(homes.grok, "skills", "big-one");
    writeSkill(installedDir, "big-one", "Instructions for big-one.");
    const installedBlob = path.join(installedDir, "payload.bin");
    fs.writeFileSync(installedBlob, "");
    fs.truncateSync(installedBlob, blobSize);

    const panel = () => createPanelRequests(open());
    const before = skillWarnings(panel()).get("installed:grok:big-one");
    assert.equal(before?.status, "active-duplicate");
    assert.equal(before?.canDeduplicate, false, "over-100 MiB generated source blocks publishGrokPlugin");
    open().dedupe({ fix: true });
    const after = skillWarnings(panel()).get("installed:grok:big-one");
    assert.equal(after?.status, "active-duplicate");
    assert.equal(after?.detail, before?.detail);
    assert.equal(after?.canDeduplicate, false);
  }

  // Age disk signatures past the reuse threshold. A link into the plan must still see the new bytes.
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 10_000);
  for (const replaceLink of [false, true]) {
    const root = scratchFolder(t, "packdeck-skill-pub-link-");
    const homes = defaultHomes(root);
    for (const folder of [homes.claude, homes.codex, homes.grok]) fs.mkdirSync(folder, { recursive: true });
    const pack = path.join(root, "tools");
    writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name: "tools", version: "1.0.0" });
    const assets = path.join(pack, "skills", "with-assets");
    writeSkill(assets, "with-assets", "Check the release notes.");
    fs.mkdirSync(path.join(assets, "notes"));
    fs.writeFileSync(path.join(assets, "notes", "release.md"), "Release notes.\n");
    for (const name of ["linked-claude", "linked-grok", "linked-codex", "independent", "configured"]) {
      writeRawSkill(
        path.join(pack, "skills", name),
        `---\nname: ${name}\ndescription: ${name} skill.\nhooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks:\n        - type: command\n          command: echo ${name}-hook\n---\nInstructions for ${name}.\n`,
      );
    }
    const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const engine = open();
    const { id: packId } = engine.add(pack);
    engine.createProfile("Work");
    engine.addToProfile("Work", packId);
    engine.on("Work");
    engine.createProfile("Home");
    engine.addToProfile("Home", packId, "with-assets");
    engine.on("Home");

    const generatedSkills = path.join(homes.packdeck, "generated/marketplace/plugins/pd-work/skills");
    const grokPluginSkills = path.join(homes.grok, "plugins/pd-work/skills");
    fs.mkdirSync(path.join(homes.claude, "skills"), { recursive: true });
    fs.mkdirSync(path.join(homes.grok, "skills"), { recursive: true });
    fs.mkdirSync(path.join(homes.codex, "skills"), { recursive: true });
    fs.symlinkSync(path.join(generatedSkills, "linked-claude"), path.join(homes.claude, "skills", "alias-claude"), "junction");
    fs.symlinkSync(path.join(grokPluginSkills, "linked-grok"), path.join(homes.grok, "skills", "alias-grok"), "junction");
    fs.symlinkSync(path.join(generatedSkills, "linked-codex"), path.join(homes.codex, "skills", "alias-codex"), "junction");

    const plugin = path.dirname(generatedSkills);
    const published = path.join(generatedSkills, "with-assets");
    const personal = path.join(homes.codex, "skills", "with-assets");
    const copies = [published, path.join(path.dirname(plugin), "pd-home/skills/with-assets")];
    for (const dir of copies) fs.writeFileSync(path.join(dir, "notes", "release.md"), "Old notes.\n");
    fs.mkdirSync(personal);
    fs.copyFileSync(path.join(published, "SKILL.md"), path.join(personal, "SKILL.md"));
    fs.symlinkSync(path.join(published, "notes"), path.join(personal, "notes"), "junction");
    const saved = path.join(root, "saved");
    if (replaceLink) {
      fs.mkdirSync(saved);
      fs.renameSync(generatedSkills, path.join(saved, "skills"));
      fs.symlinkSync(path.join(saved, "skills"), generatedSkills, "junction");
      // Only the replacement puts this alias at the path Codex has disabled.
      const configured = path.join(generatedSkills, "configured");
      fs.symlinkSync(configured, path.join(homes.codex, "skills", "configured"), "junction");
      const disabled = path.join(fs.realpathSync(path.dirname(plugin)), "pd-work", "skills", "configured", "SKILL.md");
      fs.appendFileSync(path.join(homes.codex, "config.toml"), `\n[[skills.config]]\npath = ${JSON.stringify(disabled)}\nenabled = false\n`);
    } else {
      fs.cpSync(plugin, saved, { recursive: true });
    }
    // Use the volume's own answer. On a case-sensitive volume the other spelling is a separate entry.
    const other = path.join(path.dirname(plugin), "PD-WORK");
    const folded = fs.existsSync(other);
    if (replaceLink) {
      if (!folded) fs.symlinkSync(saved, other, "junction");
      const target = path.join(other, folded ? "SKILLS" : "skills", folded ? "INDEPENDENT" : "independent");
      fs.symlinkSync(target, path.join(homes.codex, "skills", "case-link"), "junction");
    }
    const old = path.join(saved, "skills", "independent");
    const previous = fs.readFileSync(path.join(old, "SKILL.md"));
    fs.symlinkSync(old, path.join(homes.claude, "skills", "independent"), "junction");
    const pendingHooks = open().parts().filter(
      (part): part is Extract<ReturnType<ReturnType<typeof open>["parts"]>[number], { kind: "hook"; hash: string }> =>
        "packId" in part && part.packId === packId && part.kind === "hook" && "hash" in part,
    );
    assert.equal(pendingHooks.length, 5);
    saveApprovals(
      homes.packdeck,
      pendingHooks.map((hook) => ({
        id: hook.id,
        packId: hook.packId,
        kind: "hook",
        config: hook.config,
        key: hook.label,
        hash: hook.hash,
        command: hook.command ?? "",
        at: new Date().toISOString(),
      })),
    );

    const panel = () => createPanelRequests(open());
    const keys = ["installed:claude:alias-claude", "installed:grok:alias-grok", "installed:codex:alias-codex"];
    const before = skillWarnings(panel());
    const codexCopies = (report: DedupeReport) => report.harnesses.find((h) => h.harness === "codex")!.publishedSkills!
      .filter((name) => name === "with-assets").length;
    assert.equal(codexCopies(open().dedupe({ fix: true })), 2);
    for (const dir of copies) {
      assert.deepEqual(fs.readFileSync(path.join(dir, "SKILL.md")), fs.readFileSync(path.join(personal, "SKILL.md")));
      assert.equal(fs.readFileSync(path.join(dir, "notes/release.md"), "utf8"), "Release notes.\n");
    }
    const after = skillWarnings(panel());
    assert.ok(fs.lstatSync(generatedSkills).isDirectory());
    assert.deepEqual(fs.readFileSync(path.join(old, "SKILL.md")), previous);
    assert.equal(before.get("installed:claude:independent")?.canDeduplicate, true, "direct link to the old file");
    assert.equal(after.get("installed:claude:independent"), undefined);
    assert.equal(fs.readFileSync(path.join(personal, "notes", "release.md"), "utf8"), "Release notes.\n");
    if (replaceLink) {
      const key = "installed:codex:case-link";
      assert.equal(before.get(key)?.status, "active-duplicate");
      assert.equal(after.has(key), folded, "only an equivalent spelling follows the replacement");
      assert.equal(before.get(key)?.canDeduplicate, !folded, "honor the volume's case rules");
      assert.equal(before.get("installed:codex:configured")?.status, "active-duplicate");
      assert.equal(after.get("installed:codex:configured"), undefined);
      assert.equal(before.get("installed:codex:configured")?.canDeduplicate, true, "Codex sees the new real path");
    }
    for (const key of keys) {
      assert.equal(before.get(key)?.status, "active-duplicate", `${key} marked active-duplicate`);
      assert.equal(before.get(key)?.canDeduplicate, false, `${key} follows the ${replaceLink ? "replaced link" : "plugin folder"}`);
      assert.equal(after.get(key)?.status, "active-duplicate", `${key} stays active-duplicate after dedupe --fix`);
      assert.equal(withoutAdvice(after.get(key)?.detail), withoutAdvice(before.get(key)?.detail), key);
      assert.equal(after.get(key)?.canDeduplicate, false, key);
    }
    // Both profiles plan their omissions before either rewrites the linked notes. Only the second click can omit them.
    const linkedNotes = "installed:codex:with-assets";
    assert.equal(after.get(linkedNotes)?.detail, before.get(linkedNotes)?.detail);
    assert.equal(codexCopies(open().dedupe({ fix: true })), 0);
    for (const dir of copies) assert.equal(fs.existsSync(path.join(dir, "SKILL.md")), false);
    assert.equal(skillWarnings(panel()).get(linkedNotes), undefined);
    assert.ok(fs.lstatSync(path.join(personal, "notes")).isSymbolicLink());
    for (const key of [linkedNotes, `${packId}:skills/with-assets`]) {
      assert.equal(before.get(key)?.status, "active-duplicate", key);
      assert.equal(before.get(key)?.canDeduplicate, false, `${key}: the first write updates all three loads`);
      assert.equal(after.get(key)?.canDeduplicate, true, `${key}: the second write removes both Codex copies`);
    }
  }
});

// README Skills rule: nested file-backed skills copied with a parent stay published, physical plugin output
// outside an agent's manifest still keeps linked installed skills alive, plain dirs whose SKILL.md links into
// generated files (and linked skill roots) follow rewritten bytes, including inside plugins left in place.
test("Deduplicate handles nested published skills, physical link destinations, file/root links, and retained copies", (t) => {
  // 1a. Parent-only profile copies nested child/SKILL.md as a helper on every regeneration.
  {
    const root = scratchFolder(t, "packdeck-skill-nested-parent-");
    const homes = defaultHomes(root);
    fs.mkdirSync(homes.claude, { recursive: true });
    const pack = path.join(root, "nested-pack");
    writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name: "nested-pack", version: "1.0.0" });
    writeSkill(path.join(pack, "skills", "parent"), "parent", "Parent instructions.");
    writeRawSkill(path.join(pack, "skills", "parent", "child"), "Child instructions.\n");
    fs.writeFileSync(path.join(pack, "skills", "parent", "child", "note.txt"), "nested helper\n");
    // Publishing strips this one's unapproved hook, so its published text is not the pack's.
    writeRawSkill(path.join(pack, "skills", "parent", "gated"),
      "---\nname: gated\ndescription: gated skill.\nhooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks:\n        - type: command\n          command: echo gated-hook\n---\nGated instructions.\n");

    const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const engine = open();
    const { id } = engine.add(pack);
    engine.createProfile("Work");
    engine.addToProfile("Work", id, "parent");
    engine.on("Work");

    const nestedPublished = path.join(homes.packdeck, "generated/marketplace/plugins/pd-work/skills/parent/child");
    assert.ok(fs.existsSync(path.join(nestedPublished, "SKILL.md")), "parent-only profile copies nested child/SKILL.md");
    const gated = path.join(nestedPublished, "../gated");
    assert.doesNotMatch(fs.readFileSync(path.join(gated, "SKILL.md"), "utf8"), /gated-hook/);
    fs.cpSync(nestedPublished, path.join(homes.claude, "skills", "child"), { recursive: true });
    fs.cpSync(gated, path.join(homes.claude, "skills", "gated"), { recursive: true });

    const panel = () => createPanelRequests(open());
    const before = skillWarnings(panel());
    open().dedupe({ fix: true });
    const after = skillWarnings(panel());
    for (const key of ["installed:claude:child", "installed:claude:gated"]) {
      assert.equal(before.get(key)?.status, "active-duplicate", key);
      assert.equal(before.get(key)?.canDeduplicate, false, `${key}: a nested skill stays on regeneration`);
      assert.deepEqual(after.get(key), before.get(key), key);
    }

    // A stale copy sorting before child must not borrow the surviving nested copy, even with identical bytes.
    const archived = path.join(nestedPublished, "../../archived");
    fs.cpSync(nestedPublished, archived, { recursive: true });
    const twins = open().dedupe({ forecastFix: true }).activeDuplicates.filter((o) => o.kind === "skill" && o.harness === "claude");
    assert.deepEqual(twins.map(({ name, removable }) => [name, Boolean(removable)]), [["archived", true], ["child", false], ["gated", false]]);
    open().dedupe({ fix: true });
    assert.equal(fs.existsSync(archived), false);
    assert.ok(fs.existsSync(path.join(nestedPublished, "SKILL.md")));
  }

  // 1b. Whole-pack profile emits both skills/parent/child (helper) and skills/child (separate):
  // surviving skills/parent/child must not mask removal of separately emitted skills/child.
  {
    const root = scratchFolder(t, "packdeck-skill-nested-both-");
    const homes = defaultHomes(root);
    fs.mkdirSync(homes.claude, { recursive: true });
    const pack = path.join(root, "nested-both");
    writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name: "nested-both", version: "1.0.0" });
    writeSkill(path.join(pack, "skills", "parent"), "parent", "Parent instructions.");
    writeSkill(path.join(pack, "skills", "parent", "child"), "child", "Child instructions.");
    fs.writeFileSync(path.join(pack, "skills", "parent", "child", "note.txt"), "nested helper\n");

    const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const engine = open();
    const { id } = engine.add(pack);
    engine.createProfile("Work");
    engine.addToProfile("Work", id);
    engine.on("Work");

    const pluginSkillsDir = path.join(homes.packdeck, "generated/marketplace/plugins/pd-work/skills");
    assert.ok(fs.existsSync(path.join(pluginSkillsDir, "parent", "child", "SKILL.md")));
    assert.ok(fs.existsSync(path.join(pluginSkillsDir, "child", "SKILL.md")));
    fs.cpSync(path.join(pluginSkillsDir, "child"), path.join(homes.claude, "skills", "child"), { recursive: true });

    const panel = () => createPanelRequests(open());
    const before = skillWarnings(panel()).get("installed:claude:child");
    assert.equal(before?.status, "active-duplicate");
    assert.equal(before?.canDeduplicate, true, "surviving nested child must not mask removal of separately emitted skills/child");

    open().dedupe({ fix: true });
    assert.equal(fs.existsSync(path.join(pluginSkillsDir, "child", "SKILL.md")), false, "separately emitted skills/child removed");
    assert.equal(fs.existsSync(path.join(pluginSkillsDir, "parent", "child", "SKILL.md")), true, "nested parent/child helper survives");
    const after = skillWarnings(panel()).get("installed:claude:child");
    assert.equal(after?.status, "active-duplicate");
    assert.equal(after?.canDeduplicate, false, "only surviving nested parent/child remains after dedupe --fix");

    open().dedupe({ fix: true });
    const afterSecond = skillWarnings(panel()).get("installed:claude:child");
    assert.equal(afterSecond?.status, "active-duplicate");
    assert.equal(afterSecond?.detail, after?.detail);
    assert.equal(afterSecond?.canDeduplicate, false);
  }

  // 2. With only Claude active, a generated command-skills/deploy folder is physically written even though
  // .claude-plugin/plugin.json excludes ./command-skills/, so an installed link to it keeps its shadow alive.
  {
    const root = scratchFolder(t, "packdeck-skill-phys-dest-");
    const homes = defaultHomes(root);
    fs.mkdirSync(homes.claude, { recursive: true });
    const cmdPack = path.join(root, "cmd-pack");
    writeJson(path.join(cmdPack, ".claude-plugin/plugin.json"), { name: "cmd-pack", version: "1.0.0" });
    fs.mkdirSync(path.join(cmdPack, "commands"), { recursive: true });
    fs.writeFileSync(path.join(cmdPack, "commands", "deploy.md"), "---\ndescription: Deploy command.\n---\nRun deploy.\n");

    const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const engine = open();
    const { id } = engine.add(cmdPack);
    engine.createProfile("Work");
    engine.addToProfile("Work", id);
    engine.on("Work");

    const generatedCmdSkill = path.join(homes.packdeck, "generated/marketplace/plugins/pd-work/command-skills/deploy");
    assert.ok(fs.existsSync(path.join(generatedCmdSkill, "SKILL.md")), "generated plugin physically writes command-skills/deploy");
    writeSkill(path.join(homes.claude, "skills", "deploy-local"), "deploy", "Personal deploy instructions.");
    fs.symlinkSync(generatedCmdSkill, path.join(homes.claude, "skills", "deploy-link"), "junction");

    const panel = () => createPanelRequests(open());
    const before = skillWarnings(panel());
    assert.equal(before.get("installed:claude:deploy-local")?.status, "shadowed");
    assert.equal(before.get("installed:claude:deploy-link")?.status, "shadowed");
    assert.equal(before.get("installed:claude:deploy-local")?.canDeduplicate, false, "physical command-skills/deploy keeps shadow alive");
    assert.equal(before.get("installed:claude:deploy-link")?.canDeduplicate, false, "link to physical command-skills/deploy keeps shadow alive");

    open().dedupe({ fix: true });
    assert.ok(fs.existsSync(path.join(generatedCmdSkill, "SKILL.md")), "command-skills/deploy still physically written after fix");
    const after = skillWarnings(panel());
    assert.equal(after.get("installed:claude:deploy-local")?.status, "shadowed");
    assert.equal(after.get("installed:claude:deploy-link")?.status, "shadowed");
    assert.equal(after.get("installed:claude:deploy-local")?.detail, before.get("installed:claude:deploy-local")?.detail);
    assert.equal(after.get("installed:claude:deploy-link")?.detail, before.get("installed:claude:deploy-link")?.detail);
    assert.equal(after.get("installed:claude:deploy-local")?.canDeduplicate, false);
    assert.equal(after.get("installed:claude:deploy-link")?.canDeduplicate, false);
  }

  // Both a personal file and a retained plugin file can follow a changing generated file.
  const linkRoot = scratchFolder(t, "packdeck-skill-file-link-");
  const agentsWithLinks = canLinkFiles(t, linkRoot) ? ["claude", "gemini", "grok", "codex"] as const : [];
  for (const agent of agentsWithLinks) for (const route of ["plain", "through", "bypass"]) {
    const root = path.join(linkRoot, agent, route);
    const homes = defaultHomes(root);
    fs.mkdirSync(homes[agent], { recursive: true });
    const pack = path.join(root, "guarded-file-pack");
    writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name: "guarded-file-pack", version: "1.0.0" });
    writeRawSkill(
      path.join(pack, "skills", "guarded-file"),
      "---\nname: guarded-file\ndescription: Guarded file link skill.\nhooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks:\n        - type: command\n          command: echo guarded-file-hook\n---\nGuarded file instructions.\n",
    );
    fs.writeFileSync(path.join(pack, "skills", "guarded-file", "helper.txt"), "shared helper\n");

    const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const engine = open();
    const { id: packId } = engine.add(pack);
    engine.createProfile("Work");
    engine.addToProfile("Work", packId);
    engine.on("Work");

    const generatedSkill = path.join(homes.packdeck, "generated/marketplace/plugins/pd-work/skills/guarded-file");
    const saved = path.join(root, "original");
    if (route !== "plain") {
      const generated = path.dirname(generatedSkill);
      fs.renameSync(generated, saved);
      fs.symlinkSync(saved, generated, "junction");
    }
    const linkSkill = (dir: string, target = generatedSkill) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.rmSync(path.join(dir, "SKILL.md"), { force: true });
      fs.symlinkSync(path.join(target, "SKILL.md"), path.join(dir, "SKILL.md"), "file");
      fs.copyFileSync(path.join(generatedSkill, "helper.txt"), path.join(dir, "helper.txt"));
    };
    linkSkill(path.join(homes[agent], "skills", "plain-file-link"), route === "bypass" ? path.join(saved, "guarded-file") : generatedSkill);
    if (agent !== "claude") {
      const plugin = path.join(homes[agent], "plugins", agent === "codex" ? "cache/packdeck/pd-work/local" : "pd-work");
      if (agent !== "grok") writeJson(path.join(plugin, agent === "codex" ? ".codex-plugin/plugin.json" : "plugin.json"), { name: "pd-work", skills: "./skills/" });
      linkSkill(path.join(plugin, "skills", "guarded-file"));
    }

    const pendingHooks = open().parts().filter(
      (part): part is Extract<ReturnType<ReturnType<typeof open>["parts"]>[number], { kind: "hook"; hash: string }> =>
        "packId" in part && part.packId === packId && part.kind === "hook" && "hash" in part,
    );
    assert.equal(pendingHooks.length, 1);
    saveApprovals(homes.packdeck, [{
      id: pendingHooks[0].id,
      packId,
      kind: "hook",
      config: pendingHooks[0].config,
      key: pendingHooks[0].label,
      hash: pendingHooks[0].hash,
      command: pendingHooks[0].command ?? "",
      at: new Date().toISOString(),
    }]);

    const panel = () => createPanelRequests(open());
    const key = `installed:${agent}:plain-file-link`;
    const before = skillWarnings(panel()).get(key);
    const file = path.join(generatedSkill, "SKILL.md");
    const stripped = fs.readFileSync(file, "utf8");
    const report = open().dedupe({ fix: true });
    assert.notEqual(fs.readFileSync(file, "utf8"), stripped, key);
    const after = skillWarnings(panel()).get(key);
    if (agent === "gemini") {
      // Packdeck follows no skill link out of an Antigravity copy, so it names the link and counts no load from it.
      const link = path.join(homes.gemini, "plugins/pd-work/skills/guarded-file/SKILL.md");
      assert.ok(report.warnings.some(({ path: place, message }) => place === link && /links outside/.test(message)), `${key} via ${route}`);
      assert.deepEqual([before, after], [undefined, undefined], `${key} via ${route}`);
      continue;
    }
    assert.equal(before?.status, "active-duplicate", key);
    if (route === "bypass") assert.equal(after, undefined, `${key} stays on old bytes`);
    else {
      assert.equal(after?.status, "active-duplicate", key);
      assert.equal(withoutAdvice(after.detail), withoutAdvice(before.detail), key);
      assert.equal(after.canDeduplicate, false, key);
    }
    assert.equal(before.canDeduplicate, !after, `${key} via ${route}`);
  }

  // 3b. Linked skill root (~/.grok/skills -> generated/marketplace/plugins/pd-work/skills) has isSymlink === false
  // and a distinct realPath from ~/.grok/plugins/pd-work, yet still follows the rewritten generated bytes.
  {
    const root = scratchFolder(t, "packdeck-skill-root-link-");
    const homes = defaultHomes(root);
    fs.mkdirSync(homes.grok, { recursive: true });
    const pack = path.join(root, "guarded-root-pack");
    writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name: "guarded-root-pack", version: "1.0.0" });
    writeRawSkill(
      path.join(pack, "skills", "guarded-root"),
      "---\nname: guarded-root\ndescription: Guarded root link skill.\nhooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks:\n        - type: command\n          command: echo guarded-root-hook\n---\nGuarded root instructions.\n",
    );

    const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const engine = open();
    const { id: packId } = engine.add(pack);
    engine.createProfile("Work");
    engine.addToProfile("Work", packId);
    engine.on("Work");

    fs.symlinkSync(
      path.join(homes.packdeck, "generated/marketplace/plugins/pd-work/skills"),
      path.join(homes.grok, "skills"),
      "junction",
    );

    const pendingHooks = open().parts().filter(
      (part): part is Extract<ReturnType<ReturnType<typeof open>["parts"]>[number], { kind: "hook"; hash: string }> =>
        "packId" in part && part.packId === packId && part.kind === "hook" && "hash" in part,
    );
    assert.equal(pendingHooks.length, 1);
    saveApprovals(homes.packdeck, [{
      id: pendingHooks[0].id,
      packId,
      kind: "hook",
      config: pendingHooks[0].config,
      key: pendingHooks[0].label,
      hash: pendingHooks[0].hash,
      command: pendingHooks[0].command ?? "",
      at: new Date().toISOString(),
    }]);

    const panel = () => createPanelRequests(open());
    const before = skillWarnings(panel()).get("installed:grok:guarded-root");
    assert.equal(before?.status, "active-duplicate");
    assert.equal(before?.canDeduplicate, false, "linked skill root follows rewritten generated plugin folder");
    open().dedupe({ fix: true });
    const after = skillWarnings(panel()).get("installed:grok:guarded-root");
    assert.equal(after?.status, "active-duplicate");
    assert.equal(withoutAdvice(after?.detail), withoutAdvice(before?.detail));
    assert.equal(after?.canDeduplicate, false);
  }
});

function deployCommand(root: string, agent: "pi" | "cursor" | "grok") {
  const homes = defaultHomes(root);
  const pack = path.join(root, "tools");
  writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name: "tools", version: "1.0.0" });
  fs.mkdirSync(path.join(pack, "commands"), { recursive: true });
  fs.writeFileSync(path.join(pack, "commands/deploy.md"), "---\ndescription: Deploy.\n---\nDeploy the release.\n");
  fs.mkdirSync(path.join(homes[agent]!, "skills"), { recursive: true });
  fs.mkdirSync(path.join(homes.agents!, "skills"), { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const { id } = engine.add(pack);
  engine.createProfile("Work");
  engine.addToProfile("Work", id);
  engine.on("Work");
  const plugin = path.join(homes.packdeck, "generated/marketplace/plugins/pd-work");
  return { homes, engine, plugin, panel: createPanelRequests(engine) };
}

// The Skills rule counts removed loads, not a change in the wording, rank or first partner of a warning.
for (const agent of ["pi", "cursor"] as const) {
  const change = agent === "pi" ? "a reworded Pi shadow" : "a split Grok Build desktop alias";
  test(`Deduplicate does not count ${change} as a removal`, (t) => {
    const root = scratchFolder(t, "packdeck-shadow-pair-");
    const { homes, engine, plugin, panel } = deployCommand(root, agent);
    const saved = path.join(root, "saved");
    const commands = path.join(plugin, "command-skills");
    fs.renameSync(commands, saved);
    fs.symlinkSync(saved, commands, "junction");
    fs.symlinkSync(path.join(commands, "deploy"), path.join(homes[agent]!, "skills/deploy"), "junction");
    fs.symlinkSync(path.join(saved, "deploy"), path.join(homes.agents!, "skills/deploy"), "junction");
    const before = skillWarnings(panel);
    const active = (report: DedupeReport) => report.harnesses.find((h) => h.harness === agent)!.activeItems
      .filter((item) => item.kind === "skill" && item.name === "deploy").map((item) => item.root);
    assert.deepEqual(active(engine.dedupe()), [agent]);
    assert.deepEqual(active(engine.dedupe({ fix: true })), agent === "pi" ? [agent] : [agent, "agents"]);
    const after = skillWarnings(panel);
    for (const key of [`installed:${agent}:deploy`, "installed:agents:deploy"]) {
      assert.equal(before.get(key)?.status, agent === "pi" ? "shadowed" : "symlink-alias", key);
      assert.equal(after.get(key)?.status, agent === "pi" ? "shadowed" : "active-duplicate", key);
      assert.notEqual(before.get(key)?.detail, after.get(key)?.detail);
      assert.equal(before.get(key)?.canDeduplicate, false, key);
    }
  });
}

test("Deduplicate keeps the original desktop loads when a new first match appears", (t) => {
  const { homes, engine, plugin, panel } = deployCommand(scratchFolder(t, "packdeck-first-root-"), "cursor");
  const command = path.join(plugin, "command-skills/deploy");
  writeSkill(command, "preflight", "Check the build.");
  fs.symlinkSync(command, path.join(homes.cursor!, "skills/a"), "junction");
  writeSkill(path.join(homes.cursor!, "skills/b"), "deploy", "Deploy the branch.");
  writeSkill(path.join(homes.agents!, "skills/c"), "deploy", "Deploy the tag.");
  const before = skillWarnings(panel);
  const active = (report: DedupeReport) => report.harnesses.find((h) => h.harness === "cursor")!.activeItems
    .filter((item) => item.kind === "skill" && item.name === "deploy").map((item) => path.basename(item.path));
  assert.deepEqual(active(engine.dedupe()), ["b", "c"]);
  const fixed = engine.dedupe({ fix: true });
  assert.deepEqual(active(fixed), ["a", "b", "c"]);
  assert.ok(fixed.activeDuplicates.some(({ items: [first, second] }) => path.basename(first.path) === "a" && path.basename(second.path) === "c"));
  const key = "installed:agents:c";
  assert.equal(before.get(key)?.status, "active-duplicate");
  assert.equal(skillWarnings(panel).get(key)?.detail, before.get(key)?.detail);
  assert.equal(before.get(key)?.canDeduplicate, false, key);
});

// The linked folder survives, but it no longer supplies a second copy of preflight after one click.
test("Deduplicate offers to remove a skill load when the same folder will load a different command", (t) => {
  const { homes, engine, plugin, panel } = deployCommand(scratchFolder(t, "packdeck-new-command-"), "cursor");
  const command = path.join(plugin, "command-skills/deploy");
  writeSkill(command, "preflight", "Check the build.");
  fs.symlinkSync(command, path.join(homes.cursor!, "skills/a"), "junction");
  writeSkill(path.join(homes.agents!, "skills/c"), "preflight", "Check the build.");
  const loads = (report: DedupeReport) => report.harnesses.find((h) => h.harness === "cursor")!.activeItems
    .filter((item) => item.kind === "skill").map((item) => [path.basename(item.path), item.name]);
  const before = skillWarnings(panel);
  assert.deepEqual(loads(engine.dedupe()), [["a", "preflight"], ["c", "preflight"]]);
  assert.deepEqual(loads(engine.dedupe({ fix: true })), [["a", "deploy"], ["c", "preflight"]]);
  const after = skillWarnings(panel);
  for (const key of ["installed:cursor:a", "installed:agents:c"]) {
    assert.equal(before.get(key)?.status, "active-duplicate", key);
    assert.equal(after.has(key), false, key);
    assert.equal(before.get(key)?.canDeduplicate, true, key);
  }
});

// An active duplicate loses a load when a restored command shadows one copy, even if both files remain.
for (const agent of ["pi", "grok"] as const) {
  test(`Deduplicate offers to remove an active load newly shadowed in ${agent}`, (t) => {
    const { homes, engine, plugin, panel } = deployCommand(scratchFolder(t, "packdeck-new-shadow-"), agent);
    const command = path.join(plugin, "command-skills/deploy");
    writeSkill(command, "preflight", "Check the build.");
    fs.symlinkSync(command, path.join(homes[agent]!, "skills/a"), "junction");
    const shared = path.join(homes.agents!, "skills");
    const other = agent === "pi" ? shared : path.join(homes.grok, "plugins/pd-work/skills");
    const instructions = "Check the release notes.\n";
    writeRawSkill(path.join(shared, "deploy"), instructions);
    writeRawSkill(path.join(other, "check"), instructions);
    const active = (report: DedupeReport) => {
      const scan = report.harnesses.find((h) => h.harness === agent)!;
      const personal = scan.activeItems.filter((item) => item.kind === "skill" && item.root === "agents");
      return [...personal.map((item) => item.name), ...(scan.publishedSkills ?? []).filter((name) => name === "check")].sort();
    };
    const before = skillWarnings(panel).get("installed:agents:deploy");
    assert.deepEqual(active(engine.dedupe()), ["check", "deploy"]);
    const fixed = engine.dedupe({ fix: true });
    assert.deepEqual(active(fixed), ["check"]);
    assert.equal(fs.readFileSync(path.join(other, "check/SKILL.md"), "utf8"), instructions);
    assert.equal(skillWarnings(panel).get("installed:agents:deploy")?.status, "shadowed");
    assert.equal(before?.status, "active-duplicate");
    assert.equal(before?.canDeduplicate, true, `one active copy in ${agent} becomes shadowed`);
  });
}

// Two differently named roots match one retained published skill. Rewriting a linked helper changes which root is listed.
test("Deduplicate keeps a published load when an earlier installed skill starts matching", (t) => {
  const { homes, engine, plugin, panel } = deployCommand(scratchFolder(t, "packdeck-first-published-"), "grok");
  const metadata = path.join(plugin, ".codex-plugin");
  const skills = path.join(homes.grok, "skills");
  for (const dir of [path.join(skills, "a"), path.join(skills, "b"), path.join(homes.grok, "plugins/pd-work/skills/c")]) {
    writeRawSkill(dir, "Check plugin metadata before use.\n");
    const helper = path.join(dir, "metadata");
    if (path.basename(dir) === "a") fs.symlinkSync(metadata, helper, "junction");
    else fs.cpSync(metadata, helper, { recursive: true });
  }
  fs.appendFileSync(path.join(metadata, "plugin.json"), "\n");
  const partner = (report: DedupeReport) => report.activeDuplicates.find(({ items }) => items[1].id === "published:pd-work:skill:c")?.items[0].name;
  const before = skillWarnings(panel);
  assert.equal(partner(engine.dedupe()), "b");
  const fixed = engine.dedupe({ fix: true });
  assert.equal(partner(fixed), "a");
  const grok = fixed.harnesses.find((h) => h.harness === "grok")!;
  assert.deepEqual(grok.activeItems.filter((item) => item.kind === "skill").map((item) => item.name), ["a", "b"]);
  assert.ok(grok.publishedSkills?.includes("c"));
  assert.equal(before.get("installed:grok:b")?.canDeduplicate, false);
});

// An installed helper can expose the version in the actual plugin, even when the skill has no name in its header.
test("Deduplicate preserves an unchanged content match through a versioned Codex manifest", (t) => {
  const root = scratchFolder(t, "packdeck-manifest-pair-");
  const homes = defaultHomes(root);
  const skills = path.join(homes.claude, "skills");
  fs.mkdirSync(skills, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.createProfile("Work");
  engine.on("Work");
  const source = path.join(homes.packdeck, "generated/marketplace/plugins/pd-work/.codex-plugin");
  for (const name of ["local", "linked"]) {
    writeRawSkill(path.join(skills, name), "Check plugin metadata before use.\n");
    const metadata = path.join(skills, name, "metadata");
    if (name === "local") fs.cpSync(source, metadata, { recursive: true });
    else fs.symlinkSync(source, metadata, "junction");
  }
  const panel = createPanelRequests(engine);
  const before = skillWarnings(panel);
  engine.dedupe({ fix: true });
  const after = skillWarnings(panel);
  for (const key of ["installed:claude:local", "installed:claude:linked"]) {
    assert.equal(before.get(key)?.status, "active-duplicate");
    assert.equal(after.get(key)?.detail, before.get(key)?.detail);
    assert.equal(before.get(key)?.canDeduplicate, false, key);
  }
});

// The Library reuses settled helper hashes across rebuilds. A shadow elsewhere must not force the preview to reopen them.
test("Deduplicate reuses settled notes beside an unrelated shadow", (t) => {
  const root = scratchFolder(t, "packdeck-settled-notes-");
  const homes = defaultHomes(root);
  const skills = path.join(homes.claude, "skills");
  writeSkill(path.join(skills, "one"), "deploy", "Deploy locally.");
  writeSkill(path.join(skills, "two"), "deploy", "Deploy remotely.");
  writeSkill(path.join(skills, "other"), "release", "Prepare release notes.");
  const notes = path.join(skills, "other", "notes.md");
  fs.writeFileSync(notes, "Use the release branch.\n");
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const panel = createPanelRequests(engine);
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 10_000);
  const { openSync, readFileSync } = fs;
  let reads = 0;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof openSync>) => {
    if (args[0] === notes) reads++;
    return openSync(...args);
  });
  t.mock.method(fs, "readFileSync", ((file: never, ...rest: never[]) => {
    if (file === notes) reads++;
    return readFileSync(file, ...rest);
  }) as typeof readFileSync);
  assert.equal(skillWarnings(panel).get("installed:claude:one")?.status, "shadowed");
  assert.ok(reads > 0);
  reads = 0;
  assert.equal(skillWarnings(panel).get("installed:claude:one")?.status, "shadowed");
  assert.equal(reads, 0, "unrelated settled notes were reopened");
});

// A pipe swapped in after the scan must not stall the Library. Only another process can stop a blocked open.
test("Deduplicate preview rejects named pipes in helpers, install records and settings without waiting for a writer", { skip: process.platform === "win32" }, (t) => {
  const root = scratchFolder(t, "packdeck-skill-fifo-");
  const homes = defaultHomes(path.join(root, "home"));
  fs.mkdirSync(homes.packdeck, { recursive: true });
  writeSkill(path.join(homes.claude, "skills", "local"), "deploy", "Deploy locally.");
  writeSkill(path.join(homes.grok, "skills", "remote"), "deploy", "Deploy remotely.");
  saveSettings(homes.packdeck, { ...loadSettings(homes.packdeck), grokDedupeMode: "disable-compat" });
  const changed = defaultHomes(path.join(root, "change"));
  fs.mkdirSync(changed.claude, { recursive: true });
  const pack = path.join(root, "kit");
  writeSkill(path.join(pack, "skills", "verify"), "verify", "Verify the release.");
  const engine = openEngine({ home: changed.packdeck, homes: changed, allowRoots: [root], registerWithCli: false });
  const { id } = engine.add(pack);
  engine.createProfile("Work");
  engine.addToProfile("Work", id);
  engine.on("Work");
  writeSkill(path.join(changed.claude, "skills", "verify"), "verify", "Verify the release.");
  execFileSync("mkfifo", [path.join(root, "helper.pipe")]);
  const result = spawnSync(process.execPath, ["--input-type=module"], {
    cwd: path.dirname(import.meta.dirname), env: fileOnlyEnv(root), encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL",
    input: `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import path from "node:path";
      import { draftDedupeFix, previewDedupeApply } from "./src/apply.ts";
      import { openEngine } from "./src/engine.ts";
      import { canonicalSkillIdentity, runDedupeCheck, streamPlainFile } from "./src/dedupe.ts";
      import { withPlannedPlugins } from "./src/planned-skills.ts";
      import { discoverSkills } from "./src/skills.ts";
      import { defaultHomes } from "./src/paths.ts";
      const root = process.env.HOME;
      const fifo = path.join(root, "helper.pipe");
      const files = new Map([
        [".claude-plugin/plugin.json", { bytes: Buffer.from('{"skills":"./skills/"}') }],
        ["skills/piped/SKILL.md", { bytes: Buffer.from("---\\nname: piped\\n---\\nBody.\\n") }],
        ["skills/piped/helper.txt", { from: fifo, size: 10 }],
      ]);
      const plugin = path.join(root, "pd-work");
      const view = withPlannedPlugins(new Map([[plugin, () => files]]));
      const dir = path.join(plugin, "skills");
      const [skill] = discoverSkills(dir, "pd-work", "Work", true, undefined, { view });
      assert.equal(skill.name, "piped");
      assert.throws(() => canonicalSkillIdentity(skill.directory, [], "claude", dir, undefined, undefined, view), /changed during preview read/);
      files.set("skills/piped/nested/SKILL.md", { from: fifo, size: 10 });
      const nested = withPlannedPlugins(new Map([[plugin, () => files]]));
      assert.throws(() => discoverSkills(dir, "pd-work", "Work", true, undefined, { view: nested }), /not a regular file/);
      assert.throws(() => streamPlainFile(fifo, 10, Buffer.allocUnsafe(64), () => {}), /changed during preview read/);
      const homes = defaultHomes(path.join(root, "home"));
      const options = { homes, allowRoots: [root], registerWithCli: false };
      const preview = () => previewDedupeApply(homes.packdeck, options, draftDedupeFix(homes.packdeck, options));
      const check = (previewFix) => runDedupeCheck(homes.packdeck, homes, { previewFix }).shadowed.find(item => item.name === "deploy");
      assert.equal(check(preview)?.removable, true);
      fs.mkdirSync(homes.codex, { recursive: true });
      fs.writeFileSync(path.join(homes.codex, "config.toml"), "");
      const installs = path.join(homes.packdeck, "agent-installs.json");
      fs.renameSync(fifo, installs);
      assert.equal(check(preview)?.removable, true, "unreadable Codex install history leaves a Grok settings fix available");
      const changed = defaultHomes(path.join(root, "change"));
      const history = path.join(changed.packdeck, "agent-installs.json");
      fs.renameSync(installs, history);
      const engine = openEngine({ home: changed.packdeck, homes: changed, allowRoots: [root], registerWithCli: false });
      const duplicate = () => engine.dedupe({ forecastFix: true }).activeDuplicates.find(o => o.name === "verify" && o.harness === "claude");
      assert.equal(duplicate()?.removable, true);
      engine.dedupe({ fix: true });
      assert.equal(duplicate(), undefined);
      assert.ok(fs.lstatSync(history).isFIFO());
      fs.renameSync(history, fifo);
      const settings = path.join(homes.claude, "settings.json");
      const warning = check(() => {
        fs.renameSync(fifo, settings);
        return preview();
      });
      assert.ok(fs.lstatSync(settings).isFIFO());
      assert.ok(warning && !warning.removable);
    `,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

// buildSkillDuplicateMap reads three fixed severity buckets (activeDuplicates, shadowed, symlinkAliases) and must
// derive canDeduplicate strictly from overlaps at the gravest rank, invariant to order within each bucket.
// Exact bound: 6 orders within activeDuplicates + 2 within shadowed + 2 within symlinkAliases + 2 cross-rank masks (12 inputs).
test("bounded check: buildSkillDuplicateMap derives canDeduplicate strictly from gravest-rank overlaps across distinct bucket orders and cross-rank masks", () => {
  const permute = <T,>(arr: T[]): T[][] =>
    arr.length <= 1 ? [arr] : arr.flatMap((x, i) => permute([...arr.slice(0, i), ...arr.slice(i + 1)]).map((r) => [x, ...r]));
  const skill = {
    key: "installed:claude:alpha",
    name: "alpha",
    packId: "installed:claude",
    installed: { rootId: "claude", directory: "/home/me/.claude/skills/alpha" },
    skill: { name: "alpha", packId: "installed:claude" },
  } as unknown as CatalogSkill;
  const item = {
    id: "root:claude:skill:alpha",
    kind: "skill" as const,
    name: "alpha",
    root: "claude",
    sourceKind: "root" as const,
    path: "/home/me/.claude/skills/alpha",
    identity: { realPath: "/home/me/.claude/skills/alpha", sha256: "a".repeat(64), isSymlink: false },
  };
  const make = (classification: DedupeOverlap["classification"], harness: string, detail: string, removable?: true): DedupeOverlap => ({
    classification,
    harness,
    kind: "skill",
    name: "alpha",
    items: [item, item],
    sameContent: true,
    sameRealPath: false,
    detail,
    ...(removable ? { removable } : {}),
  });
  const toReport = (
    activeDuplicates: DedupeOverlap[],
    shadowed: DedupeOverlap[],
    symlinkAliases: DedupeOverlap[],
  ): DedupeReport => ({
    grokMode: "smart-omission",
    clean: false,
    zeroActiveDuplicates: activeDuplicates.length === 0,
    harnesses: [],
    activeDuplicates,
    shadowed,
    symlinkAliases,
    omissions: [],
    standbys: [],
    grokFallbacks: [],
    warnings: [],
  });

  let checkedInputs = 0;

  const activeOrders = permute([
    make("active-duplicate", "claude", "removable dup", true),
    make("active-duplicate", "cursor", "kept dup A"),
    make("active-duplicate", "grok", "kept dup B"),
  ]);
  for (const active of activeOrders) {
    const res = buildSkillDuplicateMap(
      toReport(active, [make("shadowed", "grok", "lower shadow")], [make("symlink-alias", "cursor", "lower alias")]),
      [skill],
      [] as Profile[],
    ).get(skill.key)!;
    assert.equal(res.status, "active-duplicate");
    assert.equal(res.canDeduplicate, true);
    checkedInputs++;
  }

  for (const shadowed of permute([
    make("shadowed", "grok", "removable shadow", true),
    make("shadowed", "claude", "kept shadow"),
  ])) {
    const res = buildSkillDuplicateMap(
      toReport([], shadowed, [make("symlink-alias", "cursor", "lower alias")]),
      [skill],
      [] as Profile[],
    ).get(skill.key)!;
    assert.equal(res.status, "shadowed");
    assert.equal(res.canDeduplicate, true);
    checkedInputs++;
  }

  for (const aliases of permute([
    make("symlink-alias", "grok", "removable alias", true),
    make("symlink-alias", "cursor", "kept alias"),
  ])) {
    const res = buildSkillDuplicateMap(toReport([], [], aliases), [skill], [] as Profile[]).get(skill.key)!;
    assert.equal(res.status, "symlink-alias");
    assert.equal(res.canDeduplicate, true);
    checkedInputs++;
  }

  const maskedByActive = buildSkillDuplicateMap(
    toReport(
      [make("active-duplicate", "cursor", "kept dup")],
      [make("shadowed", "grok", "removable lower shadow", true)],
      [make("symlink-alias", "grok", "removable lower alias", true)],
    ),
    [skill],
    [] as Profile[],
  ).get(skill.key)!;
  assert.equal(maskedByActive.status, "active-duplicate");
  assert.equal(maskedByActive.canDeduplicate, undefined);
  checkedInputs++;

  const maskedByShadow = buildSkillDuplicateMap(
    toReport(
      [],
      [make("shadowed", "claude", "kept shadow")],
      [make("symlink-alias", "grok", "removable lower alias", true)],
    ),
    [skill],
    [] as Profile[],
  ).get(skill.key)!;
  assert.equal(maskedByShadow.status, "shadowed");
  assert.equal(maskedByShadow.canDeduplicate, undefined);
  checkedInputs++;

  assert.equal(checkedInputs, 12);
});
