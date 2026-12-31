import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { buildSkillDuplicateMap } from "../desktop/src/panel/hub-shared.ts";
import type { CatalogSkill } from "../desktop/src/panel/model.ts";
import { markAgentPluginDuplicates } from "../src/agents.ts";
import { grokCustodyOf } from "../src/apply.ts";
import { loadedPlugins, type DedupeOverlap } from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { COMMANDS_RECORD, PARTS_RECORD } from "../src/plugin-parts.ts";
import { loadState, saveState } from "../src/store.ts";
import type { AgentRecord, Homes, UnopenedFolder } from "../src/types.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { plainFolder } from "./scratch-folder.ts";

const SKILL = "release-checklist";
const AGENT = "release-reviewer";

function write(file: string, bytes: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
}

function markdown(kind: string, name: string, body = "Only use the release checklist."): string {
  return `---\nname: ${name}\ndescription: A ${kind} for the release checklist.\n---\n${body}\n`;
}

function fixture(t: test.TestContext) {
  const root = plainFolder("packdeck-former-antigravity-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes: Homes = { ...defaultHomes(root), grokSystem: path.join(root, "etc-grok") };
  for (const dir of [
    homes.packdeck,
    homes.claude,
    homes.codex,
    homes.gemini,
    homes.grok,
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
  const engine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [...new Set([...entityAllowRoots(homes), ...homes.skillRoots.map((r) => r.path)])],
    registerWithCli: false,
  });
  const panel = createPanelRequests(engine);
  const snapshot = () => panel["packdeck.snapshot"]({}) as {
    dedupe: { activeDuplicates: DedupeOverlap[]; warnings: Array<{ code: string; path?: string; message: string }> };
    skillsLoaded: Partial<Record<string, string[]>>;
    subagents: AgentRecord[];
    unopenedFolders: UnopenedFolder[];
  };
  const personalSkillDir = path.join(homes.gemini, "skills", SKILL);
  const personalAgentFile = path.join(homes.gemini, "agents", AGENT, "agent.md");
  const copyDir = path.join(homes.gemini, "plugins", "pd-work");
  const skillCatalog = (): CatalogSkill[] => [{
    key: `installed:gemini:${SKILL}`,
    name: SKILL,
    packId: "installed:gemini",
    skill: { name: SKILL, directory: personalSkillDir },
    installed: { rootId: "gemini", directory: personalSkillDir },
  } as unknown as CatalogSkill];
  return { root, homes, engine, panel, snapshot, personalSkillDir, personalAgentFile, copyDir, skillCatalog };
}

function writeCopy(
  copyDir: string,
  opts: {
    skillsDir?: string;
    skillName?: string;
    agentRel?: string;
    hooksFile?: boolean;
    partsRecord?: boolean;
    manifestAgents?: boolean;
    commandSkill?: string;
  } = {},
) {
  const skillsDir = opts.skillsDir ?? "skills";
  const skillName = opts.skillName ?? SKILL;
  const agentRel = opts.agentRel ?? `./agents/${AGENT}/agent.md`;
  const skillRoots = [`./${skillsDir}/`];
  write(path.join(copyDir, skillsDir, skillName, "SKILL.md"), markdown("skill", skillName));
  write(path.join(copyDir, agentRel), markdown("subagent", AGENT));
  if (opts.commandSkill) {
    skillRoots.push("./command-skills/");
    write(path.join(copyDir, "command-skills", opts.commandSkill, "SKILL.md"), markdown("command", opts.commandSkill));
    write(path.join(copyDir, COMMANDS_RECORD), JSON.stringify({
      commands: [{ name: opts.commandSkill, skillFile: `command-skills/${opts.commandSkill}/SKILL.md` }],
    }));
  }
  write(path.join(copyDir, "plugin.json"), JSON.stringify({
    name: path.basename(copyDir),
    skills: skillRoots,
    ...(opts.manifestAgents === false ? {} : { agents: [agentRel] }),
  }));
  if (opts.partsRecord !== false) write(path.join(copyDir, PARTS_RECORD), '{"parts":[]}\n');
  if (opts.hooksFile) write(path.join(copyDir, "hooks.json"), "{}\n");
}

// A damaged profiles.json or state.json is named and everything else still shows (README, Batch switching), so what an agent
// loads twice does too.
test("bounded check: Antigravity copy of a renamed or deleted profile reports duplicate skills and subagents exactly while tied, enabled, and matched, also while profiles.json or state.json is damaged (96 states)", (t) => {
  let checked = 0;
  for (const change of ["renamed", "deleted"] as const) {
    for (const hooksFile of [true, false]) {
      for (const pluginOn of [true, false]) {
        for (const personalSkill of [true, false]) {
          for (const personalAgent of [true, false]) {
            const { homes, engine, snapshot, personalSkillDir, personalAgentFile, copyDir, skillCatalog } = fixture(t);
            engine.createProfile("Work");
            if (change === "renamed") engine.renameProfile("Work", "Daily");
            else engine.deleteProfile("Work");

            write(path.join(homes.gemini, "config.json"), JSON.stringify({ plugins: { "pd-work": { enabled: pluginOn } } }));
            writeCopy(copyDir, { hooksFile });
            if (personalSkill) write(path.join(personalSkillDir, "SKILL.md"), markdown("skill", SKILL));
            if (personalAgent) write(personalAgentFile, markdown("subagent", AGENT));

            for (const damaged of [undefined, "profiles.json", "state.json"]) {
              const file = damaged && path.join(homes.packdeck, damaged);
              const saved = file && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
              if (file) write(file, "{}\n");
              const snap = snapshot();
              const dedupe = engine.dedupe({});
              const label = JSON.stringify({ change, hooksFile, pluginOn, personalSkill, personalAgent, damaged });

              const expectedKinds = [
                ...(pluginOn && personalSkill ? ["skill"] : []),
                ...(pluginOn && personalAgent ? ["agent"] : []),
              ].sort();
              const actualKinds = dedupe.activeDuplicates
                .filter((item) => item.harness === "antigravity")
                .map((item) => item.kind)
                .sort();
              assert.deepEqual(actualKinds, expectedKinds, label);
              for (const dup of dedupe.activeDuplicates) assert.match(dup.detail, /pd-work/, label);
              assert.deepEqual(
                snap.dedupe.activeDuplicates.map(({ harness, kind, name, detail }) => ({ harness, kind, name, detail })),
                dedupe.activeDuplicates.map(({ harness, kind, name, detail }) => ({ harness, kind, name, detail })),
                label,
              );

              // Without the profiles the window leaves out what each agent loads, as it cannot tell what they wrote.
              if (damaged === "profiles.json") assert.equal(snap.skillsLoaded, undefined, label);
              else assert.equal((snap.skillsLoaded.antigravity ?? []).includes(SKILL), pluginOn || personalSkill, `skillsLoaded ${label}`);

              const skillDup = buildSkillDuplicateMap(snap.dedupe, skillCatalog(), engine.status().profiles).get(`installed:gemini:${SKILL}`);
              assert.equal(
                skillDup?.status === "active-duplicate" && skillDup.harnesses?.includes("antigravity"),
                pluginOn && personalSkill,
                `skill duplicate ${label}`,
              );

              const agentRow = snap.subagents.find((item) => item.sourceKind === "installed" && item.name === AGENT);
              if (personalAgent) {
                assert.ok(agentRow, `personal agent row missing ${label}`);
                assert.equal(agentRow.duplicateStatus.status, pluginOn ? "active-duplicate" : "unique", `agent status ${label}`);
                if (pluginOn) {
                  assert.deepEqual(agentRow.duplicateStatus.harnesses, ["antigravity"], label);
                  assert.match(agentRow.duplicateStatus.detail ?? "", /pd-work/, label);
                }
              } else {
                assert.equal(agentRow, undefined, label);
              }
              assert.deepEqual(dedupe.warnings.map((warning) => warning.path), file ? [file] : [], label);
              if (file && saved === undefined) fs.rmSync(file);
              else if (file) write(file, saved!);
              checked++;
            }
          }
        }
      }
    }
  }
  assert.equal(checked, 96);
});

test("deleted profile copy without hooks.json or parts record counts via generated plugin or symlinked install record, never lookalikes or plain files", (t) => {
  const { root, homes, engine, snapshot, personalSkillDir, personalAgentFile, copyDir, skillCatalog } = fixture(t);
  const dotfiles = path.join(root, "dotfiles-gemini");
  fs.renameSync(homes.gemini, dotfiles);
  fs.symlinkSync(dotfiles, homes.gemini, "junction");

  engine.createProfile("Work");
  engine.deleteProfile("Work");
  write(path.join(homes.gemini, "config.json"), JSON.stringify({ plugins: { "pd-work": { enabled: true }, "pd-lookalike": { enabled: true } } }));
  write(path.join(personalSkillDir, "SKILL.md"), markdown("skill", SKILL));
  write(personalAgentFile, markdown("subagent", AGENT));
  writeCopy(copyDir, { hooksFile: false, partsRecord: false });

  const lookalike = path.join(homes.gemini, "plugins", "pd-lookalike");
  write(path.join(lookalike, "skills", SKILL, "SKILL.md"), markdown("skill", SKILL));
  write(path.join(lookalike, "agents", AGENT, "agent.md"), markdown("subagent", AGENT));
  write(path.join(lookalike, "plugin.json"), JSON.stringify({ name: "pd-lookalike" }));
  // Give pd-file a generated-plugin tie so only the directory check keeps the plain file out of loadedPlugins.
  const plainFileTie = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-file");
  fs.mkdirSync(plainFileTie, { recursive: true });
  write(path.join(homes.gemini, "plugins", "pd-file"), "not a directory\n");
  // Wrong entry kinds must not qualify as Packdeck ties: a plain file in generated/ or a directory named .packdeck-parts.json.
  write(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-genfile"), "not a directory\n");
  write(path.join(homes.gemini, "plugins", "pd-genfile", "plugin.json"), JSON.stringify({ name: "pd-genfile" }));
  fs.mkdirSync(path.join(homes.gemini, "plugins", "pd-partsdir", PARTS_RECORD), { recursive: true });
  write(path.join(homes.gemini, "plugins", "pd-partsdir", "plugin.json"), JSON.stringify({ name: "pd-partsdir" }));
  const discovered = loadedPlugins(homes.packdeck, homes, engine.status().profiles).plugins.map((plugin) => plugin.slug);
  assert.equal(discovered.includes("pd-file"), false, "plain file pd-file must not be returned by loadedPlugins even with a generated plugin tie");
  assert.equal(discovered.includes("pd-genfile"), false, "plain file in generated/ must not tie pd-genfile");
  assert.equal(discovered.includes("pd-partsdir"), false, "directory named .packdeck-parts.json must not tie pd-partsdir");

  const stateSummary = () => {
    const snap = snapshot();
    const skillDup = buildSkillDuplicateMap(snap.dedupe, skillCatalog(), engine.status().profiles).get(`installed:gemini:${SKILL}`);
    const agentRow = snap.subagents.find((item) => item.name === AGENT);
    return {
      dups: snap.dedupe.activeDuplicates.map((item) => `${item.harness}:${item.kind}:${/pd-work/.test(item.detail)}`).sort(),
      skillStatus: skillDup?.status ?? "unique",
      agentStatus: agentRow?.duplicateStatus.status ?? "unique",
      warnings: snap.dedupe.warnings.filter((w) => w.path?.includes("pd-file")),
    };
  };

  assert.deepEqual(stateSummary(), { dups: [], skillStatus: "unique", agentStatus: "unique", warnings: [] });

  const generated = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  fs.mkdirSync(generated, { recursive: true });
  assert.deepEqual(stateSummary(), {
    dups: ["antigravity:agent:true", "antigravity:skill:true"],
    skillStatus: "active-duplicate",
    agentStatus: "active-duplicate",
    warnings: [],
  }, "generated plugin ties pd-work");

  fs.rmSync(generated, { recursive: true, force: true });
  assert.deepEqual(stateSummary(), { dups: [], skillStatus: "unique", agentStatus: "unique", warnings: [] }, "nothing ties pd-work once generated plugin is gone");

  const { key, custody } = grokCustodyOf(homes.packdeck, copyDir);
  assert.ok(custody);
  saveState(homes.packdeck, { ...loadState(homes.packdeck), antigravityCopies: { [key]: custody } });
  assert.deepEqual(stateSummary(), {
    dups: ["antigravity:agent:true", "antigravity:skill:true"],
    skillStatus: "active-duplicate",
    agentStatus: "active-duplicate",
    warnings: [],
  }, "install record ties pd-work through the symlinked home");
});

test("former copy in Packdeck's antigravity-skills layout lists real skills, skips command-skills, honors skills.json exclude, and scans agents without manifest agents", (t) => {
  const { homes, engine, snapshot, personalSkillDir, personalAgentFile, copyDir } = fixture(t);
  engine.createProfile("Work");
  engine.renameProfile("Work", "Daily");
  write(path.join(homes.gemini, "config.json"), JSON.stringify({ plugins: { "pd-work": { enabled: true } } }));
  writeCopy(copyDir, {
    skillsDir: "antigravity-skills",
    hooksFile: false,
    manifestAgents: false,
    commandSkill: "daily-check",
  });
  write(path.join(personalSkillDir, "SKILL.md"), markdown("skill", SKILL));
  write(personalAgentFile, markdown("subagent", AGENT));

  const first = snapshot();
  assert.equal(first.skillsLoaded.antigravity?.includes(SKILL), true);
  assert.equal(first.skillsLoaded.antigravity?.includes("daily-check"), false);
  assert.deepEqual(first.dedupe.activeDuplicates.map((item) => item.kind).sort(), ["agent", "skill"]);
  assert.equal(first.subagents.find((item) => item.name === AGENT)?.duplicateStatus.status, "active-duplicate");

  // Excluding the skill folder in Antigravity's skills.json removes it from skillsLoaded even with the personal copy removed.
  fs.rmSync(personalSkillDir, { recursive: true, force: true });
  write(path.join(homes.gemini, "skills.json"), JSON.stringify({ exclude: [SKILL] }));
  assert.equal(snapshot().skillsLoaded.antigravity?.includes(SKILL), false);

  if (process.platform !== "win32") {
    // Backslash-separated skill roots in plugin.json must resolve through resolveManifestSubpath just like agent routes.
    write(path.join(homes.gemini, "skills.json"), "{}");
    write(path.join(copyDir, "plugin.json"), JSON.stringify({
      name: "pd-work",
      skills: [".\\antigravity-skills\\"],
    }));
    assert.equal(snapshot().skillsLoaded.antigravity?.includes(SKILL), true);
  }
});

test("markAgentPluginDuplicates upgrades shadowed agents, merges active duplicates in sorted order, and ignores non-former, non-Antigravity, realpath-only, off, or library agents", () => {
  const file = "/home/user/.gemini/agents/release-reviewer/agent.md";
  const aliasFile = "/home/user/.claude/agents/release-reviewer.md";
  const makeAgent = (overrides: Partial<AgentRecord>): AgentRecord => ({
    id: "agent:installed:gemini:release-reviewer",
    name: AGENT,
    sourceKind: "installed",
    sourceFile: file,
    agentKind: "agent",
    rootId: "gemini",
    packId: "installed:gemini",
    relativePath: "agents/release-reviewer/agent.md",
    sha256: "abc",
    isSymlink: false,
    harnesses: ["antigravity"],
    states: [{ harness: "antigravity", status: "on", canToggle: true, mode: "quarantine" }],
    duplicateStatus: { status: "unique" },
    ...overrides,
  });
  const overlap: DedupeOverlap = {
    classification: "active-duplicate",
    harness: "antigravity",
    kind: "agent",
    name: AGENT,
    items: [
      { id: "root:gemini:agent:release-reviewer", kind: "agent", name: AGENT, root: "gemini", sourceKind: "root", path: file, identity: { realPath: aliasFile, sha256: "abc", isSymlink: false } },
      { id: "published:pd-work:agent:release-reviewer", kind: "agent", name: AGENT, root: "published:pd-work", sourceKind: "profile", slug: "pd-work", path: "/home/user/.gemini/plugins/pd-work/agents/release-reviewer/agent.md", identity: { realPath: "/home/user/.gemini/plugins/pd-work/agents/release-reviewer/agent.md", sha256: "abc", isSymlink: false } },
    ],
    sameContent: true,
    sameRealPath: false,
    detail: "The copy of pd-work installed in Antigravity still carries agent release-reviewer while Antigravity also loads it from gemini; Packdeck leaves that copy in place",
  };
  const currentProfileOverlap: DedupeOverlap = {
    ...overlap,
    items: [overlap.items[0], { ...overlap.items[1], profileName: "Work" }],
    detail: "Current profile overlap",
  };
  const claudeOverlap: DedupeOverlap = {
    ...overlap,
    harness: "claude",
    detail: "Claude overlap",
  };
  const shadowed = makeAgent({ duplicateStatus: { status: "shadowed", harnesses: ["claude"], detail: "Shadowed by claude" } });
  const merged = makeAgent({
    id: "agent:merged",
    harnesses: ["claude", "antigravity"],
    states: [
      { harness: "claude", status: "on", canToggle: true, mode: "quarantine" },
      { harness: "antigravity", status: "on", canToggle: true, mode: "quarantine" },
    ],
    duplicateStatus: { status: "active-duplicate", harnesses: ["claude"], detail: "Matches other (claude)" },
  });
  const alias = makeAgent({
    id: "agent:alias",
    sourceFile: aliasFile,
    harnesses: ["claude", "grok", "antigravity"],
    states: [
      { harness: "claude", status: "on", canToggle: true, mode: "quarantine" },
      { harness: "grok", status: "on", canToggle: true, mode: "quarantine" },
      { harness: "antigravity", status: "on", canToggle: true, mode: "quarantine" },
    ],
    duplicateStatus: { status: "shadowed", harnesses: ["grok"], detail: "Shadowed by grok" },
  });
  const off = makeAgent({ id: "agent:off", states: [{ harness: "antigravity", status: "quarantined", canToggle: true, mode: "quarantine" }] });
  const library = makeAgent({ id: "agent:lib", sourceKind: "library" });

  const out = markAgentPluginDuplicates([shadowed, merged, alias, off, library], [currentProfileOverlap, claudeOverlap, overlap]);
  assert.deepEqual(out[0].duplicateStatus, {
    status: "active-duplicate",
    harnesses: ["antigravity"],
    detail: overlap.detail,
  });
  assert.deepEqual(out[1].duplicateStatus, {
    status: "active-duplicate",
    harnesses: ["antigravity", "claude"],
    detail: `Matches other (claude); ${overlap.detail}`,
  });
  assert.deepEqual(out[2].duplicateStatus, { status: "shadowed", harnesses: ["grok"], detail: "Shadowed by grok" });
  assert.deepEqual(out[3].duplicateStatus, { status: "unique" });
  assert.deepEqual(out[4].duplicateStatus, { status: "unique" });
});

test("CLI packdeck dedupe --check reports renamed and deleted former copies without hooks.json and ignores disabled copies", (t) => {
  const cli = path.resolve(import.meta.dirname, "..", "src", "cli.ts");
  for (const id of ["renamed", "deleted", "disabled"] as const) {
    const { root, homes, engine, personalSkillDir, personalAgentFile, copyDir } = fixture(t);
    engine.createProfile("Work");
    if (id === "renamed") engine.renameProfile("Work", "Daily");
    else engine.deleteProfile("Work");

    write(path.join(homes.gemini, "config.json"), JSON.stringify({ plugins: { "pd-work": { enabled: id !== "disabled" } } }));
    write(path.join(personalSkillDir, "SKILL.md"), markdown("skill", SKILL));
    write(personalAgentFile, markdown("subagent", AGENT));
    writeCopy(copyDir, { hooksFile: id === "renamed" });
    if (id === "disabled") {
      const foreign = path.join(homes.gemini, "plugins", "pd-lookalike");
      write(path.join(foreign, "skills", SKILL, "SKILL.md"), markdown("skill", SKILL));
      write(path.join(foreign, "agents", AGENT, "agent.md"), markdown("subagent", AGENT));
      write(path.join(foreign, "plugin.json"), '{"name":"pd-lookalike"}\n');
    }

    const env = fileOnlyEnv(root);
    env.PACKDECK_HOME = homes.packdeck;
    const run = spawnSync(process.execPath, [cli, "dedupe", "--check"], { env, encoding: "utf8", timeout: 15000 });
    assert.ifError(run.error);
    const twice = id !== "disabled";
    assert.equal(run.status, twice ? 1 : 0, `${id}: ${run.stdout}${run.stderr}`);
    assert.match(run.stdout, twice ? /^Active duplicates: 2$/m : /^Active duplicates: 0$/m, id);
    if (twice) {
      assert.match(run.stdout, /^  duplicate \[antigravity\/skill\]: .*pd-work.*release-checklist/m, id);
      assert.match(run.stdout, /^  duplicate \[antigravity\/agent\]: .*pd-work.*release-reviewer/m, id);
    }
  }
});

test("looping pd-* symlink does not discard sibling former Antigravity copies", (t) => {
  const { homes, engine, snapshot, personalSkillDir, personalAgentFile, copyDir } = fixture(t);
  engine.createProfile("Work");
  engine.deleteProfile("Work");
  write(path.join(homes.gemini, "config.json"), JSON.stringify({ plugins: { "pd-work": { enabled: true } } }));
  write(path.join(personalSkillDir, "SKILL.md"), markdown("skill", SKILL));
  write(personalAgentFile, markdown("subagent", AGENT));
  writeCopy(copyDir, { hooksFile: false });
  const loop = path.join(homes.gemini, "plugins", "pd-loop");
  fs.symlinkSync(loop, loop);

  // Check outside whileShowing (where isFolder throws on ELOOP), matching CLI dedupe and hooks.
  const dedupe = engine.dedupe({});
  assert.deepEqual(dedupe.activeDuplicates.map((item) => item.kind).sort(), ["agent", "skill"]);
  const snap = snapshot();
  assert.deepEqual(snap.dedupe.activeDuplicates.map((item) => item.kind).sort(), ["agent", "skill"]);
  assert.equal(snap.skillsLoaded.antigravity?.includes(SKILL), true);
  assert.equal(snap.subagents.find((item) => item.name === AGENT)?.duplicateStatus.status, "active-duplicate");
});

test("former copy scan enforces the plugin boundary and skips bad manifest routes while keeping readable items", (t) => {
  const { root, homes, engine, snapshot, personalSkillDir, personalAgentFile, copyDir } = fixture(t);
  engine.createProfile("Work");
  engine.deleteProfile("Work");
  const outsideDir = path.join(root, "outside-root");
  const outsideSkill = write(path.join(outsideDir, "outside-skill", "SKILL.md"), markdown("skill", "outside-skill", "outside body"));
  const outsideAgent = write(path.join(outsideDir, "outside-agent.md"), markdown("subagent", "outside-agent", "outside body"));
  const outsideSecret = write(path.join(outsideDir, "outside-secret.txt"), "do not hash");
  const backslashLink = path.join(copyDir, "agents\\escape.md");

  write(path.join(homes.gemini, "config.json"), JSON.stringify({ plugins: { "pd-work": { enabled: true } } }));
  write(path.join(personalSkillDir, "SKILL.md"), markdown("skill", SKILL));
  write(path.join(homes.gemini, "skills", "outside-skill", "SKILL.md"), markdown("skill", "outside-skill", "outside body"));
  write(personalAgentFile, markdown("subagent", AGENT));
  write(path.join(homes.gemini, "agents", "outside-agent.md"), markdown("subagent", "outside-agent", "outside body"));

  write(path.join(copyDir, "skills", SKILL, "SKILL.md"), markdown("skill", SKILL));
  fs.symlinkSync(outsideSecret, path.join(copyDir, "skills", SKILL, "secret.txt"));
  fs.symlinkSync(path.dirname(outsideSkill), path.join(copyDir, "skills", "outside-skill"));
  write(path.join(copyDir, "agents", AGENT, "agent.md"), markdown("subagent", AGENT));
  fs.symlinkSync(outsideAgent, path.join(copyDir, "agents", "outside-agent.md"));
  if (process.platform !== "win32") {
    // Keep a benign file at the normalized path so only opening checked.full avoids the literal backslash symlink.
    write(path.join(copyDir, "agents", "escape.md"), markdown("subagent", "in-copy-escape", "in copy"));
    fs.symlinkSync(outsideAgent, backslashLink);
  }
  write(path.join(copyDir, "not-a-dir"), "plain file");
  write(path.join(copyDir, "plugin.json"), JSON.stringify({
    name: "pd-work",
    skills: ["./skills/"],
    agents: [
      path.join(outsideDir, "outside-agent.md"),
      "../outside-root/outside-agent.md",
      "agents\\escape.md",
      "./agents/outside-agent.md",
      "./not-a-dir/agent.md",
      `./agents/${AGENT}/agent.md`,
    ],
  }));
  write(path.join(copyDir, PARTS_RECORD), '{"parts":[]}\n');

  const outsideReads: string[] = [];
  const origOpen = fs.openSync;
  const origRead = fs.readFileSync;
  const origReaddir = fs.readdirSync;
  const origRealpath = fs.realpathSync;
  const track = (target: fs.PathLike | number) => {
    if (typeof target !== "string" && !(target instanceof URL)) return;
    const text = String(target);
    let resolved = text;
    try {
      resolved = origRealpath(text);
    } catch {
      // Still match the attempted raw path when a missing or broken target cannot be resolved.
    }
    if (resolved.includes("outside-root")) outsideReads.push(`${text} -> ${resolved}`);
  };
  let manifestSnap: ReturnType<typeof snapshot>;
  let dirSnap: ReturnType<typeof snapshot>;
  let closedChildDedupe: ReturnType<typeof engine.dedupe> | undefined;
  try {
    fs.openSync = ((p: fs.PathLike, ...rest: unknown[]) => { track(p); return origOpen(p, ...(rest as [fs.OpenMode])); }) as typeof fs.openSync;
    fs.readFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => { track(p); return origRead(p, ...(rest as [BufferEncoding])); }) as typeof fs.readFileSync;
    fs.readdirSync = ((p: fs.PathLike, ...rest: unknown[]) => { track(p); return origReaddir(p, ...(rest as [{ encoding: BufferEncoding }])); }) as typeof fs.readdirSync;

    manifestSnap = snapshot();
    write(path.join(copyDir, "plugin.json"), JSON.stringify({ name: "pd-work", skills: ["./skills/"] }));
    dirSnap = snapshot();
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const closedChild = path.join(copyDir, "agents", "closed-child");
      fs.mkdirSync(closedChild, { recursive: true });
      fs.chmodSync(closedChild, 0o000);
      try {
        closedChildDedupe = engine.dedupe({});
      } finally {
        fs.chmodSync(closedChild, 0o755);
      }
    }
  } finally {
    fs.openSync = origOpen;
    fs.readFileSync = origRead;
    fs.readdirSync = origReaddir;
  }

  assert.deepEqual(outsideReads, [], "must not list, open, or read outside files");
  assert.deepEqual(
    manifestSnap.dedupe.activeDuplicates.map((item) => `${item.kind}:${item.name}`).sort(),
    [`agent:${AGENT}`, `skill:${SKILL}`],
  );
  assert.equal(manifestSnap.skillsLoaded.antigravity?.includes(SKILL), true);
  assert.ok(manifestSnap.dedupe.warnings.length > 0);
  assert.deepEqual(
    dirSnap.dedupe.activeDuplicates.map((item) => `${item.kind}:${item.name}`).sort(),
    [`agent:${AGENT}`, `skill:${SKILL}`],
  );
  if (closedChildDedupe) {
    assert.deepEqual(
      closedChildDedupe.activeDuplicates.map((item) => `${item.kind}:${item.name}`).sort(),
      [`agent:${AGENT}`, `skill:${SKILL}`],
    );
  }
});

