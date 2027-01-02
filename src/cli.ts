#!/usr/bin/env node
import { packagedWorker } from "./code-contracts.ts";
import { codeViews } from "./code-views.ts";
import { agentName, isAgentNamed } from "./harness-registry.ts";
import { homesFromEnv, withCustomSkillRoots } from "./paths.ts";
import { readMcpSpec, type previewMcpTranslation } from "./mcp-translate.ts";
import { unreadableDetail, type DiscoverOptions } from "./skills.ts";
import { ignoredLinkPartNotice } from "./ignored-link-part.ts";
import { LinkedSkillKept, PackdeckError, loadProfiles, loadSettings, loadTags, readProfiles, readState, readSwitches } from "./store.ts";
import { listBindingViews, resolveBindingReadOnly } from "./bindings.ts";
import { checkPackUpdates } from "./update-check.ts";
import { checkSarif, doctorSarif } from "./sarif.ts";
import { formatDoctorText, runDoctor } from "./doctor.ts";
import { atomicWrite } from "./transaction.ts";
import type { ProfileImportPreview } from "./profile-sync.ts";
import { blindSpotsFromEnv, engineFromEnv, triggerTestFromEnv } from "./engine.ts";
import { formatTriggerText } from "./trigger-test.ts";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import pkg from "../package.json" with { type: "json" };
import { pathLabel, visible } from "./draft-requests.ts";
import { FILES_REPLY_LIMITS, readReplyFile, REVIEW_REPLY_LIMITS } from "./replies.ts";
import type { SignInEvent } from "./sign-in.ts";
import type { HarnessId, PermissionAsk, ProfileMemberKind, UnreadPackFile } from "./types.ts";
import type { HookDialect, HookExpectation, HookGuardrailInput, HookTestOptions, HookTestPreview, HookTestResult } from "./hook-runner.ts";
import { formatHookTimeout } from "./hook-timeouts.ts";
import type { TerminalEnvironment, TerminalLaunchPreview, TerminalLaunchResult, TerminalTestTarget } from "./terminal-launch.ts";
import { agentMadeRefusal, type BuildDraft } from "./build-draft.ts";
import type { DraftMod } from "./import-draft.ts";
import { readReplyFolder } from "./reply-folder.ts";
import { literal, unreadPackFileReason } from "./plugin-parts.ts";
import { MOD_WARNING } from "./mod-words.ts";
import { listedModWords, modWords } from "./mods.ts";
import { packChoiceOption, previewPartNames, unchangedButPicked } from "./preview-part-names.ts";
import type { DiffRow } from "./line-diff.ts";
import type { UpdateReview } from "./update-review.ts";
import { accessLine, CUT_WARNINGS, filesLine, partGroups, versionLine, warningPlace, warningsLine } from "./update-words.ts";
import { formatBlindSpotsText } from "./blind-spots.ts";
import { formatLoadoutText } from "./loadout.ts";
import { couldNotOpen, insideClosed, whileShowing, type ClosedFolder } from "./closed-folders.ts";
import { STAGED_LIMITS } from "./staged-sets.ts";
import { normalizeRestoreScope, RestoreChanged, restorePlanLines, restoreScopeCliArgs, RestoreRun, type RestorePlan, type RestoreScope } from "./restore-plan.ts";
import { blockedCodeOf } from "./profile-window.ts";
import { listDrafts, type DraftSummary } from "./threads.ts";
import {
  classifyCliError,
  EXIT_CODES,
  formatCliJsonError,
} from "./cli-errors.ts";
import {
  COMMANDS,
  DISCOVERY_COMMANDS,
  FORMS,
  FREE,
  GOES_WITH,
  HELP_FLAGS,
  ONE_OF,
  OWN_VALUED,
  VERSION_FLAGS,
  cliSchema,
  formatCommandHelp,
  formatGlobalHelp,
  isKnownCommand,
  isKnownSubcommand,
} from "./cli-spec.ts";

const CLI_VERSION = pkg.version;
const DRAFT_ID_RE = /^[0-9a-f-]{36}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const DRAFT_STATUSES = new Set(["open", "staging", "cancelling", "failed", "waiting", "ready", "blocked", "saved", "cancelled", "expired"]);
const OPEN_DRAFT_STATUSES = new Set(["staging", "cancelling", "waiting", "ready", "blocked"]);
const DRAFT_KINDS = new Set(["build", "import", "mix"]);

let args: string[] = [];
let asJson = false;
let cliWorkerDir: string | undefined;
let pendingJsonNotices: string[] = [];

function emitStderrNotice(line: string): void {
  if (asJson) pendingJsonNotices.push(line);
  else console.error(visible(line));
}

async function main(): Promise<void> {
  const [command, ...rest] = args;

  // Bare `packdeck` or `--version` / `-V` / `-v` / `version` / `--help` / `-h` / `help` / `schema` run before
  // opening the engine, so they never mutate disk or create PACKDECK_HOME.
  if (command === undefined) {
    if (asJson) emit(cliSchema(CLI_VERSION));
    else console.log(formatGlobalHelp(CLI_VERSION));
    return;
  }
  if (VERSION_FLAGS.includes(command)) {
    if (rest.length > 0) throw new PackdeckError(`${command} does not take ${rest[0]}; its only flag is --json`, "INVALID_USAGE");
    if (asJson) emit({ name: "packdeck", version: CLI_VERSION });
    else console.log(`packdeck ${CLI_VERSION}`);
    return;
  }
  if (HELP_FLAGS.includes(command)) {
    if (rest.length > 0) throw new PackdeckError(`${command} does not take ${rest[0]}; run packdeck help <command> for command help`, "INVALID_USAGE");
    if (asJson) emit(cliSchema(CLI_VERSION));
    else console.log(formatGlobalHelp(CLI_VERSION));
    return;
  }
  const helpTarget = findHelpTarget(command, rest);
  if (helpTarget) {
    if (asJson) emit(cliSchema(CLI_VERSION, helpTarget.command, helpTarget.subcommand));
    else console.log(helpTarget.command ? formatCommandHelp(CLI_VERSION, helpTarget.command, helpTarget.subcommand) : formatGlobalHelp(CLI_VERSION));
    return;
  }

  // Refused before the engine opens, so nothing is made on disk.
  refuseUnusedWords(command, rest);
  if (!isKnownCommand(command)) throw new PackdeckError(COMMANDS, "INVALID_USAGE");

  if (command === "version") {
    if (asJson) emit({ name: "packdeck", version: CLI_VERSION });
    else console.log(`packdeck ${CLI_VERSION}`);
    return;
  }
  if (command === "help") {
    const [targetCommand, targetSubcommand] = rest;
    if (asJson) emit(cliSchema(CLI_VERSION, targetCommand, targetSubcommand));
    else console.log(targetCommand ? formatCommandHelp(CLI_VERSION, targetCommand, targetSubcommand) : formatGlobalHelp(CLI_VERSION));
    return;
  }
  if (command === "schema") {
    const [targetCommand, targetSubcommand] = rest;
    emit(cliSchema(CLI_VERSION, targetCommand, targetSubcommand));
    return;
  }

  // Read-only draft listing and tag listing run before opening the engine so absent PACKDECK_HOME stays untouched.
  if (command === "drafts") {
    const action = rest[0];
    if (action === undefined || action === "list" || action.startsWith("--")) {
      const statusFilter = flag(rest, "--status");
      const kindFilter = flag(rest, "--kind");
      if (statusFilter !== undefined && !DRAFT_STATUSES.has(statusFilter)) {
        throw new PackdeckError(`--status must be one of ${[...DRAFT_STATUSES].join(", ")}`, "INVALID_USAGE");
      }
      if (kindFilter !== undefined && !DRAFT_KINDS.has(kindFilter)) {
        throw new PackdeckError("--kind must be build, import, or mix", "INVALID_USAGE");
      }
      const home = homesFromEnv(process.env).packdeck;
      let drafts: DraftSummary[] = fs.existsSync(home) ? listDrafts(home) : [];
      if (kindFilter) drafts = drafts.filter((item) => item.kind === kindFilter);
      if (statusFilter === "open") drafts = drafts.filter((item) => OPEN_DRAFT_STATUSES.has(item.status));
      else if (statusFilter) drafts = drafts.filter((item) => item.status === statusFilter);
      if (asJson) emit(drafts);
      else if (!drafts.length) console.log("No drafts found.");
      else {
        for (const draft of drafts) {
          const counts = [
            draft.blockers ? `${draft.blockers} blocker${draft.blockers === 1 ? "" : "s"}` : null,
            draft.warnings ? `${draft.warnings} warning${draft.warnings === 1 ? "" : "s"}` : null,
          ].filter(Boolean).join(", ");
          console.log(`${draft.id}  ${draft.kind.padEnd(6)}  ${draft.status.padEnd(10)}  ${visible(draft.title)}${counts ? `  (${counts})` : ""}`);
        }
      }
      return;
    }
    if (action === "read") {
      const id = required(positionalArgs(rest.slice(1))[0], "drafts read needs a draft id");
      if (!DRAFT_ID_RE.test(id)) throw new PackdeckError("invalid draft id", "INVALID_USAGE");
      const home = homesFromEnv(process.env).packdeck;
      if (!fs.existsSync(home)) throw new PackdeckError(`no draft ${id}`, "NOT_FOUND");
    }
  }
  if (command === "tags") {
    const action = rest[0];
    if (action === undefined || action === "list" || action.startsWith("--")) {
      const keyFilter = flag(rest, "--key");
      const tagFilter = flag(rest, "--tag")?.toLowerCase();
      const home = homesFromEnv(process.env).packdeck;
      const loaded = fs.existsSync(home) ? loadTags(home) : {};
      const entries = Object.entries(loaded)
        .filter(([key, list]) => {
          if (keyFilter !== undefined && key !== keyFilter) return false;
          if (tagFilter !== undefined && !list.some((item) => item.toLowerCase() === tagFilter)) return false;
          return true;
        })
        .sort(([a], [b]) => a.localeCompare(b));
      const result = Object.fromEntries(entries);
      if (asJson) emit(result);
      else if (!entries.length) console.log("No tags saved.");
      else {
        for (const [key, list] of entries) {
          console.log(`${visible(key)}: ${list.map(visible).join(", ")}`);
        }
      }
      return;
    }
    // Validate mutating tags subcommands before opening the engine so usage errors never create PACKDECK_HOME.
    parseTagsMutationArgs(action, rest.slice(1));
  }
  if (command === "organize") {
    // Validate organize flags and agent restrictions before opening the engine.
    parseOrganizeArgs(rest);
  }

  // Antigravity asks the person for permissions during a Send, so only a person at a terminal may start one.
  if (command === "send" && options(rest, "send").get("--agent") === "antigravity" && !interactive()) throw new PackdeckError("an Antigravity Send asks you about its permissions; run it yourself in a terminal, not from a script or an agent", "REFUSED");
  if (command === "account" && rest[0] === "connect" && rest[1] === "antigravity") throw new PackdeckError("Packdeck does not sign in to Antigravity; run agy in a terminal and sign in there", "REFUSED");
  if (command === "skill") parseSkillArgs(rest);
  if (command === "plugins" && (["inspect", "deny"].includes(rest[0]) || (["on", "off"].includes(rest[0]) && rest[1]?.startsWith("code:")))) {
    if (rest.length !== 2) throw new PackdeckError("Expected exactly one code:name", "INVALID_USAGE");
    const views = codeViews(homesFromEnv(process.env).packdeck);
    const [action, id] = rest;
    try {
      emit(action === "deny" ? views.deny(id) : action === "inspect" ? views.inspect(id) : views.switch(id, action === "on"));
    } finally {
      for (const line of views.notices()) emitStderrNotice(line);
    }
    return;
  }
  if (command === "blind-spots") {
    const audit = blindSpotsFromEnv(parseBlindSpotsArgs(rest));
    if (asJson) emit(audit);
    else console.log(visible(formatBlindSpotsText(audit)));
    return;
  }
  if (command === "bind" && (rest.length === 0 || rest[0] === "list" || rest[0] === "resolve")) {
    const home = homesFromEnv(process.env).packdeck;
    const profiles = loadProfiles(home);
    if (rest.length === 0 || rest[0] === "list") {
      const list = listBindingViews(home, profiles);
      if (asJson) emit(list);
      else if (!list.length) console.log("No folder bindings saved.");
      else {
        for (const item of list) {
          const flags = [
            item.active ? "active" : null,
            !item.exists ? "missing folder" : null,
            !item.profileExists ? "profile removed" : null,
          ].filter(Boolean).join(", ");
          console.log(`${item.directory} -> ${item.profile}${flags ? ` [${flags}]` : ""}`);
        }
      }
      return;
    }
    const targetDir = rest[1] ?? process.cwd();
    const result = resolveBindingReadOnly(home, profiles, targetDir);
    if (asJson) emit(result);
    else if (!result.binding) console.log(`No folder binding matches ${result.directory}.`);
    else {
      const flags = [
        result.binding.active ? "active" : null,
        !result.binding.exists ? "missing folder" : null,
        !result.binding.profileExists ? "profile removed" : null,
      ].filter(Boolean).join(", ");
      console.log(`${result.binding.directory} -> ${result.binding.profile}${flags ? ` [${flags}]` : ""}`);
    }
    return;
  }
  if (command === "use") {
    const parsed = parseUseArgs(rest);
    if (parsed.dryRun) {
      const home = homesFromEnv(process.env).packdeck;
      const profiles = loadProfiles(home);
      const resolved = parsed.profile === undefined
        ? resolveBindingReadOnly(home, profiles, parsed.dir ?? process.cwd())
        : null;
      if (resolved && !resolved.binding) {
        throw new PackdeckError(`no folder binding matches ${resolved.directory}; bind one with packdeck bind <profile> or pass packdeck use <profile>`, "NOT_FOUND");
      }
      const profileName = parsed.profile ?? resolved!.binding!.profile;
      const target = profiles.find((item) => item.name === profileName);
      if (!target) throw new PackdeckError(`no profile ${profileName}`, "NOT_FOUND");
      const exclusive = !parsed.stack;
      const deactivated = exclusive ? profiles.filter((item) => item !== target && item.on).map((item) => item.name) : [];
      const payload = {
        dryRun: true,
        profile: target.name,
        binding: resolved?.binding ?? null,
        exclusive,
        activated: !target.on,
        deactivated,
        alreadyActive: target.on && deactivated.length === 0,
      };
      if (asJson) emit(payload);
      else {
        const parts = [`Would use profile ${target.name}${exclusive ? "" : " (stacked)"}`];
        if (resolved?.binding) parts.push(`(bound from ${resolved.binding.directory})`);
        if (deactivated.length) parts.push(`and turn off ${deactivated.join(", ")}`);
        if (payload.alreadyActive) parts.push("(already active)");
        console.log(parts.join(" ") + ". Nothing was changed.");
      }
      return;
    }
  }
  if (command === "update" && rest.includes("--check")) {
    const packs = await checkPackUpdates(homesFromEnv(process.env).packdeck);
    if (asJson) emit({ readOnly: true, packs });
    else if (packs.length === 0) console.log("No library packs to check.");
    else for (const pack of packs) console.log(visible(`${pack.id}: ${pack.status === "available" ? `Update available (${pack.saved.slice(0, 12)} to ${pack.upstream.slice(0, 12)})` : pack.status === "current" ? "Up to date" : pack.reason}`));
    return;
  }
  // Read-only, so it runs before the engine opens: opening the engine creates the Packdeck folder.
  if (command === "doctor") {
    let threshold: number | undefined;
    let sarif = false;
    for (let index = 0; index < rest.length; index += 1) {
      const word = rest[index];
      if (word === "--check") continue;
      if (word === "--format") {
        const value = rest[index + 1];
        if (sarif) throw new PackdeckError("--format is given more than once", "INVALID_USAGE");
        if (value !== "sarif") throw new PackdeckError(`--format needs a value of sarif${notThis(value)}`, "INVALID_USAGE");
        if (asJson) throw new PackdeckError("--format sarif cannot be used with --json", "INVALID_USAGE");
        index += 1;
        sarif = true;
        continue;
      }
      if (word !== "--threshold") throw new PackdeckError(`doctor does not take ${word}; use --check, --json, --format sarif or --threshold <0 to 1>`, "INVALID_USAGE");
      if (threshold !== undefined) throw new PackdeckError("--threshold is given more than once", "INVALID_USAGE");
      threshold = Number(rest[index + 1] ?? Number.NaN);
      if (!(Number.isFinite(threshold) && threshold > 0 && threshold <= 1)) throw new PackdeckError(`--threshold needs a number above 0 and at most 1${notThis(rest[index + 1])}`, "INVALID_USAGE");
      index += 1;
    }
    const base = homesFromEnv(process.env);
    let homes = base;
    const unreadable: string[] = [];
    try {
      homes = withCustomSkillRoots(base, loadSettings(base.packdeck).customSkillRoots ?? []);
    } catch {
      // The added skill folders are named in these settings, so they go unchecked and the report says so.
      unreadable.push(path.join(base.packdeck, "settings.json"));
    }
    const report = runDoctor(homes, { ...(threshold === undefined ? {} : { threshold }), unreadable });
    if (rest.includes("--check") && report.summary.error + report.summary.warning > 0) process.exitCode = 2;
    if (sarif) emit(doctorSarif(report, base.userHome));
    else if (asJson) emit(report);
    else console.log(visible(formatDoctorText(report)));
    return;
  }
  // Read-only like doctor, so it also runs before the engine opens.
  if (command === "trigger") {
    const { request, ...given } = parseTriggerArgs(rest);
    const report = triggerTestFromEnv(request, given);
    if (report.expected && !report.expected.passed) process.exitCode = 2;
    if (asJson) emit(report);
    else console.log(visible(formatTriggerText(report)));
    return;
  }
  // Without a Packdeck folder there is nothing to restore, and opening the engine would create it.
  if (command === "restore" && rest.includes("--dry-run") && !fs.existsSync(homesFromEnv(process.env).packdeck)) {
    const scope = normalizeRestoreScope(restoreScopeFromArgs(rest));
    showRestorePlan(new RestoreRun(true, scope).plan({ agents: [] }));
    return;
  }
  const engine = cliWorkerDir ? engineFromEnv(process.env, undefined, packagedWorker(cliWorkerDir)) : engineFromEnv();
  try {
    await run(engine);
  } finally {
    for (const line of engine.recoveryNotices()) emitStderrNotice(line);
  }
}

// Each command that prints a list, or one item's record, names the saved files it depends on that could not be read:
// without the switches or state.json it cannot tell what Packdeck switched off from what someone else did, and without the
// profiles it leaves out what they hold. The JSON has no place for the reason, so it goes to the error output.
function nameUnread(...reads: Array<(home: string) => { error?: string }>): void {
  const home = homesFromEnv(process.env).packdeck;
  for (const read of reads) {
    const { error } = read(home);
    if (error !== undefined) emitStderrNotice(error);
  }
}

