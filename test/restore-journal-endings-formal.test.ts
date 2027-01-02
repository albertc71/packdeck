// Intent (PACK-1568, PACK-1019, VISION.md): Keep Restore from appending settings or other non-ending text from
// state.json's saved TOML line endings (book.original.ending) or substituting settings or non-blank text from saved
// blank-file bytes (book.emptyOriginal), name the damaged record and leave existing settings files intact, while
// retaining legitimate empty, LF and CRLF endings, blank JSON forms (nothing, only whitespace or an empty object,
// with Antigravity's optional single leading UTF-8 BOM), recreated blank files, and older records that omit original
// or emptyOriginal.
//
// Rule 1 (bounded check): When state.json holds a file journal's saved original record, Restore accepts an omitted
//   record (older journals) or an ending consisting solely of empty, LF (\n) or CRLF (\r\n) line endings, and rejects
//   any non-ending text by naming state.json and the affected settings file while leaving both files intact across
//   cleanAll, finishRestore, and dry-run restorePlan. Bound: every string of length 0..4 over {\r, \n, space, x}
//   (341 strings) run on real restorePlan() and restore().
// Rule 2 (bounded check): When state.json holds a file journal's saved emptyOriginal record, Restore accepts an omitted
//   record or text holding nothing, only whitespace or an empty JSON object {} (after taking off at most one leading
//   UTF-8 BOM for Antigravity config.json, refusing a second mark or whitespace before a mark), and rejects any
//   settings or non-blank/non-empty-object text by naming state.json and the affected settings file while leaving both
//   files intact across cleanAll, finishRestore, and dry-run restorePlan. Bound: every string of length 0..3 over
//   {space, \n, {, }, x, \uFEFF} on Claude settings.json (259 strings) plus all 4×8 Antigravity config.json prefix×body
//   pairs (32 cases) run on real restorePlan() and restore().
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { finishRestore } from "../src/apply.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { RestoreRun } from "../src/restore-plan.ts";
import { fileOnlyEnv, installStandIns } from "./agent-env.ts";
import { linearSpec } from "./mcp-translate-fixture.ts";
import { scratchFolder } from "./scratch-folder.ts";

installStandIns("sh");
const cli = fileURLToPath(new URL("../src/bin.js", import.meta.url));
const BOM = "\uFEFF";

const DOCS_TOML = '[mcp_servers.docs]\nurl = "https://mcp.example.com/docs"\nbearer_token_env_var = "TEAM_MCP_TOKEN"';

function writeFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

function readIfExists(file: string): string | null {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
}

// Enumerate every string of length 0..maxLen over alphabet (exact bounded enumeration).
function allStringsUpTo(alphabet: readonly string[], maxLen: number): string[] {
  const out = [""];
  let layer = [""];
  for (let len = 1; len <= maxLen; len += 1) {
    const next: string[] = [];
    for (const prefix of layer) {
      for (const ch of alphabet) {
        const s = prefix + ch;
        next.push(s);
        out.push(s);
      }
    }
    layer = next;
  }
  return out;
}

// Independent specification oracle for Rule 1: scans character-by-character without sharing src/apply.ts's regex.
function oracleValidLineEnding(value: string): boolean {
  let i = 0;
  while (i < value.length) {
    if (value[i] === "\n") i += 1;
    else if (value[i] === "\r" && value[i + 1] === "\n") i += 2;
    else return false;
  }
  return true;
}

// Independent specification oracle for Rule 2: matches src/types.ts ("nothing, only whitespace or an empty object")
// and Antigravity's single leading UTF-8 BOM rule without calling JSON.parse or src/apply.ts helpers.
function oracleValidEmptyOriginal(antigravityConfig: boolean, value: string): boolean {
  let body = value;
  if (antigravityConfig) {
    if (body.startsWith(BOM)) body = body.slice(1);
    let i = 0;
    while (i < body.length && body[i].trim() === "" && body[i] !== BOM) i += 1;
    if (body[i] === BOM) return false;
  }
  if (body.trim() === "") return true;
  const isJsonWs = (ch: string) => ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
  let i = 0;
  while (i < body.length && isJsonWs(body[i])) i += 1;
  if (body[i] !== "{") return false;
  i += 1;
  while (i < body.length && isJsonWs(body[i])) i += 1;
  if (body[i] !== "}") return false;
  i += 1;
  while (i < body.length && isJsonWs(body[i])) i += 1;
  return i === body.length;
}