test("former copy skills and subagents follow Antigravity manifest validity, disabled flag, load order, and alternate manifest names", (t) => {
  for (const mode of ["missing", "invalid", "disabled", "disabled-overridden", "shadowed-name", "gemini-manifest", "upper-manifest"] as const) {
    const { homes, engine, snapshot, personalSkillDir, personalAgentFile, copyDir } = fixture(t);
    engine.createProfile("Work");
    engine.deleteProfile("Work");
    write(path.join(personalSkillDir, "SKILL.md"), markdown("skill", SKILL));
    write(personalAgentFile, markdown("subagent", AGENT));
    write(path.join(copyDir, "skills", SKILL, "SKILL.md"), markdown("skill", SKILL));
    write(path.join(copyDir, "agents", AGENT, "agent.md"), markdown("subagent", AGENT));
    write(path.join(copyDir, PARTS_RECORD), '{"parts":[]}\n');
    write(path.join(homes.gemini, "config.json"), JSON.stringify({
      plugins: mode === "disabled-overridden" ? { "pd-work": { enabled: true } } : {},
    }));

    if (mode === "invalid") {
      write(path.join(copyDir, "plugin.json"), JSON.stringify({ name: 123 }));
    } else if (mode === "disabled" || mode === "disabled-overridden") {
      write(path.join(copyDir, "plugin.json"), JSON.stringify({ name: "pd-work", disabled: true, skills: ["./skills/"], agents: [`./agents/${AGENT}/agent.md`] }));
    } else if (mode === "shadowed-name") {
      write(path.join(copyDir, "plugin.json"), JSON.stringify({ name: "pd-work", skills: ["./skills/"], agents: [`./agents/${AGENT}/agent.md`] }));
      write(path.join(homes.gemini, "plugins", "aaa-first", "plugin.json"), JSON.stringify({ name: "pd-work" }));
    } else if (mode === "gemini-manifest") {
      write(path.join(copyDir, ".gemini-plugin", "plugin.json"), JSON.stringify({ name: "pd-work", skills: ["./skills/"], agents: [`./agents/${AGENT}/agent.md`] }));
    } else if (mode === "upper-manifest") {
      write(path.join(copyDir, "PLUGIN.JSON"), JSON.stringify({ name: "pd-work", skills: ["./skills/"], agents: [`./agents/${AGENT}/agent.md`] }));
    }

    const expected = mode === "disabled-overridden" || mode === "gemini-manifest" || mode === "upper-manifest";
    const snap = snapshot();
    assert.deepEqual(
      snap.dedupe.activeDuplicates.map((item) => item.kind).sort(),
      expected ? ["agent", "skill"] : [],
      mode,
    );
    assert.equal(snap.subagents.find((item) => item.name === AGENT)?.duplicateStatus.status, expected ? "active-duplicate" : "unique", mode);
  }
});

