// Intent: Packdeck CLI provides --help/-h/help, --version/-V/-v/version, machine-readable `packdeck schema [command]`,
// structured --json error responses on stderr with global semantic exit codes (0, 1, 2, 3, 4, 5, 64), and CLI
// parity for drafts list/read, tags, and Library Organizer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import pkg from "../package.json" with { type: "json" };
import { classifyCliError, EXIT_CODES, formatCliJsonError } from "../src/cli-errors.ts";
import type { CliRootSchema } from "../src/cli-spec.ts";
import { stageImport } from "../src/import-draft.ts";
import { packFilesRoot } from "../src/paths.ts";
import { loadTags } from "../src/store.ts";
import { withWriteLock } from "../src/transaction.ts";
import { copyPackage } from "../src/view-package.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { codePackage, guest } from "./code-fixtures.ts";
import { commandHome } from "./command-home.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { stubNetwork } from "./local-git.ts";
import { scratchFolder } from "./scratch-folder.ts";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const bin = path.join(root, "src", "bin.js");
const fixtures = path.join(root, "test", "fixtures");

// Formal verification (bounded check 1):
// Rule: Every command and subcommand listed by `packdeck schema` provides working `--help`, `-h`, `help`, and
// `schema` output with exit 0 and zero filesystem side effects, unknown commands/flags exit 64 (`INVALID_USAGE`)
// with structured JSON on stderr under `--json` and empty stdout before creating PACKDECK_HOME, and `--help` /
// `--version` after free-text flags remain literal values.
test("formal bounded check: every schema command/subcommand matches help and schema cleanly without touching disk", async (t) => {
  const { home, packdeck, files } = commandHome(t, "packdeck-cli-schema-formal-");
  const before = files();

  const rootSchemaRes = await packdeck("schema", "--json");
  assert.equal(rootSchemaRes.status, EXIT_CODES.OK, rootSchemaRes.stderr);
  assert.equal(rootSchemaRes.stderr, "");
  const rootSchema = JSON.parse(rootSchemaRes.stdout) as CliRootSchema;
  assert.equal(rootSchema.schemaVersion, 1);
  assert.equal(rootSchema.name, "packdeck");
  assert.equal(rootSchema.version, pkg.version);
  assert.deepEqual(
    rootSchema.exitCodes.map((entry) => entry.code),
    [0, 1, 2, 3, 4, 5, 64],
  );
  assert.ok(rootSchema.commands.length >= 35, `expected full command registry, got ${rootSchema.commands.length}`);
  assert.equal(rootSchema.errorEnvelope.shape.error.code.includes("CHECK_FAILED"), false);
  assert.ok(rootSchema.errorEnvelope.note.includes("doctor --check"));
  const profileExportSchema = rootSchema.commands
    .find((group) => group.command === "profile")
    ?.forms.find((form) => form.subcommand === "export");
  assert.equal(profileExportSchema?.readOnly, false);
  const launchCmdSchema = rootSchema.commands
    .find((group) => group.command === "launch-cmd")
    ?.forms[0];
  const launchProfileFlag = launchCmdSchema?.flags.find((flag) => flag.name === "--profile");
  assert.equal(launchProfileFlag?.takesValue, true);
  assert.equal(launchProfileFlag?.repeatable, false);
  assert.ok(launchCmdSchema?.mutuallyExclusive.some((group) => group.includes("--profile") && group.includes("--skill")));

  // Bare `packdeck`, `--help`, `-h`, `help`, `--version`, `-V`, `-v`, `version`
  for (const args of [[], ["--help"], ["-h"], ["help"]]) {
    const plain = await packdeck(...args);
    assert.equal(plain.status, EXIT_CODES.OK, args.join(" "));
    assert.equal(plain.stderr, "", args.join(" "));
    assert.ok(plain.stdout.includes(`packdeck ${pkg.version}`), args.join(" "));
    assert.ok(plain.stdout.includes("Exit codes:"), args.join(" "));
    const asJson = await packdeck(...args, "--json");
    assert.equal(asJson.status, EXIT_CODES.OK, `${args.join(" ")} --json`);
    assert.equal(asJson.stderr, "");
    assert.deepEqual(JSON.parse(asJson.stdout), rootSchema);
  }
  for (const args of [["--version"], ["-V"], ["-v"], ["version"]]) {
    const plain = await packdeck(...args);
    assert.equal(plain.status, EXIT_CODES.OK, args.join(" "));
    assert.equal(plain.stderr, "", args.join(" "));
    assert.equal(plain.stdout.trim(), `packdeck ${pkg.version}`);
    const asJson = await packdeck(...args, "--json");
    assert.equal(asJson.status, EXIT_CODES.OK, `${args.join(" ")} --json`);
    assert.equal(asJson.stderr, "");
    assert.deepEqual(JSON.parse(asJson.stdout), { name: "packdeck", version: pkg.version });
  }

  let checkedForms = 0;
  for (const group of rootSchema.commands) {
    // Command-level schema and help
    const groupSchemaRes = await packdeck("schema", group.command);
    assert.equal(groupSchemaRes.status, EXIT_CODES.OK, `schema ${group.command}: ${groupSchemaRes.stderr}`);
    const groupSchema = JSON.parse(groupSchemaRes.stdout) as { command: string; subcommands: string[]; forms: unknown[] };
    assert.equal(groupSchema.command, group.command);
    assert.deepEqual(groupSchema.subcommands, group.subcommands);

    for (const helpArgs of [[group.command, "--help"], [group.command, "-h"], ["help", group.command]]) {
      const helpRes = await packdeck(...helpArgs);
      assert.equal(helpRes.status, EXIT_CODES.OK, `${helpArgs.join(" ")}: ${helpRes.stderr}`);
      assert.equal(helpRes.stderr, "", helpArgs.join(" "));
      assert.ok(helpRes.stdout.includes(`packdeck ${group.command}`), helpArgs.join(" "));
      const jsonHelpRes = await packdeck(...helpArgs, "--json");
      assert.equal(jsonHelpRes.status, EXIT_CODES.OK, `${helpArgs.join(" ")} --json`);
      assert.deepEqual(JSON.parse(jsonHelpRes.stdout), groupSchema);
    }

    for (const form of group.forms) {
      checkedForms += 1;
      if (form.subcommand) {
        const subSchemaRes = await packdeck("schema", group.command, form.subcommand);
        assert.equal(subSchemaRes.status, EXIT_CODES.OK, `schema ${form.name}: ${subSchemaRes.stderr}`);
        const subSchema = JSON.parse(subSchemaRes.stdout) as { name: string; command: string; subcommand: string };
        assert.equal(subSchema.name, form.name);
        assert.equal(subSchema.subcommand, form.subcommand);
        for (const subHelpArgs of [
          [group.command, form.subcommand, "--help"],
          [group.command, form.subcommand, "-h"],
          ["help", group.command, form.subcommand],
        ]) {
          const res = await packdeck(...subHelpArgs);
          assert.equal(res.status, EXIT_CODES.OK, `${subHelpArgs.join(" ")}: ${res.stderr}`);
          assert.equal(res.stderr, "");
          assert.ok(res.stdout.includes(form.usage), `${subHelpArgs.join(" ")} missing usage ${form.usage}`);
        }
      }
    }
  }
  assert.ok(checkedForms >= 70, `expected all CLI forms checked, got ${checkedForms}`);

  // Unknown commands and invalid meta arguments exit 64 without creating PACKDECK_HOME.
  for (const bad of [
    ["no-such-cmd"],
    ["no-such-cmd", "--help"],
    ["help", "no-such-cmd"],
    ["help", "profile", "no-such-sub"],
    ["schema", "no-such-cmd"],
    ["schema", "profile", "no-such-sub"],
    ["profile", "no-such-sub", "--help"],
    ["--version", "extra"],
    ["--help", "extra"],
    ["version", "extra"],
    ["schema", "profile", "add", "extra"],
  ]) {
    const plain = await packdeck(...bad);
    assert.equal(plain.status, EXIT_CODES.INVALID_USAGE, `${bad.join(" ")}: ${plain.stderr}`);
    assert.equal(plain.stdout, "");
    assert.ok(plain.stderr.length > 0);
    const json = await packdeck(...bad, "--json");
    assert.equal(json.status, EXIT_CODES.INVALID_USAGE, `${bad.join(" ")} --json: ${json.stderr}`);
    assert.equal(json.stdout, "");
    const parsed = JSON.parse(json.stderr) as { ok: boolean; error: { code: string; exitCode: number; message: string } };
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error.code, "INVALID_USAGE");
    assert.equal(parsed.error.exitCode, EXIT_CODES.INVALID_USAGE);
    assert.equal(parsed.error.message, plain.stderr);
  }

  assert.equal(fs.existsSync(path.join(home, ".packdeck")), false);
  assert.deepEqual(files(), before);

  // Free-text flags keep --help / -h / --version as literal text instead of triggering help/version.
  for (const literalText of ["--help", "-h", "--version"]) {
    const staged = await packdeck("stage", "build", "--text", literalText, "--for", "claude", "--json");
    assert.equal(staged.status, EXIT_CODES.OK, `${literalText}: ${staged.stderr}`);
    assert.equal(JSON.parse(staged.stdout).request, literalText);
  }
});