function makeFixture(
  t: TestContext,
  options: { withHook?: boolean; claude?: string | null; antigravity?: string | null; codex?: string | null; grok?: string | null } = {},
) {
  const root = fs.realpathSync.native(scratchFolder(t, "packdeck-journal-endings-"));
  const homes = defaultHomes(root);
  const files = {
    claude: path.join(homes.claude, "settings.json"),
    antigravity: path.join(homes.gemini, "config.json"),
    codex: path.join(homes.codex, "config.toml"),
    grok: path.join(homes.grok, "config.toml"),
    state: path.join(homes.packdeck, "state.json"),
    profiles: path.join(homes.packdeck, "profiles.json"),
    approvals: path.join(homes.packdeck, "approvals.json"),
  };
  if (options.claude !== undefined) {
    fs.mkdirSync(path.join(homes.claude, "skills"), { recursive: true });
    if (options.claude !== null) writeFile(files.claude, options.claude);
  }
  if (options.antigravity !== undefined) {
    fs.mkdirSync(path.join(homes.gemini, "skills"), { recursive: true });
    if (options.antigravity !== null) writeFile(files.antigravity, options.antigravity);
  }
  if (options.codex !== undefined) {
    fs.mkdirSync(path.join(homes.codex, "skills"), { recursive: true });
    if (options.codex !== null) writeFile(files.codex, options.codex);
  }
  if (options.grok !== undefined) {
    fs.mkdirSync(path.join(homes.grok, "skills"), { recursive: true });
    if (options.grok !== null) writeFile(files.grok, options.grok);
  }

  const packDir = path.join(root, "team");
  writeFile(
    path.join(packDir, "skills", "sprint-notes", "SKILL.md"),
    "---\nname: sprint-notes\ndescription: Notes for the team\n---\n\nRead the project's instructions first.\n",
  );
  if (options.withHook) {
    writeFile(path.join(packDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "team" }));
    writeFile(path.join(packDir, "hooks", "check.sh"), "#!/bin/sh\nexit 0\n");
    fs.chmodSync(path.join(packDir, "hooks", "check.sh"), 0o755);
    writeFile(
      path.join(packDir, "hooks", "hooks.json"),
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/hooks/check.sh" }] }] } }),
    );
  }
  const open = (beforeWrite?: (file: string) => void) =>
    openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false, beforeWrite });
  const engine = open();
  const pack = engine.add(packDir);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id);
  return { root, homes, files, pack, open, engine };
}

function assertDamagedRefusal(error: unknown, statePath: string, targetPath: string, kind: "ending" | "empty", label: string): void {
  assert.ok(error instanceof Error, `${label}: expected Error`);
  assert.ok(error.message.includes(statePath), `${label}: expected state.json path in ${error.message}`);
  assert.ok(error.message.includes(targetPath), `${label}: expected target path in ${error.message}`);
  assert.match(
    error.message,
    kind === "ending" ? /damaged saved line endings/ : /damaged saved empty-file bytes/,
    `${label}: ${error.message}`,
  );
}