test("skills.json excludes a former copy skill by its plugin folder name even when the personal copy uses a different folder name", (t) => {
  const { homes, engine, snapshot, copyDir } = fixture(t);
  engine.createProfile("Work");
  engine.deleteProfile("Work");
  const personalDir = path.join(homes.gemini, "skills", "mine");
  write(path.join(personalDir, "SKILL.md"), markdown("skill", "release"));
  writeCopy(copyDir, { skillsDir: "skills", skillName: "release", hooksFile: false });
  write(path.join(homes.gemini, "config.json"), JSON.stringify({ plugins: { "pd-work": { enabled: true } } }));
  write(path.join(homes.gemini, "skills.json"), JSON.stringify({ exclude: ["release"] }));

  const snap = snapshot();
  assert.deepEqual(snap.dedupe.activeDuplicates, []);
  const catalog = [{
    key: "installed:gemini:mine",
    name: "release",
    packId: "installed:gemini",
    skill: { name: "release", directory: personalDir },
    installed: { rootId: "gemini", directory: personalDir },
  } as unknown as CatalogSkill];
  assert.equal(buildSkillDuplicateMap(snap.dedupe, catalog, engine.status().profiles).get("installed:gemini:mine"), undefined);

  fs.rmSync(personalDir, { recursive: true, force: true });
  assert.equal(snapshot().skillsLoaded.antigravity?.includes("release") ?? false, false);

  // A different plugin folder (mine) carrying name "release" stays loaded when only folder "release" is excluded.
  const otherCopy = path.join(homes.gemini, "plugins", "pd-other");
  writeCopy(otherCopy, { skillsDir: "skills", skillName: "mine", hooksFile: false });
  write(path.join(otherCopy, "skills", "mine", "SKILL.md"), markdown("skill", "release"));
  write(path.join(homes.gemini, "config.json"), JSON.stringify({ plugins: { "pd-work": { enabled: true }, "pd-other": { enabled: true } } }));
  assert.equal(snapshot().skillsLoaded.antigravity?.includes("release"), true);
});