// Everything here comes from files someone else wrote, so no character of it may act on the terminal.
function printUpdateReview(id: string, review: UpdateReview): void {
  const line = (text: string) => console.log(visible(text));
  line(`Update ${id}? Nothing was replaced.`);
  const version = versionLine(review);
  if (version) line(version);
  for (const group of partGroups(review.parts)) {
    line(`\n${group.title}. ${group.note}`);
    for (const part of group.parts) {
      line(`  ${part.label}`);
      if (part.was !== undefined) line(`    was: ${part.was}`);
      line(`    ${part.was !== undefined ? "now" : "runs"}: ${part.command}`);
      if (part.refused) line(`    will not be switched on: ${part.refused}`);
    }
  }
  for (const access of review.access) {
    const { title, note } = accessLine(access);
    line(`\n${title}. ${note}`);
  }
  if (review.warnings.length > 0) line(`\n${warningsLine(review.warnings)}`);
  for (const warning of review.warnings) line(`  [${warning.severity}] ${warningPlace(warning) ? `${warningPlace(warning)}: ` : ""}${warning.message}`);
  if (review.automaticSafety) {
    line(`\n${review.automaticSafety.message}`);
    for (const finding of review.automaticSafety.findings) {
      const place = [finding.file, finding.line].filter(Boolean).join(":");
      line(`  [AI review] ${place ? `${place}: ` : ""}${finding.message}`);
    }
  }
  if (review.modWarning) line(review.modWarning);
  if (review.warningsCut) line(CUT_WARNINGS);
  line(`\n${filesLine(review)}`);
  for (const file of review.files) {
    line(`  ${file.change} ${file.path}${file.note ? ` (${file.note})` : ""}`);
    let last: DiffRow | undefined;
    for (const row of file.rows ?? []) {
      // Rows left out between two changes show as a jump in the line numbers.
      if (last && ((row.left && last.left && row.left.n > last.left.n + 1) || (row.right && last.right && row.right.n > last.right.n + 1))) line("      ...");
      if (row.kind === "same") line(`      ${row.right!.text}${row.left!.end !== row.right!.end ? `  [line ending was ${row.left!.end ?? "LF"}, now ${row.right!.end ?? "LF"}]` : ""}`);
      else if (row.kind === "removed") line(`    - ${row.left!.text}`);
      else line(`    + ${row.right!.text}`);
      last = { kind: row.kind, left: row.left ?? last?.left, right: row.right ?? last?.right };
    }
    if (file.hidden) line(`      ${file.hidden} more changed lines are not shown`);
  }
  line(`\nTo replace these files, run: packdeck update ${id} --apply ${review.stamp}`);
}

function printUnreadPackFiles(items: readonly UnreadPackFile[], kind: "hook" | "server" | "command" | "agent"): void {
  for (const item of items) console.error(visible(`warning: ${item.packId}: ${unreadPackFileReason(item, [kind])}`));
}

// For commands whose own output has no place for the words: each mod and the warning go to the error output.
function printModWarnings(lines: readonly string[], explain = true): void {
  if (lines.length === 0) return;
  for (const line of lines) console.error(visible(line));
  if (explain) console.error(MOD_WARNING);
}

function mergeClosedFolders(
  engine: ReturnType<typeof engineFromEnv>,
  extra: readonly ClosedFolder[],
  emptied = engine.emptiedAgentFolders(),
): ClosedFolder[] {
  const closed = [...engine.closedAgentFolders(), ...emptied];
  const seen = new Map<string, ClosedFolder>();
  const add = (folder: ClosedFolder) => {
    const key = path.resolve(folder.path);
    if (!seen.has(key)) seen.set(key, folder);
  };
  for (const folder of closed) add(folder);
  const extras = [...extra].sort((a, b) => path.resolve(a.path).length - path.resolve(b.path).length);
  for (const folder of extras) {
    if (!insideClosed([...seen.values()], folder.path)) add(folder);
  }
  return [...seen.values()];
}

function showingClosed<T>(
  engine: ReturnType<typeof engineFromEnv>,
  work: (unopened: DiscoverOptions["unopened"]) => T,
): { result: T; leftOut: ClosedFolder[] } {
  const emptied = engine.emptiedAgentFolders();
  const extra: ClosedFolder[] = [];
  const record: DiscoverOptions["unopened"] = (folder, error) => extra.push({ path: folder, error });
  const result = whileShowing(() => work(record), emptied, record);
  return { result, leftOut: mergeClosedFolders(engine, extra, emptied) };
}

function withClosedNotices<T>(
  engine: ReturnType<typeof engineFromEnv>,
  work: (unopened: DiscoverOptions["unopened"]) => T,
): T {
  const emptied = engine.emptiedAgentFolders();
  const extra: ClosedFolder[] = [];
  const record: DiscoverOptions["unopened"] = (folder, error) => extra.push({ path: folder, error });
  try {
    return whileShowing(() => work(record), emptied, record);
  } finally {
    printClosedFolders(mergeClosedFolders(engine, extra, emptied));
  }
}

// reasons are what else a closed folder keeps from a list. One about a folder already named, or in one, goes on that line.
function printClosedFolders(folders: readonly ClosedFolder[], reasons: readonly { folder: ClosedFolder; reason: string }[] = []): void {
  const lines = folders.map((folder) => ({ folder, said: ["what it holds is left out"] }));
  for (const { folder, reason } of reasons) {
    const line = lines.find((named) => insideClosed([named.folder], folder.path));
    if (!line) lines.push({ folder, said: [reason] });
    else if (!line.said.includes(reason)) line.said.push(reason);
  }
  for (const { folder, said } of lines) {
    const changed = folder.emptied ? ", though it changed something there before" : "";
    emitStderrNotice(`${couldNotOpen(folder)}${changed}, so ${said.join(", and ")}.`);
  }
}