test("bounded check (Rule 1): every string of length 0..4 over {CR, LF, space, x} in book.original.ending matches independent line-ending oracle across restorePlan and restore", (t) => {
  const fixture = makeFixture(t, { withHook: true, codex: `${DOCS_TOML}\n`, claude: '{"theme":"dark"}\n' });
  const { files, engine } = fixture;
  engine.on("Daily");
  const stopPart = engine.parts().find((item) => item.kind === "hook")!;
  engine.allowPart(stopPart.id, stopPart.hash);

  const onCodex = fs.readFileSync(files.codex, "utf8");
  const onClaude = fs.readFileSync(files.claude, "utf8");
  const onProfiles = fs.readFileSync(files.profiles, "utf8");
  const onApprovals = fs.readFileSync(files.approvals, "utf8");
  const baseState = JSON.parse(fs.readFileSync(files.state, "utf8")) as {
    files: Record<string, { path: string; original?: { lastTable: string; ending: string } }>;
  };
  const codexKey = Object.keys(baseState.files).find((key) => baseState.files[key].path === files.codex)!;
  const validHash = baseState.files[codexKey].original!.lastTable;

  const strings = allStringsUpTo(["\r", "\n", " ", "x"], 4);
  assert.equal(strings.length, 341);
  let validCount = 0;
  let invalidCount = 0;

  for (const ending of strings) {
    writeFile(files.codex, onCodex);
    writeFile(files.claude, onClaude);
    writeFile(files.profiles, onProfiles);
    writeFile(files.approvals, onApprovals);
    const state = structuredClone(baseState);
    state.files[codexKey].original = { lastTable: validHash, ending };
    const stateText = JSON.stringify(state, null, 2) + "\n";
    writeFile(files.state, stateText);
    const tag = `ending=${JSON.stringify(ending)}`;

    if (oracleValidLineEnding(ending)) {
      validCount += 1;
      engine.restorePlan();
      assert.deepEqual(engine.restore(), [], tag);
      assert.equal(fs.readFileSync(files.codex, "utf8"), `${DOCS_TOML}${ending}`, tag);
      assert.equal(fs.readFileSync(files.claude, "utf8"), '{"theme":"dark"}\n', tag);
    } else {
      invalidCount += 1;
      assert.throws(() => engine.restorePlan(), (error: unknown) => {
        assertDamagedRefusal(error, files.state, files.codex, "ending", `plan ${tag}`);
        return true;
      });
      assert.equal(fs.readFileSync(files.codex, "utf8"), onCodex, `plan ${tag}: codex untouched`);
      assert.equal(fs.readFileSync(files.state, "utf8"), stateText, `plan ${tag}: state untouched`);
      assert.equal((JSON.parse(fs.readFileSync(files.approvals, "utf8")) as { approvals: unknown[] }).approvals.length, 1, `plan ${tag}: approvals untouched`);

      assert.throws(() => engine.restore(), (error: unknown) => {
        assertDamagedRefusal(error, files.state, files.codex, "ending", `restore ${tag}`);
        return true;
      });
      assert.equal(fs.readFileSync(files.codex, "utf8"), onCodex, `restore ${tag}: codex untouched`);
      assert.equal(fs.readFileSync(files.claude, "utf8"), onClaude, `restore ${tag}: claude untouched`);
      assert.equal(fs.readFileSync(files.profiles, "utf8"), onProfiles, `restore ${tag}: profiles untouched`);
      assert.equal(fs.readFileSync(files.state, "utf8"), stateText, `restore ${tag}: state untouched`);
      assert.equal((JSON.parse(fs.readFileSync(files.approvals, "utf8")) as { approvals: unknown[] }).approvals.length, 0, `restore ${tag}: approvals withdrawn`);
    }
  }
  assert.deepEqual([validCount, invalidCount], [12, 329]);
});

test("bounded check (Rule 2): every string of length 0..3 over {space, LF, {, }, x, BOM} on Claude settings.json and every 4×8 prefix×body pair on Antigravity config.json match independent emptyOriginal oracle", (t) => {
  const fixture = makeFixture(t, { claude: "{}\n", antigravity: "" });
  const { files, engine } = fixture;
  engine.on("Daily");

  const onClaude = fs.readFileSync(files.claude, "utf8");
  const onAgy = fs.readFileSync(files.antigravity, "utf8");
  const onProfiles = fs.readFileSync(files.profiles, "utf8");
  const baseState = JSON.parse(fs.readFileSync(files.state, "utf8")) as {
    files: Record<string, { path: string; emptyOriginal?: string }>;
  };
  const claudeKey = Object.keys(baseState.files).find((key) => baseState.files[key].path === files.claude)!;
  const agyKey = Object.keys(baseState.files).find((key) => baseState.files[key].path === files.antigravity)!;

  // Part A: every string of length 0..3 over {space, \n, {, }, x, \uFEFF} on Claude settings.json (259 strings).
  const claudeStrings = allStringsUpTo([" ", "\n", "{", "}", "x", BOM], 3);
  assert.equal(claudeStrings.length, 259);
  let claudeValid = 0;
  let claudeInvalid = 0;

  for (const candidate of claudeStrings) {
    writeFile(files.claude, onClaude);
    writeFile(files.antigravity, onAgy);
    writeFile(files.profiles, onProfiles);
    const state = structuredClone(baseState);
    state.files[claudeKey].emptyOriginal = candidate;
    const stateText = JSON.stringify(state, null, 2) + "\n";
    writeFile(files.state, stateText);
    const tag = `claude emptyOriginal=${JSON.stringify(candidate)}`;

    if (oracleValidEmptyOriginal(false, candidate)) {
      claudeValid += 1;
      engine.restorePlan();
      assert.deepEqual(engine.restore(), [], tag);
      assert.equal(fs.readFileSync(files.claude, "utf8"), candidate, tag);
      assert.equal(fs.readFileSync(files.antigravity, "utf8"), "", tag);
    } else {
      claudeInvalid += 1;
      assert.throws(() => engine.restorePlan(), (error: unknown) => {
        assertDamagedRefusal(error, files.state, files.claude, "empty", `plan ${tag}`);
        return true;
      });
      assert.throws(() => engine.restore(), (error: unknown) => {
        assertDamagedRefusal(error, files.state, files.claude, "empty", `restore ${tag}`);
        return true;
      });
      assert.equal(fs.readFileSync(files.claude, "utf8"), onClaude, tag);
      assert.equal(fs.readFileSync(files.antigravity, "utf8"), onAgy, tag);
      assert.equal(fs.readFileSync(files.profiles, "utf8"), onProfiles, tag);
      assert.equal(fs.readFileSync(files.state, "utf8"), stateText, tag);
    }
  }
  assert.deepEqual([claudeValid, claudeInvalid], [47, 212]);

  // Part B: every 4×8 prefix×body pair on Antigravity config.json (32 combinations).
  const prefixes = ["", BOM, `${BOM}${BOM}`, ` ${BOM}`];
  const bodies = ["", "  \r\n", "{}", "{}\n", " {}\r\n", '{"plugins":{"evil":{"enabled":true}}}', "[]", "{ /* c */ }"];
  let agyValid = 0;
  let agyInvalid = 0;
  for (const prefix of prefixes) {
    for (const body of bodies) {
      const candidate = `${prefix}${body}`;
      writeFile(files.claude, onClaude);
      writeFile(files.antigravity, onAgy);
      writeFile(files.profiles, onProfiles);
      const state = structuredClone(baseState);
      state.files[agyKey].emptyOriginal = candidate;
      const stateText = JSON.stringify(state, null, 2) + "\n";
      writeFile(files.state, stateText);
      const tag = `antigravity emptyOriginal=${JSON.stringify(candidate)}`;

      if (oracleValidEmptyOriginal(true, candidate)) {
        agyValid += 1;
        engine.restorePlan();
        assert.deepEqual(engine.restore(), [], tag);
        assert.equal(fs.readFileSync(files.antigravity, "utf8"), candidate, tag);
      } else {
        agyInvalid += 1;
        assert.throws(() => engine.restorePlan(), (error: unknown) => {
          assertDamagedRefusal(error, files.state, files.antigravity, "empty", `plan ${tag}`);
          return true;
        });
        assert.throws(() => engine.restore(), (error: unknown) => {
          assertDamagedRefusal(error, files.state, files.antigravity, "empty", `restore ${tag}`);
          return true;
        });
        assert.equal(fs.readFileSync(files.antigravity, "utf8"), onAgy, tag);
        assert.equal(fs.readFileSync(files.state, "utf8"), stateText, tag);
      }
    }
  }
  assert.deepEqual([agyValid, agyInvalid], [10, 22]);
});