test("tied former-copy symlink outside plugins/ is not scanned even when config.json enables it", (t) => {
  const { root, homes, engine, snapshot, personalSkillDir, personalAgentFile, copyDir } = fixture(t);
  engine.createProfile("Work");
  engine.deleteProfile("Work");
  const outsideCopy = path.join(root, "outside-pd-work");
  writeCopy(outsideCopy, { hooksFile: false });
  fs.mkdirSync(path.dirname(copyDir), { recursive: true });
  fs.symlinkSync(outsideCopy, copyDir, "junction");
  write(path.join(homes.gemini, "config.json"), JSON.stringify({ plugins: { "pd-work": { enabled: true } } }));
  write(path.join(personalSkillDir, "SKILL.md"), markdown("skill", SKILL));
  write(personalAgentFile, markdown("subagent", AGENT));

  const outsideReads: string[] = [];
  const origOpen = fs.openSync;
  const origRead = fs.readFileSync;
  const origReaddir = fs.readdirSync;
  const origRealpath = fs.realpathSync;
  const track = (target: fs.PathLike | number) => {
    if (typeof target !== "string" && !(target instanceof URL)) return;
    const text = String(target);
    let resolved = text;
    try {
      resolved = origRealpath(text);
    } catch {
      // Still match the attempted raw path when a missing or broken target cannot be resolved.
    }
    if (resolved.includes("outside-pd-work") || text.includes("outside-pd-work")) outsideReads.push(`${text} -> ${resolved}`);
  };
  let snap: ReturnType<typeof snapshot>;
  try {
    fs.openSync = ((p: fs.PathLike, ...rest: unknown[]) => { track(p); return origOpen(p, ...(rest as [fs.OpenMode])); }) as typeof fs.openSync;
    fs.readFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => { track(p); return origRead(p, ...(rest as [BufferEncoding])); }) as typeof fs.readFileSync;
    fs.readdirSync = ((p: fs.PathLike, ...rest: unknown[]) => { track(p); return origReaddir(p, ...(rest as [{ encoding: BufferEncoding }])); }) as typeof fs.readdirSync;
    snap = snapshot();
    engine.dedupe({});
    engine.hooks({});
  } finally {
    fs.openSync = origOpen;
    fs.readFileSync = origRead;
    fs.readdirSync = origReaddir;
  }
  assert.deepEqual(outsideReads, [], "hook-free outside symlink must not be opened, read, or listed by dedupe or hooks");
  assert.deepEqual(snap.dedupe.activeDuplicates, []);
  assert.equal(snap.subagents.find((item) => item.name === AGENT)?.duplicateStatus.status, "unique");
});