async function run(engine: ReturnType<typeof engineFromEnv>): Promise<void> {
  const [command, ...rest] = args;
  if (command === "stage" && rest[0] === "import") {
    const link = required(rest[1], "import needs a public https link or owner/repo");
    const running = (id: string) => emitStderrNotice(`draft ${id} is running`);
    const given = options(rest, "stage import");
    if (!given.has("--source")) {
      const draft = await engine.stageImport(link, running, given.get("--entry"));
      emit(draft.kind === "import" ? await engine.reviewImported(draft) : draft);
      if (draft.kind === "import" && draft.ignoredLinkPart !== undefined) console.error(visible(ignoredLinkPartNotice(draft.ignoredLinkPart, draft)));
      return;
    }
    const parser = required(given.get("--source"), "--source needs a code:name");
    const destination = given.get("--destination");
    if (destination === undefined) {
      // Shown first; nothing is fetched until the same link is given again with this destination.
      const choice = await engine.sourceChoice(link, parser);
      emit(choice);
      console.error(`Nothing was fetched. To fetch ${choice.source}: packdeck stage import <link> --source ${parser} --destination ${choice.destination}`);
      return;
    }
    const controller = new AbortController();
    process.once("SIGINT", () => controller.abort());
    const draft = await engine.stageImport(link, running, given.get("--entry"), { parser, destination, signal: controller.signal });
    emit(draft.kind === "import" ? await engine.reviewImported(draft, controller.signal) : draft);
    return;
  }
  if (command === "stage" && rest[0] === "folder") {
    emit(await engine.reviewImported(engine.stageFolder(required(rest[1], "folder import needs a folder"), (id) => emitStderrNotice(`draft ${id} is running`))));
    return;
  }
  if (command === "stage" && rest[0] === "build") {
    const given = options(rest, "stage build");
    const agents = (given.get("--for") ?? "").split(",").map((agent) => agent.trim()).filter(Boolean);
    emit(engine.stageBuild(required(given.get("--text"), "build needs --text"), agents, given.get("--kind") ?? "skill", { agent: true }));
    return;
  }
  if (command === "stage" && rest[0] === "mix") {
    emit(engine.stageMix(required(flag(rest, "--name"), "mix needs --name"), flags(rest, "--profile")));
    return;
  }
  if (command === "inspect") {
    emit(engine.inspectDraft(required(rest[0], "inspect needs a draft id")));
    return;
  }
  if (command === "request") {
    const id = required(rest[0], "request needs a draft id");
    const given = options(rest, "request");
    const { text, fix, review } = requestOptions(given);
    const request = engine.draftRequest(id, text, { fix, review });
    const route = given.has("--route") ? required(given.get("--route"), "--route needs a code:name") : undefined;
    const chosen = route === undefined ? undefined : await engine.routeChoice(id, { route, text, fix, review });
    if (chosen && chosen.request !== (request as { sha256?: string }).sha256) throw new PackdeckError("the request changed while the route chose; run packdeck request again", "CONFLICT");
    // Build, fix and review requests print the prompt itself, whole, so it can be read before it is copied.
    if (!asJson && request && typeof request === "object" && "prompt" in request && "shared" in request) {
      const { prompt, sendSystem, sendAgent, sha256, omitted, reply, cleanupWarning } = request as unknown as { prompt: { text: string }; sendSystem?: { version: number; text: string }; sendAgent?: { version: number; text: string }; sha256: string; omitted: { path: string; reason: string }[]; reply: string; cleanupWarning?: string };
      process.stdout.write(prompt.text + "\n");
      if (sendSystem) console.error(`Send also includes your system prompt v${sendSystem.version}:\n${sendSystem.text}`);
      if (sendAgent) console.error(`A Send to Antigravity also adds your text v${sendAgent.version}:\n${sendAgent.text}`);
      for (const item of omitted) console.error(`left out ${pathLabel(item.path)}: ${item.reason}`);
      console.error(reply);
      const options = review ? ` --review ${review}` : fix ? " --fix" : "";
      if (chosen) console.error(`${chosen.plugin.id} v${chosen.plugin.version} (sha256 ${chosen.plugin.sha256}) chose ${chosen.backend} with model ${chosen.model}.\nSend it: packdeck send ${id} --route ${route} --request ${sha256} --destination ${chosen.destination}${options}`);
      else console.error(`Or send it through a connected AI: packdeck send ${id} --agent ${review ? "codex|grok|claude" : "codex|grok|claude|antigravity"} --request ${sha256}${options}`);
      if (cleanupWarning) console.error(cleanupWarning);
      return;
    }
    emit(chosen ? { ...(request as object), route: chosen } : request);
    return;
  }
  if (command === "validate") {
    const id = required(rest[0], "validate needs a draft id");
    const draft = flag(rest, "--draft");
    const folder = flag(rest, "--folder");
    if (Boolean(draft) === Boolean(folder)) throw new PackdeckError("validate needs --draft <json-file> or --folder <folder>", "INVALID_USAGE");
    const made = { agent: true };
    if (folder) {
      const build = engine.inspectDraft(id) as { kind: string; buildKind?: "skill" | "plugin" };
      if (build.kind !== "build" || !build.buildKind) throw new PackdeckError("--folder is for build drafts", "INVALID_USAGE");
      emit(engine.validateDraft(id, readReplyFolder(folder, build.buildKind), made));
      return;
    }
    emit(engine.validateDraft(id, readReplyFile(draft as string, FILES_REPLY_LIMITS.replyBytes), made));
    return;
  }
  if (command === "confirm") {
    const id = required(rest[0], "confirm needs a draft id");
    const draft = engine.inspectDraft(id) as { kind: string; mods?: DraftMod[] };
    // Read before Save, which consumes the draft.
    const notSaved = (draft.mods ?? []).filter((mod) => !mod.saved).map((mod) => `warning: not saved into the library: ${mod.words}`);
    if (draft.kind === "build" && (draft as BuildDraft).agentMade === true) {
      // With saving from a terminal off, nobody is asked: the engine refuses and says to use the app.
      const confirmation = engine.agentDraftSave() === "typed-name" ? await personConfirms(draft as BuildDraft) : { via: "typed-name" as const };
      emit(engine.confirmDraft(id, confirmation));
      printModWarnings(notSaved);
      return;
    }
    emit(engine.confirmDraft(id));
    printModWarnings(notSaved);
    return;
  }
  if (command === "check") {
    const id = required(rest[0], "check needs a draft id");
    const kind = flag(rest, "--review");
    const reply = flag(rest, "--reply");
    if (kind !== undefined && kind !== "security" && kind !== "compatibility") throw new PackdeckError("--review needs security or compatibility", "INVALID_USAGE");
    if (Boolean(kind) !== Boolean(reply)) throw new PackdeckError("--review and --reply go together", "INVALID_USAGE");
    let review: { kind: "security" | "compatibility"; reply: unknown } | undefined;
    if (kind && reply) review = { kind, reply: readReplyFile(reply, REVIEW_REPLY_LIMITS.replyBytes) };
    const format = flag(rest, "--format");
    if (format !== undefined && (format !== "sarif" || asJson)) throw new PackdeckError("--format takes sarif without --json", "INVALID_USAGE");
    const report = engine.check(id, review);
    emit(format === "sarif" ? checkSarif(report) : report);
    return;
  }
  if (command === "prompts") {
    const prompt = engine.prompts(rest[0]);
    if (rest[0] && !asJson && "text" in prompt) {
      process.stdout.write(prompt.text + "\n");
      return;
    }
    emit(prompt);
    return;
  }
  if (command === "routes") {
    // Ctrl+C ends the Claude Code check, and what it started in its job or process group, before Packdeck exits;
    // when Packdeck cannot confirm that, it says so and exits.
    const controller = new AbortController();
    process.once("SIGINT", () => controller.abort());
    emit(await engine.routes(controller.signal));
    return;
  }
  if (command === "account" && rest[0] === "list") {
    emit(engine.accounts());
    return;
  }
  if (command === "account" && rest[0] === "disconnect") {
    emit(await engine.disconnect(required(rest[1], "account disconnect needs an account id: codex or grok")));
    return;
  }
  if (command === "account" && rest[0] === "connect") {
    const route = required(rest[1], "account connect needs codex or grok");
    const controller = new AbortController();
    process.once("SIGINT", () => controller.abort());
    const lines = readline.createInterface({ input: process.stdin, terminal: false });
    let portBusy = false;
    let inputEnded = false;
    lines.once("close", () => { inputEnded = true; });
    // A pasted address finishes the ChatGPT sign-in when the browser cannot reach the local return address.
    // When the return port is taken, the pasted address is the only way to finish, so input that ends first
    // ends the sign-in; with the port free, the browser can still finish it.
    const pasted = (signal: AbortSignal) => new Promise<string>((resolve, reject) => {
      const noAddress = () => { if (portBusy) reject(new PackdeckError("input ended before an address was pasted; run account connect codex again and paste the address")); };
      if (inputEnded) return noAddress();
      const take = (line: string) => {
        if (!line.trim()) return;
        lines.off("line", take);
        lines.off("close", noAddress);
        resolve(line);
      };
      lines.on("line", take);
      lines.once("close", noAddress);
      signal.addEventListener("abort", () => { lines.off("line", take); lines.off("close", noAddress); }, { once: true });
    });
    const emitEvent = (event: SignInEvent) => {
      if (event.event === "port-busy") portBusy = true;
      signInEvent(event);
    };
    try {
      const account = await engine.connect(route, { signal: controller.signal, emit: emitEvent, pasted });
      if (!asJson) emit({ connected: account.route, account: account.label ?? null });
    } finally {
      lines.close();
    }
    return;
  }
  if (command === "send") {
    const id = required(rest[0], "send needs a draft id");
    const given = options(rest, "send");
    const controller = new AbortController();
    process.once("SIGINT", () => controller.abort());
    emit(await engine.send(id, {
      ...(given.has("--route")
        ? { route: required(given.get("--route"), "--route needs a code:name"), destination: required(given.get("--destination"), "send --route needs --destination with the value that packdeck request --route showed"), agent: given.get("--agent") }
        : { agent: required(given.get("--agent"), "send needs --agent codex, grok, claude or antigravity, or --route code:name"), destination: given.get("--destination") }),
      sha256: required(given.get("--request"), "send needs --request with the sha256 that packdeck request showed"),
      // The same --text, --fix or --review as packdeck request, which render the request again for the sha256.
      ...requestOptions(given),
      model: given.get("--model"),
      signal: controller.signal,
      onPermission: askPermission,
      // A build reply this command validates counts as an agent's, as validate's does.
      made: { agent: true },
    }));
    return;
  }
  if (command === "cancel") {
    emit(engine.cancelDraft(required(rest[0], "cancel needs a draft id")));
    return;
  }
  if (command === "setting" && rest[0] === "pack-updates") {
    if (rest.length !== 2 || (rest[1] !== "on" && rest[1] !== "off")) throw new PackdeckError("pack-updates needs on or off", "INVALID_USAGE");
    emit(engine.setPackUpdates(rest[1] === "on"));
    return;
  }
  if (command === "update") {
    const id = required(rest[0], "update needs one pack id");
    const [, option, approved] = rest;
    if (rest.length > 1 && (option !== "--apply" || rest.length !== 3 || !SHA256_RE.test(approved))) {
      throw new PackdeckError("usage: packdeck update <pack> [--apply <review-sha256>]", "INVALID_USAGE");
    }
    const result = await engine.update(id, approved);
    // An error leaves stdout empty under --json, so a stale review is printed only for a person to read.
    if (!asJson && result.review) printUpdateReview(id, result.review);
    else if (!result.stale) emit(result);
    // The saved pack's mods, also beside a review; its words on what a mod can do are not said twice.
    if (!(asJson && result.stale)) printModWarnings(engine.mods({ packId: id }).mods.map(listedModWords), asJson || !result.review?.modWarning);
    if (result.stale) {
      const next = asJson ? `Run packdeck update ${id} for the new review` : "Read the changes above, then apply the new review";
      throw new PackdeckError(`the pack or its source changed since that review; nothing was replaced. ${next}`, "CONFLICT");
    }
    return;
  }
  if (command === "add") {
    const pack = engine.add(required(rest[0], "add needs a GitHub link or a folder"), flags(rest, "--skills"));
    const { mods } = engine.mods({ packId: pack.id });
    const automaticSafety = await engine.reviewAdded(pack);
    emit({
      ...(automaticSafety ? { automaticSafety } : {}),
      id: pack.id,
      author: pack.author,
      skills: pack.skills.map(brief),
      ...(mods.length > 0 ? { mods: mods.map((mod) => ({ ...mod, words: modWords(mod) })), modWarning: MOD_WARNING } : {}),
    });
    if (pack.ignoredLinkPart !== undefined) console.error(visible(ignoredLinkPartNotice(pack.ignoredLinkPart, pack)));
    return;
  }
  if (command === "remove") {
    const notices = engine.removePack(required(rest[0], "remove needs a pack"));
    emit({ removed: rest[0] });
    for (const notice of notices) console.error(notice);
    return;
  }
  if (command === "list") {
    emit(engine.list().skills.map(brief));
    return;
  }
  if (command === "scan") {
    // Outside whileShowing so taking the write lock finishes any interrupted recovery with real disk reads.
    const extra: ClosedFolder[] = [];
    const skills = engine.scan((folder, error) => extra.push({ path: folder, error }));
    emit(skills.map(brief));
    for (const skill of skills) if (skill.unreadable) console.error(unreadableDetail(skill));
    printClosedFolders(mergeClosedFolders(engine, extra));
    return;
  }
  if (command === "profile" && rest[0] === "create") {
    emit(engine.createProfile(required(rest[1], "profile create needs a name")));
    return;
  }
  if (command === "profile" && rest[0] === "export") {
    const outFile = flag(rest.slice(1), "--out");
    const selectedProfiles = flags(rest.slice(1), "--profile");
    const exported = engine.exportProfiles(selectedProfiles.length > 0 ? { profiles: selectedProfiles } : undefined);
    if (outFile) {
      atomicWrite(outFile, exported.json);
      if (asJson) {
        emit({
          file: outFile,
          digest: exported.digest,
          packs: exported.bundle.packs.length,
          profiles: exported.bundle.profiles.length,
          tags: Object.keys(exported.bundle.tags).length,
          excluded: exported.bundle.excluded,
          ...(exported.bundle.omitted ? { omitted: exported.bundle.omitted } : {}),
          ...(exported.warnings.length > 0 ? { warnings: exported.warnings } : {}),
        });
      } else {
        console.log(`Exported ${exported.bundle.profiles.length} profile(s), ${exported.bundle.packs.length} pack source(s), and ${Object.keys(exported.bundle.tags).length} tag key(s) to ${visible(outFile)}`);
        console.log(`Digest: ${exported.digest}`);
        console.log("Excluded: approvals.json, plugin-history.json, state.json, .code-views, local machine paths, accounts");
        for (const warn of exported.warnings) console.error(`warning: ${visible(warn)}`);
      }
      return;
    }
    process.stdout.write(exported.json);
    for (const warn of exported.warnings) console.error(`warning: ${visible(warn)}`);
    return;
  }
  if (command === "profile" && rest[0] === "import") {
    const parsed = parseProfileImportArgs(rest.slice(1));
    const json = readProfileImportText(parsed.file);
    if (!parsed.apply) {
      const preview = engine.previewProfileImport(json, { mode: parsed.mode });
      if (asJson) emit(preview);
      else printProfileImportPreview(preview);
      return;
    }
    const result = engine.importProfiles(json, {
      mode: parsed.mode,
      ...(parsed.digest !== undefined ? { digest: parsed.digest } : {}),
      picks: parsed.picks,
    });
    if (asJson) emit(result);
    else {
      printProfileImportPreview(result.preview);
      console.log("");
      for (const line of result.effects) console.log(visible(line));
      if (result.effects.length === 0) console.log("No changes were needed.");
    }
    return;
  }
  if (command === "profile" && rest[0] === "add") {
    const name = required(rest[1], "profile add needs a profile name");
    const pack = flag(rest, "--pack");
    const skill = flag(rest, "--skill");
    const hook = flag(rest, "--hook");
    const agent = flag(rest, "--agent");
    const mcp = flag(rest, "--mcp");
    const cmd = flag(rest, "--command");
    const kindFlag = flag(rest, "--kind") as ProfileMemberKind | undefined;
    if (kindFlag && kindFlag !== "skill" && kindFlag !== "hook" && kindFlag !== "agent" && kindFlag !== "mcp" && kindFlag !== "command") {
      throw new PackdeckError("--kind must be skill, hook, agent, mcp, or command", "INVALID_USAGE");
    }
    const kind: ProfileMemberKind | undefined = hook ? "hook" : agent ? "agent" : mcp ? "mcp" : cmd ? "command" : kindFlag;
    if (kind === "hook") {
      const hookRef = required(hook ?? flag(rest, "--member"), "profile add --hook needs a hook id");
      const added = engine.addToProfile(name, pack ?? "", undefined, undefined, { kind: "hook", memberId: hookRef, memberName: hookRef });
      emit(added.profile);
      if (added.report) printReport(added.report);
      return;
    }
    if (kind === "agent") {
      const agentRef = required(agent ?? flag(rest, "--member"), "profile add --agent needs an agent id or name");
      const added = engine.addToProfile(name, pack ?? "", undefined, undefined, { kind: "agent", memberId: agentRef, memberName: agentRef });
      emit(added.profile);
      if (added.report) printReport(added.report);
      return;
    }
    if (kind === "mcp") {
      const mcpRef = required(mcp ?? flag(rest, "--member"), "profile add --mcp needs an MCP server id or name");
      const added = engine.addToProfile(name, pack ?? "", undefined, undefined, { kind: "mcp", memberName: mcpRef });
      emit(added.profile);
      if (added.report) printReport(added.report);
      return;
    }
    if (kind === "command") {
      const cmdRef = required(cmd ?? flag(rest, "--member"), "profile add --command needs a command id or name");
      const added = engine.addToProfile(name, pack ?? "", undefined, undefined, { kind: "command", memberName: cmdRef });
      emit(added.profile);
      if (added.report) printReport(added.report);
      return;
    }
    if (!pack) throw new PackdeckError("profile add needs --pack, --hook, --agent, --mcp, or --command", "INVALID_USAGE");
    const added = engine.addToProfile(name, pack, skill);
    emit(added.profile);
    if (added.report) printReport(added.report);
    return;
  }
  if (command === "profile" && rest[0] === "remove") {
    const name = required(rest[1], "profile remove needs a profile name");
    const pack = flag(rest, "--pack");
    const hook = flag(rest, "--hook");
    const agent = flag(rest, "--agent");
    const mcp = flag(rest, "--mcp");
    const cmd = flag(rest, "--command");
    const kindFlag = flag(rest, "--kind") as ProfileMemberKind | undefined;
    if (kindFlag && kindFlag !== "skill" && kindFlag !== "hook" && kindFlag !== "agent" && kindFlag !== "mcp" && kindFlag !== "command") {
      throw new PackdeckError("--kind must be skill, hook, agent, mcp, or command", "INVALID_USAGE");
    }
    const kind: ProfileMemberKind | undefined = hook ? "hook" : agent ? "agent" : mcp ? "mcp" : cmd ? "command" : kindFlag;
    if (kind === "hook") {
      const hookRef = required(hook ?? flag(rest, "--member"), "profile remove --hook needs a hook id");
      const removed = engine.removeFromProfile(name, pack ?? "", undefined, { kind: "hook", memberId: hookRef, memberName: hookRef });
      emit(removed.profile);
      if (removed.report) printReport(removed.report);
      return;
    }
    if (kind === "agent") {
      const agentRef = required(agent ?? flag(rest, "--member"), "profile remove --agent needs an agent id or name");
      const removed = engine.removeFromProfile(name, pack ?? "", undefined, { kind: "agent", memberId: agentRef, memberName: agentRef });
      emit(removed.profile);
      if (removed.report) printReport(removed.report);
      return;
    }
    if (kind === "mcp") {
      const mcpRef = required(mcp ?? flag(rest, "--member"), "profile remove --mcp needs an MCP server id or name");
      const removed = engine.removeFromProfile(name, pack ?? "", undefined, { kind: "mcp", memberName: mcpRef });
      emit(removed.profile);
      if (removed.report) printReport(removed.report);
      return;
    }
    if (kind === "command") {
      const cmdRef = required(cmd ?? flag(rest, "--member"), "profile remove --command needs a command id or name");
      const removed = engine.removeFromProfile(name, pack ?? "", undefined, { kind: "command", memberName: cmdRef });
      emit(removed.profile);
      if (removed.report) printReport(removed.report);
      return;
    }
    if (!pack) throw new PackdeckError("profile remove needs --pack, --hook, --agent, --mcp, or --command", "INVALID_USAGE");
    const removed = engine.removeFromProfile(name, pack, flag(rest, "--skill"));
    emit(removed.profile);
    if (removed.report) printReport(removed.report);
    return;
  }
  if (command === "bind") {
    const sub = rest[0];
    if (sub === "remove") {
      const targetDir = rest[1] ?? process.cwd();
      const result = engine.unbindFolder(targetDir);
      if (asJson) emit(result);
      else console.log(`Removed binding for ${result.removed.directory} (was ${result.removed.profile}).`);
      return;
    }
    if (sub === "add") {
      if (rest.length < 2) throw new PackdeckError("usage: packdeck bind add <profile> [dir]", "INVALID_USAGE");
      const profileName = rest[1];
      const targetDir = rest[2] ?? process.cwd();
      const result = engine.bindFolder(targetDir, profileName);
      if (asJson) emit(result);
      else console.log(result.previousProfile
        ? `Rebound ${result.binding.directory} from ${result.previousProfile} to ${result.binding.profile}.`
        : `Bound ${result.binding.directory} to ${result.binding.profile}.`);
      return;
    }
    if (!sub) {
      throw new PackdeckError("usage: packdeck bind [list | add <profile> [dir] | resolve [dir] | remove [dir] | <profile> [dir]]", "INVALID_USAGE");
    }
    const targetDir = rest[1] ?? process.cwd();
    const result = engine.bindFolder(targetDir, sub);
    if (asJson) emit(result);
    else console.log(result.previousProfile
      ? `Rebound ${result.binding.directory} from ${result.previousProfile} to ${result.binding.profile}.`
      : `Bound ${result.binding.directory} to ${result.binding.profile}.`);
    return;
  }
  if (command === "use") {
    const parsed = parseUseArgs(rest);
    const resolved = parsed.profile === undefined
      ? engine.resolveBinding(parsed.dir ?? process.cwd())
      : null;
    if (resolved && !resolved.binding) {
      throw new PackdeckError(`no folder binding matches ${resolved.directory}; bind one with packdeck bind <profile> or pass packdeck use <profile>`, "NOT_FOUND");
    }
    const profileName = parsed.profile ?? resolved!.binding!.profile;
    const exclusive = !parsed.stack;
    const result = engine.useProfile(profileName, { exclusive });
    if (asJson) {
      emit({ ...result, binding: resolved?.binding ?? null, exclusive });
    } else {
      const summary = [
        `Active profile: ${result.profile}${exclusive ? "" : " (stacked)"}`,
        ...(resolved?.binding ? [`from ${resolved.binding.directory}`] : []),
        ...(result.deactivated.length ? [`turned off ${result.deactivated.join(", ")}`] : []),
        ...(!result.activated && !result.deactivated.length ? ["(already active)"] : []),
      ].join(" · ");
      console.log(summary);
      printReport(result.report);
    }
    return;
  }
  if (command === "on" || command === "off") {
    const report = command === "on"
      ? engine.on(required(rest[0], "on needs a profile name"))
      : engine.off(required(rest[0], "off needs a profile name"));
    emit(report);
    printReport(report);
    return;
  }
  if (command === "harnesses") {
    const { result: { reports, crew }, leftOut } = showingClosed(engine, () => ({
      reports: engine.harnesses(),
      crew: engine.crewHarness(),
    }));
    const notices = mergeClosedFolders(engine, [...leftOut, ...engine.closedSkillFolders()]);
    if (asJson) {
      emit([...reports, crew]);
      printClosedFolders(notices);
      return;
    }
    for (const item of reports) {
      const state = item.folderFound
        ? "folder found   "
        : item.emptiedFolders?.length
          ? "folder empty   "
          : item.folderClosed
            ? "folder closed  "
            : "no folder found";
      console.log(`${state}  ${item.label}${item.infinitary ? "" : " (Packdeck only)"}`);
      for (const root of item.roots) console.log(`                 ${root.exists ? "+" : "-"} ${root.path}  (switched by ${root.switch === "settings" ? "its settings" : "moving the folder"}${root.shared ? "; shared: loads in every harness that reads it" : ""})`);
    }
    const crewStatus = crew.state === "on" ? `${crew.pluginCount} Claude Code plugins; ${crew.skillCount} skills read`
      : crew.state === "unknown" ? "Infinitary's switch unknown"
      : crew.state === "off" ? "Infinitary's switch is off" : "badges off in Packdeck";
    console.log(`${crew.label} (shows only)  ${crew.roots.join(", ")}  ·  ${crewStatus}`);
    printClosedFolders(notices);
    return;
  }
  if (command === "hooks") {
    const action = rest[0];
    if (action === undefined || action === "list" || action.startsWith("--")) {
      const harness = flag(rest, "--harness") as HarnessId | undefined;
      const sourceKind = flag(rest, "--source") as "installed" | "library" | "policy" | undefined;
      const event = flag(rest, "--event");
      const reasons: { folder: ClosedFolder; reason: string }[] = [];
      let rejection = "";
      const { result: { list, unread, mods, unseen }, leftOut } = showingClosed(engine, (unopened) => ({
        list: engine.hooks({
          ...(harness ? { harness } : {}),
          ...(sourceKind ? { sourceKind } : {}),
          ...(event ? { event } : {}),
        }, unopened, ({ file, reason }) => {
          if ((!harness || harness === "antigravity") && (!sourceKind || sourceKind === "installed")) {
            rejection = `Antigravity did not load any hooks from ${file}: ${reason}`;
          }
        }, (folder, error, contents) => reasons.push({
          folder: { path: folder, error },
          reason: contents === "skills"
            ? "it could not check all the hooks Claude Code loads from skills there"
            : "this list may not show which agents load a pack's hook from there",
        })),
        unread: engine.unreadPackFiles({
          kind: "hook",
          ...(harness ? { harness } : {}),
          ...(sourceKind ? { sourceKind } : {}),
        }),
        ...engine.mods({ ...(harness ? { harness } : {}), ...(sourceKind ? { sourceKind } : {}) }),
      }));
      // Which events a mod handles is written in its code, which Packdeck does not read, so an event filter cannot drop one.
      const unfiltered = event && mods.length > 0 ? "Mods are listed whatever --event asks: which events one handles is in its code, which Packdeck does not read." : null;
      nameUnread(readProfiles, readState);
      if (asJson) {
        emit(list);
      } else if (list.length === 0) {
        if (unread.length === 0 && mods.length === 0 && unseen.length === 0 && !rejection && leftOut.length === 0) console.log("No hooks found.");
      } else {
        for (const hook of list) {
          const summary = hook.states.map((s) => `${s.harness}:${s.status}`).join(", ");
          const flagsText = [
            hook.enforced ? "enforced" : null,
            hook.approvalHash ? `hash:${hook.approvalHash.slice(0, 12)}` : null,
            hook.duplicateStatus.status !== "unique" ? hook.duplicateStatus.status : null,
          ].filter(Boolean).join(" ");
          console.log(`${hook.id}  [${summary}]  ${hook.event}${hook.matcher ? `(${hook.matcher})` : ""}  ${hook.sourceKind}${flagsText ? `  ${flagsText}` : ""}`);
        }
      }
      if (rejection) console.error(visible(`warning: ${rejection}`));
      printUnreadPackFiles(unread, "hook");
      // The JSON answer stays the list of hooks, so beside it mods go to the error output.
      if (asJson) {
        printModWarnings([...mods.map(listedModWords), ...unfiltered ? [unfiltered] : []]);
      } else if (mods.length > 0) {
        console.log("Claude Code mods:");
        for (const mod of mods) console.log(visible(`  ${listedModWords(mod)}`));
        if (unfiltered) console.log(unfiltered);
        console.log(MOD_WARNING);
      }
      const named = [...leftOut, ...reasons.map(({ folder }) => folder)];
      for (const { warning, folder } of unseen) {
        if (folder && insideClosed(named, folder.path)) reasons.push({ folder, reason: "Packdeck cannot tell whether it holds a Claude Code mod" });
        else console.error(visible(`warning: ${warning}`));
      }
      printClosedFolders(leftOut, reasons);
      return;
    }
    if (action === "on" || action === "off") {
      const harness = flag(rest, "--harness") as HarnessId | undefined;
      const ids = positionalArgs(rest.slice(1));
      const id = required(ids[0], `hooks ${action} needs a hook id`);
      if (ids.length === 1) {
        const { undoKeys, undoHarness, ...result } = engine.toggleHook(id, action === "on", harness, undefined, "named");
        nameUnread(readProfiles, readState);
        emit(result);
        printReport({ ...result, effects: [...result.effects, ...result.notices] });
        return;
      }
      const result = engine.switchNamedHooks(ids, action === "on", harness);
      nameUnread(readProfiles, readState);
      emit(result);
      printReport({ ...result, effects: [...result.effects, ...result.notices] });
      return;
    }
    if (action === "read") {
      const id = required(positionalArgs(rest.slice(1))[0], "hooks read needs a hook id");
      const result = withClosedNotices(engine, (unopened) => engine.readHook(id, unopened));
      if (asJson) {
        nameUnread(readProfiles, readState);
        emit(result);
      } else {
        process.stdout.write(result.content.endsWith("\n") ? result.content : `${result.content}\n`);
        if (result.scriptPath && result.scriptContent !== undefined) {
          console.error(`--- script: ${result.scriptPath} ---`);
          process.stdout.write(result.scriptContent.endsWith("\n") ? result.scriptContent : `${result.scriptContent}\n`);
        }
      }
      return;
    }
    if (action === "test") {
      const parsed = parseHookTestArgs(rest.slice(1));
      if (parsed.saveCase) {
        const result = engine.saveHookGuardrail(parsed.id, parsed.saveCase);
        if (asJson) emit(result);
        else console.log(`Saved ${visible(result.name)} (expect ${result.expect}, case ${result.id}). Nothing ran.`);
        return;
      }
      if (parsed.removeCase !== undefined) {
        const result = engine.removeHookGuardrail(parsed.id, parsed.removeCase);
        if (asJson) emit(result);
        else console.log("Removed the saved guardrail.");
        return;
      }
      if (parsed.listCases) {
        const cases = withClosedNotices(engine, (unopened) => engine.hookGuardrails(parsed.id, unopened));
        if (asJson) emit(cases);
        else if (!cases.length) console.log("No saved guardrails for this hook.");
        else for (const fixture of cases) console.log(`${fixture.id}  ${visible(fixture.name)}  (expect ${fixture.expect})`);
        return;
      }
      if (parsed.verify && !parsed.run) {
        const review = engine.previewHookGuardrails(parsed.id);
        if (asJson) emit(review);
        else {
          console.log("Saved guardrail preview (nothing was run)");
          for (const { fixture, preview } of review.cases) {
            console.log(`\n${visible(fixture.name)} (expect ${fixture.expect})`);
            printHookPreview(preview, false);
          }
          console.log(`\nGuardrail preview hash: ${review.previewHash}`);
          console.error(`Nothing was run. Pass --verify --run --preview-hash ${review.previewHash} to verify these guardrails.`);
        }
        return;
      }
      if (!parsed.run) {
        const preview = engine.previewHookTest(parsed.id, parsed.options);
        if (asJson) {
          emit(preview);
        } else {
          printHookPreview(preview);
        }
        return;
      }
      const previewHash = required(
        parsed.previewHash,
        "hooks test --run needs --preview-hash with the sha256 that packdeck hooks test showed",
      );
      const controller = new AbortController();
      const onSig = () => controller.abort(new PackdeckError("Hook test cancelled"));
      process.once("SIGINT", onSig);
      process.once("SIGTERM", onSig);
      try {
        if (parsed.verify) {
          const results = await engine.verifyHookGuardrails(parsed.id, previewHash, controller.signal);
          if (asJson) emit(results);
          else {
            for (const result of results) {
              console.log(`${result.passed ? "PASS" : "FAIL"}  ${visible(result.name)}: expected ${result.expect}, observed ${result.actual}`);
              if (result.blockNote) console.log(`      ${visible(result.blockNote)}`);
            }
          }
          if (results.some((result) => !result.passed)) process.exitCode = 1;
          return;
        }
        const result = await engine.runHookTest(parsed.id, {
          ...parsed.options,
          confirmed: true,
          previewHash,
          signal: controller.signal,
        });
        if (asJson) {
          emit(result);
        } else {
          printHookTestResult(result);
        }
      } finally {
        process.off("SIGINT", onSig);
        process.off("SIGTERM", onSig);
      }
      return;
    }
  }
  if (command === "mcp") {
    const action = rest[0];
    if (action === undefined || action === "list" || action.startsWith("--")) {
      const harness = flag(rest, "--harness") as HarnessId | undefined;
      const sourceKind = flag(rest, "--source") as "installed" | "library" | undefined;
      const transport = flag(rest, "--transport") as "stdio" | "http" | "sse" | "unknown" | undefined;
      const { result: { list, unread }, leftOut } = showingClosed(engine, () => ({
        list: engine.mcpServers({
          ...(harness ? { harness } : {}),
          ...(sourceKind ? { sourceKind } : {}),
          ...(transport ? { transport } : {}),
        }),
        unread: engine.unreadPackFiles({
          kind: "server",
          ...(harness ? { harness } : {}),
          ...(sourceKind ? { sourceKind } : {}),
        }),
      }));
      nameUnread(readProfiles, readState);
      if (asJson) {
        emit(list);
      } else if (list.length === 0) {
        if (unread.length === 0 && leftOut.length === 0) console.log("No MCP servers found.");
      } else {
        for (const item of list) {
          const stateLabel = item.sourceKind === "library" ? item.approvalStatus ?? "needs-yes" : item.stashed ? "stashed" : item.enabled ? "on" : "off";
          console.log(`${item.id}  [${item.transport}]  ${stateLabel}  ${item.harnesses.join(",")}`);
        }
      }
      printUnreadPackFiles(unread, "server");
      printClosedFolders(leftOut);
      return;
    }
    if (action === "translate") {
      const [, file, apply, hashFlag, pinned] = rest;
      if (!file || file.startsWith("--") || (apply !== undefined && apply !== "--apply") ||
        (hashFlag !== undefined && (hashFlag !== "--hash" || !pinned || !/^[a-f0-9]{64}$/.test(pinned)))) {
        throw new PackdeckError("usage: packdeck mcp translate <spec.json> [--apply [--hash <preview-sha256>]]", "INVALID_USAGE");
      }
      if (apply && !interactive()) throw new PackdeckError("mcp translate --apply needs an interactive terminal; nothing was written", "REFUSED");
      const preview = engine.previewMcpTranslation(readMcpSpec(file));
      if (!apply) {
        if (asJson) emit(preview);
        else showMcpTranslation(preview, console.log);
        return;
      }
      if (pinned && pinned !== preview.sha256) throw new PackdeckError("the MCP translation changed; preview it again before applying", "CONFLICT");
      showMcpTranslation(preview, console.error);
      if (!preview.writes.length) throw new PackdeckError("there are no writable destinations in this MCP preview", "REFUSED");
      const answer = await askLine("Type yes to write these exact entries, or anything else to cancel: ");
      if (answer.trim() !== "yes") throw new PackdeckError("nothing was written", "REFUSED");
      const result = engine.applyMcpTranslation(readMcpSpec(file), preview.sha256);
      if (asJson) emit(result);
      else console.log(`Wrote ${result.writes.length} MCP entries. Start new agent sessions to load them; run packdeck restore to undo.`);
      return;
    }
    if (action === "read") {
      const result = engine.readMcpServer(required(rest[1], "mcp read needs an MCP server id"));
      nameUnread(readProfiles, readState);
      emit(result);
      return;
    }
    if (action === "on" || action === "off") {
      const id = required(positionalArgs(rest.slice(1))[0], `mcp ${action} needs an MCP server id`);
      // This only asks where the server comes from. The switch itself names an agent's folder it could not open.
      const existing = whileShowing(() => engine.mcpServers()).find((item) => item.id === id);
      if (existing?.sourceKind === "library") {
        throw new PackdeckError(`cannot toggle library MCP server ${id} via mcp ${action}; use \`packdeck parts ${action === "on" ? "allow" : "deny"} ${id}\` instead`, "REFUSED");
      }
      const { undoKeys, ...res } = engine.toggleMcpServer(id, action === "on", flag(rest, "--harness") as HarnessId | undefined);
      nameUnread(readProfiles, readState);
      emit(res);
      return;
    }
  }
  if (command === "commands") {
    const action = rest[0];
    if (action === undefined || action === "list" || action.startsWith("--")) {
      const harness = flag(rest, "--harness") as HarnessId | undefined;
      const sourceKind = flag(rest, "--source") as "installed" | "library" | undefined;
      const { result: { list, unread }, leftOut } = showingClosed(engine, (unopened) => ({
        list: engine.commands({
          ...(harness ? { harness } : {}),
          ...(sourceKind ? { sourceKind } : {}),
        }, unopened),
        unread: engine.unreadPackFiles({
          kind: "command",
          ...(harness ? { harness } : {}),
          ...(sourceKind ? { sourceKind } : {}),
        }),
      }));
      nameUnread(readProfiles, readState);
      if (asJson) {
        emit(list);
      } else if (list.length === 0) {
        if (unread.length === 0 && leftOut.length === 0) console.log("No slash commands found.");
      } else {
        for (const item of list) {
          const duplicate = item.duplicateStatus;
          const tags = [item.sourceKind === "library" ? "pack" : item.quarantined ? "quarantined" : "on"];
          if (item.activeHarnesses?.length) tags.push(`profile:${item.activeHarnesses.join("+")}`);
          if (item.states.some((s) => s.detail?.includes("Publication status unverified"))) tags.push("unverified");
          if (duplicate.status === "active-duplicate") tags.push(`active-duplicate:${duplicate.harnesses?.join("+")}`);
          else if (duplicate.status !== "unique") tags.push(duplicate.status === "shadowed" ? "same-name" : duplicate.status);
          if (item.skillCollision) tags.push(`collides:${item.skillCollision.skillName}`);
          console.log(`${item.id}  ${item.slashName}  [${tags.join(",")}]  ${item.harnesses.join(",")}`);
        }
      }
      printUnreadPackFiles(unread, "command");
      printClosedFolders(leftOut);
      return;
    }
    if (action === "read") {
      const result = engine.readCommand(required(rest[1], "commands read needs a command id"));
      nameUnread(readProfiles, readState);
      emit(result);
      return;
    }
    if (action === "on" || action === "off") {
      const id = required(rest[1], `commands ${action} needs a command id`);
      const { undoKeys, ...result } = engine.toggleCommand(id, action === "on");
      nameUnread(readProfiles, readState);
      emit(result);
      printReport({ effects: result.effects, commands: result.commands });
      return;
    }
  }
  if (command === "agents") {
    const action = rest[0];
    if (action === undefined || action === "list" || action.startsWith("--")) {
      const harness = flag(rest, "--harness") as HarnessId | undefined;
      const sourceKind = flag(rest, "--source") as "installed" | "library" | undefined;
      const agentKind = flag(rest, "--kind") as "agent" | "persona" | undefined;
      const { result: { list, unread }, leftOut } = showingClosed(engine, (unopened) => ({
        list: engine.agents({
          ...(harness ? { harness } : {}),
          ...(sourceKind ? { sourceKind } : {}),
          ...(agentKind ? { agentKind } : {}),
        }, unopened),
        unread: engine.unreadPackFiles({
          kind: "agent",
          ...(harness ? { harness } : {}),
          ...(sourceKind ? { sourceKind } : {}),
          ...(agentKind ? { agentKind } : {}),
        }),
      }));
      nameUnread(readState);
      if (asJson) {
        emit(list);
      } else if (list.length === 0) {
        if (unread.length === 0 && leftOut.length === 0) console.log("No agents found.");
      } else {
        for (const agent of list) {
          const summary = agent.states.map((s) => `${s.harness}:${s.status}`).join(", ");
          const flagsText = [
            agent.agentKind,
            agent.model ? `model:${agent.model}` : null,
            agent.duplicateStatus.status !== "unique" ? agent.duplicateStatus.status : null,
          ].filter(Boolean).join(" ");
          console.log(`${agent.id}  [${summary}]  ${agent.name}  ${agent.sourceKind}${flagsText ? `  ${flagsText}` : ""}`);
        }
      }
      printUnreadPackFiles(unread, "agent");
      printClosedFolders(leftOut);
      return;
    }
    if (action === "on" || action === "off") {
      const harness = flag(rest, "--harness") as HarnessId | undefined;
      const ids = positionalArgs(rest.slice(1));
      const id = required(ids[0], `agents ${action} needs an agent id`);
      if (ids.length === 1) {
        const { undoKeys, undoHarness, ...result } = engine.toggleAgent(id, action === "on", harness, "named");
        nameUnread(readState);
        emit(result);
        printReport({ effects: [...result.effects, ...result.notices], commands: result.commands });
        return;
      }
      const { undoKeys, ...result } = engine.toggleAgentsMany(ids.map((id) => ({ id, enabled: action === "on", harness })), "named");
      nameUnread(readState);
      emit(result);
      printReport({ effects: [...result.effects, ...result.notices], commands: result.commands });
      return;
    }
    if (action === "read") {
      const id = required(positionalArgs(rest.slice(1))[0], "agents read needs an agent id");
      const result = withClosedNotices(engine, (unopened) => engine.readAgent(id, unopened));
      if (asJson) {
        nameUnread(readState);
        emit(result);
      } else {
        process.stdout.write(result.content.endsWith("\n") ? result.content : `${result.content}\n`);
      }
      return;
    }
  }
  if (command === "installed") {
    // Outside whileShowing so taking the write lock finishes any interrupted recovery with real disk reads.
    const extra: ClosedFolder[] = [];
    emit(engine.installed(
      { harness: flag(rest, "--harness"), status: flag(rest, "--status") },
      (folder, error) => extra.push({ path: folder, error }),
    ));
    nameUnread(readSwitches);
    printClosedFolders(mergeClosedFolders(engine, extra));
    return;
  }
  if (command === "skill") {
    const { enabled, names, pack, harness, relPath, anyway } = parseSkillArgs(rest);
    const first = required(names[0], "skill needs a name");
    let report: import("./types.ts").ApplyReport;
    try {
      report = names.length === 1 && harness !== "all"
        ? engine.skillSwitch(first, enabled, pack, {
            ...(harness ? { harness } : {}),
            ...(relPath ? { path: relPath } : {}),
            anyway,
          })
        : engine.toggleInstalledMany({ names, pack, path: relPath, harness, enabled, anyway });
    } catch (error) {
      if (error instanceof LinkedSkillKept) throw new PackdeckError(`${error.message} To do that, run the same command with --anyway.`, { cause: error, code: error.cliCode });
      throw error;
    }
    emit(report);
    printReport(report);
    return;
  }
  if (command === "read") {
    const pack = flag(rest, "--pack") ?? rest[0]?.split(":")[0];
    const skill = flag(rest, "--skill") ?? rest[0]?.split(":")[1];
    const file = flag(rest, "--file");
    if (!pack || !skill) throw new PackdeckError("read needs a pack and a skill", "INVALID_USAGE");
    const result = engine.read(pack, skill, file);
    if (file && result.text !== undefined) {
      process.stdout.write(result.text);
      return;
    }
    emit(result.files);
    return;
  }
  if (command === "status") {
    emit(engine.status());
    return;
  }
  if (command === "setting" && rest[0] === "single-skill-switch") {
    const value = rest[1];
    if (value !== "on" && value !== "off") throw new PackdeckError("single-skill-switch needs on or off", "INVALID_USAGE");
    const report = engine.setSingleSkillSwitch(value === "on");
    emit({ singleSkillSwitch: value });
    printReport(report);
    return;
  }
  if (command === "setting" && rest[0] === "withdraw-before-removal") {
    const value = rest[1];
    if (value !== "on" && value !== "off") throw new PackdeckError("withdraw-before-removal needs on or off", "INVALID_USAGE");
    emit(engine.setWithdrawBeforeRemoval(value === "on"));
    return;
  }
  if (command === "setting" && rest[0] === "package-runners") {
    const value = rest[1];
    if (value !== "on" && value !== "off") throw new PackdeckError("package-runners needs on or off", "INVALID_USAGE");
    const result = engine.setPackageRunners(value === "on");
    emit({ packageRunners: result.packageRunners });
    printReport(result);
    return;
  }
  if (command === "setting" && rest[0] === "grok-dedupe") {
    const value = rest[1];
    if (value !== "smart-omission" && value !== "disable-compat") throw new PackdeckError("grok-dedupe needs smart-omission or disable-compat", "INVALID_USAGE");
    const report = engine.setGrokDedupeMode(value);
    emit({ grokDedupeMode: value });
    printReport(report);
    return;
  }
  if (command === "dedupe") {
    const fix = rest.includes("--fix");
    const check = rest.includes("--check");
    if (fix && check) throw new PackdeckError("dedupe takes either --check or --fix, not both", "INVALID_USAGE");
    const verifyGrok = rest.includes("--verify-grok");
    const report = engine.dedupe({ fix, verifyGrok });
    if (asJson) {
      emit(report);
    } else {
      // The applied notices already name a closed plugins folder in plain words; omit its duplicate scan warning on stdout.
      const shownWarnings = report.warnings.filter((warn) => !warn.inEffects);
      console.log(`${agentName("grok")} deduplication mode: ${report.grokMode}`);
      console.log(`Active duplicates: ${report.activeDuplicates.length}`);
      console.log(`Shadowed overrides: ${report.shadowed.length}`);
      console.log(`Symlink aliases: ${report.symlinkAliases.length}`);
      console.log(`Profile omissions: ${report.omissions.length}`);
      console.log(`Hooks standing by: ${report.standbys.length}`);
      console.log(`Warnings: ${shownWarnings.length}`);
      for (const dup of report.activeDuplicates) console.log(`  duplicate [${dup.harness}/${dup.kind}]: ${dup.detail}`);
      for (const ov of report.shadowed) console.log(`  shadowed  [${ov.harness}/${ov.kind}]: ${ov.detail}`);
      for (const om of report.omissions) console.log(`  omitted   [${om.harness}/${om.kind}]: ${om.profileName} -> ${om.name} (${om.reason})`);
      for (const hook of report.standbys) console.log(`  stands by [${hook.harness}/hook]: ${hook.profileName} -> ${hook.name} (${hook.reason})`);
      for (const fb of report.grokFallbacks.filter((item) => item.leaked)) console.log(`  fallback  [grok]: ${fb.slug} can leak from Claude enabledPlugins`);
      for (const warn of shownWarnings) console.log(`  warning   [${warn.code}]: ${warn.message}`);
      if (report.grokInspect) {
        if (!report.grokInspect.available) console.log(`  grok inspect: unavailable (${report.grokInspect.error})`);
        else console.log(`  grok inspect (${report.grokInspect.grokVersion ?? "unknown"}): ${report.grokInspect.clean ? "clean" : "duplicates detected"}`);
      }
      if (report.applied) printReport(report.applied);
    }
    if (!fix && !report.zeroActiveDuplicates) process.exitCode = 1;
    return;
  }
  if (command === "loadout") {
    const workspaceDir = flag(rest, "--workspace");
    const agentFilter = flag(rest, "--agent");
    const report = engine.loadout(workspaceDir ? { workspaceDir } : undefined);
    if (asJson) {
      const filtered = agentFilter
        ? {
            ...report,
            agents: report.agents.filter((a) => isAgentNamed(a.harness, agentFilter)),
          }
        : report;
      emit(filtered);
    } else {
      console.log(visible(formatLoadoutText(report, agentFilter)));
    }
    return;
  }
  if (command === "fingerprint") {
    emit(engine.fingerprint());
    return;
  }
  if (command === "parts" && rest[0] === "allow") {
    const id = required(rest[1], "parts allow needs a hook or tool server id");
    const part = whileShowing(() => engine.parts()).find((item) => "hash" in item && item.id === id);
    if (!part || !("hash" in part)) throw new PackdeckError(`no hook or tool server ${id}`, "NOT_FOUND");
    if (part.refused) throw new PackdeckError(`the ${part.label} cannot be switched on: ${part.refused}`, "REFUSED");
    // The yes is a person's: a script or an agent without a terminal cannot give it.
    if (!process.stdin.isTTY || !process.stderr.isTTY) throw new PackdeckError("parts allow asks you in a terminal; run it yourself, not from a script or an agent", "REFUSED");
    // Every word from the pack is printed as a literal, so a control or direction character cannot redraw the prompt.
    console.error(`${literal(part.packId)}: ${literal(part.label)} in ${literal(part.config)}`);
    console.error(part.host ? `connects to ${literal(part.host)}: ${literal(part.command ?? "")}` : `runs: ${literal(part.command ?? "")}`);
    // Each argument sits on its own numbered line, so where one ends and the next begins cannot be disguised.
    if (part.launch) {
      console.error(`program: ${literal(part.launch[0])}${part.program ? ` (starts ${literal(part.program)})` : part.runWith ? ` (run by ${part.runWith.map(literal).join(" ")})` : ""}`);
      part.launch.slice(1).forEach((word, index) => console.error(`  argument ${index + 1}: ${literal(word)}`));
    }
    // What each agent is given, with environment and header values hidden, or why it is given nothing: each agent's
    // form differs, so each is shown rather than one standing for all.
    if (part.writes) {
      const names = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity" } as const;
      for (const [target, shown] of Object.entries(part.writes) as [keyof typeof names, Record<string, unknown>][]) {
        console.error(typeof shown.leftOut === "string" ? `not written for ${names[target]}: ${literal(shown.leftOut)}` : `written for ${names[target]}: ${literal(JSON.stringify(shown))}`);
      }
    }
    if (part.files.length > 0) console.error(`with these files from the pack: ${part.files.map(literal).join(", ")}`);
    if (part.nativePlugins) console.error(`also installed as its own plugin, which runs without this yes: ${part.nativePlugins.map((item) => `${item.agent} ${literal(item.pluginId)}`).join(", ")}`);
    console.error(`loaded by: ${part.loadedBy.join(", ")}`);
    console.error("Type yes to switch it on whenever a profile holding this pack is on:");
    if (readLine()?.trim() !== "yes") throw new PackdeckError("nothing was switched on", "REFUSED");
    const report = engine.allowPart(id, part.hash);
    emit({ allowed: id, hash: part.hash });
    printReport(report);
    return;
  }
  if (command === "parts" && rest[0] === "deny") {
    const report = engine.denyPart(required(rest[1], "parts deny needs a hook or tool server id"));
    emit({ denied: rest[1] });
    printReport(report);
    return;
  }
  if (command === "parts") {
    const { result: rows, leftOut } = showingClosed(engine, () => engine.parts(rest[0]));
    emit(rows);
    nameUnread(readProfiles, readState);
    if (rows.some((row) => row.kind === "mod")) console.error(MOD_WARNING);
    printClosedFolders(leftOut);
    return;
  }
  if (command === "restore") {
    const scope = restoreScopeFromArgs(rest);
    if (rest.includes("--dry-run")) {
      showRestorePlan(engine.restorePlan(scope), engine.agentName);
      return;
    }
    const pinned = flag(rest, "--hash");
    if (pinned !== undefined && !/^[a-f0-9]{64}$/.test(pinned)) throw new PackdeckError("--hash needs the sha256 that packdeck restore --dry-run showed", "INVALID_USAGE");
    let notices: string[];
    try {
      notices = engine.restore(true, { scope, ...(pinned === undefined ? {} : { expect: pinned }) });
    } catch (error) {
      if (error instanceof RestoreChanged) {
        const retry = ["restore", "--dry-run", ...restoreScopeCliArgs(scope)].join(" ");
        throw new PackdeckError(`${error.message} Run packdeck ${retry} to see it.`, { cause: error, code: error.cliCode });
      }
      throw error;
    }
    emit({ restored: true, scope });
    for (const line of notices) console.error(line);
    return;
  }
  if (command === "plugins") {
    const action = rest[0];
    if (action === undefined || action === "list" || action === "--kind") {
      const kind = flag(rest, "--kind");
      const records = engine.plugins.list().filter((item) => kind === undefined || item.kind === kind);
      const views: object[] = [];
      const local = codeViews(homesFromEnv(process.env).packdeck);
      try {
        for (const plugin of local.list()) {
          const point = "point" in plugin ? plugin.point : "view";
          // A harness switch plugin stays with the views it is reviewed beside.
          const listed = point === "source" ? "link-source" : point === "harness" ? "view" : point;
          if (kind === undefined || kind === listed) views.push({ ...plugin, kind: listed, name: plugin.id, locked: false, settings: {} });
        }
      } catch (error) {
        if (kind === undefined || kind === "view") views.push({ kind: "view", name: "Local code plugins", enabled: false, locked: true, error: (error as Error).message });
      }
      emit([...records, ...views]);
      nameUnread(readSwitches, readProfiles);
      for (const line of local.notices()) console.error(visible(line));
      return;
    }
    if (action === "on" || action === "off") {
      const applied = engine.plugins.apply({ title: `Switch ${rest[1]} ${action}`, operations: [{ op: "switch", id: required(rest[1], `plugins ${action} needs a plugin id like view:skills`), enabled: action === "on" }] });
      emit(applied);
      printReport(applied);
      return;
    }
    if (action === "check" || action === "apply") {
      const file = required(rest[1], `plugins ${action} needs a change set file`);
      const digest = flag(rest, "--digest");
      if (action === "apply" && rest.includes("--digest") && !digest?.trim()) throw new PackdeckError("--digest needs a review digest", "INVALID_USAGE");
      const set = await engine.plugins.prepare(readChangeSetFile(file));
      if (action === "apply") {
        const applied = engine.plugins.apply(set, digest);
        emit(applied);
        printReport(applied);
        return;
      }
      const checked = engine.plugins.check(set);
      emit(checked);
      if (!checked.ok) process.exitCode = 1;
      return;
    }
    if (action === "stage") {
      const file = required(rest[1], "plugins stage needs a change set file");
      const staged = await engine.stagedSets.stage({ name: file, text: readChangeSetText(file) });
      const expires = new Date(Date.parse(staged.at) + STAGED_LIMITS.lifetimeMs).toISOString();
      emit({ staged: staged.id, title: staged.set.title ?? null, steps: staged.checked.steps, ...(staged.checked.note ? { note: staged.checked.note } : {}), expires, changed: false });
      if (!asJson) console.error("Nothing has changed yet. The set waits on the change card in Packdeck's Plugins view until the person presses Apply there, and Undo there takes it back. It expires after a day.");
      return;
    }
    if (action === "history") {
      emit(engine.plugins.history());
      return;
    }
    if (action === "undo") {
      const undone = engine.plugins.undo();
      emit(undone);
      printReport(undone);
      return;
    }
  }
  if (command === "pack" && (rest[0] === "on" || rest[0] === "off")) {
    const report = engine.packSwitch(required(rest[1], `pack ${rest[0]} needs a pack`), rest[0] === "on");
    emit(report);
    printReport(report);
    return;
  }
  if (command === "launch-cmd") {
    const parsed = parseLaunchCmdArgs(rest);
    if (parsed.listHarnesses) {
      const envInfo = engine.terminalEnvironment();
      if (asJson) emit(envInfo);
      else printTerminalEnvironment(envInfo);
      return;
    }
    const target = resolveCliLaunchTarget(engine, parsed);
    const input = {
      target,
      ...(parsed.harness !== undefined ? { harness: parsed.harness } : {}),
      ...(parsed.cwd !== undefined ? { cwd: parsed.cwd } : {}),
      ...(parsed.prompt !== undefined ? { prompt: parsed.prompt } : {}),
      ...(parsed.command !== undefined ? { command: parsed.command } : {}),
      ...(parsed.terminalId !== undefined ? { terminalId: parsed.terminalId } : {}),
    };
    if (parsed.launch) {
      if (!parsed.previewHash) {
        const preview = engine.previewTerminalLaunch(input);
        throw new PackdeckError(
          `launch-cmd --launch requires --preview-hash from a preview first; run without --launch or pass --preview-hash ${preview.previewHash}`,
          "INVALID_USAGE",
        );
      }
      const result = await engine.launchTerminalTest({
        ...input,
        confirmed: true,
        previewHash: parsed.previewHash,
      });
      if (asJson) emit(result);
      else printTerminalLaunchResult(result);
      return;
    }
    const preview = engine.previewTerminalLaunch(input);
    if (preview.profile) {
      // The printed command reads files, so they are written now for it to run as copied.
      if (preview.profile.blocked) throw new PackdeckError(preview.profile.blocked, blockedCodeOf(preview.profile) ?? "REFUSED");
      engine.prepareProfileTerminal(preview.profile.name, preview.harness.id, preview.cwd);
    }
    if (asJson) emit(preview);
    else printTerminalLaunchPreview(preview);
    return;
  }
  if (command === "native-plugins") {
    const report = engine.nativePlugins();
    const hasMods = report.plugins.some((plugin) => plugin.mods);
    if (asJson) {
      emit(report);
      if (hasMods) console.error(MOD_WARNING);
      return;
    }
    console.log(`Read-only third-party agent plugins (${report.summary.thirdParty} third-party, ${report.summary.packdeckGenerated} Packdeck-generated${report.summary.unknownOrigin ? `, ${report.summary.unknownOrigin} origin unknown` : ""})`);
    if (report.incomplete) console.log("The plugin list may be incomplete.");
    if (report.plugins.length === 0 && !report.incomplete) {
      console.log("No installed native agent plugins found.");
    } else {
      for (const p of report.plugins) {
        const parts = [
          p.parts.skills.length ? `${p.parts.skills.length} skill${p.parts.skills.length === 1 ? "" : "s"}` : "",
          p.parts.hooks.count ? `${p.parts.hooks.count} hook${p.parts.hooks.count === 1 ? "" : "s"}` : "",
          p.parts.agents.length ? `${p.parts.agents.length} agent${p.parts.agents.length === 1 ? "" : "s"}` : "",
          p.parts.commands.length ? `${p.parts.commands.length} command${p.parts.commands.length === 1 ? "" : "s"}` : "",
          p.parts.mcpServers.length ? `${p.parts.mcpServers.length} MCP (${p.parts.mcpServers.join(", ")})` : "",
        ].filter(Boolean).join(", ");
        const overlap = p.overlaps.length ? ` · overlaps: ${[...new Set(p.overlaps.map((o) => o.profile))].join(", ")}` : "";
        const origin = p.origin === "packdeck-generated" ? " [Packdeck]" : p.origin === "unknown" ? " [origin unknown]" : "";
        console.log(`${p.agentLabel} · ${p.pluginId}${origin} · ${p.state}${parts ? ` · ${parts}` : ""}${overlap}`);
        const copies = new Set(p.mods?.map((mod) => mod.installPath));
        for (const mod of p.mods ?? []) console.log(visible(`  ${modWords(mod)}${copies.size > 1 || mod.installPath !== p.installPath ? `, in ${mod.installPath}` : ""}`));
        for (const w of p.warnings) console.log(`  warning: ${w}`);
      }
    }
    for (const w of report.warnings) console.log(`warning: ${w}`);
    if (hasMods) console.log(MOD_WARNING);
    return;
  }
  if (command === "instructions") {
    const report = engine.instructions();
    if (asJson) {
      emit(report);
      return;
    }
    console.log(`Read-only global instructions and modular rules (${report.summary.globalFound}/${report.summary.globalExpected} global, ${report.summary.rulesFound} rules, ${report.summary.totalBytes} bytes, ~${report.summary.totalEstimatedTokens} tokens)`);
    for (const f of report.files) {
      const status = !f.exists && f.warnings.length === 0 ? "missing" : !f.readable ? "unreadable" : `${f.bytes} B · ~${f.estimatedTokens} tok`;
      const tools = f.overriddenBy
        ? `overridden by ${f.overriddenBy}`
        : f.loadedBy.length > 0
          ? f.loadedBy.map((t) => t.label).join(", ")
          : "not loaded";
      console.log(`${f.category === "global-instruction" ? "global" : "rule"} · ${f.displayPath} · ${tools} · ${status}`);
      for (const w of f.warnings) console.log(`  warning: ${w}`);
    }
    for (const d of report.drifts) {
      console.log(`drift [${d.scope}] · ${d.leftPath} vs ${d.rightPath} · ${d.status} (${d.similarity}% similar)`);
    }
    for (const w of report.warnings) console.log(`warning: ${w}`);
    return;
  }
  if (command === "drafts" && rest[0] === "read") {
    const id = required(positionalArgs(rest.slice(1))[0], "drafts read needs a draft id");
    const file = flag(rest.slice(1), "--file");
    const result = engine.readDraft(id, file);
    if (asJson) {
      emit({ id, ...result });
      return;
    }
    if (file !== undefined && result.text !== undefined) {
      process.stdout.write(result.text);
      return;
    }
    if (!result.files.length) console.log("No files.");
    else for (const entry of result.files) console.log(visible(entry));
    return;
  }
  if (command === "tags") {
    const parsed = parseTagsMutationArgs(rest[0], rest.slice(1));
    if (parsed.action === "set" || parsed.action === "clear") {
      const result = engine.setTags(parsed.key, parsed.action === "clear" || parsed.clear ? [] : parsed.tags);
      if (asJson) emit(result);
      else if (result.tags.length) console.log(`${visible(result.key)}: ${result.tags.map(visible).join(", ")}`);
      else console.log(`Cleared tags for ${visible(result.key)}.`);
      return;
    }
    if (parsed.action === "add" || parsed.action === "remove") {
      const result = engine.batchTags(
        [parsed.key],
        parsed.action === "add" ? { add: parsed.tags } : { remove: parsed.tags },
      );
      const savedKey = result.keys[0] ?? parsed.key;
      const tagsForKey = result.allTags[savedKey] ?? [];
      if (asJson) emit({ key: savedKey, tags: tagsForKey, updated: result.updated, allTags: result.allTags });
      else if (tagsForKey.length) console.log(`${visible(savedKey)}: ${tagsForKey.map(visible).join(", ")}`);
      else console.log(`Cleared tags for ${visible(savedKey)}.`);
      return;
    }
    if (parsed.action === "batch") {
      const result = engine.batchTags(parsed.keys, parsed.ops);
      if (asJson) emit(result);
      else console.log(`Updated tags for ${result.updated} item${result.updated === 1 ? "" : "s"}.`);
      return;
    }
    return;
  }
  if (command === "organize") {
    const parsed = parseOrganizeArgs(rest);
    if (parsed.action === "audit") {
      const req = await engine.organizerRequest(parsed.page);
      const payload = {
        audit: req.audit,
        total: req.total,
        skills: req.skills,
        omitted: req.omitted,
        unaudited: req.unaudited,
        page: req.page,
        pages: req.pages,
        incompleteRoots: req.incompleteRoots,
        sha256: req.sha256,
        snapshot: req.snapshot,
      };
      if (asJson) {
        emit(payload);
        return;
      }
      printOrganizerAudit(req);
      return;
    }
    if (parsed.action === "request") {
      const req = await engine.organizerRequest(parsed.page);
      if (asJson) {
        emit(req);
        return;
      }
      if (req.prompt.text) process.stdout.write(req.prompt.text.endsWith("\n") ? req.prompt.text : `${req.prompt.text}\n`);
      if (req.sendSystem) console.error(`Send also includes your system prompt v${req.sendSystem.version}:\n${req.sendSystem.text}`);
      console.error(`Batch ${req.page + 1} of ${req.pages} (${req.skills} of ${req.total} skill${req.total === 1 ? "" : "s"}, ${req.bytes} bytes${req.omitted ? `, ${req.omitted} left out` : ""}${req.unaudited ? `, ${req.unaudited} not audited` : ""}).`);
      console.error(`sha256:   ${req.sha256}`);
      console.error(`snapshot: ${req.snapshot}`);
      for (const root of req.incompleteRoots) console.error(`warning: incomplete audit for ${visible(root)}`);
      if ("replyWarning" in req && req.replyWarning) console.error(`warning: ${visible(req.replyWarning)}`);
      if (req.skills > 0) {
        const pageFlag = req.page > 0 ? ` --page ${req.page}` : "";
        console.error(`Check a pasted reply: packdeck organize check --request ${req.sha256} --snapshot ${req.snapshot} --reply <reply.json>${pageFlag}`);
        console.error(`Or send via a connected AI: packdeck organize send --agent codex|grok|claude --request ${req.sha256} --snapshot ${req.snapshot}${pageFlag}`);
      } else {
        console.error("No skills can be sent for tagging right now. The offline audit is still available via `packdeck organize audit`.");
      }
      return;
    }
    if (parsed.action === "check") {
      const raw = readReplyFile(parsed.replyFile, REVIEW_REPLY_LIMITS.replyBytes);
      // Seed the fresh CLI engine's preview cache from the current library; any drift still mismatches requestSha/snapshot.
      await engine.organizerRequest(parsed.page);
      const reply = await engine.organizerCheck(raw, parsed.requestSha, parsed.page, parsed.snapshot);
      if (asJson) emit(reply);
      else {
        console.log(`Checked Organizer reply: ${reply.tags.length} tagged skill(s), ${reply.duplicates.length} duplicate group(s), ${reply.drift.length} drift group(s).`);
        for (const entry of reply.tags) console.log(`  ${visible(entry.key)}: ${entry.add.map(visible).join(", ")}`);
        const pageFlag = parsed.page > 0 ? ` --page ${parsed.page}` : "";
        console.error(`Nothing was tagged yet. Apply with: packdeck organize apply --request ${parsed.requestSha} --snapshot ${parsed.snapshot} --from-reply${pageFlag}`);
      }
      return;
    }
    if (parsed.action === "send") {
      const controller = new AbortController();
      process.once("SIGINT", () => controller.abort());
      await engine.organizerRequest(parsed.page);
      const result = await engine.organizerSend({
        agent: parsed.agent,
        sha256: parsed.requestSha,
        snapshot: parsed.snapshot,
        page: parsed.page,
        ...(parsed.model !== undefined ? { model: parsed.model } : {}),
        signal: controller.signal,
      });
      if (asJson) {
        emit(result);
        return;
      }
      console.log(`Sent Organizer request to ${result.send.route} (${result.send.model}): ${result.reply.tags.length} tagged skill(s), ${result.reply.duplicates.length} duplicate group(s), ${result.reply.drift.length} drift group(s).`);
      for (const entry of result.reply.tags) console.log(`  ${visible(entry.key)}: ${entry.add.map(visible).join(", ")}`);
      if (result.warning) console.error(`warning: ${visible(result.warning)}`);
      const pageFlag = parsed.page > 0 ? ` --page ${parsed.page}` : "";
      console.error(`Nothing was tagged yet. Apply with: packdeck organize apply --request ${parsed.requestSha} --snapshot ${parsed.snapshot} --from-reply${pageFlag}`);
      return;
    }
    // organize apply
    const currentReq = await engine.organizerRequest(parsed.page);
    let picks: Array<{ key: string; add: string[] }>;
    if (parsed.fromReply) {
      if (currentReq.sha256 !== parsed.requestSha || currentReq.snapshot !== parsed.snapshot) {
        throw new PackdeckError("the library changed since the request was shown; run packdeck organize request again", "CONFLICT");
      }
      if (!currentReq.reply) {
        throw new PackdeckError("no checked Organizer reply is saved for this request; run packdeck organize check or send first", "NOT_FOUND");
      }
      picks = currentReq.reply.tags;
    } else {
      picks = readOrganizerPicksFile(parsed.picksFile!);
    }
    const result = await engine.organizerApply(picks, parsed.requestSha, parsed.page, parsed.snapshot);
    if (asJson) emit(result);
    else console.log(`Applied tags to ${result.applied} skill${result.applied === 1 ? "" : "s"}.`);
    return;
  }
  throw new PackdeckError(COMMANDS, "INVALID_USAGE");
}

