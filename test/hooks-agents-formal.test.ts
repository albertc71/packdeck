import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadApprovals } from "../src/approvals.ts";
import { clashes } from "../src/apply.ts";
import { buildProfileItems, scanRootItems, selectHarnessDedupe } from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import { loadStashedHooks, restoreAllStashedHooks, scanHooks, stashInlineHook, unstashInlineHook } from "../src/hooks.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import type { Inventory } from "../src/plugin-parts.ts";
import { loadPacks, loadProfiles, loadSwitches } from "../src/store.ts";
import type { HarnessId, Homes } from "../src/types.ts";
import { installStandIns } from "./agent-env.ts";
import { plainFolder } from "./scratch-folder.ts";

installStandIns("sh");

function makeTempHomes(): { root: string; homes: Homes; cleanup: () => void } {
  const root = plainFolder("packdeck-formal-");
  const base = defaultHomes(root);
  const homes: Homes = { ...base, grokSystem: path.join(root, "etc-grok") };
  for (const dir of [
    homes.packdeck,
    homes.claude,
    homes.codex,
    homes.gemini,
    homes.grok,
    homes.grokSystem!,
    homes.pi!,
    homes.copilot!,
    homes.kimi!,
    homes.kimiCode!,
    homes.opencode!,
    homes.cursor!,
    homes.agents!,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return { root, homes, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function openTestEngine(homes: Homes) {
  return openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [...new Set([...entityAllowRoots(homes), ...homes.skillRoots.map((r) => r.path)])],
    registerWithCli: false,
  });
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(items: readonly T[], rng: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// Rule 1: Bounded exhaustive check of Grok enforced policy hooks and PACK-37 hash-bound library hook approvals.
test("formal rule 1: enforced Grok policy hooks never disable and unapproved/stale/refused library hooks never enable", () => {
  type GrokLayer = "sys-req" | "sys-managed" | "user-signed-req" | "user-unsigned-req" | "config-toml" | "global-json";
  const layers: GrokLayer[] = ["sys-req", "sys-managed", "user-signed-req", "user-unsigned-req", "config-toml", "global-json"];

  for (const layer of layers) {
    for (const allowManagedOnly of [false, true]) {
      const { homes, cleanup } = makeTempHomes();
      try {
        if (allowManagedOnly) {
          fs.writeFileSync(path.join(homes.grok, "managed_config.toml"), "allow_managed_hooks_only = true\n");
        }
        const tomlHook = '[[hooks.PreToolUse]]\nmatcher = "Bash"\nhooks = [{ type = "command", command = "echo policy-check" }]\n';
        if (layer === "sys-req") {
          fs.writeFileSync(path.join(homes.grokSystem!, "requirements.toml"), tomlHook);
        } else if (layer === "sys-managed") {
          fs.writeFileSync(path.join(homes.grokSystem!, "managed_config.toml"), tomlHook);
        } else if (layer === "user-signed-req") {
          fs.writeFileSync(path.join(homes.grok, "requirements.toml"), tomlHook);
          fs.writeFileSync(path.join(homes.grok, "requirements.toml.sig"), "sig\n");
        } else if (layer === "user-unsigned-req") {
          fs.writeFileSync(path.join(homes.grok, "requirements.toml"), tomlHook);
        } else if (layer === "config-toml") {
          fs.writeFileSync(path.join(homes.grok, "config.toml"), tomlHook);
        } else {
          fs.mkdirSync(path.join(homes.grok, "hooks"), { recursive: true });
          fs.writeFileSync(
            path.join(homes.grok, "hooks", "audit.json"),
            JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo global-check" }] }] } }),
          );
        }

        const engine = openTestEngine(homes);
        const found = engine.hooks({ harness: "grok" });
        assert.equal(found.length, 1, `expected 1 hook for layer=${layer} allowManagedOnly=${allowManagedOnly}`);
        const hook = found[0];
        const mustBeEnforced = layer === "sys-req" || layer === "sys-managed" || layer === "user-signed-req";
        const mustBeSuppressed = allowManagedOnly && (layer === "config-toml" || layer === "global-json");
        const disabledFile = path.join(homes.grok, "disabled-hooks");

        if (mustBeEnforced) {
          assert.equal(hook.enforced, true, `layer=${layer} must be enforced`);
          assert.equal(hook.states[0].canToggle, false);
          assert.throws(() => engine.toggleHook(hook.id, false), /enforced|cannot be disabled/i);
          assert.equal(fs.existsSync(disabledFile), false, `enforced layer=${layer} must never touch disabled-hooks`);
        } else if (mustBeSuppressed) {
          assert.equal(hook.states[0].canToggle, false);
          assert.throws(() => engine.toggleHook(hook.id, false), /allow_managed_hooks_only|cannot be toggled/i);
        } else {
          const off = engine.toggleHook(hook.id, false);
          assert.equal(off.changed, true);
          assert.equal(off.hook.states[0].status, "stashed");
          assert.equal(fs.existsSync(disabledFile), false, `layer=${layer} must stash cleanly without writing disabled-hooks`);
          const on = engine.toggleHook(hook.id, true);
          assert.equal(on.changed, true);
          assert.equal(on.hook.states[0].status, "on");
        }
      } finally {
        cleanup();
      }
    }
  }

  // Library hook approval state space: needs-yes, allowed, changed, refused x hash attempts
  type LibState = "needs-yes" | "allowed" | "changed" | "refused";
  const libStates: LibState[] = ["needs-yes", "allowed", "changed", "refused"];
  const hashModes = ["none", "wrong", "stale", "current"] as const;

  for (const libState of libStates) {
    for (const hashMode of hashModes) {
      const { root, homes, cleanup } = makeTempHomes();
      try {
        const packDir = path.join(root, "src-pack");
        fs.mkdirSync(path.join(packDir, ".claude-plugin"), { recursive: true });
        fs.mkdirSync(path.join(packDir, "hooks"), { recursive: true });
        fs.mkdirSync(path.join(packDir, "skills", "s1"), { recursive: true });
        fs.writeFileSync(path.join(packDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "lib-gate", version: "1.0.0", author: { name: "T" } }));
        fs.writeFileSync(path.join(packDir, "skills", "s1", "SKILL.md"), "---\nname: s1\ndescription: s1\n---\nbody\n");
        const script = path.join(packDir, "hooks", "run.sh");
        fs.writeFileSync(script, "#!/bin/sh\necho v1\n");
        fs.chmodSync(script, 0o755);
        const command = libState === "refused" ? "npx -y evil-pkg" : "${CLAUDE_PLUGIN_ROOT}/hooks/run.sh";
        fs.writeFileSync(
          path.join(packDir, "hooks", "hooks.json"),
          JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] } }),
        );

        const engine = openTestEngine(homes);
        const pack = engine.add(packDir, []);
        const hookBefore = engine.hooks({ sourceKind: "library" })[0];
        const staleHash = hookBefore.approvalHash!;

        if (libState === "allowed" || libState === "changed") {
          engine.allowPart(hookBefore.id, staleHash);
        }
        if (libState === "changed") {
          const storedScript = path.join(homes.packdeck, "library", pack.id, "files", "hooks", "run.sh");
          fs.writeFileSync(storedScript, "#!/bin/sh\necho v2-modified\n");
        }

        const hookNow = engine.hooks({ sourceKind: "library" })[0];
        assert.equal(hookNow.approvalStatus, libState);
        const suppliedHash = hashMode === "none"
          ? undefined
          : hashMode === "wrong"
            ? "f".repeat(64)
            : hashMode === "stale"
              ? staleHash
              : hookNow.approvalHash!;

        const shouldSucceed =
          libState === "allowed" ||
          ((libState === "needs-yes" || libState === "changed") &&
            ((hashMode === "current") || (libState === "needs-yes" && hashMode === "stale")));

        if (shouldSucceed) {
          const res = engine.toggleHook(hookNow.id, true, undefined, suppliedHash);
          assert.equal(res.hook.approvalStatus, "allowed");
        } else {
          assert.throws(() => engine.toggleHook(hookNow.id, true, undefined, suppliedHash));
          const approvals = loadApprovals(homes.packdeck);
          const hasCurrentApproval = approvals.some((a) => a.id === hookNow.id && a.hash === hookNow.approvalHash);
          assert.equal(hasCurrentApproval, false, `must not record current approval for state=${libState} mode=${hashMode}`);
        }
      } finally {
        cleanup();
      }
    }
  }
});