test("unreadable skills.json warns outside whileShowing without aborting unrelated CLI reports", (t) => {
  const { homes, engine, personalSkillDir, personalAgentFile, copyDir } = fixture(t);
  engine.createProfile("Work");
  engine.deleteProfile("Work");
  write(path.join(homes.gemini, "config.json"), JSON.stringify({ plugins: { "pd-work": { enabled: true } } }));
  writeCopy(copyDir, { hooksFile: false });
  write(path.join(personalSkillDir, "SKILL.md"), markdown("skill", SKILL));
  write(personalAgentFile, markdown("subagent", AGENT));

  for (const blank of ["", "  \n\t "]) {
    write(path.join(homes.gemini, "skills.json"), blank);
    const blankReport = engine.dedupe({});
    assert.deepEqual(blankReport.activeDuplicates.map((item) => item.kind).sort(), ["agent", "skill"]);
    assert.equal(blankReport.warnings.some((warning) => warning.path?.endsWith("skills.json")), false);
  }

  write(path.join(homes.gemini, "skills.json"), "MYSECRET");
  const report = engine.dedupe({});
  assert.deepEqual(report.activeDuplicates.map((item) => item.kind), ["agent"]);
  const warning = report.warnings.find((entry) => entry.path?.endsWith("skills.json"));
  assert.ok(warning);
  assert.equal(warning.message.includes("MYSECRET"), false);
  assert.match(warning.message, /invalid JSON/);

  const skillsFile = path.join(homes.gemini, "skills.json");
  fs.unlinkSync(skillsFile);
  fs.symlinkSync(path.join(homes.gemini, "missing-skills.json"), skillsFile);
  const danglingReport = engine.dedupe({});
  assert.deepEqual(danglingReport.activeDuplicates.map((item) => item.kind), ["agent"]);
  assert.equal(danglingReport.clean, false);
  assert.ok(danglingReport.warnings.some((entry) => entry.path === skillsFile));
});