function showMcpTranslation(preview: ReturnType<typeof previewMcpTranslation>, line: (text: string) => void): void {
  line(`MCP translation: ${preview.name}`);
  if (preview.program) {
    const { path: word, file, sha256 } = preview.program;
    line(`Installed program: ${literal(word)}${file === word ? "" : `, which is ${literal(file)}`} (SHA-256 ${sha256})`);
  }
  for (const write of preview.writes) {
    line(`${write.harness}: ${literal(write.file)}${write.createsFile ? " (new settings file)" : ""}`);
    line(`  ${literal(JSON.stringify(write.added))}`);
  }
  for (const item of preview.skipped) line(`${item.harness}: not written (${item.reason})`);
  line(`Preview SHA-256: ${preview.sha256}`);
}

// Only a person at an interactive terminal can answer the typed-name prompt; an agent driving the command through
// pipes cannot. An agent whose commands run inside a terminal can, so typed names are off unless the app allows them.
function interactive(): boolean {
  return process.stdin.isTTY === true && process.stderr.isTTY === true;
}

// Saving an agent-made build asks the person, in their own terminal, to type the draft's name after seeing what it
// holds. The yes is bound to the preview shown, so files validated meanwhile are not saved under it.
async function personConfirms(draft: BuildDraft): Promise<{ person: true; via: "typed-name"; hash: string } | { via: "typed-name" }> {
  if (!interactive()) throw new PackdeckError(`${agentMadeRefusal("typed-name")}; this shell has no terminal`, "REFUSED");
  const preview = draft.preview;
  // Without a checked preview nobody is asked: the engine refuses with "validate a reply first".
  if (!preview) return { via: "typed-name" };
  const findings = preview.checks?.findings ?? [];
  const blockers = findings.filter((finding) => finding.blocking).length;
  console.error(visible(`An agent made draft ${draft.id}: ${preview.name}, a ${draft.buildKind} for ${draft.agents.join(", ")}.`));
  console.error(visible(preview.description));
  console.error(`${blockers} blocking finding${blockers === 1 ? "" : "s"} and ${findings.length - blockers} other finding${findings.length - blockers === 1 ? "" : "s"}. Run packdeck check ${draft.id} to read them.`);
  const typed = await askLine(visible(`Type ${preview.name} to save it as a pack, or anything else to stop: `));
  if (typed.trim() !== preview.name) throw new PackdeckError("nothing saved: the name typed did not match", "REFUSED");
  return { person: true, via: "typed-name", hash: preview.hash };
}