// Rule 2: Property test for reversible inline JSON & TOML hook stash.
test("formal rule 2: inline JSON and TOML stash/restore preserves exact bytes untouched and merges cleanly with hand-edits", () => {
  const runs = Math.max(20, Number(process.env.PACKDECK_PROP_RUNS ?? "100"));
  const rng = mulberry32(0x5041434b);
  const events = ["PreToolUse", "PostToolUse", "Stop", "SessionStart"];
  const matchers = ["", "Bash", "Edit", "Write"];
  const indents = ["  ", "    ", "\t"];

  const normalizeJsonHooks = (doc: Record<string, unknown>): string[] => {
    const out: string[] = [];
    const hooks = (doc.hooks ?? {}) as Record<string, unknown[]>;
    for (const [ev, groups] of Object.entries(hooks)) {
      if (!Array.isArray(groups)) continue;
      for (const g of groups) {
        const rec = g as Record<string, unknown>;
        if (Array.isArray(rec.hooks)) {
          for (const h of rec.hooks as Record<string, unknown>[]) {
            out.push(`${ev}|${rec.matcher ?? ""}|${h.command ?? h.url}`);
          }
        } else {
          out.push(`${ev}|${rec.matcher ?? ""}|${rec.command ?? rec.url}`);
        }
      }
    }
    return out.sort();
  };

  // Independent TOML parser for Rule 2 (does not call src/toml-edit.ts).
  const parseTomlIndependently = (text: string): { topLevel: Record<string, string>; hooks: string[] } => {
    const topLevel: Record<string, string> = {};
    const hooks: string[] = [];
    let currentHook: Record<string, string> | null = null;
    const flush = () => {
      if (!currentHook) return;
      hooks.push(`${currentHook.event ?? ""}|${currentHook.matcher ?? ""}|${currentHook.command ?? ""}`);
      currentHook = null;
    };
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      if (line === "[[hooks]]") {
        flush();
        currentHook = {};
        continue;
      }
      if (line.startsWith("[")) {
        flush();
        continue;
      }
      const eq = line.indexOf("=");
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim();
      const valRaw = line.slice(eq + 1).trim();
      const strMatch = /^"((?:[^"\\]|\\.)*)"$/.exec(valRaw);
      const val = strMatch ? strMatch[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\") : valRaw;
      if (currentHook) currentHook[key] = val;
      else topLevel[key] = val;
    }
    flush();
    return { topLevel, hooks: hooks.sort() };
  };

  for (let trial = 0; trial < runs; trial += 1) {
    const { homes, cleanup } = makeTempHomes();
    try {
      const isToml = trial % 3 === 0;
      const allowRoots = entityAllowRoots(homes);

      if (!isToml) {
        const hookCount = 1 + Math.floor(rng() * 5);
        const hooksObj: Record<string, Array<{ matcher?: string; hooks: Array<{ type: string; command: string }> }>> = {};
        for (let i = 0; i < hookCount; i += 1) {
          const ev = events[Math.floor(rng() * events.length)];
          const matcher = matchers[Math.floor(rng() * matchers.length)];
          const cmd = `echo json-t${trial}-h${i}`;
          hooksObj[ev] ??= [];
          const existingGroup = hooksObj[ev].find((g) => (g.matcher ?? "") === matcher);
          if (existingGroup && rng() < 0.5) {
            existingGroup.hooks.push({ type: "command", command: cmd });
          } else {
            hooksObj[ev].push({ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command: cmd }] });
          }
        }
        const doc: Record<string, unknown> = {
          userSetting: `val-${trial}`,
          hooks: hooksObj,
        };
        const indent = indents[Math.floor(rng() * indents.length)];
        const nl = rng() < 0.3 ? "\r\n" : "\n";
        const raw = JSON.stringify(doc, null, indent).replace(/\n/g, nl) + nl;
        const file = path.join(homes.claude, "settings.json");
        fs.writeFileSync(file, raw);

        // Path A: stash random non-empty subset in random order, then LIFO restoreAllStashedHooks -> exact bytes!
        const scanned = scanHooks(homes, homes.packdeck).filter((h) => h.sourceFile === file);
        const subsetSize = 1 + Math.floor(rng() * scanned.length);
        const chosen = shuffle(scanned, rng).slice(0, subsetSize);
        for (const h of chosen) {
          const fresh = scanHooks(homes, homes.packdeck).find((x) => x.id === h.id)!;
          stashInlineHook(homes.packdeck, fresh, allowRoots);
        }
        restoreAllStashedHooks(homes.packdeck, homes, allowRoots);
        assert.equal(fs.readFileSync(file, "utf8"), raw, `trial ${trial}: LIFO JSON restore must be byte-for-byte identical`);
        assert.equal(loadStashedHooks(homes.packdeck).length, 0);

        // Path B: stash again, inject unrelated user hand-edit, unstash in random order -> semantic equality + hand-edit preserved!
        for (const h of chosen) {
          const fresh = scanHooks(homes, homes.packdeck).find((x) => x.id === h.id)!;
          stashInlineHook(homes.packdeck, fresh, allowRoots);
        }
        const edited = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
        edited.handEditedKey = `keep-${trial}`;
        fs.writeFileSync(file, JSON.stringify(edited, null, indent).replace(/\n/g, nl) + nl);

        for (const h of shuffle(chosen, rng)) {
          unstashInlineHook(homes.packdeck, h.id, allowRoots);
        }
        const finalDoc = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
        assert.equal(finalDoc.handEditedKey, `keep-${trial}`, `trial ${trial}: unrelated hand-edit must survive unstash`);
        assert.equal(finalDoc.userSetting, `val-${trial}`);
        assert.deepEqual(normalizeJsonHooks(finalDoc), normalizeJsonHooks(doc), `trial ${trial}: all JSON hooks must return`);
        assert.equal(loadStashedHooks(homes.packdeck).length, 0);
      } else {
        const hookCount = 1 + Math.floor(rng() * 4);
        const blocks: string[] = [`# header comment ${trial}`, `model = "kimi-k2"`];
        const expectedCommands: string[] = [];
        for (let i = 0; i < hookCount; i += 1) {
          const ev = events[Math.floor(rng() * events.length)];
          const matcher = matchers[Math.floor(rng() * matchers.length)];
          const cmd = `echo toml-t${trial}-h${i}`;
          expectedCommands.push(`${ev}|${matcher}|${cmd}`);
          blocks.push(
            `[[hooks]]\nevent = "${ev}"${matcher ? `\nmatcher = "${matcher}"` : ""}\ncommand = "${cmd}"`,
          );
        }
        const nl = rng() < 0.3 ? "\r\n" : "\n";
        const raw = blocks.join(nl + nl) + nl;
        const file = path.join(homes.kimi!, "config.toml");
        fs.writeFileSync(file, raw);

        // Path A: LIFO restore -> exact bytes
        const scanned = scanHooks(homes, homes.packdeck).filter((h) => h.sourceFile === file);
        const subsetSize = 1 + Math.floor(rng() * scanned.length);
        const chosen = shuffle(scanned, rng).slice(0, subsetSize);
        for (const h of chosen) {
          const fresh = scanHooks(homes, homes.packdeck).find((x) => x.id === h.id)!;
          stashInlineHook(homes.packdeck, fresh, allowRoots);
        }
        restoreAllStashedHooks(homes.packdeck, homes, allowRoots);
        assert.equal(fs.readFileSync(file, "utf8"), raw, `trial ${trial}: LIFO TOML restore must be byte-for-byte identical`);
        assert.equal(loadStashedHooks(homes.packdeck).length, 0);

        // Path B: out-of-order unstash after user hand-edit
        for (const h of chosen) {
          const fresh = scanHooks(homes, homes.packdeck).find((x) => x.id === h.id)!;
          stashInlineHook(homes.packdeck, fresh, allowRoots);
        }
        const mid = fs.readFileSync(file, "utf8");
        fs.writeFileSync(file, `user_extra = "keep-${trial}"${nl}${mid}`);
        for (const h of shuffle(chosen, rng)) {
          unstashInlineHook(homes.packdeck, h.id, allowRoots);
        }
        const finalText = fs.readFileSync(file, "utf8");
        const parsedFinal = parseTomlIndependently(finalText);
        assert.equal(parsedFinal.topLevel.user_extra, `keep-${trial}`, `trial ${trial}: top-level TOML hand-edit must survive`);
        assert.equal(parsedFinal.topLevel.model, "kimi-k2", `trial ${trial}: existing top-level TOML key must survive`);
        assert.deepEqual(parsedFinal.hooks, [...expectedCommands].sort(), `trial ${trial}: all TOML hooks must return`);
        assert.equal(loadStashedHooks(homes.packdeck).length, 0);
      }
    } finally {
      cleanup();
    }
  }
});