test("command record paths stay local to each former copy and reject escaping or symlinked records", (t) => {
  const { root, homes, engine, snapshot, copyDir } = fixture(t);
  const dotfiles = path.join(root, "dotfiles-gemini");
  fs.renameSync(homes.gemini, dotfiles);
  fs.symlinkSync(dotfiles, homes.gemini, "junction");

  engine.createProfile("Work");
  engine.deleteProfile("Work");
  writeCopy(copyDir, { skillsDir: "antigravity-skills", skillName: "alpha", hooksFile: false });
  write(path.join(copyDir, COMMANDS_RECORD), JSON.stringify({
    commands: [
      { skillFile: "../pd-work/antigravity-skills/alpha/SKILL.md" },
      { skillFile: "../pd-other/antigravity-skills/beta/SKILL.md" },
    ],
  }));
  const otherCopy = path.join(homes.gemini, "plugins", "pd-other");
  writeCopy(otherCopy, { skillsDir: "antigravity-skills", skillName: "beta", hooksFile: false });
  const outsideRecord = write(path.join(root, "outside-commands.json"), JSON.stringify({
    commands: [{ skillFile: "antigravity-skills/beta/SKILL.md" }],
  }));
  fs.symlinkSync(outsideRecord, path.join(otherCopy, COMMANDS_RECORD));
  // Regular command record under a linked Antigravity home must still hide its own translated command skill.
  const linkedCopy = path.join(homes.gemini, "plugins", "pd-linked");
  writeCopy(linkedCopy, { skillsDir: "antigravity-skills", skillName: "gamma", hooksFile: false });
  write(path.join(linkedCopy, COMMANDS_RECORD), JSON.stringify({
    commands: [{ skillFile: "antigravity-skills/gamma/SKILL.md" }],
  }));
  write(path.join(homes.gemini, "config.json"), JSON.stringify({ plugins: { "pd-work": { enabled: true }, "pd-other": { enabled: true }, "pd-linked": { enabled: true } } }));

  const snap = snapshot();
  const loaded = snap.skillsLoaded.antigravity ?? [];
  assert.equal(loaded.includes("alpha"), true);
  assert.equal(loaded.includes("beta"), true);
  assert.equal(loaded.includes("gamma"), false);
  assert.ok(snap.dedupe.warnings.some((warning) => warning.path?.endsWith(COMMANDS_RECORD) && warning.message.includes("symlink")));
  assert.equal(engine.dedupe({}).clean, false);
});