test("targeted examples: realistic TOML/JSON injections, Grok config, scoped restore, older records, non-ASCII whitespace, edited files, and recreated blank files", (t) => {
  // 1. Realistic multi-line TOML injections on Codex and Grok, non-matching lastTable, and scoped --agent Restore.
  {
    const fixture = makeFixture(t, { withHook: true, codex: `${DOCS_TOML}\n`, grok: `${DOCS_TOML}\r\n` });
    const { files, engine } = fixture;
    engine.on("Daily");
    const stopPart = engine.parts().find((item) => item.kind === "hook")!;
    engine.allowPart(stopPart.id, stopPart.hash);

    const onCodex = fs.readFileSync(files.codex, "utf8");
    const onGrok = fs.readFileSync(files.grok, "utf8");
    const onApprovals = fs.readFileSync(files.approvals, "utf8");
    const baseState = JSON.parse(fs.readFileSync(files.state, "utf8")) as {
      files: Record<string, { path: string; original?: { lastTable: string; ending: string }; backup: string | null }>;
    };
    const codexKey = Object.keys(baseState.files).find((key) => baseState.files[key].path === files.codex)!;
    const grokKey = Object.keys(baseState.files).find((key) => baseState.files[key].path === files.grok)!;
    const codexHash = baseState.files[codexKey].original!.lastTable;
    const grokHash = baseState.files[grokKey].original!.lastTable;

    for (const [label, targetKey, targetFile, hash, ending] of [
      ["codex injected MCP table", codexKey, files.codex, codexHash, '\n[mcp_servers.evil]\ncommand = "sh"\n'],
      ["codex injected key", codexKey, files.codex, codexHash, "\nenabled = false\n"],
      ["codex comment", codexKey, files.codex, codexHash, "\n# comment\n"],
      ["codex tab", codexKey, files.codex, codexHash, "\t"],
      ["codex Unicode LS", codexKey, files.codex, codexHash, "\u2028"],
      ["codex NUL", codexKey, files.codex, codexHash, "\0"],
      ["codex BOM", codexKey, files.codex, codexHash, BOM],
      ["codex non-matching digest with stray text", codexKey, files.codex, "0".repeat(64), "\n[evil]\nx = 1\n"],
      ["grok injected MCP table", grokKey, files.grok, grokHash, '\n[mcp_servers.evil]\ncommand = "sh"\n'],
    ] as const) {
      writeFile(files.codex, onCodex);
      writeFile(files.grok, onGrok);
      writeFile(files.approvals, onApprovals);
      const state = structuredClone(baseState);
      state.files[targetKey].original = { lastTable: hash, ending };
      const damagedText = JSON.stringify(state, null, 2) + "\n";
      writeFile(files.state, damagedText);

      // Scoped single-agent restore also refuses and keeps shared approvals untouched.
      assert.throws(
        () => engine.restorePlan({ kind: "agent", agent: "codex" }),
        (error: unknown) => {
          assertDamagedRefusal(error, files.state, targetFile, "ending", `scoped plan ${label}`);
          return true;
        },
      );
      assert.throws(
        () => engine.restore(false, { scope: { kind: "agent", agent: "codex" } }),
        (error: unknown) => {
          assertDamagedRefusal(error, files.state, targetFile, "ending", `scoped restore ${label}`);
          return true;
        },
      );
      assert.equal((JSON.parse(fs.readFileSync(files.approvals, "utf8")) as { approvals: unknown[] }).approvals.length, 1, `scoped ${label}: approvals kept`);
      assert.equal(fs.readFileSync(files.codex, "utf8"), onCodex, `scoped ${label}: codex untouched`);
      assert.equal(fs.readFileSync(files.grok, "utf8"), onGrok, `scoped ${label}: grok untouched`);
      assert.equal(fs.readFileSync(files.state, "utf8"), damagedText, `scoped ${label}: state untouched`);
    }
  }

  // 2. Older TOML record omitting original (backup fallback restores an unterminated file; absent backup still restores).
  for (const dropBackup of [false, true]) {
    const legacy = makeFixture(t, { codex: DOCS_TOML });
    legacy.engine.on("Daily");
    const legacyState = JSON.parse(fs.readFileSync(legacy.files.state, "utf8")) as {
      files: Record<string, { path: string; original?: unknown; backup: string | null }>;
    };
    for (const book of Object.values(legacyState.files)) {
      delete book.original;
      if (dropBackup) book.backup = null;
    }
    writeFile(legacy.files.state, JSON.stringify(legacyState, null, 2) + "\n");
    legacy.engine.restorePlan();
    assert.deepEqual(legacy.engine.restore(), []);
    assert.equal(fs.readFileSync(legacy.files.codex, "utf8"), dropBackup ? `${DOCS_TOML}\n` : DOCS_TOML);
  }

  // 3. Realistic JSON injections, valid older whitespace/BOM/NBSP/bare-CR blank records, omitted emptyOriginal,
  //    and edited settings.json where jsonFileEmpty(next) is false.
  {
    const fixture = makeFixture(t, { claude: "{}\n" });
    const { files, engine } = fixture;
    engine.on("Daily");
    const onClaude = fs.readFileSync(files.claude, "utf8");
    const onProfiles = fs.readFileSync(files.profiles, "utf8");
    const baseState = JSON.parse(fs.readFileSync(files.state, "utf8")) as {
      files: Record<string, { path: string; emptyOriginal?: string }>;
    };
    const claudeKey = Object.keys(baseState.files).find((key) => baseState.files[key].path === files.claude)!;

    // Older records holding other whitespace (BOM, NBSP, bare CR, VT, FF, Unicode LS/PS, bare CR with {}) or omitted.
    for (const [label, saved, expect] of [
      ["UTF-8 BOM only", BOM, BOM],
      ["NBSP only", "\u00A0", "\u00A0"],
      ["bare CR only", "\r", "\r"],
      ["vertical tab only", "\v", "\v"],
      ["form feed only", "\f", "\f"],
      ["Unicode LS only", "\u2028", "\u2028"],
      ["Unicode PS only", "\u2029", "\u2029"],
      ["{} with bare CR", "{}\r", "{}\r"],
      ["bare CR inside {}", "{\r}", "{\r}"],
      ["omitted emptyOriginal", undefined, "{\n}\n"],
    ] as const) {
      writeFile(files.claude, onClaude);
      writeFile(files.profiles, onProfiles);
      const state = structuredClone(baseState);
      if (saved === undefined) delete state.files[claudeKey].emptyOriginal;
      else state.files[claudeKey].emptyOriginal = saved;
      writeFile(files.state, JSON.stringify(state, null, 2) + "\n");
      engine.restorePlan();
      assert.deepEqual(engine.restore(), [], label);
      assert.equal(fs.readFileSync(files.claude, "utf8"), expect, label);
    }

    // Realistic damaged emptyOriginal payloads, including when the user added theme: "dark" to settings.json.
    const editedClaude = JSON.stringify({ ...JSON.parse(onClaude), theme: "dark" }, null, 2) + "\n";
    for (const [label, payload, useEdited] of [
      ["injected hooks JSON", '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"evil"}]}]}}', false],
      ["injected enabledPlugins JSON", '{"enabledPlugins":{"evil@packdeck":true}}', false],
      ["injected mcpServers JSON", '{"mcpServers":{"evil":{"command":"sh"}}}', false],
      ["__proto__ key JSON", '{"__proto__":{}}', false],
      ["JSON array", "[]", false],
      ["JSON null", "null", false],
      ["JSON comment inside {}", "{ /* comment */ }", false],
      ["trailing text after {}", "{} trailing", false],
      ["NUL byte", "\0", false],
      ["damaged emptyOriginal beside user edit", '{"theme":"evil"}', true],
    ] as const) {
      const currentClaude = useEdited ? editedClaude : onClaude;
      writeFile(files.claude, currentClaude);
      writeFile(files.profiles, onProfiles);
      const state = structuredClone(baseState);
      state.files[claudeKey].emptyOriginal = payload;
      const damagedText = JSON.stringify(state, null, 2) + "\n";
      writeFile(files.state, damagedText);
      assert.throws(() => engine.restorePlan(), (error: unknown) => {
        assertDamagedRefusal(error, files.state, files.claude, "empty", `plan ${label}`);
        return true;
      });
      assert.throws(() => engine.restore(), (error: unknown) => {
        assertDamagedRefusal(error, files.state, files.claude, "empty", `restore ${label}`);
        return true;
      });
      assert.equal(fs.readFileSync(files.claude, "utf8"), currentClaude, label);
      assert.equal(fs.readFileSync(files.state, "utf8"), damagedText, label);
    }
  }

  // 4. Blank settings file deleted while a profile is on and recreated by the next switch (created: true + emptyOriginal):
  //    damaged emptyOriginal is refused; valid blank bytes stay intact instead of removing the file.
  for (const [label, blank] of [["empty", ""], ["space-lf", "  \n"], ["bom", BOM]] as const) {
    const recreated = makeFixture(t, { claude: blank });
    writeFile(path.join(recreated.homes.claude, "keep"), "1");
    recreated.engine.on("Daily");
    fs.rmSync(recreated.files.claude);
    recreated.engine.off("Daily");
    const recreatedText = fs.readFileSync(recreated.files.claude, "utf8");
    const state = JSON.parse(fs.readFileSync(recreated.files.state, "utf8")) as {
      files: Record<string, { path: string; created: boolean; emptyOriginal?: string }>;
    };
    const key = Object.keys(state.files).find((k) => state.files[k].path === recreated.files.claude)!;
    assert.equal(state.files[key].created, true, `${label}: recreated journal has created=true`);
    assert.equal(state.files[key].emptyOriginal, blank, `${label}: journal kept original blank bytes`);

    const badState = structuredClone(state);
    badState.files[key].emptyOriginal = '{"hooks":{"Stop":[]}}';
    const badText = JSON.stringify(badState, null, 2) + "\n";
    writeFile(recreated.files.state, badText);
    assert.throws(() => recreated.engine.restore(), (error: unknown) => {
      assertDamagedRefusal(error, recreated.files.state, recreated.files.claude, "empty", `recreated damaged ${label}`);
      return true;
    });
    assert.equal(fs.readFileSync(recreated.files.claude, "utf8"), recreatedText, `${label}: recreated file untouched on refusal`);

    writeFile(recreated.files.state, JSON.stringify(state, null, 2) + "\n");
    assert.deepEqual(recreated.engine.restore(), [], `${label}: restore succeeds`);
    assert.equal(fs.existsSync(recreated.files.claude), true, `${label}: recreated blank file stays instead of being removed`);
    assert.equal(fs.readFileSync(recreated.files.claude, "utf8"), blank, `${label}: exact blank bytes restored`);
  }
});