// Formal verification (bounded check 2):
// Rule: Across the bounded set of CLI error cases tried (covering exit codes 1, 2, 3, 4, 5, and 64 — missing packs,
// slash commands, profiles, drafts, skills, hooks, agents, MCP servers, guardrails, accounts, code plugins, user input
// files, and staged index/marketplace items; busy library lock, non-TTY consent, profile-held pack, update refusal,
// blocking draft findings, MCP duplicate keys, blocked Codex profile window, unapproved code plugin, and Antigravity
// refusals; duplicate profiles, stale hashes/digests/snapshots, changed draft sources, and lost-pack recovery
// conflicts; invalid flags/args, malformed stage import links, unknown harnesses, missing --preview-hash, malformed
// profile import files, and blank tag words; check failures; and unreadable/corrupt I/O, damaged code plugin, and bad
// remote marketplace file), plain and --json runs return the exact numeric exit code from the approved table, --json
// writes a single valid JSON error envelope to stderr with empty stdout (routing progress notices into error.notices),
// and control/invisible chars are escaped.
test("formal bounded check: semantic exit codes and structured --json error envelopes match across the tried error cases", async (t) => {
  const { home, write, skill, packdeck } = commandHome(t, "packdeck-cli-errors-formal-");
  // Place node on the isolated PATH so demo-pack's hook passes runner lookup and parts allow reaches the non-TTY refusal.
  const homeBin = path.join(home, "bin");
  fs.mkdirSync(homeBin, { recursive: true });
  if (process.platform === "win32") {
    fs.copyFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), path.join(homeBin, "node.exe"));
  } else {
    fs.symlinkSync(process.execPath, path.join(homeBin, "node"));
  }
  skill(".claude/skills/release-notes");
  skill(".claude/skills/dup-skill");
  skill(".codex/skills/dup-skill");
  write(".claude/settings.json", JSON.stringify({
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo guard" }] }],
    },
  }));
  write(".claude.json", '{"mcpServers":{"dup-srv":{"command":"echo","args":["a"],"command":"echo"}}}');
  write(".claude/skills/broken-link-skill/SKILL.md", "---\nname: broken\ndescription: Broken.\n---\n");
  fs.symlinkSync(path.join(home, "missing-target"), path.join(home, ".claude", "skills", "dangling"));
  const packDir = path.join(home, "demo-pack");
  skill("demo-pack/skills/alpha");
  write("demo-pack/.claude-plugin/plugin.json", JSON.stringify({ name: "demo-pack", version: "1.0.0", description: "Demo" }));
  write("demo-pack/hooks/hooks.json", JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/hooks/check.mjs" }] }] } }));
  write("demo-pack/hooks/check.mjs", "process.exit(0);\n");

  // Add a local pack and remove its copied files/ so re-adding a different folder with the same id hits lost-pack recovery conflict (5).
  const lostSourceA = path.join(home, "lost-a", "lost-pack");
  const lostSourceB = path.join(home, "lost-b", "lost-pack");
  skill("lost-a/lost-pack/skills/one");
  skill("lost-b/lost-pack/skills/one");
  assert.equal((await packdeck("add", lostSourceA)).status, 0);
  fs.rmSync(packFilesRoot(path.join(home, ".packdeck"), "lost-pack"), { recursive: true, force: true });

  assert.equal((await packdeck("add", packDir)).status, 0);
  assert.equal((await packdeck("profile", "create", "Daily")).status, 0);
  assert.equal((await packdeck("profile", "create", "Held")).status, 0);
  assert.equal((await packdeck("profile", "add", "Held", "--pack", "demo-pack")).status, 0);
  const parts = JSON.parse((await packdeck("parts", "--json")).stdout) as Array<{ id: string; kind: string }>;
  const hookPartId = parts.find((p) => p.kind === "hook")!.id;
  const hooks = JSON.parse((await packdeck("hooks", "list", "--json")).stdout) as Array<{ id: string; command?: string }>;
  const installedHookId = hooks.find((h) => h.command === "echo guard")!.id;
  const exportedProfile = path.join(home, "exported-profiles.json");
  assert.equal((await packdeck("profile", "export", "--out", exportedProfile)).status, 0);

  // Malformed profile import files (unexpected top-level key, empty pack id, invalid JSON) must exit 64.
  const malformedProfileJson = path.join(home, "malformed-profile-json.json");
  write("malformed-profile-json.json", "{not valid json");
  const malformedProfileExtra = path.join(home, "malformed-profile-extra.json");
  write("malformed-profile-extra.json", JSON.stringify({
    format: "packdeck-profiles",
    version: 1,
    packs: [],
    profiles: [],
    tags: {},
    extra: 1,
  }));
  const malformedProfileEmptyPack = path.join(home, "malformed-profile-empty-pack.json");
  write("malformed-profile-empty-pack.json", JSON.stringify({
    format: "packdeck-profiles",
    version: 1,
    packs: [{ id: "" }],
    profiles: [],
    tags: {},
  }));

  // Stage a folder import draft with a blocking hidden-character finding so confirm hits "fix or drop the blockers first".
  const blockedFolder = path.join(home, "blocked-folder");
  write("blocked-folder/skills/alpha/SKILL.md", "---\nname: alpha\ndescription: Blocked.\n---\n\nHidden\u200bcharacter.\n");
  const blockedStage = await packdeck("stage", "folder", blockedFolder, "--json");
  assert.equal(blockedStage.status, 0, blockedStage.stderr);
  const blockedStageObj = JSON.parse(blockedStage.stdout) as { id: string; choices: Array<{ code: string }> };
  const blockedDraftId = blockedStageObj.id;
  const blockedSelection = path.join(home, "blocked-selection.json");
  write("blocked-selection.json", JSON.stringify({ selection: blockedStageObj.choices.map((c) => c.code) }));
  assert.equal((await packdeck("validate", blockedDraftId, "--draft", blockedSelection, "--json")).status, 0);

  // Stage and validate a folder draft, then modify its source file so `confirm` triggers "source changed; stage again" (exit 5).
  const mutableSource = path.join(home, "mutable-pack");
  skill("mutable-pack/skills/one");
  const stagedFolder = await packdeck("stage", "folder", mutableSource, "--json");
  assert.equal(stagedFolder.status, 0, stagedFolder.stderr);
  const stagedFolderObj = JSON.parse(stagedFolder.stdout) as { id: string; choices: Array<{ code: string }> };
  const staleFolderDraftId = stagedFolderObj.id;
  const folderSelection = path.join(home, "folder-selection.json");
  write("folder-selection.json", JSON.stringify({ selection: stagedFolderObj.choices.map((c) => c.code) }));
  assert.equal((await packdeck("validate", staleFolderDraftId, "--draft", folderSelection, "--json")).status, 0);
  write("mutable-pack/skills/one/SKILL.md", "---\nname: one\ndescription: Changed after staging.\n---\n");

  const emptyFolder = path.join(home, "empty-stage-folder");
  fs.mkdirSync(emptyFolder, { recursive: true });
  const zeroSha = "0".repeat(64);
  const zeroDraft = "00000000-0000-0000-0000-000000000000";

  // Install an unapproved code plugin package and a damaged code plugin package so plugins on/inspect cover 3, 4, and 1.
  const codePluginSrc = codePackage(fs.realpathSync.native(home), "code:unapproved-demo", "source", "catalog.example.org", guest("{}"));
  const unapprovedPkg = copyPackage(codePluginSrc);
  const codeViewsDir = path.join(home, ".packdeck", ".code-views");
  fs.mkdirSync(codeViewsDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(codeViewsDir, "unapproved-demo.pkg"), unapprovedPkg.data, { mode: 0o600 });
  fs.writeFileSync(path.join(codeViewsDir, "damaged-demo.pkg"), "{broken", { mode: 0o600 });

  // Cases that throw errors (stdout must be empty, stderr plain vs single structured JSON object, exact numeric exit codes).
  const errorCases: Array<{ label: string; args: string[]; jsonArgs?: string[]; expectedCode: string; expectedExit: number; expectMessage?: RegExp; expectNotice?: RegExp }> = [
    // 64: INVALID_USAGE
    { label: "usage: unknown flag", args: ["remove", "demo-pack", "--bogus"], expectedCode: "INVALID_USAGE", expectedExit: 64 },
    { label: "usage: missing flag value", args: ["profile", "add", "Daily", "--pack"], jsonArgs: ["--json", "profile", "add", "Daily", "--pack"], expectedCode: "INVALID_USAGE", expectedExit: 64, expectMessage: /--pack needs a value/ },
    { label: "usage: invalid page", args: ["organize", "audit", "--page", "-1"], expectedCode: "INVALID_USAGE", expectedExit: 64 },
    { label: "usage: invalid draft id", args: ["drafts", "read", "not-a-uuid"], expectedCode: "INVALID_USAGE", expectedExit: 64 },
    { label: "usage: mistyped skill harness", args: ["skill", "off", "release-notes", "--harness", "Codex"], expectedCode: "INVALID_USAGE", expectedExit: 64 },
    { label: "usage: mistyped trigger agent", args: ["trigger", "test", "draft notes", "--agent", "bogus-agent"], expectedCode: "INVALID_USAGE", expectedExit: 64 },
    { label: "usage: unknown build agent", args: ["stage", "build", "--text", "Build helper", "--for", "unknown-agent"], expectedCode: "INVALID_USAGE", expectedExit: 64 },
    { label: "usage: ambiguous launch-cmd skill", args: ["launch-cmd", "--skill", "dup-skill"], expectedCode: "INVALID_USAGE", expectedExit: 64 },
    { label: "usage: unknown launch-cmd harness", args: ["launch-cmd", "--skill", "release-notes", "--harness", "bogus"], expectedCode: "INVALID_USAGE", expectedExit: 64 },
    { label: "usage: launch-cmd --launch without --preview-hash", args: ["launch-cmd", "--skill", "release-notes", "--harness", "claude", "--launch"], expectedCode: "INVALID_USAGE", expectedExit: 64 },
    { label: "usage: launch-cmd --profile unsupported harness", args: ["launch-cmd", "--profile", "Daily", "--harness", "grok"], expectedCode: "INVALID_USAGE", expectedExit: 64 },
    { label: "usage: malformed skills.sh link", args: ["stage", "import", "https://skills.sh/only-two"], expectedCode: "INVALID_USAGE", expectedExit: 64 },
    { label: "usage: malformed archive fragment link", args: ["stage", "import", "https://example.com/archive.zip#bogus"], expectedCode: "INVALID_USAGE", expectedExit: 64 },
    { label: "usage: malformed @ ref link", args: ["stage", "import", "owner/repo@bad ref"], expectedCode: "INVALID_USAGE", expectedExit: 64 },
    { label: "usage: malformed profile import JSON", args: ["profile", "import", malformedProfileJson], expectedCode: "INVALID_USAGE", expectedExit: 64 },
    { label: "usage: malformed profile import unexpected key", args: ["profile", "import", malformedProfileExtra], expectedCode: "INVALID_USAGE", expectedExit: 64 },
    { label: "usage: malformed profile import empty pack id", args: ["profile", "import", malformedProfileEmptyPack], expectedCode: "INVALID_USAGE", expectedExit: 64 },
    { label: "usage: blank tag on tags set", args: ["tags", "set", "demo-pack:alpha", ""], expectedCode: "INVALID_USAGE", expectedExit: 64 },
    { label: "usage: blank tag on tags add", args: ["tags", "add", "demo-pack:alpha", "   "], expectedCode: "INVALID_USAGE", expectedExit: 64 },
    { label: "usage: blank tag on tags remove", args: ["tags", "remove", "demo-pack:alpha", ""], expectedCode: "INVALID_USAGE", expectedExit: 64 },
    { label: "usage: unknown account name", args: ["account", "disconnect", "claude"], expectedCode: "INVALID_USAGE", expectedExit: 64 },
    // 3: NOT_FOUND
    { label: "not-found: missing pack on remove", args: ["remove", "no-such-pack"], expectedCode: "NOT_FOUND", expectedExit: 3 },
    { label: "not-found: missing pack on pack on", args: ["pack", "on", "no-such-pack"], expectedCode: "NOT_FOUND", expectedExit: 3 },
    { label: "not-found: missing pack on read", args: ["read", "no-such-pack:alpha"], expectedCode: "NOT_FOUND", expectedExit: 3 },
    { label: "not-found: missing pack on profile add", args: ["profile", "add", "Daily", "--pack", "no-such-pack"], expectedCode: "NOT_FOUND", expectedExit: 3 },
    { label: "not-found: missing slash command on read", args: ["commands", "read", "no-such-cmd"], expectedCode: "NOT_FOUND", expectedExit: 3 },
    { label: "not-found: missing slash command on off", args: ["commands", "off", "no-such-cmd"], expectedCode: "NOT_FOUND", expectedExit: 3 },
    { label: "not-found: missing profile member", args: ["profile", "remove", "Daily", "--pack", "demo-pack"], expectedCode: "NOT_FOUND", expectedExit: 3 },
    { label: "not-found: disconnected account", args: ["account", "disconnect", "codex"], expectedCode: "NOT_FOUND", expectedExit: 3 },
    { label: "not-found: missing guardrail", args: ["hooks", "test", installedHookId, "--remove-case", "no-such-guardrail"], expectedCode: "NOT_FOUND", expectedExit: 3 },
    { label: "not-found: missing profile", args: ["on", "no-such-profile"], expectedCode: "NOT_FOUND", expectedExit: 3 },
    { label: "not-found: missing launch-cmd profile", args: ["launch-cmd", "--profile", "no-such-profile", "--harness", "claude"], expectedCode: "NOT_FOUND", expectedExit: 3 },
    { label: "not-found: missing draft", args: ["drafts", "read", zeroDraft], expectedCode: "NOT_FOUND", expectedExit: 3 },
    { label: "not-found: missing skill", args: ["skill", "off", "no-such-skill"], expectedCode: "NOT_FOUND", expectedExit: 3 },
    { label: "not-found: missing hook", args: ["hooks", "off", "no-such-hook"], expectedCode: "NOT_FOUND", expectedExit: 3 },
    { label: "not-found: missing agent", args: ["agents", "off", "no-such-agent"], expectedCode: "NOT_FOUND", expectedExit: 3 },
    { label: "not-found: missing mcp server", args: ["mcp", "off", "no-such-mcp"], expectedCode: "NOT_FOUND", expectedExit: 3 },
    { label: "not-found: missing user input file", args: ["profile", "import", path.join(home, "no-such-file.json")], expectedCode: "NOT_FOUND", expectedExit: 3 },
    { label: "not-found: missing code plugin on inspect", args: ["plugins", "inspect", "code:no-such-plugin"], expectedCode: "NOT_FOUND", expectedExit: 3 },
    { label: "not-found: missing code plugin on plugins on", args: ["plugins", "on", "code:no-such-plugin"], expectedCode: "NOT_FOUND", expectedExit: 3 },
    { label: "not-found: missing profile with control chars", args: ["on", "bad\u001b[31m\u202ename"], expectedCode: "NOT_FOUND", expectedExit: 3 },
    // 4: REFUSED
    { label: "refused: antigravity connect", args: ["account", "connect", "antigravity"], expectedCode: "REFUSED", expectedExit: 4 },
    { label: "refused: organize send antigravity", args: ["organize", "send", "--agent", "antigravity", "--request", zeroSha, "--snapshot", zeroSha], expectedCode: "REFUSED", expectedExit: 4 },
    { label: "refused: non-tty parts allow", args: ["parts", "allow", hookPartId], expectedCode: "REFUSED", expectedExit: 4, expectMessage: /parts allow asks you in a terminal/ },
    { label: "refused: remove pack held by profile", args: ["remove", "demo-pack"], expectedCode: "REFUSED", expectedExit: 4, expectMessage: /remove demo-pack from profile Held first/ },
    { label: "refused: update while pack updates off", args: ["update", "demo-pack"], expectedCode: "REFUSED", expectedExit: 4, expectMessage: /Allow pack updates/ },
    { label: "refused: confirm draft with blocking findings", args: ["confirm", blockedDraftId], expectedCode: "REFUSED", expectedExit: 4, expectMessage: /fix or drop the blockers first/ },
    { label: "refused: mcp duplicate keys", args: ["mcp", "off", "claude-json:mcp:dup-srv"], expectedCode: "REFUSED", expectedExit: 4, expectMessage: /duplicate keys/ },
    { label: "refused: launch-cmd --profile blocked codex window", args: ["launch-cmd", "--profile", "Held", "--harness", "codex"], expectedCode: "REFUSED", expectedExit: 4, expectMessage: /Codex has no current copy/ },
    { label: "refused: unapproved code plugin on plugins on", args: ["plugins", "on", "code:unapproved-demo"], expectedCode: "REFUSED", expectedExit: 4, expectMessage: /Review this installation again in Plugins/ },
    // 1: RUNTIME_ERROR (damaged code plugin stays 1 while missing code plugin exits 3)
    { label: "runtime: damaged code plugin package", args: ["plugins", "inspect", "code:damaged-demo"], expectedCode: "RUNTIME_ERROR", expectedExit: 1 },
    // 5: CONFLICT
    { label: "conflict: duplicate profile", args: ["profile", "create", "Daily"], expectedCode: "CONFLICT", expectedExit: 5 },
    { label: "conflict: profile slug collision", args: ["profile", "create", "daily"], expectedCode: "CONFLICT", expectedExit: 5 },
    { label: "conflict: stale restore hash", args: ["restore", "--hash", zeroSha], expectedCode: "CONFLICT", expectedExit: 5 },
    { label: "conflict: stale profile import digest", args: ["profile", "import", exportedProfile, "--apply", "--digest", zeroSha], expectedCode: "CONFLICT", expectedExit: 5, expectMessage: /profile import bundle changed/ },
    { label: "conflict: stale folder draft source changed", args: ["confirm", staleFolderDraftId], expectedCode: "CONFLICT", expectedExit: 5, expectMessage: /source changed; stage again/ },
    { label: "conflict: lost pack recovery from different source", args: ["add", lostSourceB], expectedCode: "CONFLICT", expectedExit: 5, expectMessage: /files are gone/ },
    { label: "conflict: stale organize check", args: ["organize", "check", "--request", zeroSha, "--snapshot", zeroSha, "--reply", path.join(home, "demo-pack", ".claude-plugin", "plugin.json")], expectedCode: "CONFLICT", expectedExit: 5, expectMessage: /library changed since the request was shown/ },
    // Notice routing under --json: failed stage folder must emit ONE JSON error object with running notice inside error.notices
    { label: "json-notice: failed stage folder keeps single JSON stderr", args: ["stage", "folder", emptyFolder], expectedCode: "INVALID_USAGE", expectedExit: 64, expectNotice: /^draft [0-9a-f-]+ is running$/ },
  ];

  for (const item of errorCases) {
    const plain = await packdeck(...item.args);
    const json = await packdeck(...(item.jsonArgs ?? [...item.args, "--json"]));
    assert.equal(plain.status, item.expectedExit, `${item.label} plain: ${plain.stderr}`);
    assert.equal(json.status, item.expectedExit, `${item.label} json: ${json.stderr}`);
    assert.equal(plain.stdout, "", `${item.label} plain stdout`);
    assert.equal(json.stdout, "", `${item.label} json stdout`);
    const parsed = JSON.parse(json.stderr) as { ok: boolean; error: { code: string; exitCode: number; message: string; notices?: string[] } };
    assert.equal(parsed.ok, false, item.label);
    assert.equal(parsed.error.code, item.expectedCode, `${item.label}: ${json.stderr}`);
    assert.equal(parsed.error.exitCode, item.expectedExit, item.label);
    if (item.expectMessage) {
      assert.match(parsed.error.message, item.expectMessage, `${item.label} message`);
    }
    if (item.expectNotice) {
      assert.ok(parsed.error.notices?.some((line) => item.expectNotice!.test(line)), `${item.label} missing notice: ${json.stderr}`);
      assert.ok(plain.stderr.endsWith(parsed.error.message), `${item.label} plain stderr tail`);
    } else {
      assert.equal(parsed.error.message, plain.stderr, item.label);
    }
    assert.equal(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202e]/.test(parsed.error.message), false, `${item.label} leaked control/bidi char`);
  }

  // Exit 4 (REFUSED): library held by another live process (real write lock held by this runner while a child CLI runs).
  withWriteLock(path.join(home, ".packdeck"), () => {
    const busyEnv = { ...fileOnlyEnv(home), PACKDECK_HOME: path.join(home, ".packdeck"), PACKDECK_GROK_SYSTEM_DIR: "" };
    const plainBusy = spawnSync(process.execPath, [bin, "profile", "create", "BusyCheck"], { env: busyEnv, encoding: "utf8" });
    const jsonBusy = spawnSync(process.execPath, [bin, "profile", "create", "BusyCheck", "--json"], { env: busyEnv, encoding: "utf8" });
    assert.equal(plainBusy.status, 4, `busy library plain: ${plainBusy.stderr}`);
    assert.equal(jsonBusy.status, 4, `busy library json: ${jsonBusy.stderr}`);
    assert.equal(plainBusy.stdout, "");
    assert.equal(jsonBusy.stdout, "");
    const parsedBusy = JSON.parse(jsonBusy.stderr) as { ok: boolean; error: { code: string; exitCode: number; message: string } };
    assert.equal(parsedBusy.ok, false);
    assert.equal(parsedBusy.error.code, "REFUSED");
    assert.equal(parsedBusy.error.exitCode, 4);
    assert.equal(parsedBusy.error.message, plainBusy.stderr.trim());
  });

  // Exit 3 (NOT_FOUND) and Exit 1 (RUNTIME_ERROR): missing index skill, missing marketplace entry, and damaged remote marketplace file (offline stubbed transport).
  const wellKnownUrl = "https://example.com/.well-known/agent-skills/index.json";
  const marketplaceUrl = "https://example.com/marketplace.json";
  const badMarketplaceUrl = "https://example.com/bad/marketplace.json";
  const { network } = stubNetwork({
    [wellKnownUrl]: {
      body: JSON.stringify({
        skills: [{ name: "alpha", files: ["SKILL.md"] }],
      }),
    },
    [marketplaceUrl]: {
      body: JSON.stringify({
        plugins: [{ name: "only-entry", source: { source: "url", url: "https://github.com/example/skills.git" } }],
      }),
    },
    [badMarketplaceUrl]: {
      body: JSON.stringify({ notPlugins: true }),
    },
  });
  for (const [label, expectedCode, expectedExit, expectedMsg, runStage] of [
    ["not-found: missing skill in well-known index", "NOT_FOUND", 3, /no skill named no-such-skill in this index/, () => stageImport(path.join(home, ".packdeck"), `${wellKnownUrl}#@no-such-skill`, undefined, { network })],
    ["not-found: missing marketplace entry", "NOT_FOUND", 3, /the marketplace has no entry named no-such-entry/, () => stageImport(path.join(home, ".packdeck"), marketplaceUrl, undefined, { entry: "no-such-entry", network })],
    ["runtime: bad remote marketplace file", "RUNTIME_ERROR", 1, /invalid marketplace file/, () => stageImport(path.join(home, ".packdeck"), badMarketplaceUrl, undefined, { network })],
  ] as const) {
    let caught: unknown;
    try {
      await runStage();
    } catch (error) {
      caught = error;
    }
    assert.ok(caught, `${label}: expected error`);
    const classified = classifyCliError(caught);
    assert.equal(classified.exitCode, expectedExit, `${label}: ${classified.message}`);
    assert.equal(classified.code, expectedCode, label);
    assert.match(classified.message, expectedMsg, label);
    const envelope = JSON.parse(formatCliJsonError(classified)) as { ok: boolean; error: { code: string; exitCode: number } };
    assert.equal(envelope.ok, false, label);
    assert.equal(envelope.error.code, expectedCode, label);
    assert.equal(envelope.error.exitCode, expectedExit, label);
  }

  // Exit 2 (CHECK_FAILED): doctor --check and trigger test --expect keep exit 2 with normal report on stdout.
  for (const checkArgs of [
    ["doctor", "--check"],
    ["trigger", "test", "draft release notes", "--expect", "nonexistent-skill"],
  ]) {
    const plain = await packdeck(...checkArgs);
    const json = await packdeck(...checkArgs, "--json");
    assert.equal(plain.status, 2, `${checkArgs.join(" ")} plain`);
    assert.equal(json.status, 2, `${checkArgs.join(" ")} json`);
    assert.doesNotThrow(() => JSON.parse(json.stdout), `${checkArgs.join(" ")} --json stdout must stay valid JSON`);
  }

  // Exit 1 (RUNTIME_ERROR): EACCES unreadable user input file exits 1 (not 4), and damaged tags.json exits 1.
  if (!readsEverything) {
    const unreadable = path.join(home, "unreadable-import.json");
    write("unreadable-import.json", "{}");
    const allow = denyRead(unreadable);
    try {
      const plainIo = await packdeck("profile", "import", unreadable);
      const jsonIo = await packdeck("profile", "import", unreadable, "--json");
      assert.equal(plainIo.status, 1, plainIo.stderr);
      assert.equal(jsonIo.status, 1, jsonIo.stderr);
      assert.equal(jsonIo.stdout, "");
      const parsedIo = JSON.parse(jsonIo.stderr) as { ok: boolean; error: { code: string; exitCode: number } };
      assert.equal(parsedIo.ok, false);
      assert.equal(parsedIo.error.code, "RUNTIME_ERROR");
      assert.equal(parsedIo.error.exitCode, 1);
    } finally {
      allow();
    }
  }

  write(".packdeck/tags.json", "{ broken json");
  const plainRt = await packdeck("tags", "list");
  const jsonRt = await packdeck("tags", "list", "--json");
  assert.equal(plainRt.status, 1, plainRt.stderr);
  assert.equal(jsonRt.status, 1, jsonRt.stderr);
  assert.equal(jsonRt.stdout, "");
  const parsedRt = JSON.parse(jsonRt.stderr) as { ok: boolean; error: { code: string; exitCode: number; message: string } };
  assert.equal(parsedRt.ok, false);
  assert.equal(parsedRt.error.code, "RUNTIME_ERROR");
  assert.equal(parsedRt.error.exitCode, 1);
});