for (const route of ["portable", "absolute"]) {
  test(`former copy Library notices follow the manifest check for ${route} skills and agent paths`, {
    skip: process.platform === "win32" || process.getuid?.() === 0,
  }, (t) => {
    const { homes, engine, snapshot, copyDir } = fixture(t);
    engine.createProfile("Work");
    engine.deleteProfile("Work");
    write(path.join(homes.gemini, "config.json"), JSON.stringify({ plugins: { "pd-work": { enabled: true } } }));
    writeCopy(copyDir, { agentRel: "agents/review.md" });
    const portable = route === "portable";
    const skills = portable ? `skills\\${SKILL}` : path.join(copyDir, "skills", SKILL);
    const agent = portable ? "agents\\review.md" : path.join(copyDir, "agents", "review.md");
    write(path.join(copyDir, "plugin.json"), JSON.stringify({ name: "pd-work", skills: [skills], agents: [agent] }));
    const folders = [path.join(copyDir, "agents"), path.join(copyDir, "skills")];
    let snap: ReturnType<typeof snapshot>;
    try {
      for (const folder of folders) fs.chmodSync(folder, 0o000);
      snap = snapshot();
    } finally {
      for (const folder of folders) fs.chmodSync(folder, 0o755);
    }
    const { dedupe, unopenedFolders } = snap;
    for (const rel of [skills, agent]) {
      const at = path.resolve(copyDir, rel);
      const message = portable ? `${at} could not be opened (EACCES)` : `${rel} points outside ${copyDir}`;
      assert.ok(dedupe.warnings.some((warning) => warning.path === at && warning.message === message), message);
    }
    assert.deepEqual(unopenedFolders.sort((a, b) => a.path.localeCompare(b.path)),
      portable ? folders.map((folder) => ({ path: folder, code: "EACCES", profilePlugin: true })) : [],
      `Library notices for ${route} paths`);
  });
}