// The number typed names the option; anything else, an empty line included, answers nothing.
async function askPermission(ask: PermissionAsk, signal: AbortSignal): Promise<string | null> {
  console.error(visible(`\nAntigravity asks for permission (${ask.kind}): ${ask.title}`));
  if (ask.detail) console.error(visible(ask.detail));
  ask.options.forEach((option, index) => console.error(visible(`  ${index + 1}. ${option.name}`)));
  const typed = await askLine(`Type 1 to ${ask.options.length}, or anything else to cancel: `, signal);
  return /^\d+$/.test(typed.trim()) ? ask.options[Number(typed.trim()) - 1]?.id ?? null : null;
}

function askLine(question: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.resolve("");
  const reader = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  return new Promise((resolve) => {
    let answered = false;
    reader.question(question, (answer) => {
      answered = true;
      reader.close();
      resolve(answer);
    });
    // Input that ends without a line, such as Ctrl+D or Ctrl+C, answers nothing.
    reader.on("SIGINT", () => reader.close());
    const abort = () => reader.close();
    signal?.addEventListener("abort", abort, { once: true });
    reader.on("close", () => {
      signal?.removeEventListener("abort", abort);
      if (!answered) resolve("");
    });
  });
}

// --json prints one JSON object per line as the sign-in moves, for the desktop app to follow.
function signInEvent(event: SignInEvent): void {
  if (asJson) {
    console.log(JSON.stringify(event));
    return;
  }
  if (event.event === "port-busy") console.error(`Port ${event.port} is in use, often by the Codex program. After signing in, paste the address the browser shows here.`);
  if (event.event === "link") console.error(`Open this link to sign in to ChatGPT:\n${event.url}${event.paste ? "\nIf the browser cannot come back to Packdeck, paste the address it shows here." : ""}`);
  if (event.event === "device-code") console.error(`Open ${event.url} and enter the code ${event.code} to sign in to Grok. The code works for ${Math.round(event.expiresIn / 60)} minutes.`);
  if (event.event === "connected") console.error(`Connected ${event.route}${event.label ? ` as ${event.label}` : ""}.`);
}

