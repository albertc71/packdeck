// Regression: an unreadable symlink at ~/.gemini/settings.json or ~/.gemini/GEMINI.md (a link to itself or into a
// closed folder) threw out of geminiCliFound, stopping packdeck dedupe and stopping every switch.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { computeBlindSpots } from "../src/blind-spots.ts";
import { openEngine } from "../src/engine.ts";
import { geminiCliFound } from "../src/harnesses.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { PackdeckError } from "../src/store.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { closed, passesThrough } from "./agent-folders.ts";
import { readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { linearSpec } from "./mcp-translate-fixture.ts";
import { scratchFolder } from "./scratch-folder.ts";

const cli = fileURLToPath(new URL("../src/bin.js", import.meta.url));
const pstackFixture = fileURLToPath(new URL("./fixtures/pstack", import.meta.url));

type MarkerState = "absent" | "plain" | "folder" | "dangling" | "under-file" | "loop" | "closed";

const ALL_STATES: readonly MarkerState[] = ["absent", "plain", "folder", "dangling", "under-file", "loop", "closed"];

function writeSkill(root: string, rel: string, description: string): void {
  const folder = path.join(root, rel);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(
    path.join(folder, "SKILL.md"),
    `---\nname: ${path.basename(folder)}\ndescription: ${description}\n---\n\nCheck each changed file.\n`,
  );
}

function setupHome(t: TestContext, options?: { beforeWrite?: (file: string) => void }) {
  const home = scratchFolder(t, "packdeck-gemini-cli-links-");
  const homes = defaultHomes(home);
  fs.mkdirSync(homes.claude, { recursive: true });
  fs.writeFileSync(path.join(homes.claude, "settings.json"), "{}\n");
  writeSkill(home, ".claude/skills/code-review", "Reviews a pull request for regressions.");
  fs.mkdirSync(homes.gemini, { recursive: true });
  fs.writeFileSync(path.join(homes.gemini, "skills.json"), "{}\n");
  writeSkill(home, ".gemini/config/skills/screenshots", "Compares screenshots before and after a change.");
  fs.cpSync(path.join(pstackFixture, "skills"), path.join(home, ".agents", "skills"), { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false, ...options });
  engine.scan();
  const pack = engine.add(pstackFixture);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id, "tdd");
  return { home, homes, engine, snapshot: () => createPanelRequests(engine)["packdeck.snapshot"]() };
}

function setMarker(home: string, vault: string, plainBlocker: string, name: "settings.json" | "GEMINI.md", state: MarkerState): string {
  const full = path.join(home, ".gemini", name);
  fs.rmSync(full, { recursive: true, force: true });
  if (state === "absent") return full;
  if (state === "plain") {
    fs.writeFileSync(full, name.endsWith(".json") ? "{}\n" : "# Gemini CLI\n");
  } else if (state === "folder") {
    fs.mkdirSync(full, { recursive: true });
  } else if (state === "dangling") {
    fs.symlinkSync(path.join(home, `missing-${name}`), full, "file");
  } else if (state === "under-file") {
    fs.symlinkSync(path.join(plainBlocker, name), full, "file");
  } else if (state === "loop") {
    fs.symlinkSync(name, full, "file");
  } else if (state === "closed") {
    fs.symlinkSync(path.join(vault, name), full, "file");
  }
  return full;
}

const codeFor = (state: MarkerState): "ELOOP" | "EACCES" | null =>
  state === "loop" ? "ELOOP" : state === "closed" ? "EACCES" : null;