test("incomplete former copy scan warns and marks dedupe not clean while keeping readable siblings", (t) => {
  const { root, homes, engine, snapshot, personalSkillDir, personalAgentFile, copyDir } = fixture(t);
  engine.createProfile("Work");
  engine.deleteProfile("Work");
  write(path.join(homes.gemini, "config.json"), JSON.stringify({ plugins: { "pd-work": { enabled: true } } }));
  writeCopy(copyDir, { hooksFile: false });
  write(path.join(personalSkillDir, "SKILL.md"), markdown("skill", SKILL));
  write(personalAgentFile, markdown("subagent", AGENT));

  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const badSkill = write(path.join(copyDir, "skills", "unreadable-skill", "SKILL.md"), markdown("skill", "unreadable-skill"));
    const closedSub = path.join(copyDir, "skills", "closed-sub");
    fs.mkdirSync(closedSub, { recursive: true });
    fs.chmodSync(badSkill, 0o000);
    fs.chmodSync(closedSub, 0o000);
    try {
      const report = engine.dedupe({});
      assert.equal(report.clean, false);
      assert.deepEqual(report.activeDuplicates.map((item) => item.kind).sort(), ["agent", "skill"]);
      assert.ok(report.warnings.some((warning) => warning.path === badSkill));
      assert.ok(report.warnings.some((warning) => warning.path === closedSub));
      assert.deepEqual(snapshot().unopenedFolders, [{ path: closedSub, code: "EACCES", profilePlugin: true }], "the Library names the closed folder, not the unreadable file");

      // Remove personal copies so activeDuplicates is empty and only the incomplete-scan warnings can keep clean false.
      fs.rmSync(personalSkillDir, { recursive: true, force: true });
      fs.rmSync(path.dirname(personalAgentFile), { recursive: true, force: true });
      const warningOnly = engine.dedupe({});
      assert.deepEqual(warningOnly.activeDuplicates, []);
      assert.equal(warningOnly.zeroActiveDuplicates, true);
      assert.equal(warningOnly.clean, false);
      assert.ok(warningOnly.warnings.some((warning) => warning.path === badSkill));
      assert.ok(warningOnly.warnings.some((warning) => warning.path === closedSub));
    } finally {
      fs.chmodSync(badSkill, 0o644);
      fs.chmodSync(closedSub, 0o755);
    }
  } else {
    fs.rmSync(personalSkillDir, { recursive: true, force: true });
    fs.rmSync(path.dirname(personalAgentFile), { recursive: true, force: true });
  }

  const badCopy = path.join(homes.gemini, "plugins", "pd-broken");
  write(path.join(badCopy, "plugin.json"), "{broken");
  write(path.join(badCopy, PARTS_RECORD), '{"parts":[]}\n');
  const invalidReport = engine.dedupe({});
  assert.deepEqual(invalidReport.activeDuplicates, []);
  assert.equal(invalidReport.zeroActiveDuplicates, true);
  assert.equal(invalidReport.clean, false);
  const brokenWarning = invalidReport.warnings.find((warning) => warning.path === badCopy);
  assert.ok(brokenWarning);
  assert.match(brokenWarning.message, /pd-broken.*Invalid JSON in plugin\.json/);

  const cli = path.resolve(import.meta.dirname, "..", "src", "cli.ts");
  const env = fileOnlyEnv(root);
  env.PACKDECK_HOME = homes.packdeck;
  const run = spawnSync(process.execPath, [cli, "dedupe", "--check"], { env, encoding: "utf8", timeout: 15000 });
  assert.ifError(run.error);
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /warning\s+\[unreadable-path\]: .*pd-broken.*Invalid JSON in plugin\.json/);

  fs.rmSync(badCopy, { recursive: true, force: true });
  fs.rmSync(path.join(copyDir, "skills", "unreadable-skill"), { recursive: true, force: true });
  fs.rmSync(path.join(copyDir, "skills", "closed-sub"), { recursive: true, force: true });
  const repaired = engine.dedupe({});
  assert.deepEqual(repaired.activeDuplicates, []);
  assert.deepEqual(repaired.warnings, []);
  assert.equal(repaired.clean, true);
});

test("a former copy needs the 1.1.0 schema in the selected manifest, not in an ignored root manifest", (t) => {
  const { homes, engine, copyDir } = fixture(t);
  engine.createProfile("Work");
  engine.deleteProfile("Work");
  const script = `echo checked`;
  write(path.join(copyDir, "skills", SKILL, "SKILL.md"), markdown("skill", SKILL));
  write(path.join(copyDir, "plugin.json"), JSON.stringify({
    name: "pd-work",
    $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
  }));
  const preferred = path.join(copyDir, ".gemini-plugin", "plugin.json");
  write(path.join(copyDir, "hooks.json"), JSON.stringify({
    $schema: "https://agent-plugins.org/schemas/1.1.0/hooks.schema.json",
    hooks: {
      Stop: [{ hooks: [{ type: "command", command: script }] }],
    },
  }));
  write(path.join(copyDir, PARTS_RECORD), '{"parts":[]}\n');
  write(path.join(homes.gemini, "config.json"), JSON.stringify({ plugins: { "pd-work": { enabled: true } } }));
  write(path.join(homes.gemini, "hooks.json"), JSON.stringify({
    mine: { enabled: true, Stop: [{ hooks: [{ type: "command", command: script }] }] },
  }));
  write(path.join(homes.gemini, "skills", SKILL, "SKILL.md"), markdown("skill", SKILL));

  const check = (runs: boolean) => {
    const duplicates = engine.dedupe({}).activeDuplicates.map((item) => item.kind).sort();
    assert.deepEqual(duplicates, runs ? ["hook", "skill"] : ["skill"]);
    const settings = engine.hooks({ harness: "antigravity", sourceKind: "installed" });
    assert.deepEqual(settings.map((hook) => hook.duplicateStatus.status), [runs ? "active-duplicate" : "unique"]);
    const rows = engine.loadout().agents.find((agent) => agent.harness === "antigravity")!.entries;
    assert.equal(rows.filter((row) => row.activeOnSession && row.sourceLabel === "gemini/plugins/pd-work/hooks.json").length, runs ? 1 : 0);
  };
  check(true);
  const manifest = { name: "pd-work", skills: ["./skills/"] };
  write(preferred, JSON.stringify(manifest));
  check(false);
  write(preferred, JSON.stringify({ ...manifest, $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json" }));
  check(true);
});