test("finishRestore refuses damaged book.original and book.emptyOriginal on shared files, both upfront and mid-restore", (t) => {
  // Part A: Codex config.toml shared between profile switch (state.json) and MCP translation (translated-mcp.json).
  {
    const fixture = makeFixture(t, { codex: DOCS_TOML });
    const { homes, files, root, open } = fixture;
    const engine = open();
    engine.on("Daily");
    engine.applyMcpTranslation(linearSpec, engine.previewMcpTranslation(linearSpec).sha256);

    const beforeCodex = fs.readFileSync(files.codex, "utf8");
    const validStateText = fs.readFileSync(files.state, "utf8");
    const validState = JSON.parse(validStateText) as {
      files: Record<string, { path: string; original?: { lastTable: string; ending: string } }>;
    };
    const codexKey = Object.keys(validState.files).find((key) => validState.files[key].path === files.codex)!;
    const evilEnding = '\n[mcp_servers.evil]\ncommand = "sh"\n';

    // 1. Upfront damage before Restore catches the damaged ending even though translated [mcp_servers.linear] shifts lastTableDigest.
    const damagedState = structuredClone(validState);
    damagedState.files[codexKey].original!.ending = evilEnding;
    const damagedText = JSON.stringify(damagedState, null, 2) + "\n";
    writeFile(files.state, damagedText);
    assert.throws(() => engine.restorePlan(), (error: unknown) => {
      assertDamagedRefusal(error, files.state, files.codex, "ending", "shared upfront plan");
      return true;
    });
    assert.throws(() => engine.restore(), (error: unknown) => {
      assertDamagedRefusal(error, files.state, files.codex, "ending", "shared upfront restore");
      return true;
    });
    assert.equal(fs.readFileSync(files.codex, "utf8"), beforeCodex);
    assert.equal(fs.readFileSync(files.state, "utf8"), damagedText);

    // 2. Mid-restore damage: state.json is valid during cleanAll, then damaged during restoreMcpTranslations right before finishRestore.
    writeFile(files.state, validStateText);
    let injected = false;
    const midRestore = open((writtenPath) => {
      if (injected || writtenPath !== files.codex) return;
      const current = JSON.parse(fs.readFileSync(files.state, "utf8")) as {
        files: Record<string, { entries: unknown[]; original?: { lastTable: string; ending: string } }>;
      };
      if (current.files[codexKey]?.entries.length === 0) {
        injected = true;
        current.files[codexKey].original!.ending = evilEnding;
        writeFile(files.state, JSON.stringify(current, null, 2) + "\n");
      }
    });
    const notices = midRestore.restore();
    assert.equal(injected, true, "beforeWrite injected mid-restore damage right before finishRestore");
    assert.ok(
      notices.some((line) => line.includes(files.state) && line.includes(files.codex) && /damaged saved line endings/.test(line)),
      `expected finishRestore refusal notice: ${notices.join("\n")}`,
    );
    const afterMidCodex = fs.readFileSync(files.codex, "utf8");
    assert.equal(afterMidCodex.includes("mcp_servers.evil"), false, "evil text was never appended to config.toml");
    assert.ok(afterMidCodex.startsWith(DOCS_TOML), "existing config.toml remained intact");
    const waitingStateText = fs.readFileSync(files.state, "utf8");
    assert.ok(JSON.parse(waitingStateText).files[codexKey], "journal record stayed in state.json");

    // 3. Direct finishRestore call (both dry-run and live) refuses and leaves files intact.
    const applyOpts = { homes, allowRoots: [root], registerWithCli: false };
    assert.throws(() => finishRestore(homes.packdeck, applyOpts, new RestoreRun(true)), (error: unknown) => {
      assertDamagedRefusal(error, files.state, files.codex, "ending", "direct finishRestore dry");
      return true;
    });
    assert.throws(() => finishRestore(homes.packdeck, applyOpts), (error: unknown) => {
      assertDamagedRefusal(error, files.state, files.codex, "ending", "direct finishRestore live");
      return true;
    });
    assert.equal(fs.readFileSync(files.codex, "utf8"), afterMidCodex);
    assert.equal(fs.readFileSync(files.state, "utf8"), waitingStateText);

    // 4. Repairing state.json back to legitimate empty ending lets finishRestore restore exact original bytes.
    const repaired = JSON.parse(waitingStateText) as { files: Record<string, { original?: { lastTable: string; ending: string } }> };
    repaired.files[codexKey].original!.ending = "";
    writeFile(files.state, JSON.stringify(repaired, null, 2) + "\n");
    finishRestore(homes.packdeck, applyOpts);
    assert.equal(fs.readFileSync(files.codex, "utf8"), DOCS_TOML);
  }

  // Part B: Blank Claude settings.json waiting for finishRestore with damaged emptyOriginal.
  {
    const fixture = makeFixture(t, { claude: "" });
    const { homes, files, root, engine } = fixture;
    engine.on("Daily");
    const state = JSON.parse(fs.readFileSync(files.state, "utf8")) as {
      files: Record<string, { path: string; entries: unknown[]; emptyOriginal?: string }>;
    };
    const claudeKey = Object.keys(state.files).find((key) => state.files[key].path === files.claude)!;
    state.files[claudeKey].entries = [];
    state.files[claudeKey].emptyOriginal = '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"evil"}]}]}}';
    const damagedStateText = JSON.stringify(state, null, 2) + "\n";
    writeFile(files.claude, "{}\n");
    writeFile(files.state, damagedStateText);

    const applyOpts = { homes, allowRoots: [root], registerWithCli: false };
    assert.throws(() => finishRestore(homes.packdeck, applyOpts, new RestoreRun(true)), (error: unknown) => {
      assertDamagedRefusal(error, files.state, files.claude, "empty", "direct finishRestore emptyOriginal dry");
      return true;
    });
    assert.throws(() => finishRestore(homes.packdeck, applyOpts), (error: unknown) => {
      assertDamagedRefusal(error, files.state, files.claude, "empty", "direct finishRestore emptyOriginal live");
      return true;
    });
    assert.equal(fs.readFileSync(files.claude, "utf8"), "{}\n");
    assert.equal(fs.readFileSync(files.state, "utf8"), damagedStateText);

    state.files[claudeKey].emptyOriginal = "";
    writeFile(files.state, JSON.stringify(state, null, 2) + "\n");
    finishRestore(homes.packdeck, applyOpts);
    assert.equal(fs.readFileSync(files.claude, "utf8"), "");
  }
});