// Rule (bounded check): for every pair of states of ~/.gemini/settings.json and ~/.gemini/GEMINI.md among absent,
// plain file, folder, broken link, link through a plain file, self-loop link, and link into a closed folder, the app
// still loads the library with accurate Gemini CLI presence and names every unreadable marker file checked before a
// regular file in settingsError, packdeck dedupe still reports, switches and Restore still update other agents
// (including Antigravity under ~/.gemini/config) and name every unreadable marker file checked before a regular file is
// found (settings.json whenever unreadable, and GEMINI.md whenever unreadable and settings.json is not a plain file),
// and MCP translation and engine.installed() refuse with a PackdeckError naming the unreadable file via settingsRead.
test("bounded check: across all 49 pairs of settings.json and GEMINI.md states, showing, dedupe, switches, Restore and MCP translation behave consistently", (t) => {
  const { home, homes, engine, snapshot } = setupHome(t);
  if (!canLinkFiles(t, home)) return t.skip("this account cannot make file links");
  const vault = path.join(home, "vault");
  fs.mkdirSync(vault, { recursive: true });
  fs.writeFileSync(path.join(vault, "settings.json"), "{}\n");
  fs.writeFileSync(path.join(vault, "GEMINI.md"), "# Gemini CLI\n");
  const plainBlocker = path.join(home, "plain-blocker");
  fs.writeFileSync(plainBlocker, "not a directory\n");

  const canClose = !(readsEverything || passesThrough);
  const states = canClose ? ALL_STATES : ALL_STATES.filter((state) => state !== "closed");
  const runAllPairs = () => {
    let cases = 0;
    for (const settingsState of states) {
      for (const geminiMdState of states) {
        const label = `settings.json=${settingsState}, GEMINI.md=${geminiMdState}`;
        const settingsPath = setMarker(home, vault, plainBlocker, "settings.json", settingsState);
        const geminiMdPath = setMarker(home, vault, plainBlocker, "GEMINI.md", geminiMdState);

        // Expected outcomes derived from the rule alone, independent of src/harnesses.ts.
        const expectedFound = settingsState === "plain" || geminiMdState === "plain";
        const expectedUnreadable: Array<{ file: string; code: "ELOOP" | "EACCES" }> = [
          ...(codeFor(settingsState) ? [{ file: settingsPath, code: codeFor(settingsState)! }] : []),
          ...(settingsState !== "plain" && codeFor(geminiMdState) ? [{ file: geminiMdPath, code: codeFor(geminiMdState)! }] : []),
        ];

        const app = snapshot();
        const geminiCli = app.agents.find((agent) => agent.id === "gemini-cli")!;
        assert.equal(geminiCli.folderFound, expectedFound, `${label}: snapshot folderFound`);
        assert.equal(geminiCli.folderClosed, undefined, `${label}: open ~/.gemini is not folderClosed`);
        if (expectedUnreadable.length === 0) {
          assert.equal(app.settingsError, undefined, `${label}: snapshot settingsError`);
        } else {
          for (const { file, code } of expectedUnreadable) {
            assert.ok(
              app.settingsError?.includes(`${path.basename(file)} could not be read:`) &&
                app.settingsError.includes(file) &&
                app.settingsError.includes(code),
              `${label}: snapshot settingsError should name ${file} (${code}), got: ${app.settingsError}`,
            );
          }
        }
        assert.ok(app.installed.some((skill) => skill.key === "installed:gemini:screenshots"), `${label}: Antigravity skill shown`);
        assert.ok(app.installed.some((skill) => skill.key === "installed:claude:code-review"), `${label}: Claude skill shown`);

        const loadout = engine.loadout();
        assert.equal(loadout.agents.find((agent) => agent.harness === "gemini-cli")?.folderFound, expectedFound, `${label}: loadout folderFound`);
        const blindSpots = computeBlindSpots(homes, homes.packdeck);
        assert.equal(blindSpots.readOnly, true, `${label}: blind-spots succeeded`);

        const dedupeReport = engine.dedupe();
        assert.deepEqual(dedupeReport.activeDuplicates, [], `${label}: no active duplicates without Codex`);
        assert.deepEqual(dedupeReport.warnings, [], `${label}: no spurious dedupe warnings`);

        const expectedSwitchLines = expectedUnreadable.map(
          ({ file, code }) => `Packdeck could not open ${file} (${code}), so it changed nothing for Gemini CLI.`,
        );
        const expectedRestoreLines = expectedUnreadable.map(
          ({ file, code }) => `Packdeck could not open ${file} (${code}), so it restored nothing for Gemini CLI.`,
        );
        const geminiLines = (lines: string[]) => lines.filter((line) => line.includes("Gemini CLI"));

        const onReport = engine.on("Daily");
        assert.deepEqual(geminiLines(onReport.effects), expectedSwitchLines, `${label}: on effects`);
        assert.equal(JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")).enabledPlugins?.["pd-daily@packdeck"], true, `${label}: Claude profile enabled`);

        const skillOff = engine.skillSwitch("code-review", false);
        assert.deepEqual(geminiLines(skillOff.effects), expectedSwitchLines, `${label}: skill off effects`);
        assert.equal(JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")).skillOverrides?.["code-review"], "off", `${label}: Claude skill switched off`);

        const agyOff = engine.skillSwitch("screenshots", false);
        assert.deepEqual(geminiLines(agyOff.effects), expectedSwitchLines, `${label}: Antigravity skill off effects`);
        assert.match(fs.readFileSync(path.join(homes.gemini, "skills.json"), "utf8"), /screenshots/, `${label}: Antigravity settings updated`);

        const skillOn = engine.skillSwitch("code-review", true);
        assert.deepEqual(geminiLines(skillOn.effects), expectedSwitchLines, `${label}: skill on effects`);
        assert.equal(JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")).skillOverrides?.["code-review"], undefined, `${label}: Claude skill restored`);

        const restoreNotices = engine.restore();
        assert.deepEqual(geminiLines(restoreNotices), expectedRestoreLines, `${label}: restore notices`);

        if (expectedUnreadable.length > 0) {
          const first = expectedUnreadable[0]!;
          const matchesReadError = (error: unknown) =>
            error instanceof PackdeckError &&
            error.message.includes(`${path.basename(first.file)} could not be read:`) &&
            error.message.includes(first.file) &&
            error.message.includes(first.code);
          assert.throws(() => engine.previewMcpTranslation(linearSpec), matchesReadError, `${label}: mcp translate refusal`);
          assert.throws(() => engine.installed(), matchesReadError, `${label}: installed refusal`);
        } else if (settingsState === "absent" || settingsState === "plain") {
          const preview = engine.previewMcpTranslation(linearSpec);
          const skipped = preview.skipped.find((item) => item.harness === "gemini-cli")?.reason;
          assert.equal(skipped, expectedFound ? undefined : "not detected", `${label}: mcp translate detection`);
        } else if (expectedFound) {
          // GEMINI.md confirms Gemini CLI is present while settings.json is a dangling/under-file symlink or folder; safeTarget refuses it cleanly.
          assert.throws(
            () => engine.previewMcpTranslation(linearSpec),
            (error: unknown) => error instanceof PackdeckError && error.message.includes(settingsPath),
            `${label}: mcp translate refuses non-regular settings.json`,
          );
        }

        cases += 1;
      }
    }
    assert.equal(cases, states.length * states.length);
  };

  if (canClose) closed([vault], runAllPairs);
  else runAllPairs();
});

test("CLI dedupe, switches, Restore, and MCP translation handle self-loop and closed-folder Gemini CLI links without raw file errors", (t) => {
  const { home, homes } = setupHome(t);
  if (!canLinkFiles(t, home)) return t.skip("this account cannot make file links");
  const vault = path.join(home, "vault");
  fs.mkdirSync(vault, { recursive: true });
  fs.writeFileSync(path.join(vault, "settings.json"), "{}\n");
  fs.writeFileSync(path.join(vault, "GEMINI.md"), "# Gemini CLI\n");
  const specFile = path.join(home, "linear-spec.json");
  fs.writeFileSync(specFile, linearSpec);

  const env = { ...fileOnlyEnv(home), PACKDECK_GROK_SYSTEM_DIR: "", PACKDECK_REGISTER_CLI: "0" };
  const run = (args: string[]) => {
    const res = spawnSync(process.execPath, [cli, ...args], { cwd: home, env, encoding: "utf8", timeout: 30_000 });
    assert.ifError(res.error);
    return res;
  };

  const canClose = !(readsEverything || passesThrough);
  const cases: Array<{ name: "settings.json" | "GEMINI.md"; state: "loop" | "closed"; code: "ELOOP" | "EACCES" }> = [
    { name: "settings.json", state: "loop", code: "ELOOP" },
    { name: "GEMINI.md", state: "loop", code: "ELOOP" },
    ...(canClose
      ? [
          { name: "settings.json" as const, state: "closed" as const, code: "EACCES" as const },
          { name: "GEMINI.md" as const, state: "closed" as const, code: "EACCES" as const },
        ]
      : []),
  ];

  const checkCases = () => {
    for (const { name, state, code } of cases) {
      const label = `${name} (${code})`;
      fs.rmSync(path.join(home, ".gemini", "settings.json"), { force: true });
      fs.rmSync(path.join(home, ".gemini", "GEMINI.md"), { force: true });
      fs.rmSync(homes.codex, { recursive: true, force: true });
      const badLink = setMarker(home, vault, path.join(home, "unused"), name, state);

      const onRes = run(["on", "Daily"]);
      assert.equal(onRes.status, 0, `${label} on: ${onRes.stderr}`);
      assert.ok(onRes.stderr.includes(`Packdeck could not open ${badLink} (${code})`), `${label} on stderr: ${onRes.stderr}`);
      assert.doesNotMatch(onRes.stderr, /, stat '/, `${label} on must not emit raw stat error`);

      const dedupeClean = run(["dedupe", "--check", "--json"]);
      assert.equal(dedupeClean.status, 0, `${label} dedupe clean: ${dedupeClean.stderr}`);
      assert.deepEqual(JSON.parse(dedupeClean.stdout).activeDuplicates, [], label);

      fs.mkdirSync(homes.codex, { recursive: true });
      const dedupeDup = run(["dedupe", "--check", "--json"]);
      assert.equal(dedupeDup.status, 1, `${label} dedupe dup: ${dedupeDup.stderr}`);
      assert.deepEqual(JSON.parse(dedupeDup.stdout).activeDuplicates.map((d: { harness: string; name: string }) => `${d.harness}:${d.name}`), ["codex:tdd"], label);

      const dedupeFix = run(["dedupe", "--fix"]);
      assert.equal(dedupeFix.status, 0, `${label} dedupe --fix: ${dedupeFix.stderr}`);
      assert.ok(dedupeFix.stderr.includes(`Packdeck could not open ${badLink} (${code})`), `${label} dedupe --fix stderr: ${dedupeFix.stderr}`);

      const dedupeAfterFix = run(["dedupe", "--check", "--json"]);
      assert.equal(dedupeAfterFix.status, 0, `${label} dedupe after fix: ${dedupeAfterFix.stderr}`);

      const skillOff = run(["skill", "off", "code-review"]);
      assert.equal(skillOff.status, 0, `${label} skill off: ${skillOff.stderr}`);
      assert.ok(skillOff.stderr.includes(`Packdeck could not open ${badLink} (${code})`), `${label} skill off stderr: ${skillOff.stderr}`);

      const mcpRes = run(["mcp", "translate", specFile]);
      assert.equal(mcpRes.status, 1, `${label} mcp translate should refuse`);
      assert.ok(
        mcpRes.stderr.includes(`${name} could not be read:`) && mcpRes.stderr.includes(badLink) && mcpRes.stderr.includes(code),
        `${label} mcp translate stderr: ${mcpRes.stderr}`,
      );

      const restoreRes = run(["restore"]);
      assert.equal(restoreRes.status, 0, `${label} restore: ${restoreRes.stderr}`);
      assert.ok(restoreRes.stderr.includes(`Packdeck could not open ${badLink} (${code})`), `${label} restore stderr: ${restoreRes.stderr}`);
    }
  };

  if (canClose) closed([vault], checkCases);
  else checkCases();
});

test("previewed profile switches name a bad Gemini CLI link, non-switch sets refuse by name, and mid-switch or redirected links do not leak into other agents", (t) => {
  let onWrite = (_file: string) => {};
  const { home, homes, engine } = setupHome(t, { beforeWrite: (file) => onWrite(file) });
  if (!canLinkFiles(t, home)) return t.skip("this account cannot make file links");

  const badSettings = path.join(home, ".gemini", "settings.json");
  fs.symlinkSync("settings.json", badSettings, "file");
  const switchSet = { operations: [{ op: "switch", id: "profile:Daily", enabled: true }] };
  const checked = engine.plugins.check(switchSet);
  assert.equal(checked.ok, true);
  assert.ok(checked.note?.includes(`Packdeck could not open ${badSettings} (ELOOP)`), checked.note);
  const applied = engine.plugins.apply(switchSet, checked.digest);
  assert.ok(applied.effects.some((line) => line.includes(`Packdeck could not open ${badSettings} (ELOOP)`)));

  const editSet = { operations: [{ op: "add-member", profile: "profile:Daily", pack: "pack:installed:claude", skill: "code-review" }] };
  const checkedEdit = engine.plugins.check(editSet);
  assert.equal(checkedEdit.ok, false);
  const namesMarker = (text: string) => text.includes("settings.json could not be read:") && text.includes(badSettings) && text.includes("ELOOP");
  assert.ok(checkedEdit.refusals.some((refusal) => namesMarker(refusal.text)), JSON.stringify(checkedEdit.refusals));
  // Apply can be asked for directly, without a preview that would have stopped at the unreadable marker.
  assert.throws(() => engine.plugins.apply(editSet), (error: Error) => error instanceof PackdeckError && namesMarker(error.message));

  // Redirecting ~/.gemini/settings.json at ~/.claude/settings.json (also a loop) must never leave out Claude's file:
  // Restore checks isLeftOut(journal.path) before restoreTrouble, so a resolved target would hide Claude's notice.
  fs.unlinkSync(badSettings);
  const claudeSettings = path.join(homes.claude, "settings.json");
  const savedClaude = fs.readFileSync(claudeSettings, "utf8");
  fs.unlinkSync(claudeSettings);
  fs.symlinkSync("settings.json", claudeSettings, "file");
  fs.symlinkSync(claudeSettings, badSettings, "file");
  const redirectedRestore = engine.restore();
  assert.ok(
    redirectedRestore.some((line) => line.includes(`Packdeck could not open ${badSettings} (ELOOP)`)),
    redirectedRestore.join("\n"),
  );
  assert.ok(
    redirectedRestore.some((line) => line.includes(claudeSettings)),
    `Restore must still name Claude's settings file when Gemini CLI links to it: ${redirectedRestore.join("\n")}`,
  );
  fs.unlinkSync(badSettings);
  fs.unlinkSync(claudeSettings);
  fs.writeFileSync(claudeSettings, savedClaude);

  // When a translated MCP server was recorded in ~/.gemini/settings.json and that file later becomes an unreadable
  // link, Restore keeps the ownership record and reports the real error code via leftOutAt.
  fs.writeFileSync(badSettings, "{}\n");
  const mcpPreview = engine.previewMcpTranslation(linearSpec);
  engine.applyMcpTranslation(linearSpec, mcpPreview.sha256);
  fs.unlinkSync(badSettings);
  fs.symlinkSync("settings.json", badSettings, "file");
  const mcpRestore = engine.restore();
  assert.ok(
    mcpRestore.some((line) => line.includes("translated MCP server linear") && line.includes(`could not open ${badSettings} (ELOOP)`)),
    mcpRestore.join("\n"),
  );
  fs.unlinkSync(badSettings);

  // Only links already unreadable before the switch starts are left out; one that breaks mid-switch rolls back.
  engine.on("Daily");
  let broke = false;
  const claudeBefore = fs.readFileSync(claudeSettings, "utf8");
  onWrite = (file) => {
    if (!broke && file.includes(".claude")) {
      broke = true;
      fs.symlinkSync("GEMINI.md", path.join(home, ".gemini", "GEMINI.md"), "file");
    }
  };
  try {
    assert.throws(
      () => engine.off("Daily"),
      (error: unknown) =>
        error instanceof PackdeckError &&
        error.message.includes("GEMINI.md could not be read:") &&
        error.message.includes(path.join(home, ".gemini", "GEMINI.md")) &&
        error.message.includes("ELOOP"),
    );
    assert.equal(broke, true);
    assert.equal(fs.readFileSync(claudeSettings, "utf8"), claudeBefore);
  } finally {
    onWrite = () => {};
    fs.rmSync(path.join(home, ".gemini", "GEMINI.md"), { force: true });
  }

  // A closed ~/.gemini folder is already reported by closedAgentFolders, so its marker files are not named beside it.
  if (!(readsEverything || passesThrough)) {
    const geminiDir = path.join(home, ".gemini");
    closed([geminiDir], () => {
      const effects = engine.off("Daily").effects;
      assert.ok(effects.some((line) => line.startsWith(`Packdeck could not open ${geminiDir} (EACCES),`)), effects.join("\n"));
      assert.equal(effects.some((line) => line.includes("settings.json") || line.includes("GEMINI.md")), false, effects.join("\n"));
      assert.throws(
        () => geminiCliFound(homes),
        (error: unknown) => error instanceof PackdeckError && error.message.includes("settings.json could not be read:") && error.message.includes("EACCES"),
      );
    });
  }
});