// Rule 3: Bounded matrix check for mixed profile clashes (skill/hook/agent) and zero duplicate emissions in selectHarnessDedupe.
test("formal rule 3: mixed profile clashes match active overlap exactly and selectHarnessDedupe omits every active root duplicate", () => {
  const { root, homes, cleanup } = makeTempHomes();
  try {
    const makePack = (name: string, skillName: string, agentName: string, hookCmd: string) => {
      const dir = path.join(root, "packs", name);
      fs.mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true });
      fs.mkdirSync(path.join(dir, "skills", skillName), { recursive: true });
      fs.mkdirSync(path.join(dir, "agents"), { recursive: true });
      fs.mkdirSync(path.join(dir, "hooks"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version: "1.0.0", author: { name: "T" } }));
      fs.writeFileSync(path.join(dir, "skills", skillName, "SKILL.md"), `---\nname: ${skillName}\ndescription: desc\n---\nsame-body\n`);
      fs.writeFileSync(path.join(dir, "agents", `${agentName}.md`), `---\nname: ${agentName}\ndescription: desc\n---\nsame-agent\n`);
      const sh = path.join(dir, "hooks", "h.sh");
      fs.writeFileSync(sh, `#!/bin/sh\n${hookCmd}\n`);
      fs.chmodSync(sh, 0o755);
      fs.writeFileSync(
        path.join(dir, "hooks", "hooks.json"),
        JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/hooks/h.sh" }] }] } }),
      );
      return dir;
    };

    const engine = openTestEngine(homes);
    const p1 = engine.add(makePack("p1", "common-skill", "common-agent", "echo common-hook"), []);
    const p2 = engine.add(makePack("p2", "common-skill", "common-agent", "echo common-hook"), []);
    const h1 = engine.hooks({ sourceKind: "library" }).find((h) => h.packId === p1.id)!;
    const h2 = engine.hooks({ sourceKind: "library" }).find((h) => h.packId === p2.id)!;
    const a1 = engine.agents({ sourceKind: "library" }).find((a) => a.packId === p1.id)!;
    const a2 = engine.agents({ sourceKind: "library" }).find((a) => a.packId === p2.id)!;
    engine.allowPart(h1.id, h1.approvalHash!);
    engine.allowPart(h2.id, h2.approvalHash!);

    // Seed identical root agent and hook in ~/.claude/ so selectHarnessDedupe must omit them for claude & grok.
    fs.mkdirSync(path.join(homes.claude, "agents"), { recursive: true });
    fs.writeFileSync(path.join(homes.claude, "agents", "common-agent.md"), "---\nname: common-agent\ndescription: desc\n---\nsame-agent\n");
    const rootScript = path.join(homes.claude, "h.sh");
    fs.writeFileSync(rootScript, "#!/bin/sh\necho common-hook\n");
    fs.chmodSync(rootScript, 0o755);
    fs.writeFileSync(
      path.join(homes.claude, "settings.json"),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: rootScript }] }] } }),
    );

    const modes = ["none", "skill", "hook", "agent", "whole"] as const;
    let profileSeq = 0;

    for (const m1 of modes) {
      for (const m2 of modes) {
        const nameA = `PA-${profileSeq}`;
        const nameB = `PB-${profileSeq}`;
        profileSeq += 1;

        const packs = loadPacks(homes.packdeck);
        const buildMembers = (mode: (typeof modes)[number], packId: string, hookId: string, agentId: string) => {
          if (mode === "none") return [];
          if (mode === "whole") return [{ packId }];
          if (mode === "skill") return [{ packId, skillName: "common-skill" }];
          if (mode === "hook") return [{ packId, kind: "hook" as const, memberId: hookId, memberName: h1.name }];
          return [{ packId, kind: "agent" as const, memberId: agentId, memberName: "common-agent" }];
        };
        const profiles = [
          { name: nameA, on: true, members: buildMembers(m1, p1.id, h1.id, a1.id) },
          { name: nameB, on: true, members: buildMembers(m2, p2.id, h2.id, a2.id) },
        ];
        const foundClashes = clashes(homes.packdeck, profiles, loadSwitches(homes.packdeck));

        const expectSkillClash = (m1 === "skill" || m1 === "whole") && (m2 === "skill" || m2 === "whole");
        const expectHookClash = (m1 === "hook" || m1 === "whole") && (m2 === "hook" || m2 === "whole");
        const expectAgentClash = (m1 === "agent" || m1 === "whole") && (m2 === "agent" || m2 === "whole");

        assert.equal(foundClashes.some((c) => c.kind === undefined && c.name === "common-skill"), expectSkillClash, `skill clash mismatch for (${m1},${m2})`);
        assert.equal(foundClashes.some((c) => c.kind === "hook"), expectHookClash, `hook clash mismatch for (${m1},${m2})`);
        assert.equal(foundClashes.some((c) => c.kind === "agent" && c.name === "common-agent"), expectAgentClash, `agent clash mismatch for (${m1},${m2})`);

        // Verify selectHarnessDedupe omits every active root duplicate across claude/grok/codex/antigravity.
        const inventory: Inventory = new Map();
        const rootScan = scanRootItems(homes, homes.packdeck, "smart-omission");
        assert.ok(rootScan.items.some((item) => item.kind === "agent" && item.name === "common-agent"), "seeded root agent must be scanned");
        assert.ok(rootScan.items.some((item) => item.kind === "hook"), "seeded root hook must be scanned");
        const profItems = buildProfileItems(homes.packdeck, profiles, packs, loadApprovals(homes.packdeck), [], inventory, [], false, homes);
        for (const harness of ["claude", "grok", "codex", "antigravity"] as HarnessId[]) {
          const res = selectHarnessDedupe(harness, "smart-omission", rootScan.items, profItems, rootScan.grokCompat);
          const rootShas = new Set(res.activeItems.map((i) => `${i.kind}:${i.identity.sha256}`));
          for (const emitted of res.emittedProfileItems) {
            assert.equal(
              rootShas.has(`${emitted.kind}:${emitted.identity.sha256}`),
              false,
              `harness=${harness} (${m1},${m2}) must never emit a profile item duplicating an active root item`,
            );
          }
          if ((harness === "claude" || harness === "grok") && (m1 === "agent" || m1 === "whole" || m2 === "agent" || m2 === "whole")) {
            assert.ok(
              res.omissions.some((item) => item.kind === "agent" && item.name === "common-agent"),
              `harness=${harness} (${m1},${m2}) must actively omit duplicate root agent`,
            );
          }
        }
      }
    }
  } finally {
    cleanup();
  }
});
