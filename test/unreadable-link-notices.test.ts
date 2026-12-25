// Intent: when a skill's file is a link whose target Packdeck may not read, every notice must say it could not be read
// and why, and only a link whose target is gone is called broken. VISION.md: "When a file cannot be read or matched
// to Packdeck's record, Packdeck leaves it alone and says so."
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { canonicalSkillIdentity, type DedupeWarning } from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const skillText = (name: string, description = `Handles ${name} tasks`) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\nRun ${name} checks.\n`;

type FailureState = "gone-missing" | "gone-notdir" | "closed-folder" | "locked-file" | "loop";

function prepareHomes(t: TestContext, prefix: string) {
  const root = scratchFolder(t, prefix);
  const homes = defaultHomes(root);
  for (const dir of [
    homes.packdeck,
    homes.claude,
    homes.codex,
    homes.gemini,
    homes.grok,
    path.join(root, ".cursor", "skills"),
    path.join(root, ".copilot", "skills"),
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  return { root, homes, engine };
}

// Reopens closed directories or files before scratch teardown removes them.
function plantLink(
  root: string,
  linkPath: string,
  state: FailureState,
  kind: "file" | "dir",
  content = "target content\n",
): { expectedReal?: string; cleanup: () => void } {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.rmSync(linkPath, { recursive: true, force: true });
  const linkType = kind === "dir" ? (process.platform === "win32" ? "junction" : "dir") : "file";
  if (state === "gone-missing") {
    fs.symlinkSync(path.join(root, "never-existed", path.basename(linkPath)), linkPath, linkType);
    return { cleanup: () => {} };
  }
  if (state === "gone-notdir") {
    const plain = path.join(root, "plain-not-a-dir");
    if (!fs.existsSync(plain)) fs.writeFileSync(plain, "plain file\n");
    fs.symlinkSync(path.join(plain, path.basename(linkPath)), linkPath, linkType);
    return { cleanup: () => {} };
  }
  if (state === "loop") {
    fs.symlinkSync(path.basename(linkPath), linkPath, linkType);
    return { cleanup: () => {} };
  }
  if (state === "closed-folder") {
    const vault = path.join(root, "vault", `${path.basename(path.dirname(linkPath))}-${path.basename(linkPath)}`);
    const target = path.join(vault, path.basename(linkPath));
    if (kind === "dir") {
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, "SKILL.md"), skillText("vault-skill"));
    } else {
      fs.mkdirSync(vault, { recursive: true });
      fs.writeFileSync(target, content);
    }
    fs.symlinkSync(target, linkPath, linkType);
    const reopen = denyRead(vault);
    return { cleanup: reopen };
  }
  // locked-file: readable parent folder, unreadable target file itself.
  const openDir = path.join(root, "open-targets");
  fs.mkdirSync(openDir, { recursive: true });
  const target = path.join(openDir, `${path.basename(path.dirname(linkPath))}-${path.basename(linkPath)}`);
  fs.writeFileSync(target, content);
  fs.symlinkSync(target, linkPath, "file");
  const reopen = denyRead(target);
  return { expectedReal: fs.realpathSync(target), cleanup: reopen };
}

function assertWarningsForState(
  warnings: readonly DedupeWarning[],
  linkPath: string,
  state: FailureState,
  label: string,
  options?: { expectedReal?: string; expectedCount?: number; jsonReadFallback?: boolean },
): void {
  const gone = state === "gone-missing" || state === "gone-notdir";
  const matched = warnings.filter(
    (w) => w.path === linkPath || (options?.expectedReal !== undefined && w.path === options.expectedReal),
  );
  assert.equal(matched.length, options?.expectedCount ?? 1, `${label}: unexpected warning count for ${linkPath}, got ${JSON.stringify(warnings)}`);
  const keys = matched.map((w) => `${w.code}\0${w.path}\0${w.message}`);
  assert.equal(new Set(keys).size, keys.length, `${label}: duplicate warning in ${JSON.stringify(matched)}`);

  if (gone) {
    assert.deepEqual(
      matched.map((w) => [w.code, w.message]),
      [["broken-symlink", `${linkPath} is a broken symbolic link`]],
      label,
    );
    return;
  }

  assert.deepEqual(
    warnings.filter((w) => w.code === "broken-symlink" || w.message.includes("broken symbolic link")),
    [],
    `${label}: unreadable link was called broken: ${JSON.stringify(warnings)}`,
  );
  for (const warning of matched) {
    assert.equal(warning.code, "unreadable-path", `${label}: ${JSON.stringify(warning)}`);
    if (state === "loop") {
      assert.equal(warning.message, `${linkPath} could not be read (ELOOP)`, label);
    } else if (options?.jsonReadFallback && state === "locked-file") {
      assert.match(warning.message, /EACCES|EPERM/, label);
    } else {
      assert.match(warning.message, / could not be read \((?:EACCES|EPERM)\)$/, `${label}: ${warning.message}`);
    }
  }
}

function assertSwitchNoticesForState(
  effects: readonly string[],
  linkPath: string,
  state: FailureState,
  label: string,
  expectedReal?: string,
  expectedCount = 1,
): void {
  const gone = state === "gone-missing" || state === "gone-notdir";
  const dedupeLines = effects.filter(
    (line) =>
      line.startsWith("Dedupe warning: ") &&
      (line.includes(linkPath) || (expectedReal !== undefined && line.includes(expectedReal))),
  );
  assert.equal(dedupeLines.length, expectedCount, `${label}: unexpected Dedupe warnings for ${linkPath}:\n${effects.join("\n")}`);
  assert.equal(new Set(dedupeLines).size, dedupeLines.length, `${label}: duplicate switch notice:\n${dedupeLines.join("\n")}`);
  if (gone) {
    assert.deepEqual(dedupeLines, [`Dedupe warning: ${linkPath} is a broken symbolic link`], label);
    return;
  }
  assert.deepEqual(
    effects.filter((line) => line.includes("broken symbolic link")),
    [],
    `${label}: switch called unreadable link broken:\n${effects.join("\n")}`,
  );
  for (const line of dedupeLines) {
    if (state === "loop") assert.equal(line, `Dedupe warning: ${linkPath} could not be read (ELOOP)`, label);
    else assert.match(line, /^Dedupe warning: .+ could not be read \((?:EACCES|EPERM)\)$/, `${label}: ${line}`);
  }
}

// Bounded check of one rule on the real engine and deduplication scanner: across every link place (installed skill
// SKILL.md, companion file and subfolder, library pack SKILL.md and companion file, moved skill relative SKILL.md,
// linked skill folder, root-level SKILL.md, linked skill root, linked subagent file and folder, linked hooks.json,
// linked Grok config.toml, and direct canonicalSkillIdentity root) and every link failure state (missing target ENOENT,
// target under plain file ENOTDIR, target in closed folder EACCES, unreadable target file EACCES, and symlink loop
// ELOOP), every dedupe and switch notice names an unreadable link as could not be read with its error code, emits no
// duplicate warning, and calls a link broken only when its target is gone.
test("across every link place and failure state, only a link whose target is gone is called broken and every unreadable link says could not be read with its error code", { skip: readsEverything || (process.platform === "win32" && "POSIX folder permissions and file symlinks") }, (t) => {
  const probe = scratchFolder(t, "packdeck-link-probe-");
  if (!canLinkFiles(t, probe)) return t.skip("this account cannot make file links");

  const fileStates: FailureState[] = ["gone-missing", "gone-notdir", "closed-folder", "locked-file", "loop"];
  const dirStates: FailureState[] = ["gone-missing", "gone-notdir", "closed-folder", "loop"];
  let casesChecked = 0;

  for (const state of fileStates) {
    const { root, engine } = prepareHomes(t, `packdeck-lnk-inst-md-${state}-`);
    const skillDir = path.join(root, ".copilot", "skills", "triage");
    const linkPath = path.join(skillDir, "SKILL.md");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(linkPath, skillText("triage"));
    engine.scan();
    engine.createProfile("Daily");
    engine.createProfile("Empty");
    engine.addToProfile("Daily", "installed:copilot", "triage");
    engine.on("Daily");

    const { expectedReal, cleanup } = plantLink(root, linkPath, state, "file", skillText("triage"));
    try {
      const label = `installed-skill-md:${state}`;
      // Locked target files warn once on the link path during root scan and once on the resolved target during profile hashing.
      const expectedCount = state === "locked-file" ? 2 : 1;
      assertWarningsForState(engine.dedupe().warnings, linkPath, state, `${label} dedupe`, { expectedReal, expectedCount });
      assertSwitchNoticesForState(engine.on("Empty").effects, linkPath, state, `${label} switch`, expectedReal, expectedCount);
      casesChecked += 1;
    } finally {
      cleanup();
    }
  }

  for (const state of fileStates) {
    const { root, engine } = prepareHomes(t, `packdeck-lnk-inst-comp-${state}-`);
    const skillDir = path.join(root, ".cursor", "skills", "helper");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), skillText("helper"));
    engine.scan();
    engine.createProfile("Daily");
    engine.createProfile("Empty");
    engine.addToProfile("Daily", "installed:cursor", "helper");
    engine.on("Daily");

    const linkPath = path.join(skillDir, "notes.md");
    const { expectedReal, cleanup } = plantLink(root, linkPath, state, "file", "Companion notes.\n");
    try {
      const label = `installed-companion-file:${state}`;
      assertWarningsForState(engine.dedupe().warnings, linkPath, state, `${label} dedupe`, { expectedReal });
      assertSwitchNoticesForState(engine.on("Empty").effects, linkPath, state, `${label} switch`, expectedReal);
      casesChecked += 1;
    } finally {
      cleanup();
    }
  }

  for (const state of dirStates) {
    const { root, engine } = prepareHomes(t, `packdeck-lnk-inst-sub-${state}-`);
    const skillDir = path.join(root, ".cursor", "skills", "helper");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), skillText("helper"));
    const linkPath = path.join(skillDir, "refs");
    const { cleanup } = plantLink(root, linkPath, state, "dir");
    try {
      const label = `installed-companion-dir:${state}`;
      assertWarningsForState(engine.dedupe().warnings, linkPath, state, `${label} dedupe`);
      casesChecked += 1;
    } finally {
      cleanup();
    }
  }

  for (const targetFile of ["SKILL.md", "notes.md"] as const) {
    for (const state of fileStates) {
      const { root, engine } = prepareHomes(t, `packdeck-lnk-lib-${targetFile}-${state}-`);
      const sourcePack = path.join(root, "team-pack");
      fs.mkdirSync(path.join(sourcePack, "skills", "triage"), { recursive: true });
      fs.writeFileSync(path.join(sourcePack, "skills", "triage", "SKILL.md"), skillText("triage"));
      const pack = engine.add(sourcePack);
      engine.createProfile("Daily");
      engine.createProfile("Empty");
      engine.addToProfile("Daily", pack.id);
      engine.on("Daily");

      const linkPath = path.join(pack.skills[0].directory, targetFile);
      const { expectedReal, cleanup } = plantLink(root, linkPath, state, "file", targetFile === "SKILL.md" ? skillText("triage") : "Pack notes.\n");
      try {
        const label = `library-${targetFile}:${state}`;
        assertWarningsForState(engine.dedupe().warnings, linkPath, state, `${label} dedupe`, { expectedReal });
        assertSwitchNoticesForState(engine.on("Empty").effects, linkPath, state, `${label} switch`, expectedReal);
        casesChecked += 1;
      } finally {
        cleanup();
      }
    }
  }

  // Switched-off (moved) skills resolve relative links through linksBefore() before realpathSync.
  for (const state of fileStates) {
    const { root, homes, engine } = prepareHomes(t, `packdeck-lnk-moved-${state}-`);
    const vault = path.join(root, "vault");
    fs.mkdirSync(vault, { recursive: true });
    const target = path.join(vault, "moved.md");
    fs.writeFileSync(target, skillText("moved-skill"));
    const origDir = path.join(root, ".copilot", "skills", "moved-skill");
    fs.mkdirSync(origDir, { recursive: true });
    fs.symlinkSync(path.relative(origDir, target), path.join(origDir, "SKILL.md"), "file");

    engine.scan();
    engine.createProfile("Daily");
    engine.createProfile("Empty");
    engine.addToProfile("Daily", "installed:copilot", "moved-skill");
    engine.on("Daily");
    engine.toggleInstalledSkill({ packId: "installed:copilot", relativePath: "moved-skill", enabled: false });

    const movedLink = path.join(homes.packdeck, "disabled", "copilot", "moved-skill", "SKILL.md");
    let expectedReal: string | undefined;
    let cleanup = () => {};
    if (state === "gone-missing") {
      fs.rmSync(target);
    } else if (state === "gone-notdir") {
      fs.rmSync(vault, { recursive: true, force: true });
      fs.writeFileSync(vault, "now a plain file\n");
    } else if (state === "closed-folder") {
      cleanup = denyRead(vault);
    } else if (state === "locked-file") {
      expectedReal = fs.realpathSync(target);
      cleanup = denyRead(target);
    } else if (state === "loop") {
      fs.rmSync(movedLink);
      fs.symlinkSync("SKILL.md", movedLink, "file");
    }
    try {
      const label = `moved-skill-md:${state}`;
      assertWarningsForState(engine.dedupe().warnings, movedLink, state, `${label} dedupe`, { expectedReal });
      assertSwitchNoticesForState(engine.on("Empty").effects, movedLink, state, `${label} switch`, expectedReal);
      casesChecked += 1;
    } finally {
      cleanup();
    }
  }

  for (const state of dirStates) {
    const { root, engine } = prepareHomes(t, `packdeck-lnk-root-entry-${state}-`);
    const linkPath = path.join(root, ".codex", "skills", "linked-skill");
    const { cleanup } = plantLink(root, linkPath, state, "dir");
    try {
      const label = `root-skill-folder:${state}`;
      assertWarningsForState(engine.dedupe().warnings, linkPath, state, `${label} dedupe`);
      casesChecked += 1;
    } finally {
      cleanup();
    }
  }

  // Root-level SKILL.md links are seen by both scanBrokenLinksInRoot and readRootItems, so duplicate warnings would appear without pushWarningOnce.
  for (const state of fileStates) {
    const { root, engine } = prepareHomes(t, `packdeck-lnk-root-md-${state}-`);
    const linkPath = path.join(root, ".copilot", "skills", "SKILL.md");
    const { expectedReal, cleanup } = plantLink(root, linkPath, state, "file", skillText("root-skill"));
    try {
      const label = `root-skill-md:${state}`;
      assertWarningsForState(engine.dedupe().warnings, linkPath, state, `${label} dedupe`, { expectedReal });
      casesChecked += 1;
    } finally {
      cleanup();
    }
  }

  for (const state of dirStates) {
    const { root, engine } = prepareHomes(t, `packdeck-lnk-skill-root-${state}-`);
    const linkPath = path.join(root, ".copilot", "skills");
    const { cleanup } = plantLink(root, linkPath, state, "dir");
    try {
      const label = `skill-root:${state}`;
      assertWarningsForState(engine.dedupe().warnings, linkPath, state, `${label} dedupe`);
      casesChecked += 1;
    } finally {
      cleanup();
    }
  }

  for (const state of fileStates) {
    const { root, engine } = prepareHomes(t, `packdeck-lnk-agent-file-${state}-`);
    const linkPath = path.join(root, ".cursor", "agents", "reviewer.md");
    const { cleanup } = plantLink(root, linkPath, state, "file", "---\nname: reviewer\ndescription: Reviews diffs\n---\n");
    try {
      const label = `agent-file:${state}`;
      assertWarningsForState(engine.dedupe().warnings, linkPath, state, `${label} dedupe`);
      casesChecked += 1;
    } finally {
      cleanup();
    }
  }

  for (const state of dirStates) {
    const { root, engine } = prepareHomes(t, `packdeck-lnk-agent-dir-${state}-`);
    const linkPath = path.join(root, ".cursor", "agents");
    const { cleanup } = plantLink(root, linkPath, state, "dir");
    try {
      const label = `agent-dir:${state}`;
      assertWarningsForState(engine.dedupe().warnings, linkPath, state, `${label} dedupe`);
      casesChecked += 1;
    } finally {
      cleanup();
    }
  }

  for (const state of fileStates) {
    const { root, engine } = prepareHomes(t, `packdeck-lnk-hooks-${state}-`);
    const linkPath = path.join(root, ".codex", "hooks.json");
    const { cleanup } = plantLink(root, linkPath, state, "file", '{"hooks":{}}\n');
    try {
      const label = `hooks-json:${state}`;
      assertWarningsForState(engine.dedupe().warnings, linkPath, state, `${label} dedupe`, { jsonReadFallback: true });
      casesChecked += 1;
    } finally {
      cleanup();
    }
  }

  for (const state of fileStates) {
    const { root, engine } = prepareHomes(t, `packdeck-lnk-grok-${state}-`);
    const linkPath = path.join(root, ".grok", "config.toml");
    const { cleanup } = plantLink(root, linkPath, state, "file", "[plugins]\nenabled = []\n");
    try {
      const label = `grok-config:${state}`;
      assertWarningsForState(engine.dedupe().warnings, linkPath, state, `${label} dedupe`);
      casesChecked += 1;
    } finally {
      cleanup();
    }
  }

  for (const state of dirStates) {
    const root = scratchFolder(t, `packdeck-lnk-canon-root-${state}-`);
    const linkPath = path.join(root, "linked-skill");
    const { cleanup } = plantLink(root, linkPath, state, "dir");
    try {
      const warnings: DedupeWarning[] = [];
      assert.equal(canonicalSkillIdentity(linkPath, warnings), null, `direct-skill-root:${state}`);
      assertWarningsForState(warnings, linkPath, state, `direct-skill-root:${state}`);
      casesChecked += 1;
    } finally {
      cleanup();
    }
  }

  assert.equal(casesChecked, 9 * fileStates.length + 5 * dirStates.length);
});

// Intent: a Copilot skill whose SKILL.md links into a closed ~/.claude folder must emit one unreadable notice (EACCES)
// and never a broken symbolic link notice during switches and All off, and emit zero dedupe warnings once ~/.claude
// opens again.
test("a Copilot skill linking into closed ~/.claude gets one unreadable notice with EACCES and never a broken symbolic link notice across switches", { skip: readsEverything || (process.platform === "win32" && "POSIX folder permissions and file symlinks") }, (t) => {
  const { root, homes, engine } = prepareHomes(t, "packdeck-closed-claude-link-");
  if (!canLinkFiles(t, root)) return t.skip("this account cannot make file links");

  const claudeTriage = path.join(homes.claude, "skills", "triage");
  fs.mkdirSync(claudeTriage, { recursive: true });
  fs.writeFileSync(path.join(claudeTriage, "SKILL.md"), skillText("triage", "Sorts incoming bug reports"));

  const copilotTriage = path.join(root, ".copilot", "skills", "triage");
  fs.mkdirSync(copilotTriage, { recursive: true });
  const linkPath = path.join(copilotTriage, "SKILL.md");
  fs.symlinkSync(path.join(claudeTriage, "SKILL.md"), linkPath, "file");

  const cursorRefactor = path.join(root, ".cursor", "skills", "refactor");
  fs.mkdirSync(cursorRefactor, { recursive: true });
  fs.writeFileSync(path.join(cursorRefactor, "SKILL.md"), skillText("refactor", "Refactors duplicated logic"));

  engine.scan();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "installed:copilot", "triage");
  engine.addToProfile("Daily", "installed:cursor", "refactor");
  engine.on("Daily");

  const reopen = denyRead(homes.claude);
  try {
    const actions: Array<[string, () => string[]]> = [
      [
        "toggle batch beside closed ~/.claude",
        () =>
          engine.toggleInstalledMany({
            items: [
              { packId: "installed:copilot", relativePath: "triage" },
              { packId: "installed:cursor", relativePath: "refactor" },
            ],
            enabled: false,
          }).effects,
      ],
      [
        "toggle Cursor skill on beside closed ~/.claude",
        () => engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "refactor", enabled: true }).effects,
      ],
      ["turn Daily off beside closed ~/.claude", () => engine.off("Daily").effects],
      ["turn Daily on beside closed ~/.claude", () => engine.on("Daily").effects],
      ["All off beside closed ~/.claude", () => engine.allProfilesOff().effects],
    ];
    for (const [label, run] of actions) {
      const effects = run();
      const dedupeLines = effects.filter((line) => line.startsWith("Dedupe warning:"));
      assert.deepEqual(
        dedupeLines,
        [`Dedupe warning: ${linkPath} could not be read (EACCES)`],
        `${label}:\n${effects.join("\n")}`,
      );
      assert.ok(
        effects.some((line) => line.includes(`Packdeck could not read ${linkPath} (EACCES)`)),
        `${label} leaves out triage with reason:\n${effects.join("\n")}`,
      );
      assert.ok(
        effects.some((line) => line.includes(`Packdeck could not open ${homes.claude} (EACCES)`)),
        `${label} names closed ~/.claude:\n${effects.join("\n")}`,
      );
    }
  } finally {
    reopen();
  }

  const afterReopen = engine.on("Daily").effects;
  assert.deepEqual(
    afterReopen.filter((line) => line.startsWith("Dedupe warning:")),
    [],
    `after reopening ~/.claude:\n${afterReopen.join("\n")}`,
  );
});

// Intent: published plugin skills and directory ancestor cycles follow the same rule: an unreadable link in a published
// plugin says could not be read with its error code, while a directory link back to an ancestor still reports
// symlink-cycle.
test("a published plugin skill linking into a closed folder reports unreadable-path with EACCES and ancestor directory cycles stay symlink-cycle", { skip: readsEverything || (process.platform === "win32" && "POSIX folder permissions and file symlinks") }, (t) => {
  const { root, homes, engine } = prepareHomes(t, "packdeck-pub-link-");
  if (!canLinkFiles(t, root)) return t.skip("this account cannot make file links");

  const sourcePack = path.join(root, "team-pack");
  fs.mkdirSync(path.join(sourcePack, "skills", "triage"), { recursive: true });
  fs.writeFileSync(path.join(sourcePack, "skills", "triage", "SKILL.md"), skillText("triage"));
  const pack = engine.add(sourcePack);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id);
  engine.on("Daily");

  const cyclic = path.join(root, ".cursor", "skills", "cyclic");
  fs.mkdirSync(cyclic, { recursive: true });
  fs.writeFileSync(path.join(cyclic, "SKILL.md"), skillText("cyclic"));
  fs.symlinkSync(cyclic, path.join(cyclic, "self-dir"), "dir");

  const vault = path.join(root, "pub-vault");
  fs.mkdirSync(vault, { recursive: true });
  fs.writeFileSync(path.join(vault, "triage.md"), skillText("triage"));
  const publishedLink = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily", "skills", "triage", "SKILL.md");
  fs.rmSync(publishedLink);
  fs.symlinkSync(path.join(vault, "triage.md"), publishedLink, "file");

  const reopen = denyRead(vault);
  try {
    const warnings = engine.dedupe().warnings;
    const pubWarnings = warnings.filter((w) => w.path === publishedLink);
    assert.deepEqual(
      pubWarnings.map((w) => [w.code, w.message]),
      [["unreadable-path", `${publishedLink} could not be read (EACCES)`]],
    );
    assert.ok(
      warnings.some((w) => w.code === "symlink-cycle" && w.path === path.join(cyclic, "self-dir")),
      JSON.stringify(warnings),
    );
  } finally {
    reopen();
  }
});