// A change set file is JSON of at most 512 KB, read whole before anything is checked.
function readChangeSetText(file: string): string {
  try {
    const size = fs.statSync(file).size;
    if (size > 512 * 1024) throw new PackdeckError("the change set file is over 512 KB", "INVALID_USAGE");
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error instanceof PackdeckError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw new PackdeckError(`cannot read the change set file (${code ?? "error"})`, code === "ENOENT" ? "NOT_FOUND" : "RUNTIME_ERROR");
  }
}

function readChangeSetFile(file: string): unknown {
  const text = readChangeSetText(file);
  try {
    return JSON.parse(text);
  } catch {
    throw new PackdeckError("the change set file is not valid JSON", "INVALID_USAGE");
  }
}

function brief(skill: { name: string; author: string; packId: string }): { name: string; author: string; packId: string } {
  return { name: skill.name, author: skill.author, packId: skill.packId };
}

function required(value: string | undefined, message: string): string {
  if (!value) throw new PackdeckError(message, "INVALID_USAGE");
  return value;
}

function printReport(report: { effects: string[]; clashes?: { name: string; profiles: string[]; kind?: ProfileMemberKind }[]; commands?: { code: number; command: string; stderr: string; stdout: string }[] }): void {
  for (const line of report.effects) console.error(line);
  for (const clash of report.clashes ?? []) {
    const label = clash.kind === "hook" || clash.kind === "agent" || clash.kind === "mcp" || clash.kind === "command" ? clash.kind : "name";
    console.error(`same ${label} ${clash.name} is in ${clash.profiles.join(" and ")}`);
  }
  for (const command of (report.commands ?? []).filter((item) => item.code !== 0)) {
    console.error(`${command.command} failed: ${command.stderr || command.stdout}`);
  }
}

function positionalArgs(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith("--")) {
      i += 1;
      continue;
    }
    out.push(argv[i]);
  }
  return out;
}

// A line counts only once its newline arrives: an answer cut off by the end of input or by the length cap is not
// one the person finished typing, so it is returned as null.
function readLine(): string | null {
  const bytes: number[] = [];
  const one = Buffer.alloc(1);
  while (bytes.length < 64) {
    let read: number;
    try {
      read = fs.readSync(0, one, 0, 1, null);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EAGAIN") continue;
      throw error;
    }
    if (read === 0) return null;
    if (one[0] === 0x0a) return Buffer.from(bytes).toString("utf8");
    bytes.push(one[0]);
  }
  return null;
}

function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

function parseUseArgs(argv: string[]): { profile?: string; dir?: string; stack: boolean; dryRun: boolean } {
  let profile: string | undefined;
  let dir: string | undefined;
  let stack = false;
  let dryRun = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg.startsWith("--dir=")) throw new PackdeckError("--dir takes its value as the next argument, after a space", "INVALID_USAGE");
    if (arg === "--dir") {
      if (dir !== undefined) throw new PackdeckError("--dir is given more than once", "INVALID_USAGE");
      const value = argv[++index];
      if (value === undefined || !value.trim() || isFlag(value)) throw new PackdeckError(`--dir needs a folder${notThis(value)}`, "INVALID_USAGE");
      dir = value;
    } else if (arg === "--stack") {
      stack = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg.startsWith("-")) {
      throw new PackdeckError(`unknown option for use: ${arg}`, "INVALID_USAGE");
    } else {
      if (profile !== undefined) throw new PackdeckError(`use takes at most one profile name (unexpected: ${arg})`, "INVALID_USAGE");
      profile = arg;
    }
  }
  if (profile !== undefined && dir !== undefined) {
    throw new PackdeckError("use cannot combine a profile name with --dir", "INVALID_USAGE");
  }
  return { ...(profile !== undefined ? { profile } : {}), ...(dir !== undefined ? { dir } : {}), stack, dryRun };
}

// A dash alone stands for standard input, and one before a number or a space opens a value.
function isFlag(word: string): boolean {
  return /^-[^\s\d]/.test(word);
}

// Whether the word after a flag that takes a value is that value. --json there always is: free text keeps it, and after
// any other flag the command refuses it. Read as the output flag, it would let the word after it become the value.
function isValueOf(name: string, next: string | undefined): next is string {
  return next !== undefined && (next === "--json" || FREE.includes(name) || !isFlag(next));
}

// Detects per-command --help / -h anywhere on a line except where it is the value of a free-text flag such as --text.
function findHelpTarget(command: string, rest: string[]): { command: string; subcommand?: string } | null {
  if (DISCOVERY_COMMANDS.includes(command) && rest.some((word) => HELP_FLAGS.includes(word))) {
    return { command };
  }
  const firstWord = rest[0];
  const hasSub = firstWord !== undefined && !isFlag(firstWord) && isKnownSubcommand(command, firstWord);
  const valued = OWN_VALUED.get(command) ?? (hasSub ? FORMS.get(`${command} ${firstWord}`) : FORMS.get(command))?.valued ?? [];
  let sawHelp = false;
  for (let index = 0; index < rest.length; index += 1) {
    const word = rest[index];
    if (HELP_FLAGS.includes(word)) {
      sawHelp = true;
      break;
    }
    const next = rest[index + 1];
    if (valued.includes(word) && isValueOf(word, next)) {
      index += 1;
    }
  }
  if (!sawHelp) return null;
  if (!isKnownCommand(command)) return null;
  if (hasSub) return { command, subcommand: firstWord };
  if (firstWord !== undefined && !isFlag(firstWord) && !FORMS.has(command) && !OWN_VALUED.has(command)) {
    const actions = [...FORMS.keys()].filter((name) => name.startsWith(`${command} `));
    if (actions.length) throw new PackdeckError(`${command} does not take ${firstWord || '""'}; use ${either(actions)}`, "INVALID_USAGE");
  }
  return { command };
}

// Takes --json out of a line wherever it stands as the output flag, and leaves it where it is another flag's value.
function splitJson(argv: string[]): { words: string[]; json: boolean } {
  const [command, action] = argv.filter((word) => word !== "--json");
  const valued = OWN_VALUED.get(command) ?? (FORMS.get(`${command} ${action}`) ?? FORMS.get(command))?.valued ?? [];
  const words: string[] = [];
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index];
    if (word === "--json") {
      json = true;
      continue;
    }
    words.push(word);
    const next = argv[index + 1];
    if (valued.includes(word) && isValueOf(word, next)) {
      words.push(next);
      index += 1;
    }
  }
  return { words, json };
}

function either(names: string[]): string {
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : names.join("");
}

function notThis(value: string | undefined): string {
  return value?.trim() ? `, not ${value}` : "";
}

// Every word is checked before the command reads any. One passed over would make it do something else than was asked:
// --agent codex for --harness codex switches an item for every agent, remove --dry-run removes, and on with two profiles
// turns on the first.
function refuseUnusedWords(command: string | undefined, words: string[]): void {
  if (command === undefined) return;
  if (isFlag(command)) throw new PackdeckError(`packdeck does not take ${command} before a command; ${COMMANDS}`, "INVALID_USAGE");
  const said = FORMS.has(`${command} ${words[0]}`) ? `${command} ${words[0]}` : command;
  const actions = [...FORMS.keys()].filter((name) => name.startsWith(`${command} `));
  const form = FORMS.get(said);
  if (!form) {
    if (actions.length && words.length) throw new PackdeckError(`${command} does not take ${words[0] || '""'}; use ${either(actions)}`, "INVALID_USAGE");
    return;
  }
  const known = form.flags.length ? `use ${either(form.flags)}` : "its only flag is --json";
  const loose: string[] = [];
  const given: string[] = [];
  let empty: string | undefined;
  const line = said === command ? words : words.slice(1);
  for (let index = 0; index < line.length; index += 1) {
    const word = line[index];
    if (!isFlag(word)) {
      loose.push(word);
      continue;
    }
    given.push(word);
    if (!form.flags.includes(word)) {
      if (said === "skill on" && word === "--anyway") continue;
      // Library MCP approvals require interactive terminal confirmation via `packdeck parts allow` (or the desktop inspector).
      if (word === "--hash" && (said === "mcp on" || said === "mcp off")) {
        throw new PackdeckError("mcp on/off does not accept --hash; approve library MCP servers interactively with `packdeck parts allow <id>` or in the desktop inspector", "INVALID_USAGE");
      }
      const attached = form.valued.find((name) => word.startsWith(`${name}=`));
      if (attached) throw new PackdeckError(`${attached} takes its value as the next argument, after a space`, "INVALID_USAGE");
      throw new PackdeckError(`${said} does not take ${word}; ${known}`, "INVALID_USAGE");
    }
    if (!form.valued.includes(word)) continue;
    const value = line[index + 1];
    if (value === undefined || (!FREE.includes(word) && (!value.trim() || isFlag(value)))) empty ??= word;
    // Any flag but --json where a value belongs is checked as a flag too, so one the command does not know is the one named.
    if (isValueOf(word, value)) index += 1;
  }
  if (given.includes("--anyway") && said === "skill on") throw new PackdeckError("--anyway goes with skill off", "INVALID_USAGE");
  if (empty) throw new PackdeckError(`${empty} needs a value`, "INVALID_USAGE");
  const acceptsVariadic = form.words.at(-1)?.endsWith("...") ?? false;
  if (loose.length > form.words.length && !acceptsVariadic) {
    const extra = loose[form.words.length] || '""';
    throw new PackdeckError(`${said} does not take ${extra}; ${form.words.length ? `it takes only ${form.words.join(" ")}` : actions.length && said === command ? `use ${either(actions)}` : known}`, "INVALID_USAGE");
  }
  const twice = form.valued.find((name) => !form.repeated.includes(name) && given.indexOf(name) !== given.lastIndexOf(name));
  if (twice) throw new PackdeckError(`${twice} is given more than once`, "INVALID_USAGE");
  refuseUnusedPair(said, given, loose, flag(line, "--kind"));
}

function refuseUnusedPair(said: string, given: string[], loose: string[], kind: string | undefined): void {
  if (given.includes("--list-harnesses")) {
    const other = [...given, ...loose].find((word) => word !== "--list-harnesses");
    if (other !== undefined) throw new PackdeckError(`launch-cmd --list-harnesses does not take ${other}; its only flag is --json`, "INVALID_USAGE");
  }
  for (const group of ONE_OF[said] ?? []) {
    const [first, second] = group.flatMap((name) => name.startsWith("--") ? given.filter((word) => word === name) : loose);
    if (second !== undefined) throw new PackdeckError(`${said} does not take ${second} with ${first}`, "INVALID_USAGE");
  }
  const alone = GOES_WITH[said]?.find(([word, other]) => given.includes(word) && !given.includes(other));
  if (alone) throw new PackdeckError(`${alone[0]} goes with ${alone[1]}`, "INVALID_USAGE");
  if (said === "read" && loose[0]?.includes(":") && given.includes("--skill")) throw new PackdeckError(`read does not take ${loose[0]} with --skill`, "INVALID_USAGE");
  if (said !== "profile add" && said !== "profile remove") return;
  if (given.includes("--member") && (kind === undefined || kind === "skill")) throw new PackdeckError("--member goes with --kind hook, agent, mcp or command; name a skill with --skill", "INVALID_USAGE");
  const named = ["--skill", "--hook", "--agent", "--mcp", "--command"].find((name) => given.includes(name));
  if (!named && kind === "skill") throw new PackdeckError("--kind skill goes with --skill", "INVALID_USAGE");
  if (named && kind !== undefined && `--${kind}` !== named) throw new PackdeckError(`${said} does not take --kind ${kind} with ${named}`, "INVALID_USAGE");
}

type ParsedTagsMutation =
  | { action: "set"; key: string; tags: string[]; clear: boolean }
  | { action: "add"; key: string; tags: string[] }
  | { action: "remove"; key: string; tags: string[] }
  | { action: "clear"; key: string }
  | { action: "batch"; keys: string[]; ops: { add?: string[]; remove?: string[]; set?: string[] } };

function requireNonBlankTags(tags: string[], label: string): string[] {
  if (tags.some((tag) => !tag.trim())) {
    throw new PackdeckError(`${label} cannot be blank`, "INVALID_USAGE");
  }
  return tags;
}

function parseTagsMutationArgs(action: string | undefined, rest: string[]): ParsedTagsMutation {
  if (action === "set") {
    const clear = rest.includes("--clear");
    const words = rest.filter((word) => word !== "--clear");
    const key = required(words[0], "tags set needs a skill or item key");
    const tags = words.slice(1);
    if (clear && tags.length > 0) throw new PackdeckError("tags set does not take tags with --clear", "INVALID_USAGE");
    if (!clear && tags.length === 0) throw new PackdeckError("tags set needs at least one tag or --clear", "INVALID_USAGE");
    if (!clear) requireNonBlankTags(tags, "tag");
    return { action: "set", key, tags, clear };
  }
  if (action === "add" || action === "remove") {
    const key = required(rest[0], `tags ${action} needs a skill or item key`);
    const tags = rest.slice(1);
    if (tags.length === 0) throw new PackdeckError(`tags ${action} needs at least one tag`, "INVALID_USAGE");
    requireNonBlankTags(tags, "tag");
    return { action, key, tags };
  }
  if (action === "clear") {
    const key = required(rest[0], "tags clear needs a skill or item key");
    return { action: "clear", key };
  }
  if (action === "batch") {
    const keys = flags(rest, "--key");
    const add = flags(rest, "--add");
    const remove = flags(rest, "--remove");
    const set = flags(rest, "--set");
    if (keys.length === 0) throw new PackdeckError("tags batch needs at least one --key", "INVALID_USAGE");
    if (add.length === 0 && remove.length === 0 && set.length === 0) {
      throw new PackdeckError("tags batch needs --add, --remove, or --set", "INVALID_USAGE");
    }
    if (add.length) requireNonBlankTags(add, "--add");
    if (remove.length) requireNonBlankTags(remove, "--remove");
    if (set.length) requireNonBlankTags(set, "--set");
    return {
      action: "batch",
      keys,
      ops: set.length > 0 ? { set } : { ...(add.length ? { add } : {}), ...(remove.length ? { remove } : {}) },
    };
  }
  throw new PackdeckError(`tags does not take ${action || '""'}; use tags list, tags set, tags add, tags remove, tags clear or tags batch`, "INVALID_USAGE");
}

function parsePageOption(raw: string | undefined): number {
  if (raw === undefined) return 0;
  const page = Number(raw);
  if (!/^(?:0|[1-9]\d*)$/.test(raw) || !Number.isSafeInteger(page)) {
    throw new PackdeckError(`--page needs a non-negative whole number${notThis(raw)}`, "INVALID_USAGE");
  }
  return page;
}

function requireSha256(value: string | undefined, flagName: string): string {
  if (!value || !SHA256_RE.test(value)) {
    throw new PackdeckError(`${flagName} needs a 64-character SHA-256${notThis(value)}`, "INVALID_USAGE");
  }
  return value;
}

type ParsedOrganizeArgs =
  | { action: "audit"; page: number }
  | { action: "request"; page: number }
  | { action: "check"; page: number; requestSha: string; snapshot: string; replyFile: string }
  | { action: "send"; page: number; agent: string; requestSha: string; snapshot: string; model?: string }
  | { action: "apply"; page: number; requestSha: string; snapshot: string; picksFile?: string; fromReply: boolean };

function parseOrganizeArgs(rest: string[]): ParsedOrganizeArgs {
  const first = rest[0];
  if (first === undefined || first === "audit" || first.startsWith("--")) {
    const line = first === "audit" ? rest.slice(1) : rest;
    return { action: "audit", page: parsePageOption(flag(line, "--page")) };
  }
  if (first === "request") {
    return { action: "request", page: parsePageOption(flag(rest.slice(1), "--page")) };
  }
  if (first === "check") {
    const line = rest.slice(1);
    return {
      action: "check",
      page: parsePageOption(flag(line, "--page")),
      requestSha: requireSha256(flag(line, "--request"), "--request"),
      snapshot: requireSha256(flag(line, "--snapshot"), "--snapshot"),
      replyFile: required(flag(line, "--reply"), "organize check needs --reply <json-file>"),
    };
  }
  if (first === "send") {
    const line = rest.slice(1);
    const agent = required(flag(line, "--agent"), "organize send needs --agent codex, grok or claude");
    if (agent === "antigravity") {
      throw new PackdeckError("Organizer does not send to Antigravity; use codex, grok, or claude", "REFUSED");
    }
    const model = flag(line, "--model");
    return {
      action: "send",
      page: parsePageOption(flag(line, "--page")),
      agent,
      requestSha: requireSha256(flag(line, "--request"), "--request"),
      snapshot: requireSha256(flag(line, "--snapshot"), "--snapshot"),
      ...(model !== undefined ? { model } : {}),
    };
  }
  if (first === "apply") {
    const line = rest.slice(1);
    const picksFile = flag(line, "--picks");
    const fromReply = line.includes("--from-reply");
    if (!picksFile && !fromReply) {
      throw new PackdeckError("organize apply needs --picks <json-file> or --from-reply", "INVALID_USAGE");
    }
    return {
      action: "apply",
      page: parsePageOption(flag(line, "--page")),
      requestSha: requireSha256(flag(line, "--request"), "--request"),
      snapshot: requireSha256(flag(line, "--snapshot"), "--snapshot"),
      ...(picksFile !== undefined ? { picksFile } : {}),
      fromReply,
    };
  }
  throw new PackdeckError(`organize does not take ${first}; use organize audit, organize request, organize check, organize send or organize apply`, "INVALID_USAGE");
}