test("CLI parity: drafts list and drafts read inspect staged drafts and file contents", async (t) => {
  const { home, write, packdeck } = commandHome(t, "packdeck-cli-drafts-");

  // Absent PACKDECK_HOME: drafts list succeeds read-only without creating .packdeck
  const emptyList = await packdeck("drafts", "list", "--json");
  assert.equal(emptyList.status, 0, emptyList.stderr);
  assert.deepEqual(JSON.parse(emptyList.stdout), []);
  assert.equal(fs.existsSync(path.join(home, ".packdeck")), false);

  // Stage a build draft and validate a skill folder into it
  const staged = await packdeck("stage", "build", "--text", "Write release notes", "--for", "claude", "--json");
  assert.equal(staged.status, 0, staged.stderr);
  const draftId = (JSON.parse(staged.stdout) as { id: string }).id;
  write("draft-src/release-notes/SKILL.md", "---\nname: release-notes\ndescription: Writes release notes from git log.\n---\n\n# Release notes\n");
  assert.equal((await packdeck("validate", draftId, "--folder", path.join(home, "draft-src"), "--json")).status, 0);

  // Stage a folder import draft too so --kind filtering is exercised
  const folderDraft = await packdeck("stage", "folder", path.join(fixtures, "matt"), "--json");
  assert.equal(folderDraft.status, 0, folderDraft.stderr);
  const importId = (JSON.parse(folderDraft.stdout) as { id: string }).id;

  const all = JSON.parse((await packdeck("drafts", "--json")).stdout) as Array<{ id: string; kind: string; status: string }>;
  assert.equal(all.length, 2);
  assert.deepEqual(all.map((d) => d.id).sort(), [draftId, importId].sort());

  const onlyBuild = JSON.parse((await packdeck("drafts", "list", "--kind", "build", "--status", "open", "--json")).stdout) as Array<{ id: string; kind: string }>;
  assert.deepEqual(onlyBuild.map((d) => d.id), [draftId]);

  const plainList = await packdeck("drafts", "list");
  assert.equal(plainList.status, 0, plainList.stderr);
  assert.ok(plainList.stdout.includes(draftId));

  // drafts read lists files and reads one file
  const listedFiles = JSON.parse((await packdeck("drafts", "read", draftId, "--json")).stdout) as { id: string; files: string[] };
  assert.equal(listedFiles.id, draftId);
  assert.deepEqual(listedFiles.files, ["release-notes/SKILL.md"]);

  const readJson = JSON.parse((await packdeck("drafts", "read", draftId, "--file", "release-notes/SKILL.md", "--json")).stdout) as { id: string; text: string };
  assert.ok(readJson.text.includes("# Release notes"));

  const missingFile = await packdeck("drafts", "read", draftId, "--file", "nope.md", "--json");
  assert.equal(missingFile.status, EXIT_CODES.NOT_FOUND);
  assert.equal(JSON.parse(missingFile.stderr).error.code, "NOT_FOUND");
});

