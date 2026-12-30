import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, packDir } from "../src/paths.ts";
import { agentFolders, closed, emptied, filesOf, inside, passesThrough } from "./agent-folders.ts";
import { readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

function snapshotTree(dir: string): Array<[string, string]> {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true }).map((file) => file.toString()).sort().map((file) => {
    const full = path.join(dir, file);
    const stat = fs.lstatSync(full);
    return [
      file,
      stat.isSymbolicLink() ? `link:${fs.readlinkSync(full)}` : stat.isFile() ? fs.readFileSync(full, "base64") : "directory",
    ];
  });
}

function writeSkill(dir: string, name: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Test ${name}\n---\n\nUse ${name}.\n`);
}

// PACK-395 captain decision (capture=partial): previewing current setup is read-only; saving creates an off profile
// with only representable unique-name items, discloses all local-only omissions, refuses stale digests, and leaves agent settings intact.
test("bounded check: save-current-profile preview is read-only and save enforces representability, omissions, and digest binding", (t) => {
  let cases = 0;
  for (const hasInstalledMcp of [false, true]) {
    for (const hasInstalledHook of [false, true]) {
      for (const hasDuplicateSkill of [false, true]) {
        for (const hasPerAgentSwitch of [false, true]) {
          cases++;
          const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-capture-formal-"));
          t.after(() => fs.rmSync(root, { recursive: true, force: true }));
          const claude = path.join(root, "claude");
          const codex = path.join(root, "codex");
          const gemini = path.join(root, "gemini");
          const grok = path.join(root, "grok");
          for (const dir of [claude, codex, gemini, grok]) fs.mkdirSync(dir, { recursive: true });
          const claudeSkills = path.join(claude, "skills");
          const codexSkills = path.join(codex, "skills");
          writeSkill(path.join(claudeSkills, "tdd"), "tdd");
          writeSkill(path.join(claudeSkills, "review"), "review");
          if (hasDuplicateSkill) writeSkill(path.join(codexSkills, "tdd"), "tdd");

          const claudeSettings: Record<string, unknown> = {};
          if (hasInstalledHook) {
            claudeSettings.hooks = {
              PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo hi" }] }],
            };
          }
          if (hasInstalledMcp) {
            claudeSettings.mcpServers = {
              localSecretServer: { command: "node", args: ["server.js"], env: { API_KEY: "secret-token" } },
            };
          }
          fs.writeFileSync(path.join(claude, "settings.json"), JSON.stringify(claudeSettings, null, 2) + "\n");

          const homes = {
            packdeck: path.join(root, "packdeck"),
            claude,
            codex,
            gemini,
            grok,
            skillRoots: [
              { id: "claude", path: claudeSkills, harnesses: ["claude"], configHarnesses: ["claude"] },
              { id: "codex", path: codexSkills, harnesses: ["codex"], configHarnesses: ["codex"] },
            ],
          };
          const api = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }));
          if (hasPerAgentSwitch) {
            // Save a per-agent override in switches.json directly via engine skill switch API.
            fs.writeFileSync(
              path.join(homes.packdeck, "switches.json"),
              JSON.stringify([{ packId: "installed:claude", name: "review", enabled: false, harness: "codex" }], null, 2) + "\n",
            );
          }

          const beforePackdeck = snapshotTree(homes.packdeck);
          const beforeAgents = [claude, codex, gemini, grok].map(snapshotTree);

          const preview = api["packdeck.profile.capture.preview"]();
          // Preview must be strictly read-only.
          assert.deepEqual(snapshotTree(homes.packdeck), beforePackdeck, `preview mutated packdeck in case ${cases}`);
          assert.deepEqual([claude, codex, gemini, grok].map(snapshotTree), beforeAgents, `preview mutated agents in case ${cases}`);

          // Representable skills are included with unique link names only.
          const includedSkillNames = preview.included.filter((i) => i.kind === "skill").map((i) => i.name).sort();
          assert.deepEqual(includedSkillNames, ["review", "tdd"]);
          // Installed MCP servers and installed hooks must never enter included members.
          assert.equal(preview.included.some((i) => i.kind === "mcp" && i.sourceKind === "installed"), false);
          assert.equal(preview.included.some((i) => i.kind === "hook" && i.sourceKind === "installed"), false);

          const reasons = new Set(preview.omitted.map((item) => item.reason));
          assert.equal(reasons.has("installed-mcp"), hasInstalledMcp, `installed-mcp mismatch in case ${cases}`);
          assert.equal(reasons.has("installed-hook"), hasInstalledHook, `installed-hook mismatch in case ${cases}`);
          assert.equal(reasons.has("duplicate-skill-name"), hasDuplicateSkill, `duplicate-skill-name mismatch in case ${cases}`);
          assert.equal(reasons.has("per-agent-switch"), hasPerAgentSwitch, `per-agent-switch mismatch in case ${cases}`);

          // Missing, malformed, or stale digests must be refused without mutating profiles or agent settings.
          assert.throws(
            () => api["packdeck.profile.capture.save"]({ name: "Captured" }),
            /64-character digest/,
          );
          assert.throws(
            () => api["packdeck.profile.capture.save"]({ name: "Captured", digest: "not-a-digest" }),
            /64-character digest/,
          );
          assert.throws(
            () => api["packdeck.profile.capture.save"]({ name: "Captured", digest: "0".repeat(64) }),
            /changed since this preview/,
          );
          assert.deepEqual([claude, codex, gemini, grok].map(snapshotTree), beforeAgents);

          // Valid save creates an off profile with exact previewed members and leaves agent settings untouched.
          const saved = api["packdeck.profile.capture.save"]({ name: "Captured", digest: preview.digest });
          assert.equal(saved.profile.name, "Captured");
          assert.equal(saved.profile.on, false);
          assert.deepEqual(saved.profile.members, preview.members);
          assert.deepEqual([claude, codex, gemini, grok].map(snapshotTree), beforeAgents, `save mutated agents in case ${cases}`);
        }
      }
    }
  }
  assert.equal(cases, 16);
});

test("save-current-profile refuses empty capture and invalid or colliding names", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-capture-empty-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const claude = path.join(root, "claude");
  fs.mkdirSync(claude, { recursive: true });
  const homes = {
    packdeck: path.join(root, "packdeck"),
    claude,
    codex: path.join(root, "codex"),
    gemini: path.join(root, "gemini"),
    grok: path.join(root, "grok"),
    skillRoots: [{ id: "claude", path: path.join(claude, "skills"), harnesses: ["claude"], configHarnesses: ["claude"] }],
  };
  const api = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }));
  const preview = api["packdeck.profile.capture.preview"]();
  assert.equal(preview.members.length, 0);
  assert.throws(() => api["packdeck.profile.capture.save"]({ name: "Empty", digest: preview.digest }), /No supported active items/);
  assert.throws(() => api["packdeck.profile.capture.save"]({ name: "   ", digest: preview.digest }), /Enter a profile name/);
  assert.throws(() => api["packdeck.profile.capture.save"]({ name: "Bad\nName", digest: preview.digest }), /is not a profile name/);

  // Adding a new installed skill after an earlier scan still saves cleanly when previewed and captured.
  writeSkill(path.join(claude, "skills", "first"), "first");
  api["packdeck.scan"]();
  writeSkill(path.join(claude, "skills", "later"), "later");
  const refreshed = api["packdeck.profile.capture.preview"]();
  assert.deepEqual(refreshed.included.map((item) => item.name).sort(), ["first", "later"]);
  const saved = api["packdeck.profile.capture.save"]({ name: "After Scan", digest: refreshed.digest });
  assert.equal(saved.profile.on, false);
  assert.equal(saved.profile.members.length, 2);
});

const skipClosed = readsEverything || passesThrough;
const ALL_AGENT_FOLDERS = [
  ".claude", ".agents", ".codex", ".grok", ".gemini", ".gemini/config",
  ".cursor", ".pi", ".pi/agent", ".copilot", ".kimi", ".kimi-code",
  ".config", ".config/agents", ".config/opencode",
];

// Intent: whichever agent folder or subfolder cannot be opened, or is found empty after Packdeck wrote in it,
// previewing and saving what is on now stays read-only on preview, includes every supported active item outside the
// unavailable folder, names the unavailable folder in preview and save effects, preserves saved inventories for unavailable
// folders, and invalidates digests when availability changes.
test("bounded check: save-current-profile works beside closed agent folders, linked folders, closed subfolders and emptied folders", { skip: skipClosed }, (t) => {
  const buildWorld = (linked?: string) => {
    const world = agentFolders(t);
    const { home, homes, engine, write, skill } = world;
    skill(".claude/skills/secret/inner", "Hidden when secret closes");
    write(".claude/agents/reviewer-dir/agent.md", "---\nname: reviewer-dir\ndescription: Nested subagent\n---\n\nCheck.\n");
    write(".cursor/hooks/check.sh", "#!/bin/sh\necho ok\n");
    write(".cursor/commands/ship.md", "---\ndescription: Ship\n---\n\nShip.\n");
    skill("team/skills/sprint-notes", "Team sprint notes");
    if (linked) {
      fs.mkdirSync(path.dirname(path.join(home, "dotfiles", linked)), { recursive: true });
      fs.renameSync(path.join(home, linked), path.join(home, "dotfiles", linked));
      fs.symlinkSync(path.join(home, "dotfiles", linked), path.join(home, linked));
    }
    const { id } = engine.add(path.join(home, "team"));
    engine.createProfile("Daily");
    engine.addToProfile("Daily", id);
    engine.on("Daily");
    engine.scan();
    return { ...world, homes };
  };

  // Baseline with every folder open: map each included item to its root folder so closed expectations are derived cleanly.
  const openControl = (() => {
    const { home, engine } = buildWorld();
    const preview = engine.previewCurrentStateProfile();
    return { home, preview };
  })();

  const packFolder: Record<string, string> = {
    "installed:claude": ".claude",
    "installed:agents": ".agents",
    "installed:codex": ".codex",
    "installed:grok": ".grok",
    "installed:gemini": ".gemini/config",
    "installed:cursor": ".cursor",
    "installed:pi": ".pi/agent",
    "installed:copilot": ".copilot",
    "installed:kimi": ".kimi",
    "installed:kimi-code": ".kimi-code",
    "installed:config-agents": ".config/agents",
    "installed:opencode": ".config/opencode",
  };

  const cases: Array<{ label: string; shut: string; hidden?: string; linked?: string; emptied?: true; excludedSubpath?: string }> = [
    ...ALL_AGENT_FOLDERS.map((folder) => ({ label: `closed agent ${folder}`, shut: folder })),
    { label: "linked agent .codex into closed dotfiles", shut: ".codex", hidden: "dotfiles", linked: ".codex" },
    { label: "closed skill subfolder .claude/skills/secret", shut: ".claude/skills/secret", excludedSubpath: "secret/inner" },
    { label: "closed subagent subfolder .claude/agents/reviewer-dir", shut: ".claude/agents/reviewer-dir", excludedSubpath: "agents/reviewer-dir/agent.md" },
    { label: "closed hook subfolder .cursor/hooks", shut: ".cursor/hooks" },
    { label: "closed command subfolder .cursor/commands", shut: ".cursor/commands", excludedSubpath: "ship.md" },
    ...[".claude", ".codex", ".grok", ".gemini/config"].map((folder) => ({ label: `emptied agent ${folder}`, shut: folder, emptied: true as const })),
  ];
  assert.equal(cases.length, 24);

  for (const c of cases) {
    const { home, homes, engine } = buildWorld(c.linked);
    const hidePath = path.join(home, c.hidden ?? c.shut);
    const namedPath = path.join(home, c.shut);
    const openPreviewBefore = engine.previewCurrentStateProfile();
    const codexPackFile = path.join(packDir(homes.packdeck, "installed:codex"), "pack.json");
    const claudePackFile = path.join(packDir(homes.packdeck, "installed:claude"), "pack.json");
    const savedPacksBefore = new Map(
      [codexPackFile, claudePackFile].filter((f) => fs.existsSync(f)).map((f) => [f, fs.readFileSync(f, "utf8")]),
    );

    const wrap = c.emptied ? emptied : closed;
    let closedPreview!: ReturnType<typeof engine.previewCurrentStateProfile>;
    wrap([hidePath], () => {
      const beforePackdeck = snapshotTree(homes.packdeck);
      const beforeFiles = filesOf(home, [c.hidden ?? c.shut]);
      closedPreview = engine.previewCurrentStateProfile();

      assert.deepEqual(snapshotTree(homes.packdeck), beforePackdeck, `${c.label}: preview mutated packdeck`);
      assert.deepEqual(filesOf(home, [c.hidden ?? c.shut]), beforeFiles, `${c.label}: preview mutated agent files`);

      const expectedReason = c.emptied ? "emptied-folder" : "unopened-folder";
      const folderOmissions = closedPreview.omitted.filter((item) => item.reason === "unopened-folder" || item.reason === "emptied-folder");
      assert.deepEqual(
        folderOmissions.map((item) => [item.reason, item.kind, item.name]),
        [[expectedReason, "folder", namedPath]],
        `${c.label}: omitted folders`,
      );
      assert.ok(
        c.emptied ? folderOmissions[0].detail.includes(`Packdeck found ${namedPath} empty`) : folderOmissions[0].detail.includes(`Packdeck could not open ${namedPath} (EACCES)`),
        `${c.label}: detail ${folderOmissions[0].detail}`,
      );

      const expectedMembers = openControl.preview.members.filter((member) => {
        const folder = packFolder[member.packId];
        if (!folder) return true;
        if (inside(folder, [c.shut])) return false;
        if (c.excludedSubpath) {
          if (member.relativePath === c.excludedSubpath) return false;
          if (member.memberId?.endsWith(`:${c.excludedSubpath}`)) return false;
        }
        return true;
      });
      assert.deepEqual(closedPreview.members, expectedMembers, `${c.label}: included members`);

      assert.throws(() => engine.saveCurrentStateProfile("Stale Open", openPreviewBefore.digest), /changed since this preview/, `${c.label}: open digest refused`);

      const saved = engine.saveCurrentStateProfile("Saved Beside Closed", closedPreview.digest);
      assert.equal(saved.profile.on, false, c.label);
      assert.deepEqual(saved.profile.members, closedPreview.members, c.label);
      assert.deepEqual(saved.effects, [folderOmissions[0].detail], `${c.label}: save effects`);
      assert.deepEqual(filesOf(home, [c.hidden ?? c.shut]), beforeFiles, `${c.label}: save mutated agent files`);
    });

    for (const [file, content] of savedPacksBefore) {
      if ((file === codexPackFile && inside(".codex", [c.shut])) || (file === claudePackFile && inside(".claude", [c.shut]))) {
        assert.equal(fs.readFileSync(file, "utf8"), content, `${c.label}: preserved ${path.basename(path.dirname(file))}`);
      }
    }

    assert.throws(() => engine.saveCurrentStateProfile("Stale Closed", closedPreview.digest), /changed since this preview/, `${c.label}: closed digest refused after reopen`);
  }
});

// Intent: when no supported active items remain outside a closed or emptied folder, saving refuses with a sentence
// naming that folder; broken settings outside a closed folder still refuse naming the file.
test("save-current-profile refuses naming the unavailable folder when nothing else is active, and still refuses broken settings outside closed folders", { skip: skipClosed }, (t) => {
  for (const mode of ["closed", "emptied"] as const) {
    const home = scratchFolder(t, `packdeck-capture-only-${mode}-`);
    const homes = defaultHomes(home);
    fs.mkdirSync(path.join(homes.claude, "skills"), { recursive: true });
    writeSkill(path.join(homes.claude, "skills/only-skill"), "only-skill");
    fs.writeFileSync(path.join(homes.claude, "settings.json"), "{}\n");
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
    if (mode === "emptied") {
      engine.scan();
      engine.createProfile("Seed");
      engine.addToProfile("Seed", "installed:claude", "only-skill");
      engine.on("Seed");
      engine.off("Seed");
    }
    const wrap = mode === "emptied" ? emptied : closed;
    wrap([homes.claude], () => {
      const preview = engine.previewCurrentStateProfile();
      assert.equal(preview.members.length, 0);
      assert.equal(preview.omitted.some((item) => item.name === homes.claude), true);
      assert.throws(
        () => engine.saveCurrentStateProfile("Empty Capture", preview.digest),
        (err: Error) => err.message.includes("No supported active items") && err.message.includes(homes.claude) && (mode === "emptied" ? err.message.includes("empty") : err.message.includes("EACCES")),
      );
    });
  }

  // A corrupt settings.json in an open agent folder must not be swallowed while another folder is closed.
  const home = scratchFolder(t, "packdeck-capture-corrupt-");
  const homes = defaultHomes(home);
  fs.mkdirSync(path.join(homes.claude, "skills"), { recursive: true });
  fs.mkdirSync(path.join(homes.codex, "skills"), { recursive: true });
  writeSkill(path.join(homes.claude, "skills/code-review"), "code-review");
  fs.writeFileSync(path.join(homes.claude, "settings.json"), "{ broken json\n");
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
  closed([homes.codex], () => {
    assert.throws(() => engine.previewCurrentStateProfile(), /settings\.json/);
  });
});