function readOrganizerPicksFile(file: string): Array<{ key: string; add: string[] }> {
  const bytes = readReplyFile(file, REVIEW_REPLY_LIMITS.replyBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw new PackdeckError("invalid picks file: not valid JSON", "INVALID_USAGE");
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { picks?: unknown }).picks)
      ? (parsed as { picks: unknown[] }).picks
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { tags?: unknown }).tags)
        ? (parsed as { tags: unknown[] }).tags
        : null;
  if (!list) {
    throw new PackdeckError("invalid picks file: expected a JSON array of { key, add } objects", "INVALID_USAGE");
  }
  return list as Array<{ key: string; add: string[] }>;
}

function printOrganizerAudit(req: {
  total: number;
  skills: number;
  omitted: number;
  unaudited: number;
  page: number;
  pages: number;
  sha256: string;
  snapshot: string;
  incompleteRoots: string[];
  audit: { duplicates: Array<{ keys: string[]; why: string }>; drift: Array<{ keys: string[]; why: string }> };
}): void {
  console.log(`Library Organizer offline audit (${req.total} skill${req.total === 1 ? "" : "s"}, batch ${req.page + 1} of ${req.pages}${req.unaudited ? `, ${req.unaudited} not audited` : ""})`);
  console.log(`Duplicates: ${req.audit.duplicates.length}`);
  for (const group of req.audit.duplicates) {
    console.log(`  - ${visible(group.why)}: ${group.keys.map(visible).join(", ")}`);
  }
  console.log(`Drift: ${req.audit.drift.length}`);
  for (const group of req.audit.drift) {
    console.log(`  - ${visible(group.why)}: ${group.keys.map(visible).join(", ")}`);
  }
  for (const root of req.incompleteRoots) {
    console.error(`warning: incomplete audit for ${visible(root)}`);
  }
}

function parseSkillArgs(argv: string[]): { enabled: boolean; names: string[]; pack?: string; harness?: HarnessId | "all"; relPath?: string; anyway: boolean } {
  const [which, ...words] = argv;
  if (which !== "on" && which !== "off") throw new PackdeckError("skill needs on or off", "INVALID_USAGE");
  return { enabled: which === "on", names: positionalArgs(words.filter((word) => word !== "--anyway")), pack: flag(words, "--pack"), harness: flag(words, "--harness") as HarnessId | "all" | undefined, relPath: flag(words, "--path"), anyway: words.includes("--anyway") };
}

function parseTriggerArgs(argv: string[]): { request: string; agent?: string; expect?: string } {
  const usage = 'usage: packdeck trigger test "<request>" [--expect <skill>] [--agent <agent>] [--json]';
  if (argv[0] !== "test") throw new PackdeckError(argv[0] === undefined ? usage : `trigger does not take ${argv[0]}; ${usage}`, "INVALID_USAGE");
  let request: string | undefined;
  const given: { agent?: string; expect?: string } = {};
  for (let index = 1; index < argv.length; index += 1) {
    const word = argv[index];
    if (word === "--expect" || word === "--agent") {
      const key = word === "--expect" ? "expect" : "agent";
      const value = argv[++index];
      if (given[key] !== undefined) throw new PackdeckError(`${word} is given more than once`, "INVALID_USAGE");
      if (!value?.trim() || isFlag(value)) throw new PackdeckError(`${word} needs ${key === "expect" ? "a skill name" : "an agent, such as claude"}${notThis(value)}`, "INVALID_USAGE");
      given[key] = value.trim();
    // A quoted request may open with a dash, as in "-v prints nothing"; one word that does is a flag.
    } else if (word.startsWith("--") || (isFlag(word) && !/\s/.test(word))) throw new PackdeckError(`trigger test does not take ${word}; ${usage}`, "INVALID_USAGE");
    else if (request !== undefined) throw new PackdeckError(`trigger test does not take ${word || '""'}; put the whole request in quotes; ${usage}`, "INVALID_USAGE");
    else request = word.trim();
  }
  if (!request) throw new PackdeckError(usage, "INVALID_USAGE");
  return { request, ...given };
}

// A mistyped option must stop the audit rather than quietly report on other settings.
function parseBlindSpotsArgs(argv: string[]): { workspaceDir?: string; contextWindowTokens?: number } {
  let workspaceDir: string | undefined;
  let contextWindowTokens: number | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const attached = /^(--workspace|--context-window)=/.exec(arg)?.[1];
    if (attached) throw new PackdeckError(`${attached} takes its value as the next argument, after a space`, "INVALID_USAGE");
    if (arg === "--workspace" || arg === "--context-window") {
      if ((arg === "--workspace" ? workspaceDir : contextWindowTokens) !== undefined) throw new PackdeckError(`${arg} is given more than once`, "INVALID_USAGE");
      const value = argv[++index];
      if (arg === "--workspace") {
        if (value === undefined || !value.trim() || isFlag(value)) throw new PackdeckError(`--workspace needs a folder${notThis(value)}`, "INVALID_USAGE");
        workspaceDir = value;
      } else {
        const tokens = Number(value);
        if (value === undefined || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(tokens)) throw new PackdeckError(`--context-window needs a positive whole number of tokens${notThis(value)}`, "INVALID_USAGE");
        contextWindowTokens = tokens;
      }
    } else if (arg.startsWith("-")) {
      throw new PackdeckError(`unknown option for blind-spots: ${arg}`, "INVALID_USAGE");
    } else {
      throw new PackdeckError(`blind-spots takes no ${JSON.stringify(arg)}; pass a folder with --workspace`, "INVALID_USAGE");
    }
  }
  return { ...(workspaceDir !== undefined ? { workspaceDir } : {}), ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}) };
}

function requestOptions(given: Map<string, string | undefined>): { text?: string; fix: boolean; review?: "security" | "compatibility" } {
  const review = given.get("--review");
  if (given.has("--review") && review !== "security" && review !== "compatibility") throw new PackdeckError("--review needs security or compatibility", "INVALID_USAGE");
  return { text: given.get("--text"), fix: given.has("--fix"), review: review as "security" | "compatibility" | undefined };
}

// Each option with its value. --text is free words, so what follows it stays text even when it is the name of another
// option.
function options(argv: string[], command: "stage import" | "stage build" | "request" | "send"): Map<string, string | undefined> {
  const { valued } = FORMS.get(command)!;
  const given = new Map<string, string | undefined>();
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    given.set(name, valued.includes(name) ? argv[++index] : undefined);
  }
  return given;
}

function flags(argv: string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === name && argv[index + 1]) values.push(argv[index + 1]);
  }
  return values;
}

function parseHookTestArgs(argv: string[]): {
  id: string; run: boolean; verify: boolean; listCases: boolean; saveCase?: HookGuardrailInput;
  removeCase?: string; previewHash?: string; options: HookTestOptions;
} {
  const positionals: string[] = [];
  let run = false;
  let previewOnly = false;
  let verify = false;
  let listCases = false;
  let caseName: string | undefined;
  let removeCase: string | undefined;
  let expect: HookExpectation | undefined;
  let allowHttp = false;
  let dialect: HookDialect | undefined;
  let event: string | undefined;
  let preset: string | undefined;
  let stdinJson: string | undefined;
  let stdinFile: string | undefined;
  let cwd: string | undefined;
  let timeoutSec: number | undefined;
  let previewHash: string | undefined;
  const envOptIn: string[] = [];
  const extraEnv: Record<string, string> = {};

  const needVal = (i: number, name: string): string => {
    const next = argv[i + 1];
    if (next === undefined) throw new PackdeckError(`${name} needs a value`, "INVALID_USAGE");
    return next;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--run") {
      run = true;
    } else if (arg === "--preview" || arg === "--dry-run") {
      previewOnly = true;
    } else if (arg === "--verify") {
      verify = true;
    } else if (arg === "--list-cases") {
      listCases = true;
    } else if (arg === "--save-case") {
      caseName = needVal(i++, arg);
    } else if (arg === "--remove-case") {
      removeCase = needVal(i++, arg);
    } else if (arg === "--expect") {
      const value = needVal(i++, arg);
      if (value !== "allow" && value !== "deny") throw new PackdeckError("--expect needs allow or deny", "INVALID_USAGE");
      expect = value;
    } else if (arg === "--allow-http") {
      allowHttp = true;
    } else if (arg === "--dialect") {
      dialect = needVal(i, arg) as HookDialect;
      i += 1;
    } else if (arg === "--event") {
      event = needVal(i, arg);
      i += 1;
    } else if (arg === "--preset") {
      preset = needVal(i, arg);
      i += 1;
    } else if (arg === "--stdin") {
      stdinJson = needVal(i, arg);
      i += 1;
    } else if (arg === "--stdin-file") {
      stdinFile = needVal(i, arg);
      i += 1;
    } else if (arg === "--cwd") {
      cwd = needVal(i, arg);
      i += 1;
    } else if (arg === "--timeout") {
      const raw = needVal(i, arg);
      const parsed = Number(raw);
      if (!Number.isFinite(parsed) || parsed <= 0) throw new PackdeckError("--timeout needs a positive number of seconds", "INVALID_USAGE");
      timeoutSec = parsed;
      i += 1;
    } else if (arg === "--preview-hash") {
      previewHash = needVal(i, arg);
      i += 1;
    } else if (arg === "--env-opt-in") {
      const raw = needVal(i, arg);
      for (const item of raw.split(",").map((s) => s.trim()).filter(Boolean)) envOptIn.push(item);
      i += 1;
    } else if (arg === "--env") {
      const raw = needVal(i, arg);
      const eq = raw.indexOf("=");
      if (eq <= 0) throw new PackdeckError("--env needs NAME=VALUE", "INVALID_USAGE");
      extraEnv[raw.slice(0, eq)] = raw.slice(eq + 1);
      i += 1;
    } else {
      positionals.push(arg);
    }
  }

  if (run && previewOnly) {
    throw new PackdeckError("hooks test cannot combine --run with --preview or --dry-run", "INVALID_USAGE");
  }
  const saving = caseName !== undefined;
  const removing = removeCase !== undefined;
  const listing = listCases || removing;
  if (Number(verify) + Number(listCases) + Number(saving) + Number(removing) > 1) {
    throw new PackdeckError("Choose only one of --verify, --list-cases, --save-case and --remove-case", "INVALID_USAGE");
  }
  if (saving !== (expect !== undefined)) throw new PackdeckError("--save-case and --expect allow|deny go together", "INVALID_USAGE");
  if ((listing || saving) && (run || previewOnly)) throw new PackdeckError("Listing, saving and removing guardrails cannot run or preview a hook", "INVALID_USAGE");
  if ((listing || saving || verify) && (cwd !== undefined || timeoutSec !== undefined || allowHttp || envOptIn.length || Object.keys(extraEnv).length)) {
    throw new PackdeckError("Saved guardrails use a scratch folder, the hook's timeout, and no environment overrides or HTTP opt-in", "INVALID_USAGE");
  }
  if ((listing || verify) && [dialect, event, preset, stdinJson, stdinFile].some((value) => value !== undefined)) {
    throw new PackdeckError("Listing, removing and verifying guardrails do not take test input options", "INVALID_USAGE");
  }
  if (stdinJson !== undefined && stdinFile !== undefined) {
    throw new PackdeckError("hooks test cannot combine --stdin with --stdin-file", "INVALID_USAGE");
  }
  if (stdinFile !== undefined) {
    let size: number;
    try {
      size = fs.statSync(stdinFile).size;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new PackdeckError(`cannot read --stdin-file (${code ?? "error"})`, code === "ENOENT" ? "NOT_FOUND" : "RUNTIME_ERROR");
    }
    if (size > 512 * 1024) throw new PackdeckError("--stdin-file exceeds the 512 KiB limit", "INVALID_USAGE");
    stdinJson = fs.readFileSync(stdinFile, "utf8");
  }

  const id = required(positionals[0], "hooks test needs a hook id");
  const options: HookTestOptions = {
    ...(dialect !== undefined ? { dialect } : {}),
    ...(event !== undefined ? { event } : {}),
    ...(preset !== undefined ? { preset } : {}),
    ...(stdinJson !== undefined ? { stdinJson } : {}),
    ...(envOptIn.length > 0 ? { envOptIn } : {}),
    ...(Object.keys(extraEnv).length > 0 ? { extraEnv } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(timeoutSec !== undefined ? { timeoutSec } : {}),
    ...(allowHttp ? { allowHttp: true } : {}),
  };
  const saveCase = caseName !== undefined && expect !== undefined ? { name: caseName, expect, dialect, event: event ?? preset, stdinJson } : undefined;
  return { id, run, verify, listCases, saveCase, removeCase, previewHash, options };
}

// A guardrail preview passes runHint false: its cases run together under the guardrail hash, never one case's own.
function printHookPreview(preview: HookTestPreview, runHint = true): void {
  console.log(`Hook test preview (nothing was run)`);
  console.log(`  id:       ${visible(preview.hook.id)}`);
  console.log(`  name:     ${visible(preview.hook.name)}`);
  console.log(`  kind:     ${preview.kind}  dialect: ${preview.dialect}  event: ${visible(preview.event)}`);
  if (preview.resolvedCommand) {
    console.log(`  command:  ${visible(preview.resolvedCommand)}${preview.useShell ? "  (via shell)" : ""}`);
  }
  if (preview.argv.length > 0) {
    console.log(`  argv:     ${visible(JSON.stringify(preview.argv))}`);
  }
  for (const exp of preview.expansions) {
    console.log(`  expand:   ${visible(exp.variable)} -> ${visible(exp.value)}`);
  }
  if (preview.httpRequest) {
    console.log(`  http:     ${preview.httpRequest.method} ${visible(preview.httpRequest.url)} (${preview.httpRequest.dryRun ? "dry-run" : "LIVE opt-in"})`);
  }
  console.log(`  cwd:      ${visible(preview.cwd)} (${preview.cwdMode})`);
  const maxLabel = preview.timeoutMaxFromAgent
    ? `${agentName(preview.dialect)} max ${formatHookTimeout(preview.timeoutMaxMs)}`
    : `max ${formatHookTimeout(preview.timeoutMaxMs)}`;
  console.log(`  timeout:  ${formatHookTimeout(preview.timeoutMs)} (${maxLabel})  output cap: ${preview.maxOutputBytes / 1024} KiB/stream`);
  console.log(`  env:      ${preview.env.kept.length} kept, ${preview.env.stripped.length} stripped${preview.env.optedIn.length > 0 ? `, opted-in: ${preview.env.optedIn.join(", ")}` : ""}`);
  if (preview.env.stripped.length > 0) {
    console.log(`  stripped: ${visible(preview.env.stripped.join(", "))}`);
  }
  console.log(`  hash:     ${preview.previewHash}`);
  console.log(`  stdin:\n${visible(preview.stdinJson.trimEnd())}`);
  for (const warn of preview.warnings) {
    console.error(`warning: ${visible(warn)}`);
  }
  if (!preview.runnable) {
    console.error(`refused: ${visible(preview.refusedReason ?? "hook cannot be executed")}`);
  } else if (runHint) {
    console.error(`Nothing was run. Pass --run --preview-hash ${preview.previewHash} to execute this hook test.`);
  }
}

function printHookTestResult(result: HookTestResult): void {
  const statusPart = result.httpDryRun
    ? "http dry-run"
    : result.httpStatus !== null
      ? `HTTP ${result.httpStatus}`
      : `exit ${result.exitCode ?? "null"}${result.signal ? ` (${result.signal})` : ""}`;
  const { kind, blocksAction, blockNote } = result.verdict;
  console.log(`Verdict:  ${kind}${blocksAction ? " (blocks action)" : kind === "deny" || kind === "fail-closed" || kind === "invalid-json" ? " (does not block)" : ""}`);
  if (blockNote) console.log(`Blocking: ${visible(blockNote)}`);
  console.log(`Status:   ${statusPart}  duration: ${result.durationMs}ms  dialect: ${result.dialect}  event: ${visible(result.event)}`);
  if (result.verdict.reason && result.verdict.reason !== blockNote) console.log(`Reason:   ${visible(result.verdict.reason)}`);
  if (result.verdict.updatedInput !== undefined) {
    console.log(`Rewrite:  ${visible(JSON.stringify(result.verdict.updatedInput))}`);
  }
  if (result.verdict.overwriteResult !== undefined) {
    console.log(`Result:   ${visible(result.verdict.overwriteResult)}`);
  }
  if (result.verdict.injectedContext !== undefined) {
    const text = typeof result.verdict.injectedContext === "string"
      ? result.verdict.injectedContext
      : JSON.stringify(result.verdict.injectedContext);
    console.log(`Injected: ${visible(text)}`);
  }
  if (result.stdout) {
    console.log(`--- stdout (${result.stdoutTotalBytes} bytes${result.stdoutTruncated ? ", truncated at 256 KiB" : ""}) ---`);
    process.stdout.write(visible(result.stdout.endsWith("\n") ? result.stdout : `${result.stdout}\n`));
  }
  if (result.stderr) {
    console.error(`--- stderr (${result.stderrTotalBytes} bytes${result.stderrTruncated ? ", truncated at 256 KiB" : ""}) ---`);
    process.stderr.write(visible(result.stderr.endsWith("\n") ? result.stderr : `${result.stderr}\n`));
  }
  console.log(`Scratch:  ${visible(result.scratchDiff.summary)}${result.cwdMode === "scratch" ? (result.scratchCleanedUp ? " (cleaned up)" : " (cleanup failed)") : ""}`);
  for (const change of result.scratchDiff.changes) {
    console.log(`  [${change.status}] ${visible(change.path)} (${change.kind})`);
  }
  for (const warn of result.warnings) {
    console.error(`warning: ${visible(warn)}`);
  }
}

interface ParsedLaunchCmdArgs {
  listHarnesses: boolean;
  skill?: string;
  agent?: string;
  profile?: string;
  positional?: string;
  pack?: string;
  relativePath?: string;
  harness?: string;
  cwd?: string;
  prompt?: string;
  command?: string;
  terminalId?: string;
  launch: boolean;
  previewHash?: string;
}