test("CLI parity: tags list, set, add, remove, clear, and batch persist normalized tags.json", async (t) => {
  const { home, write, packdeck } = commandHome(t, "packdeck-cli-tags-");
  const packdeckHome = path.join(home, ".packdeck");
  write(".claude/settings.json", JSON.stringify({
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo tag-hook" }] }],
    },
  }));

  // Absent PACKDECK_HOME: tags list is read-only and creates nothing
  const empty = await packdeck("tags", "--json");
  assert.equal(empty.status, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout), {});
  assert.equal(fs.existsSync(packdeckHome), false);

  const setRes = await packdeck("tags", "set", "matt:tdd", "qa", "Code", "QA", "--json");
  assert.equal(setRes.status, 0, setRes.stderr);
  assert.deepEqual(JSON.parse(setRes.stdout).tags, ["qa", "Code"]);

  // Blank tag words are refused with exit 64 instead of clearing existing tags.
  for (const blankArgs of [
    ["tags", "set", "matt:tdd", ""],
    ["tags", "set", "matt:tdd", "   "],
    ["tags", "add", "matt:tdd", ""],
    ["tags", "remove", "matt:tdd", "  "],
  ]) {
    const blankRes = await packdeck(...blankArgs, "--json");
    assert.equal(blankRes.status, EXIT_CODES.INVALID_USAGE, blankArgs.join(" "));
    assert.equal(JSON.parse(blankRes.stderr).error.code, "INVALID_USAGE");
    assert.deepEqual(loadTags(packdeckHome)["matt:tdd"], ["qa", "Code"]);
  }

  // Hook tag add/remove resolves hook:<id> to its canonical saved key and reports saved tags accurately.
  const hooks = JSON.parse((await packdeck("hooks", "list", "--json")).stdout) as Array<{ id: string; command?: string }>;
  const hookRef = `hook:${hooks.find((h) => h.command === "echo tag-hook")!.id}`;
  const hookAddPlain = await packdeck("tags", "add", hookRef, "security");
  assert.equal(hookAddPlain.status, 0, hookAddPlain.stderr);
  assert.match(hookAddPlain.stdout, /^hook:settings:.+: security$/);
  const hookAddJson = await packdeck("tags", "add", hookRef, "ci", "--json");
  assert.equal(hookAddJson.status, 0, hookAddJson.stderr);
  const hookAdded = JSON.parse(hookAddJson.stdout) as { key: string; tags: string[] };
  assert.deepEqual(hookAdded.tags, ["security", "ci"]);
  assert.deepEqual(loadTags(packdeckHome)[hookAdded.key], ["security", "ci"]);
  const hookRmJson = await packdeck("tags", "remove", hookRef, "security", "--json");
  assert.equal(hookRmJson.status, 0, hookRmJson.stderr);
  const hookRemoved = JSON.parse(hookRmJson.stdout) as { key: string; tags: string[] };
  assert.equal(hookRemoved.key, hookAdded.key);
  assert.deepEqual(hookRemoved.tags, ["ci"]);
  const hookRmLastPlain = await packdeck("tags", "remove", hookRef, "ci");
  assert.equal(hookRmLastPlain.status, 0, hookRmLastPlain.stderr);
  assert.equal(hookRmLastPlain.stdout.trim(), `Cleared tags for ${hookAdded.key}.`);

  const addRes = await packdeck("tags", "add", "matt:tdd", "workflow", "code", "--json");
  assert.equal(addRes.status, 0, addRes.stderr);
  assert.deepEqual(JSON.parse(addRes.stdout).tags, ["qa", "Code", "workflow"]);

  const batchRes = await packdeck("tags", "batch", "--key", "matt:tdd", "--key", "pstack:plan", "--add", "daily", "--json");
  assert.equal(batchRes.status, 0, batchRes.stderr);
  assert.equal(JSON.parse(batchRes.stdout).updated, 2);

  const filteredByTag = JSON.parse((await packdeck("tags", "list", "--tag", "DAILY", "--json")).stdout) as Record<string, string[]>;
  assert.deepEqual(Object.keys(filteredByTag).sort(), ["matt:tdd", "pstack:plan"]);

  const filteredByKey = JSON.parse((await packdeck("tags", "list", "--key", "pstack:plan", "--json")).stdout) as Record<string, string[]>;
  assert.deepEqual(filteredByKey, { "pstack:plan": ["daily"] });

  const rmRes = await packdeck("tags", "remove", "matt:tdd", "WORKFLOW", "daily", "--json");
  assert.equal(rmRes.status, 0, rmRes.stderr);
  assert.deepEqual(JSON.parse(rmRes.stdout).tags, ["qa", "Code"]);

  const clearRes = await packdeck("tags", "clear", "pstack:plan", "--json");
  assert.equal(clearRes.status, 0, clearRes.stderr);
  assert.deepEqual(loadTags(packdeckHome), { "matt:tdd": ["qa", "Code"] });

  const setClear = await packdeck("tags", "set", "matt:tdd", "--clear", "--json");
  assert.equal(setClear.status, 0, setClear.stderr);
  assert.deepEqual(loadTags(packdeckHome), {});

  // Conflicting flags refuse cleanly with exit 64
  const badBatch = await packdeck("tags", "batch", "--key", "matt:tdd", "--set", "a", "--add", "b", "--json");
  assert.equal(badBatch.status, EXIT_CODES.INVALID_USAGE);
  assert.equal(JSON.parse(badBatch.stderr).error.code, "INVALID_USAGE");
});