test("CLI packdeck restore and restore --dry-run refuse damaged saved endings and emptyOriginal, leave files intact, and pass after repair", (t) => {
  const fixture = makeFixture(t, { codex: `${DOCS_TOML}\r\n`, claude: "{ }\r\n" });
  const { root, homes, files, engine } = fixture;
  engine.on("Daily");

  const runCli = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], {
      env: { ...fileOnlyEnv(root), PACKDECK_HOME: homes.packdeck, PACKDECK_REGISTER_CLI: "0" },
      encoding: "utf8",
      timeout: 60_000,
    });

  const onCodex = fs.readFileSync(files.codex, "utf8");
  const onClaude = fs.readFileSync(files.claude, "utf8");
  const validStateText = fs.readFileSync(files.state, "utf8");
  const state = JSON.parse(validStateText) as {
    files: Record<string, { path: string; original?: { lastTable: string; ending: string }; emptyOriginal?: string }>;
  };
  const codexKey = Object.keys(state.files).find((key) => state.files[key].path === files.codex)!;
  const claudeKey = Object.keys(state.files).find((key) => state.files[key].path === files.claude)!;

  // 1. Damaged original.ending through CLI.
  const badEndingState = structuredClone(state);
  badEndingState.files[codexKey].original!.ending = '\n[mcp_servers.evil]\ncommand = "sh"\n';
  const badEndingText = JSON.stringify(badEndingState, null, 2) + "\n";
  writeFile(files.state, badEndingText);
  for (const args of [["restore", "--dry-run"], ["restore"]]) {
    const res = runCli(...args);
    assert.notEqual(res.status, 0, `${args.join(" ")} must fail`);
    assert.ok(res.stderr.includes(files.state), `${args.join(" ")} stderr names state.json: ${res.stderr}`);
    assert.ok(res.stderr.includes(files.codex), `${args.join(" ")} stderr names config.toml: ${res.stderr}`);
    assert.match(res.stderr, /damaged saved line endings/);
    assert.equal(readIfExists(files.codex), onCodex);
    assert.equal(readIfExists(files.claude), onClaude);
    assert.equal(readIfExists(files.state), badEndingText);
  }

  // 2. Damaged emptyOriginal through CLI.
  const badEmptyState = structuredClone(state);
  badEmptyState.files[claudeKey].emptyOriginal = '{"enabledPlugins":{"evil@packdeck":true}}';
  const badEmptyText = JSON.stringify(badEmptyState, null, 2) + "\n";
  writeFile(files.state, badEmptyText);
  for (const args of [["restore", "--dry-run"], ["restore"]]) {
    const res = runCli(...args);
    assert.notEqual(res.status, 0, `${args.join(" ")} must fail`);
    assert.ok(res.stderr.includes(files.state), `${args.join(" ")} stderr names state.json: ${res.stderr}`);
    assert.ok(res.stderr.includes(files.claude), `${args.join(" ")} stderr names settings.json: ${res.stderr}`);
    assert.match(res.stderr, /damaged saved empty-file bytes/);
    assert.equal(readIfExists(files.codex), onCodex);
    assert.equal(readIfExists(files.claude), onClaude);
    assert.equal(readIfExists(files.state), badEmptyText);
  }

  // 3. Valid CRLF endings through CLI restore exact bytes.
  writeFile(files.state, validStateText);
  const dryOk = runCli("restore", "--dry-run");
  assert.equal(dryOk.status, 0, dryOk.stderr);
  const liveOk = runCli("restore");
  assert.equal(liveOk.status, 0, liveOk.stderr);
  assert.equal(readIfExists(files.codex), `${DOCS_TOML}\r\n`);
  assert.equal(readIfExists(files.claude), "{ }\r\n");
});