function parseLaunchCmdArgs(argv: string[]): ParsedLaunchCmdArgs {
  const positionals: string[] = [];
  let listHarnesses = false;
  let skill: string | undefined;
  let agent: string | undefined;
  let profile: string | undefined;
  let pack: string | undefined;
  let relativePath: string | undefined;
  let harness: string | undefined;
  let cwd: string | undefined;
  let prompt: string | undefined;
  let command: string | undefined;
  let terminalId: string | undefined;
  let launch = false;
  let previewHash: string | undefined;

  const needVal = (i: number, name: string): string => {
    const next = argv[i + 1];
    if (next === undefined) throw new PackdeckError(`${name} needs a value`, "INVALID_USAGE");
    return next;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--list-harnesses") {
      listHarnesses = true;
    } else if (arg === "--launch") {
      launch = true;
    } else if (arg === "--skill") {
      skill = needVal(i, arg);
      i += 1;
    } else if (arg === "--agent") {
      agent = needVal(i, arg);
      i += 1;
    } else if (arg === "--profile") {
      profile = needVal(i, arg);
      i += 1;
    } else if (arg === "--pack") {
      pack = needVal(i, arg);
      i += 1;
    } else if (arg === "--path") {
      relativePath = needVal(i, arg);
      i += 1;
    } else if (arg === "--harness") {
      harness = needVal(i, arg);
      i += 1;
    } else if (arg === "--cwd") {
      cwd = needVal(i, arg);
      i += 1;
    } else if (arg === "--prompt") {
      prompt = needVal(i, arg);
      i += 1;
    } else if (arg === "--command") {
      command = needVal(i, arg);
      i += 1;
    } else if (arg === "--terminal") {
      terminalId = needVal(i, arg);
      i += 1;
    } else if (arg === "--preview-hash") {
      previewHash = needVal(i, arg);
      i += 1;
    } else {
      positionals.push(arg);
    }
  }

  return {
    listHarnesses,
    ...(skill !== undefined ? { skill } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(profile !== undefined ? { profile } : {}),
    ...(positionals[0] !== undefined ? { positional: positionals[0] } : {}),
    ...(pack !== undefined ? { pack } : {}),
    ...(relativePath !== undefined ? { relativePath } : {}),
    ...(harness !== undefined ? { harness } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(terminalId !== undefined ? { terminalId } : {}),
    launch,
    ...(previewHash !== undefined ? { previewHash } : {}),
  };
}

function findSkillTargets(
  engine: ReturnType<typeof engineFromEnv>,
  query: string,
  pack?: string,
  relativePath?: string,
): { matches: Array<Extract<TerminalTestTarget, { kind: "skill" }>>; leftOut: ClosedFolder[] } {
  const seen = new Set<string>();
  const matches: Array<Extract<TerminalTestTarget, { kind: "skill" }>> = [];
  const add = (target: Extract<TerminalTestTarget, { kind: "skill" }>) => {
    const id = `${target.packId}\0${target.name}\0${target.relativePath ?? ""}`;
    if (seen.has(id)) return;
    seen.add(id);
    matches.push(target);
  };

  const { result: installed, leftOut } = showingClosed(engine, (unopened) => engine.installed(undefined, unopened));
  for (const item of installed) {
    if (pack && item.packId !== pack) continue;
    if (relativePath && item.relativePath !== relativePath) continue;
    if (item.key === query || item.name === query || item.name.toLowerCase() === query.toLowerCase()) {
      add({ kind: "skill", packId: item.packId, name: item.name, relativePath: item.relativePath });
    }
  }
  for (const p of engine.list().packs) {
    if (p.id.startsWith("installed:")) continue;
    if (pack && p.id !== pack) continue;
    for (const s of p.skills) {
      if (relativePath && s.relativePath !== relativePath) continue;
      const skillKey = `${p.id}:${s.relativePath ?? s.name}`;
      if (skillKey === query || s.name === query || s.name.toLowerCase() === query.toLowerCase()) {
        add({
          kind: "skill",
          packId: p.id,
          name: s.name,
          ...(s.relativePath ? { relativePath: s.relativePath } : {}),
          ...(s.studioKey ? { studioKey: s.studioKey } : {}),
        });
      }
    }
  }
  return { matches, leftOut };
}

function findAgentTargets(
  engine: ReturnType<typeof engineFromEnv>,
  query: string,
  pack?: string,
): { matches: Array<Extract<TerminalTestTarget, { kind: "agent" }>>; leftOut: ClosedFolder[] } {
  const { result: scanned, leftOut } = showingClosed(engine, (unopened) => engine.agents(undefined, unopened));
  const all = scanned.filter((a) => !pack || a.packId === pack);
  const exact = all.filter((a) => a.id === query);
  if (exact.length > 0) return { matches: exact.map((a) => ({ kind: "agent", id: a.id })), leftOut };
  return {
    matches: all
      .filter((a) => a.name === query || a.name.toLowerCase() === query.toLowerCase())
      .map((a) => ({ kind: "agent", id: a.id })),
    leftOut,
  };
}

function resolveCliLaunchTarget(
  engine: ReturnType<typeof engineFromEnv>,
  parsed: ParsedLaunchCmdArgs,
): TerminalTestTarget {
  const unseenSuffix = (leftOut: readonly ClosedFolder[]) => leftOut.map((folder) => `; ${couldNotOpen(folder)}`).join("");
  if (parsed.profile !== undefined) return { kind: "profile", name: parsed.profile };
  if (parsed.skill) {
    const { matches, leftOut } = findSkillTargets(engine, parsed.skill, parsed.pack, parsed.relativePath);
    if (matches.length === 0) throw new PackdeckError(`no skill found: ${parsed.skill}${unseenSuffix(leftOut)}`, "NOT_FOUND");
    if (matches.length > 1) {
      const list = matches.map((m) => `${m.packId}${m.relativePath ? ` (${m.relativePath})` : ""}`).join(", ");
      throw new PackdeckError(`multiple skills match "${parsed.skill}": ${list}; pass --pack <id> (and --path <relpath> if needed)`, "INVALID_USAGE");
    }
    return matches[0];
  }
  if (parsed.agent) {
    const { matches, leftOut } = findAgentTargets(engine, parsed.agent, parsed.pack);
    if (matches.length === 0) throw new PackdeckError(`no agent found: ${parsed.agent}${unseenSuffix(leftOut)}`, "NOT_FOUND");
    if (matches.length > 1) {
      throw new PackdeckError(`multiple agents match "${parsed.agent}": ${matches.map((m) => m.id).join(", ")}; pass an exact agent id`, "INVALID_USAGE");
    }
    return matches[0];
  }
  const query = required(parsed.positional, "launch-cmd needs --skill <name>, --agent <id-or-name>, --profile <name>, a target name, or --list-harnesses");
  const skillSearch = findSkillTargets(engine, query, parsed.pack, parsed.relativePath);
  const agentSearch = parsed.relativePath ? { matches: [], leftOut: [] } : findAgentTargets(engine, query, parsed.pack);
  const skills = skillSearch.matches;
  const agents = agentSearch.matches;
  if (skills.length === 1 && agents.length === 0) return skills[0];
  if (agents.length === 1 && skills.length === 0) return agents[0];
  if (skills.length === 0 && agents.length === 0) {
    const unseen = mergeClosedFolders(engine, [...skillSearch.leftOut, ...agentSearch.leftOut]);
    throw new PackdeckError(`no skill or agent found: ${query}${unseenSuffix(unseen)}`, "NOT_FOUND");
  }
  throw new PackdeckError(`"${query}" matched multiple items (${skills.length} skill(s), ${agents.length} agent(s)); pass --skill or --agent (and --pack if needed)`, "INVALID_USAGE");
}

function printTerminalEnvironment(envInfo: TerminalEnvironment): void {
  console.log(`Platform:   ${envInfo.platform}`);
  console.log(`Workspace:  ${visible(envInfo.defaultCwd)}`);
  console.log("Harness CLIs:");
  for (const h of envInfo.harnesses) {
    console.log(`  ${h.id.padEnd(12)} ${h.binary.padEnd(10)} ${h.detected ? `detected (${visible(h.binaryPath ?? "")})` : "not found"}`);
  }
  console.log("Native terminals:");
  if (envInfo.terminals.length === 0) {
    console.log("  (none detected)");
  } else {
    for (const t of envInfo.terminals) {
      const tag = t.id === envInfo.defaultTerminalId ? " [default]" : "";
      console.log(`  ${t.id.padEnd(20)} ${visible(t.label)}${tag}`);
    }
  }
}

function printTerminalLaunchPreview(preview: TerminalLaunchPreview): void {
  console.log(`Target:     ${preview.target.kind} ${visible(preview.target.name)} (${visible(preview.target.id)})`);
  console.log(`Harness:    ${visible(preview.harness.label)} (${preview.harness.binary}) — ${preview.harness.detected ? `detected at ${visible(preview.harness.binaryPath ?? "")}` : "NOT FOUND"}`);
  console.log(`Workspace:  ${visible(preview.cwd)}${preview.cwdValid ? "" : ` (invalid: ${visible(preview.cwdError ?? "unavailable")})`}`);
  console.log(`Terminal:   ${preview.terminal ? `${visible(preview.terminal.label)} (${preview.terminal.id})` : "none detected"}`);
  console.log(`Prompt:     ${visible(preview.prompt)}`);
  console.log(`Command:    ${visible(preview.command)}`);
  console.log(`Hash:       ${preview.previewHash}`);
  if (preview.profile) {
    console.log("Also loaded, from outside the profile:");
    for (const { label, names } of preview.profile.outside) console.log(`  ${label}: ${visible(names.join(", "))}`);
  }
  for (const warn of preview.warnings) {
    console.error(`warning: ${visible(warn)}`);
  }
  if (preview.canLaunch) {
    console.error(`Nothing was launched. Pass --launch --preview-hash ${preview.previewHash} to open ${preview.terminal?.label}, or copy the command above.`);
  } else {
    console.error(`Launch unavailable: ${visible(preview.launchUnavailableReason ?? "unavailable")}. Copy the command above to run it manually.`);
  }
}

function printTerminalLaunchResult(result: TerminalLaunchResult): void {
  console.log(`Launched ${result.binary} in ${visible(result.terminal.label)}`);
  console.log(`Workspace:  ${visible(result.cwd)}`);
  console.log(`Command:    ${visible(result.command)}`);
}

const MAX_PROFILE_IMPORT_BYTES = 16 * 1024 * 1024;

function parseProfileImportArgs(argv: string[]): {
  file: string;
  apply: boolean;
  mode: "merge" | "replace";
  digest?: string;
  picks: Record<string, string>;
} {
  let file: string | undefined;
  let previewFlag = false;
  let applyFlag = false;
  let mode: "merge" | "replace" = "merge";
  let digest: string | undefined;
  const picks: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--preview") {
      previewFlag = true;
    } else if (arg === "--apply") {
      applyFlag = true;
    } else if (arg === "--file") {
      file = required(argv[++i], "--file needs a path or -");
    } else if (arg === "--mode") {
      const val = required(argv[++i], "--mode needs merge or replace");
      if (val !== "merge" && val !== "replace") throw new PackdeckError("--mode must be merge or replace", "INVALID_USAGE");
      mode = val;
    } else if (arg === "--digest") {
      digest = required(argv[++i], "--digest needs a 64-character SHA-256");
    } else if (arg === "--use") {
      const pick = required(argv[++i], "--use needs <choice>=<pack>");
      const split = pick.indexOf("=");
      if (split <= 0 || split === pick.length - 1) throw new PackdeckError("--use needs <choice>=<pack>, with a choice the preview lists", "INVALID_USAGE");
      const id = pick.slice(0, split);
      if (picks[id] !== undefined) throw new PackdeckError(`--use names pack choice ${id} twice`, "INVALID_USAGE");
      picks[id] = pick.slice(split + 1);
    } else {
      file = arg;
    }
  }
  if (previewFlag && applyFlag) throw new PackdeckError("profile import takes either --preview or --apply, not both", "INVALID_USAGE");
  return {
    file: required(file, "profile import needs a JSON file path (or - for stdin)"),
    apply: applyFlag,
    mode,
    ...(digest !== undefined ? { digest } : {}),
    picks,
  };
}

function readProfileImportText(file: string): string {
  if (file === "-") {
    const data = fs.readFileSync(0);
    if (data.byteLength > MAX_PROFILE_IMPORT_BYTES) throw new PackdeckError("profile import file is over 16 MB", "INVALID_USAGE");
    return data.toString("utf8");
  }
  try {
    const size = fs.statSync(file).size;
    if (size > MAX_PROFILE_IMPORT_BYTES) throw new PackdeckError("profile import file is over 16 MB", "INVALID_USAGE");
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error instanceof PackdeckError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw new PackdeckError(`cannot read profile import file (${code ?? "error"})`, code === "ENOENT" ? "NOT_FOUND" : "RUNTIME_ERROR");
  }
}

function printProfileImportPreview(preview: ProfileImportPreview): void {
  const partName = previewPartNames(preview.executablePartsNeedingApproval);
  console.log(`Profile import (${preview.mode}) · digest ${preview.digest}`);
  console.log(`Profiles: ${preview.profiles.length} · Tags: ${preview.tags.keysToAdd} new key(s), ${preview.tags.keysToUpdate} updated key(s)`);
  for (const profile of preview.profiles) {
    const status = profile.blockReason ? "BLOCKED" : profile.action;
    console.log(`  [${status}] ${literal(profile.name)} (+${profile.membersAdded}${profile.membersRemoved ? ` / -${profile.membersRemoved}` : ""})${profile.existingOn ? " (currently on)" : ""}`);
    if (unchangedButPicked(preview, profile)) console.log("      members unchanged; the pack you pick can change which part loads");
    if (profile.missingPartRefs.length > 0) console.log(`      missing parts: ${profile.missingPartRefs.map(literal).join(", ")}`);
    if (profile.uncheckedPartRefs.length > 0) console.log(`      not looked for, a folder could not be listed: ${profile.uncheckedPartRefs.map(literal).join(", ")}`);
    if (profile.unreadPartRefs.length > 0) console.log(`      not checked, a file or folder could not be read: ${profile.unreadPartRefs.map(literal).join(", ")}`);
  }
  if (preview.packChoices.length > 0) {
    console.log(`Pack choices (${preview.packChoices.length}, pick each with --use <choice>=<pack> when you --apply):`);
    for (const choice of preview.packChoices) {
      console.log(`  - ${choice.id} ${literal(choice.profile)}: ${choice.packs.map((packId) => literal(packChoiceOption(choice, packId))).join(" or ")}, for ${choice.names.map(literal).join(", ")}`);
    }
  }
  if (preview.missingPacks.length > 0) {
    console.log(`Missing packs (${preview.missingPacks.length}, never auto-fetched):`);
    for (const pack of preview.missingPacks) {
      const src = pack.source ? literal(pack.source) : pack.reason === "local-source-omitted" ? "local source omitted" : "source unavailable";
      const pin = pack.commit ? ` @${pack.commit.slice(0, 7)}` : "";
      console.log(`  - ${literal(pack.id)} (${src}${pin}) for ${pack.referencedByProfiles.map(literal).join(", ") || "no profile"}`);
    }
  }
  if (preview.commitDifferences.length > 0) {
    console.log(`Commit differences (${preview.commitDifferences.length}):`);
    for (const diff of preview.commitDifferences) {
      console.log(`  - ${literal(diff.id)}: exported ${diff.exportedCommit?.slice(0, 7) ?? "none"} vs local ${diff.localCommit?.slice(0, 7) ?? "none"}`);
    }
  }
  if (preview.skillDifferences.length > 0) {
    console.log(`Skill differences (${preview.skillDifferences.length}):`);
    for (const diff of preview.skillDifferences) {
      if (diff.missingLocally.length > 0) console.log(`  - ${literal(diff.packId)} missing locally: ${diff.missingLocally.map(literal).join(", ")}`);
      if (diff.extraLocally.length > 0) console.log(`  - ${literal(diff.packId)} extra locally: ${diff.extraLocally.map(literal).join(", ")}`);
    }
  }
  if (preview.partDifferences.length > 0) {
    console.log(`Part differences (${preview.partDifferences.length}):`);
    for (const diff of preview.partDifferences) {
      if (diff.missingLocally.length > 0) console.log(`  - ${literal(diff.packId)} missing parts: ${diff.missingLocally.map((id) => literal(partName(diff.packId, id))).join(", ")}`);
      if (diff.extraLocally.length > 0) console.log(`  - ${literal(diff.packId)} extra parts: ${diff.extraLocally.map((id) => literal(partName(diff.packId, id))).join(", ")}`);
      for (const ch of diff.changedHash) {
        console.log(`  - ${literal(diff.packId)} changed ${literal(partName(diff.packId, ch.id))}: exported ${ch.exportedHash.slice(0, 12)} vs local ${ch.localHash.slice(0, 12)}`);
      }
      for (const item of diff.notCompared) {
        console.log(`  - ${literal(diff.packId)} not compared ${literal(partName(diff.packId, item.id))}: ${literal(item.reason)}`);
      }
    }
  }
  const fresh = preview.executablePartsNeedingApproval.filter((part) => part.requiresFreshApproval);
  if (fresh.length > 0) {
    console.log(`Executable parts requiring fresh local exact-byte approval (${fresh.length}, never auto-approved):`);
    for (const part of fresh) {
      const hash = part.localHash ?? part.exportedHash ?? "none";
      console.log(`  - ${literal(part.packId)} ${literal(partName(part.packId, part.id))} [${part.localStatus}] sha256:${hash}`);
    }
  }
  for (const warn of preview.warnings) {
    console.error(`warning: ${visible(warn)}`);
  }
}

function restoreScopeFromArgs(rest: string[]): RestoreScope {
  const switchedOff = rest.includes("--switched-off");
  const agent = flag(rest, "--agent");
  if (switchedOff && agent !== undefined) {
    throw new PackdeckError("restore takes either --agent <id> or --switched-off, not both", "INVALID_USAGE");
  }
  if (switchedOff) return { kind: "switched-off" };
  if (agent !== undefined) return { kind: "agent", agent };
  return normalizeRestoreScope();
}

function showRestorePlan(plan: RestorePlan, nameOf?: (id: string) => string): void {
  if (asJson) return emit(plan);
  console.log(visible(restorePlanLines(plan, nameOf).join("\n")));
  if (!plan.scope || plan.scope.kind !== "switched-off") {
    console.log("Agent copies that still hold a hook or tool server are named after Restore runs.");
  }
  const scopeFlags = restoreScopeCliArgs(plan.scope);
  const runCmd = ["packdeck", "restore", ...scopeFlags, "--hash", plan.sha256].join(" ");
  console.log(plan.changes.length ? `Nothing was changed. To restore only if this list still holds: ${runCmd}` : "Nothing was changed.");
}

function emit(value: unknown): void {
  if (asJson) console.log(visible(JSON.stringify(value, null, 2)));
  else console.log(visible(typeof value === "string" ? value : JSON.stringify(value, null, 2)));
}

export async function runCli(argv: string[] = process.argv.slice(2), cliOptions: { workerDir?: string } = {}): Promise<number> {
  ({ words: args, json: asJson } = splitJson(argv));
  cliWorkerDir = cliOptions.workerDir;
  pendingJsonNotices = [];
  process.exitCode = undefined;
  try {
    await main();
    for (const line of pendingJsonNotices) console.error(visible(line));
    return typeof process.exitCode === "number" ? process.exitCode : EXIT_CODES.OK;
  } catch (error) {
    const classified = classifyCliError(error);
    if (asJson) console.error(formatCliJsonError(classified, pendingJsonNotices));
    else console.error(visible(classified.message));
    return classified.exitCode;
  } finally {
    pendingJsonNotices = [];
  }
}

// The desktop main process sets this flag before importing the bundled CLI so it can invoke runCli directly.
if (!(globalThis as { __packdeckDesktopCli?: boolean }).__packdeckDesktopCli) {
  runCli(process.argv.slice(2)).then((code) => {
    if (code !== 0) process.exitCode = code;
  });
}