test("CLI parity: organize audit, request, check, and apply (--from-reply and --picks) detect duplicates/drift and guard staleness", async (t) => {
  const { home, write, packdeck } = commandHome(t, "packdeck-cli-organize-");
  const packdeckHome = path.join(home, ".packdeck");
  const copyA = path.join(home, "matt-a");
  const copyB = path.join(home, "matt-b");
  fs.cpSync(path.join(fixtures, "matt"), copyA, { recursive: true });
  fs.cpSync(path.join(fixtures, "matt"), copyB, { recursive: true });
  // Drift tdd in copyB while keeping grill-with-docs identical across both packs
  fs.writeFileSync(
    path.join(copyB, "skills", "tdd", "SKILL.md"),
    "---\nname: tdd\ndescription: Drives implementation with tests.\n---\n\nPRIVATE-BODY-SENTINEL\n",
  );
  assert.equal((await packdeck("add", copyA)).status, 0);
  assert.equal((await packdeck("add", copyB)).status, 0);

  // Offline audit finds duplicate grill-with-docs and drifted tdd
  const auditRes = await packdeck("organize", "audit", "--json");
  assert.equal(auditRes.status, 0, auditRes.stderr);
  const audit = JSON.parse(auditRes.stdout) as {
    skills: number;
    audit: { duplicates: Array<{ keys: string[] }>; drift: Array<{ keys: string[] }> };
    sha256: string;
    snapshot: string;
  };
  assert.equal(audit.skills, 4);
  assert.equal(audit.audit.duplicates.length, 1);
  assert.equal(audit.audit.drift.length, 1);

  // Organize request renders bounded prompt without leaking skill file body
  const reqRes = await packdeck("organize", "request", "--json");
  assert.equal(reqRes.status, 0, reqRes.stderr);
  const req = JSON.parse(reqRes.stdout) as {
    prompt: { text: string };
    sha256: string;
    snapshot: string;
    ids: Record<string, string>;
  };
  assert.equal(req.prompt.text.includes("PRIVATE-BODY-SENTINEL"), false);
  const firstId = Object.keys(req.ids)[0];
  const firstKey = req.ids[firstId];

  // Check a valid Organizer reply file
  const replyFile = path.join(home, "org-reply.json");
  write("org-reply.json", JSON.stringify({
    tags: [{ id: firstId, add: ["testing", "workflow"] }],
    duplicates: [],
    drift: [],
  }));
  const checkRes = await packdeck("organize", "check", "--request", req.sha256, "--snapshot", req.snapshot, "--reply", replyFile, "--json");
  assert.equal(checkRes.status, 0, checkRes.stderr);
  const checked = JSON.parse(checkRes.stdout) as { tags: Array<{ key: string; add: string[] }> };
  assert.deepEqual(checked.tags, [{ key: firstKey, add: ["testing", "workflow"] }]);

  // Apply using --from-reply persists tags atomically
  const applyRes = await packdeck("organize", "apply", "--request", req.sha256, "--snapshot", req.snapshot, "--from-reply", "--json");
  assert.equal(applyRes.status, 0, applyRes.stderr);
  assert.equal(JSON.parse(applyRes.stdout).applied, 1);
  assert.deepEqual(loadTags(packdeckHome)[firstKey], ["testing", "workflow"]);

  // Reusing the now-stale snapshot/sha256 exits 5 (CONFLICT) on both check and apply and changes nothing
  const staleCheck = await packdeck("organize", "check", "--request", req.sha256, "--snapshot", req.snapshot, "--reply", replyFile, "--json");
  assert.equal(staleCheck.status, EXIT_CODES.CONFLICT);
  assert.equal(JSON.parse(staleCheck.stderr).error.code, "CONFLICT");
  const staleApply = await packdeck("organize", "apply", "--request", req.sha256, "--snapshot", req.snapshot, "--from-reply", "--json");
  assert.equal(staleApply.status, EXIT_CODES.CONFLICT);
  assert.equal(JSON.parse(staleApply.stderr).error.code, "CONFLICT");
  assert.deepEqual(loadTags(packdeckHome)[firstKey], ["testing", "workflow"]);

  // Fresh request + explicit --picks file applies chosen subset cleanly
  const req2 = JSON.parse((await packdeck("organize", "request", "--json")).stdout) as { sha256: string; snapshot: string; keys: string[]; ids: Record<string, string> };
  const secondKey = req2.keys.find((k) => k !== firstKey)!;
  const picksFile = path.join(home, "picks.json");
  write("picks.json", JSON.stringify([{ key: secondKey, add: ["docs"] }]));
  const applyPicks = await packdeck("organize", "apply", "--request", req2.sha256, "--snapshot", req2.snapshot, "--picks", picksFile, "--json");
  assert.equal(applyPicks.status, 0, applyPicks.stderr);
  assert.deepEqual(loadTags(packdeckHome)[secondKey], ["docs"]);

  // Local claude stand-in proves `organize send` end-to-end through reply validation, persistence, and `--from-reply` apply.
  if (process.platform !== "win32") {
    const req3 = JSON.parse((await packdeck("organize", "request", "--json")).stdout) as { sha256: string; snapshot: string; ids: Record<string, string> };
    const thirdId = Object.keys(req3.ids).find((id) => req3.ids[id] !== firstKey && req3.ids[id] !== secondKey) ?? Object.keys(req3.ids)[0];
    const thirdKey = req3.ids[thirdId];
    const helpPath = path.join(fixtures, "providers", "claude-help.txt");
    const authPath = path.join(fixtures, "providers", "claude-auth-status.json");
    const standInScript = path.join(home, "claude-org-standin.mjs");
    fs.writeFileSync(
      standInScript,
      [
        'import fs from "node:fs";',
        "const args = process.argv.slice(2);",
        `if (args[0] === "--help") process.stdout.write(fs.readFileSync(${JSON.stringify(helpPath)}, "utf8"));`,
        `else if (args.includes("auth") && args.includes("status")) process.stdout.write(fs.readFileSync(${JSON.stringify(authPath)}, "utf8"));`,
        'else if (args[0] === "-p") {',
        '  const stdin = fs.readFileSync(0, "utf8");',
        '  if (stdin.includes("PRIVATE-BODY-SENTINEL")) process.exit(2);',
        `  const reply = JSON.stringify({ tags: [{ id: ${JSON.stringify(thirdId)}, add: ["ai-standin"] }], duplicates: [], drift: [] });`,
        '  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: reply, modelUsage: { "claude-sonnet-4-6": { outputTokens: 18 } }, usage: { input_tokens: 80, output_tokens: 18 } }) + "\\n");',
        "} else process.exitCode = 1;",
      ].join("\n") + "\n",
    );
    const binDir = path.join(home, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "claude"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(standInScript)} "$@"\n`, { mode: 0o755 });

    const sendRes = await packdeck("organize", "send", "--agent", "claude", "--request", req3.sha256, "--snapshot", req3.snapshot, "--json");
    assert.equal(sendRes.status, 0, sendRes.stderr);
    const sent = JSON.parse(sendRes.stdout) as { send: { route: string; model: string }; reply: { tags: Array<{ key: string; add: string[] }> } };
    assert.equal(sent.send.route, "claude-code");
    assert.deepEqual(sent.reply.tags, [{ key: thirdKey, add: ["ai-standin"] }]);

    const applySent = await packdeck("organize", "apply", "--request", req3.sha256, "--snapshot", req3.snapshot, "--from-reply", "--json");
    assert.equal(applySent.status, 0, applySent.stderr);
    assert.deepEqual(loadTags(packdeckHome)[thirdKey], ["ai-standin"]);
  }
});

test("src/bin.js never writes compile-cache for --help, --version, schema, or per-command --help", (t) => {
  const rootDir = scratchFolder(t, "packdeck-bin-nocache-");
  const packdeckHome = path.join(rootDir, ".packdeck");
  fs.mkdirSync(packdeckHome, { recursive: true });
  const env = { ...fileOnlyEnv(rootDir), PACKDECK_HOME: packdeckHome };
  for (const args of [["--version"], ["--help"], ["schema"], ["schema", "profile"], ["hooks", "--help"]]) {
    const res = spawnSync(process.execPath, [bin, ...args], { env, encoding: "utf8" });
    assert.equal(res.status, 0, `${args.join(" ")}: ${res.stderr}`);
    assert.equal(fs.existsSync(path.join(packdeckHome, "compile-cache")), false, `${args.join(" ")} wrote compile-cache`);
  }
});
