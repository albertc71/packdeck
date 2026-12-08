import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { engineFromEnv } from "../src/engine.ts";

// Intent: the approved plan's AI build and review part. A build reply may hold only safe relative paths and is
// written into the draft's scratch, and a refused reply leaves the earlier preview as it was; requests never carry
// credentials or paths outside the draft. Both are rules for every input, so each is checked over generated inputs
// with a fixed seed, against the real engine.

function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const int = (max: number) => Math.floor(next() * max);
  const pick = <T>(items: readonly T[]) => items[int(items.length)];
  return { next, int, pick };
}

function workspace(t: import("node:test").TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-build-rules-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, PACKDECK_HOME: path.join(dir, "library"), PACKDECK_CLAUDE_HOME: path.join(dir, "claude"), PACKDECK_CODEX_HOME: path.join(dir, "codex"), PACKDECK_GEMINI_HOME: path.join(dir, "gemini"), PACKDECK_GROK_HOME: path.join(dir, "grok"), PACKDECK_AGENTS_SKILLS: path.join(dir, "agents"), PACKDECK_GEMINI_SKILLS: path.join(dir, "gemini-skills"), PACKDECK_CURSOR_SKILLS: path.join(dir, "cursor"), PACKDECK_CURSOR_SYSTEM_SKILLS: path.join(dir, "cursor-system"), PACKDECK_PI_SKILLS: path.join(dir, "pi"), PACKDECK_REGISTER_CLI: "0" };
  return { dir, env, engine: engineFromEnv(env) };
}

function tree(folder: string): Map<string, string> {
  const found = new Map<string, string>();
  if (!fs.existsSync(folder)) return found;
  for (const entry of fs.readdirSync(folder, { recursive: true, withFileTypes: true })) {
    const full = path.join(entry.parentPath, entry.name);
    const relative = path.relative(folder, full).replaceAll(path.sep, "/");
    found.set(relative, entry.isDirectory() ? "<folder>" : fs.readFileSync(full, "utf8"));
  }
  return found;
}

const SKILL = "---\nname: notes\ndescription: Keeps notes.\n---\n\nWrite notes.\n";

// Path pieces real replies use, and the ones an unsafe reply would use to leave the folder or confuse Windows.
const PIECES = ["notes", "SKILL.md", "reference", "guide.md", "a", "b.txt", "scripts", "run.sh", "Notes", "é.md",
  "..", ".", "", "C:", "c:", "con", "aux.md", "lpt1", "x.", "x ", "a:b", "a*b", "%2e%2e", "\\", "..\\..", "/", "~", "nul.txt",
  ".git", ".GIT", "hooks", "Docs", "docs"];
const SAFE_PIECES = ["SKILL.md", "reference", "guide.md", "a", "b.txt", "scripts", "run.sh", "é.md", "hooks"];
// Reply names: valid skill names and ones the name rule refuses.
const NAMES = ["notes", "notes", "notes", "notes", "notes", "notes", "release-notes", "release-notes", "Notes", "notes-", "a--b", "-a", "n".repeat(65), "notes/x"];
const CASES = 300;

test("every file of an accepted build reply lands inside the draft's scratch with its text, and a refused reply changes nothing", (t) => {
  const { env, engine } = workspace(t);
  const home = env.PACKDECK_HOME;
  // One skill draft and one plugin draft: a plugin's files need not sit in one folder.
  const drafts = (["skill", "plugin"] as const).map((kind) => ({ kind, id: (engine.stageBuild("Keep notes", [], kind) as { id: string }).id }));
  const { int, pick, next } = random(20261205);
  let accepted = 0;
  let carried = 0;
  // Each draft's accepted files, each labelled when it was made: the only SKILL.md a reply holds is its top folder's,
  // so a file under that folder is a skill file a fix reply replaces, and any other file is a part a fix reply keeps.
  const previews = new Map<string, Map<string, { text: string; kept: boolean }>>();
  for (let index = 0; index < CASES; index += 1) {
    const draft = pick(drafts);
    const folder = path.join(home, "drafts", draft.id);
    // The preview's files sit in the folder draft.json names, a new one for each accepted reply.
    const scratch = () => {
      const preview = JSON.parse(fs.readFileSync(path.join(folder, "draft.json"), "utf8")).preview;
      return preview ? path.join(folder, preview.filesFolder) : null;
    };
    const outside = () => new Map([...tree(path.dirname(home))].filter(([relative]) => relative !== `library/drafts/${draft.id}` && !relative.startsWith(`library/drafts/${draft.id}/`)));
    // A quarter of the replies are fix replies, which hold skill files only and keep the preview's other files. Most
    // keep the preview's name and safe paths, as a fix reply that answers its findings does, so many are accepted.
    const fix = next() < 0.25;
    const previewName: string | undefined = JSON.parse(fs.readFileSync(path.join(folder, "draft.json"), "utf8")).preview?.name;
    const name = fix && previewName !== undefined && next() < 0.8 ? previewName : pick(NAMES);
    const top = next() < 0.85 ? name : "notes";
    const files = [{ path: `${top}/SKILL.md`, text: SKILL, kept: false }];
    // Most whole plugin replies carry their manifest; one without is not a plugin.
    if (draft.kind === "plugin" && !fix && next() < 0.85) files.push({ path: ".claude-plugin/plugin.json", text: JSON.stringify({ name, description: "Keeps notes.", version: "0.1.0" }), kept: true });
    // Half the whole plugin replies carry a command and a subagent, the parts a later fix reply must keep.
    if (draft.kind === "plugin" && !fix && next() < 0.5) files.push({ path: "commands/note.md", text: "Write a note.\n", kept: true }, { path: "agents/note-taker.md", text: "---\nname: note-taker\ndescription: Takes notes.\n---\n\nTake notes.\n", kept: true });
    const count = int(4) === 0 ? 38 + int(5) : int(5);
    // In a third of the cases every path is safe, so replies also reach the checks made after writing: one skill in
    // a skill reply, a plugin's manifest, and the names written back.
    const safe = fix ? int(3) !== 0 : int(3) === 0;
    for (let file = 0; file < count; file += 1) {
      const depth = 1 + int(3);
      const inside = next() < (fix ? 0.95 : 0.75);
      // A file outside the top folder never holds a SKILL.md, so the top folder's is the reply's only one.
      const pieces = (safe ? SAFE_PIECES : PIECES).filter((piece) => inside || piece !== "SKILL.md");
      const parts = Array.from({ length: depth }, () => pick(pieces));
      const joined = parts.join(!safe && int(6) === 0 ? "\\" : "/");
      const relative = (inside ? `${top}/` : "") + joined;
      const size = int(10) === 0 ? 120 * 1024 + int(20 * 1024) : int(200);
      files.push({ path: relative, text: "n".repeat(size), kept: !relative.startsWith(`${top}/`) });
    }
    // Now and then a second spelling of a folder already used, which Windows and macOS treat as the same folder.
    if (int(5) === 0) {
      const folder = pick(["reference", "Docs", "scripts"]);
      files.push({ path: `${top}/${folder}/one.md`, text: "o", kept: false }, { path: `${top}/${pick([folder.toUpperCase(), folder.toLowerCase(), folder])}/two.md`, text: "t", kept: false });
    }
    const sent = files.map((file) => ({ path: file.path, text: file.text }));
    const reply = JSON.stringify(fix ? { fix: true, name, description: "Keeps notes.", files: sent } : { name, description: "Keeps notes.", files: sent });
    const before = { draft: fs.readFileSync(path.join(folder, "draft.json"), "utf8"), folder: tree(folder), outside: outside() };
    let ok = true;
    try { engine.validateDraft(draft.id, reply); } catch { ok = false; }
    const label = `case ${index} ${draft.kind} ${name}: ${JSON.stringify(files.map((file) => file.path))}`;
    if (ok) {
      accepted += 1;
      const current = scratch()!;
      // The draft keeps its record and the accepted reply's folder, nothing else.
      assert.deepEqual(fs.readdirSync(folder).sort(), ["draft.json", path.basename(current)].sort(), label);
      const written = tree(current);
      // A fix reply replaces every skill file of the earlier preview and keeps each of its other files exactly as it
      // was, by the labels those files were given when they were made.
      const kept = fix ? [...(previews.get(draft.id) ?? [])].filter(([, file]) => file.kept).map(([relative, file]) => ({ path: relative, ...file })) : [];
      if (kept.length > 1) carried += 1;
      const now = new Map([...files, ...kept].map((file) => [file.path, { text: file.text, kept: file.kept }]));
      previews.set(draft.id, now);
      const expected = new Map<string, string>();
      for (const [relative, file] of now) {
        const parts = relative.split("/");
        for (let step = 1; step < parts.length; step += 1) expected.set(parts.slice(0, step).join("/"), "<folder>");
        expected.set(relative, file.text);
      }
      assert.deepEqual(written, expected, label);
      assert.deepEqual(outside(), before.outside, label);
    } else {
      assert.deepEqual({ draft: fs.readFileSync(path.join(folder, "draft.json"), "utf8"), folder: tree(folder), outside: outside() }, before, label);
    }
  }
  // Both sides of the rule were reached.
  assert.ok(accepted > 20 && accepted < CASES - 20, `accepted ${accepted} of ${CASES}`);
  assert.ok(carried > 0, `accepted ${carried} fix replies that kept two or more of a plugin's files`);
});

const TOKEN_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function token(pick: <T>(items: readonly T[]) => T, int: (max: number) => number): string {
  const chars = (length: number, alphabet = TOKEN_ALPHABET) => Array.from({ length }, () => pick([...alphabet])).join("");
  return pick([
    () => `ghp_${chars(36 + int(4))}`,
    () => `github_pat_${chars(60)}`,
    () => `sk-ant-api03-${chars(40)}`,
    () => `sk-proj-${chars(30)}`,
    () => `AKIA${chars(16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")}`,
    () => `xoxb-${chars(24)}`,
    () => `glpat-${chars(20)}`,
    () => `https://${chars(6)}:${chars(12)}@example.com/repo.git`,
    () => `-----BEGIN ${pick(["RSA ", "OPENSSH ", "EC ", ""])}PRIVATE KEY-----\n${chars(64)}\n-----END PRIVATE KEY-----`,
  ])();
}

// The ways a file can name a local folder: as written on this computer, with forward slashes, inside a JSON string
// (backslashes doubled) or a JSON file written into another (doubled twice), and at the end of a sentence.
function spellings(folder: string): string[] {
  return [folder, folder.replaceAll("\\", "/"), JSON.stringify(folder).slice(1, -1), JSON.stringify(JSON.stringify(folder)).slice(3, -3)];
}

// A token safe inside a file name: one line, no colon or slash.
function nameToken(pick: <T>(items: readonly T[]) => T, int: (max: number) => number): string {
  const chars = (length: number) => Array.from({ length }, () => pick([...TOKEN_ALPHABET])).join("");
  return pick([() => `ghp_${chars(36)}`, () => `sk-ant-api03-${chars(40)}`, () => `glpat-${chars(20)}`, () => `xoxb-${chars(24)}`])();
}

test("a request never carries a credential from the draft's files or this computer's home or library folders", (t) => {
  const { dir, env, engine } = workspace(t);
  const home = os.homedir();
  // Folders of other computers: a drive path, a network share, Mac and Linux home folders, other Unix folders, and
  // Windows and Unix folders with spaces in their names. Each holds a word found nowhere else, so a part of it left
  // behind is caught as well as the whole.
  const external = ["D:\\Work\\acme-notes", "\\\\fileserver\\team\\notes", "/Users/morgan/notes", "/home/morgan/notes", "/srv/acme/client-ledger", "C:\\Program Files\\Acme Corp\\ledgerkeep", "/opt/acme corp/morgan-tools", "\\\\file server\\team docs\\boardroom"];
  const pieces = ["acme-notes", "fileserver", "morgan", "client-ledger", "acme corp", "ledgerkeep", "file server", "team docs", "boardroom"];
  const locals = [...spellings(home), ...spellings(env.PACKDECK_HOME), ...spellings(os.tmpdir()), ...external.flatMap(spellings)];
  const { int, pick } = random(51220260);
  const field = (secrets: string[]) => {
    const value = `${Array.from({ length: 6 + int(10) }, () => pick([...TOKEN_ALPHABET])).join("")}${int(10)}x`;
    secrets.push(value);
    return pick([`password: ${value}`, `"client_secret": "${value}"`, `API_KEY=${value}`, `Authorization: Bearer ${value}`]);
  };
  // A credential field leaves its whole file out, so fields go only into files other than SKILL.md; otherwise
  // most requests would be refused for having no skill file to share.
  const line = (secrets: string[], also: string[] = [], fields = false) => {
    const roll = int(fields ? 7 : 6);
    if (roll === 0) { const secret = token(pick, int); secrets.push(secret); return `key ${secret} here`; }
    if (roll === 1) { const secret = token(pick, int); secrets.push(secret); return `<!-- ${secret} -->`; }
    // A name under a folder, here one holding the private piece "morgan", is as private as the folder.
    if (roll === 2) return `See ${pick([...locals, ...also])}${pick(["/notes", "\\notes", "\\\\notes", "/morgan-ledger", "\\morgan-ledger", ""])}${pick([".", "", " for notes."])}`;
    if (roll === 6) return field(secrets);
    return "Plain guidance line.";
  };
  // Nothing is sent when a request is refused, so a refusal also keeps the rule.
  let sent = 0;
  const request = (id: string, ask: { fix?: boolean; review?: "security" | "compatibility" }) => {
    try {
      const text = (engine.draftRequest(id, undefined, ask) as { prompt: { text: string } }).prompt.text.toLowerCase();
      sent += 1;
      return text;
    } catch (error) {
      assert.equal((error as Error).name, "PackdeckError", String(error));
      return "";
    }
  };
  const holdsNothing = (text: string, secrets: string[], label: string, also: string[] = []) => {
    for (const secret of secrets) assert.equal(text.includes(secret.toLowerCase()), false, `${label}: ${secret}`);
    for (const local of [...locals, ...pieces, ...also]) assert.equal(text.includes(local.toLowerCase()), false, `${label}: ${local} :: ${text.slice(Math.max(0,text.indexOf(local.toLowerCase())-200), text.indexOf(local.toLowerCase())+80)}`);
  };
  for (let index = 0; index < 60; index += 1) {
    const secrets: string[] = [];
    // A build: credentials in file text, comments and file names, local folders in any spelling.
    const kind = pick(["skill", "plugin"] as const);
    const draft = engine.stageBuild("Keep notes", [], kind) as { id: string };
    const files = [{ path: "notes/SKILL.md", text: SKILL.replace("Write notes.", Array.from({ length: 1 + int(3) }, () => line(secrets)).join("\n")) }];
    if (kind === "plugin") files.push({ path: ".claude-plugin/plugin.json", text: JSON.stringify({ name: "notes", description: "Keeps notes.", version: "0.1.0" }) });
    for (let file = 0; file < 1 + int(5); file += 1) {
      let name = `f${file}`;
      if (int(4) === 0) { name = nameToken(pick, int); secrets.push(name); }
      files.push({ path: `notes/reference/${name}.md`, text: Array.from({ length: 1 + int(6) }, () => line(secrets, [], true)).join("\n") + "\n" });
    }
    // A credential store by its usual place, whatever it holds.
    if (int(4) === 0) { const value = field(secrets); files.push({ path: pick(["notes/.docker/config.json", "notes/.aws/credentials", "notes/auth.json"]), text: `${value}\n` }); }
    engine.validateDraft(draft.id, JSON.stringify({ name: "notes", description: "Keeps notes.", files }));
    for (const ask of [{ review: "security" as const }, { review: "compatibility" as const }, { fix: true }]) holdsNothing(request(draft.id, ask), secrets, `case ${index} build ${JSON.stringify(ask)}`);
    engine.cancelDraft(draft.id);

    // An import: a skill left out of the selection may be named with a credential, which the scan's findings repeat.
    const source = path.join(dir, `source-${index}`);
    const write = (relative: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(source, relative)), { recursive: true });
      fs.writeFileSync(path.join(source, relative), text);
    };
    // The imported folder itself is a local folder its files may name.
    const sources = spellings(source);
    write("skills/notes/SKILL.md", SKILL.replace("Write notes.", [line(secrets, sources), line(secrets, sources)].join("\n")));
    const leftOut = nameToken(pick, int);
    secrets.push(leftOut);
    for (const folder of ["first", "second"].slice(0, 1 + int(2))) write(`skills/${folder}/SKILL.md`, `---\nname: ${leftOut}\ndescription: Left out.\n---\n\nLeft out.\n`);
    // Files outside the skills, which the file-sharing answer keeps on this computer.
    const license = `MIT License ${index} ${line(secrets, sources, true)}`;
    write("LICENSE", license);
    const staged = engine.stageFolder(source) as { id: string; choices: { code: string; name: string }[] };
    engine.validateDraft(staged.id, { selection: [staged.choices.find((choice) => choice.name === "notes")!.code] });
    for (const review of ["security", "compatibility"] as const) holdsNothing(request(staged.id, { review }), secrets, `case ${index} import ${review}`, [...sources, `mit license ${index} `]);
    engine.cancelDraft(staged.id);

    assert.throws(() => engine.stageBuild(`Use ${token(pick, int)} for access`, [], "skill"), /looks like it holds a credential/, `case ${index}`);
  }
  // Many requests went out, so the rule was checked on real request text and not only on refusals. A fix request
  // is refused whenever a file holds a credential, so fewer than half go out.
  assert.ok(sent > 100, `sent ${sent} of 300 requests`);
});
// A process id that just ended, for a lock left by a stopped validate. It is taken at each stop: Windows soon gives an
// ended process's id to a new process, and a lock naming a running process is rightly read as busy.
function endedPid(): number {
  return spawnSync(process.execPath, ["-e", ""]).pid!;
}

// The checks take the library lock, recover a stopped writer and save draft.json, so they run on a copy of the draft
// in a library of its own: the draft itself goes on to the next step exactly as the cut left it. These tests save
// no packs, so the copy needs only the draft.
function usableOnCopy(env: Record<string, string | undefined>, id: string, label: string): void {
  const copy = fs.mkdtempSync(path.join(path.dirname(env.PACKDECK_HOME!), "copy-"));
  try {
    fs.cpSync(path.join(env.PACKDECK_HOME!, "drafts", id), path.join(copy, "drafts", id), { recursive: true });
    assert.equal((engineFromEnv({ ...env, PACKDECK_HOME: copy }).check(id) as { blocked: boolean }).blocked, false, label);
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

// Intent: the review of the AI build part asked that a validate stopped on either side of the draft.json save, its
// one commit point, never loses the last good preview. Rule: a validate that fails at any one file-system step, or
// stops there as a killed process would, leaves the draft holding its earlier preview or the new one, whole and
// usable, and the next validate leaves only the record and its current files. A validate makes about a dozen
// file-system writes, so every stop point is tried on the real engine rather than a sample.
const MUTATORS = ["mkdirSync", "mkdtempSync", "writeFileSync", "renameSync", "rmSync", "unlinkSync", "rmdirSync", "copyFileSync", "cpSync", "chmodSync"] as const;

// Counts file-system writes into the drafts folder and fails write number `at`: only that one when the step fails;
// when the process stops there, every later write anywhere fails too. The library lock's own writes are not counted:
// a lock left by a failed release is the lock's own concern, and one left by a stopped process is recovered below.
function interrupt(drafts: string, at: number | null, mode: "fails" | "stops") {
  const originals = Object.fromEntries(MUTATORS.map((name) => [name, fs[name]]));
  let calls = 0;
  for (const name of MUTATORS) {
    (fs as Record<string, unknown>)[name] = (...args: unknown[]) => {
      const counted = path.resolve(String(args[0])).startsWith(drafts + path.sep);
      if (counted) calls += 1;
      if (at !== null && ((counted && calls === at) || (mode === "stops" && calls >= at))) throw Object.assign(new Error(`EIO: interrupted, ${String(args[0])}`), { code: "EIO" });
      return (originals[name] as (...values: unknown[]) => unknown)(...args);
    };
  }
  return { calls: () => calls, restore: () => Object.assign(fs, originals) };
}

test("a validate stopped or failing at any file-system step keeps the earlier preview or the new one whole, and the next validate cleans up", (t) => {
  const { env, engine } = workspace(t);
  const reply = (round: number) => JSON.stringify({ name: "notes", description: `Round ${round}.`, files: [{ path: "notes/SKILL.md", text: SKILL }, { path: "notes/reference/round.md", text: `Round ${round}.\n` }] });
  const start = (earlier: boolean) => {
    const id = (engine.stageBuild("Keep notes", [], "skill") as { id: string }).id;
    if (earlier) engine.validateDraft(id, reply(1));
    return { id, folder: path.join(env.PACKDECK_HOME, "drafts", id) };
  };
  const drafts = path.resolve(env.PACKDECK_HOME, "drafts");
  let tried = 0;
  for (const earlier of [false, true]) {
    const measured = start(earlier);
    const probe = interrupt(drafts, null, "fails");
    try { engine.validateDraft(measured.id, reply(2)); } finally { probe.restore(); }
    const steps = probe.calls();
    assert.ok(steps >= 4, `a validate made ${steps} writes`);
    for (const mode of ["fails", "stops"] as const) {
      for (let at = 1; at <= steps; at += 1) {
        const label = `${earlier ? "with" : "without"} an earlier preview, ${mode} at write ${at} of ${steps}`;
        const { id, folder } = start(earlier);
        const stop = interrupt(drafts, at, mode);
        // A failure after the save may be passed over, since the new preview is already whole.
        try { engine.validateDraft(id, reply(2)); } catch (error) { assert.match((error as Error).message, /^(?:invalid reply: )?this computer cannot [^()]+ \(EIO\)$/, label); } finally { stop.restore(); }
        // A stopped process leaves its library lock behind, naming a process that is no longer running.
        const owner = path.join(env.PACKDECK_HOME, ".write-lock", "owner.json");
        if (mode === "stops" && fs.existsSync(owner)) fs.writeFileSync(owner, JSON.stringify({ pid: endedPid() }));
        const record = JSON.parse(fs.readFileSync(path.join(folder, "draft.json"), "utf8"));
        const round = record.preview ? record.preview.description : null;
        assert.ok((earlier ? ["Round 1.", "Round 2."] : [null, "Round 2."]).includes(round), `${label}: preview ${round}`);
        if (round !== null) {
          assert.equal(tree(path.join(folder, record.preview.filesFolder)).get("notes/reference/round.md"), `${round}\n`, label);
          usableOnCopy(env, id, label);
        }
        engine.validateDraft(id, reply(3));
        const kept = JSON.parse(fs.readFileSync(path.join(folder, "draft.json"), "utf8")).preview.filesFolder;
        assert.deepEqual(fs.readdirSync(folder).sort(), ["draft.json", kept].sort(), label);
        engine.cancelDraft(id);
        tried += 1;
      }
    }
  }
  assert.ok(tried >= 16, `tried ${tried} stop points`);
});

// The order-of-events spec of the same design, written from the rule rather than read from the code: a validate
// writes its revision folder, saves a copy of the record and renames it over draft.json (the one commit point), then
// removes every other folder and record copy, the earlier preview and what an earlier stopped validate left among
// them. A failed step before the commit removes the new folder and its own copy; a stopped process does nothing
// more. Every order of up to three validates, each whole or cut at any of its steps, failing or stopped, is
// explored and the rule checked after each.
type SpecState = { record: string | null; folders: Map<string, "partial" | "whole">; copies: Set<string> };
type Cut = { at: number; mode: "fails" | "stops" } | null;
// The breaks this spec must catch: the record saved before the files are whole, and leftovers removed before the
// commit, as an earlier design did, so a validate refused before its commit changes what an earlier one left.
type Break = "record-first" | "cleanup-first" | null;

function specValidate(state: SpecState, name: string, cut: Cut, broken: Break = null): { state: SpecState; steps: number; committed: boolean } {
  const next: SpecState = { record: state.record, folders: new Map(state.folders), copies: new Set(state.copies) };
  const leftovers = [
    ...[...state.folders.keys()].filter((folder) => folder !== state.record).map((folder) => ({ act: () => { next.folders.delete(folder); } })),
    ...[...state.copies].map((item) => ({ act: () => { next.copies.delete(item); } })),
  ];
  const earlier = state.record;
  const retire = earlier ? [{ act: () => { next.folders.delete(earlier); } }] : [];
  const steps: { act: () => void; commit?: boolean }[] = [];
  if (broken === "cleanup-first") steps.push(...leftovers);
  steps.push({ act: () => next.folders.set(name, "partial") });
  const write = { act: () => next.folders.set(name, "whole") };
  let made = false;
  const copy = `${name}.tmp`;
  const save = [{ act: () => { next.copies.add(copy); made = true; } }, { act: () => { next.record = name; next.copies.delete(copy); }, commit: true }];
  steps.push(...(broken === "record-first" ? [...save, { act: () => {} }, write] : [{ act: () => {} }, write, ...save]));
  steps.push(...(broken === "cleanup-first" ? retire : [...leftovers, ...retire]));
  let committed = false;
  for (let index = 0; index < steps.length; index += 1) {
    if (cut && cut.at === index + 1) {
      // A failed step is undone where the code undoes it: the copy of the record, then the new folder.
      if (cut.mode === "fails" && !committed) {
        if (made) next.copies.delete(copy);
        next.folders.delete(name);
      }
      return { state: next, steps: steps.length, committed };
    }
    steps[index].act();
    if (steps[index].commit) committed = true;
  }
  return { state: next, steps: steps.length, committed };
}

function specOrders(broken: Break): { orders: number; failures: string[] } {
  const failures: string[] = [];
  let orders = 0;
  const explore = (state: SpecState, depth: number, trail: string[], previous: string | null) => {
    // The rule after any validate, whole or cut: the record names a whole folder, the earlier one or the new one.
    if (state.record !== null && state.folders.get(state.record) !== "whole") failures.push(`${trail.join(", ")}: record names a ${state.folders.get(state.record) ?? "missing"} folder`);
    // A whole validate after any of them leaves only the record and its folder.
    const after = specValidate(state, `v${depth}-clean`, null, broken).state;
    orders += 1;
    if (after.copies.size > 0 || [...after.folders.keys()].join() !== after.record) failures.push(`${trail.join(", ")}, then a whole validate: leaves ${[...after.folders.keys(), ...after.copies].join(" ")}`);
    if (depth === 3) return;
    const name = `v${depth}`;
    const { steps } = specValidate(state, name, null, broken);
    for (const mode of ["fails", "stops"] as const) {
      for (let at = 1; at <= steps; at += 1) {
        const { state: cut, committed } = specValidate(state, name, { at, mode }, broken);
        if (![previous, name].includes(cut.record)) failures.push(`${trail.join(", ")}, ${name} ${mode} at ${at}: record ${cut.record}`);
        // A validate that stops or fails before its commit leaves every folder and record copy that was there before
        // it, as it was.
        if (!committed) {
          const lost = [...state.folders].filter(([folder, kind]) => cut.folders.get(folder) !== kind).map(([folder]) => folder);
          lost.push(...[...state.copies].filter((item) => !cut.copies.has(item)));
          if (lost.length > 0) failures.push(`${trail.join(", ")}, ${name} ${mode} at ${at} before its commit: removed ${lost.join(" ")}`);
        }
        explore(cut, depth + 1, [...trail, `${name} ${mode} at step ${at} of ${steps}`], cut.record);
      }
    }
  };
  const start: SpecState = { record: null, folders: new Map(), copies: new Set() };
  explore(start, 0, ["no preview"], null);
  const earlier = specValidate(start, "first", null, broken).state;
  explore(earlier, 0, ["a preview"], "first");
  return { orders, failures };
}

test("the order-of-events spec of validate keeps a whole preview across any order of up to three cut validates", () => {
  const good = specOrders(null);
  assert.deepEqual(good.failures, []);
  assert.ok(good.orders > 1000, `${good.orders} orders`);
  // The spec can fail: with the record saved before the files are whole, it finds the order that loses the preview,
  // and with leftovers removed before the commit, the order whose refused validate removes what an earlier one left.
  assert.ok(specOrders("record-first").failures.some((failure) => failure.includes("record names a partial folder")));
  assert.ok(specOrders("cleanup-first").failures.some((failure) => failure.includes("before its commit: removed")));
});

// The spec's orders on the real engine: a first validate cut at any write, failing or stopped, then a recovering
// validate cut at any of its own writes, then a whole validate. Each step is checked as in the test above.
test("a validate cut while recovering from an earlier cut validate still keeps a whole preview, and a whole one cleans up", (t) => {
  const { env, engine } = workspace(t);
  const files = (round: number) => [{ path: "notes/SKILL.md", text: SKILL }, { path: "notes/reference/round.md", text: `Round ${round}.\n` }, { path: "notes/reference/guide.md", text: `Guide for round ${round}.\n` }];
  const reply = (round: number) => JSON.stringify({ name: "notes", description: `Round ${round}.`, files: files(round) });
  const whole = (round: number) => new Map([["notes", "<folder>"], ["notes/reference", "<folder>"], ...files(round).map((file) => [file.path, file.text] as [string, string])]);
  const drafts = path.resolve(env.PACKDECK_HOME, "drafts");
  const owner = path.join(env.PACKDECK_HOME, ".write-lock", "owner.json");
  const cut = (id: string, round: number, at: number, mode: "fails" | "stops", label: string) => {
    const stop = interrupt(drafts, at, mode);
    try { engine.validateDraft(id, reply(round)); } catch (error) { assert.match((error as Error).message, /^(?:invalid reply: )?this computer cannot [^()]+ \(EIO\)$/, label); } finally { stop.restore(); }
    if (mode === "stops" && fs.existsSync(owner)) fs.writeFileSync(owner, JSON.stringify({ pid: endedPid() }));
    return stop.calls();
  };
  const holds = (id: string, folder: string, allowed: (string | null)[], label: string) => {
    const record = JSON.parse(fs.readFileSync(path.join(folder, "draft.json"), "utf8"));
    const round = record.preview ? record.preview.description : null;
    assert.ok(allowed.includes(round), `${label}: preview ${round}`);
    if (round !== null) {
      // Every file of the preview, as that round's reply wrote it, and the checks, run on a copy, read it as unchanged.
      assert.deepEqual(tree(path.join(folder, record.preview.filesFolder)), whole(Number(/\d+/.exec(round)![0])), label);
      usableOnCopy(env, id, label);
    }
    return round;
  };
  let tried = 0;
  for (const earlier of [false, true]) {
    for (const firstMode of ["fails", "stops"] as const) {
      for (let first = 1; ; first += 1) {
        let reached = true;
        for (const secondMode of ["fails", "stops"] as const) {
          for (let second = 1; ; second += 1) {
            const id = (engine.stageBuild("Keep notes", [], "skill") as { id: string }).id;
            const folder = path.join(env.PACKDECK_HOME, "drafts", id);
            if (earlier) engine.validateDraft(id, reply(1));
            const label = `${earlier ? "with" : "without"} an earlier preview, ${firstMode} at write ${first}, then ${secondMode} at write ${second}`;
            if (cut(id, 2, first, firstMode, label) < first) reached = false;
            const after = holds(id, folder, earlier ? ["Round 1.", "Round 2."] : [null, "Round 2."], label);
            const before = tree(folder);
            const made = cut(id, 3, second, secondMode, label);
            // A cut before the commit leaves every entry the first cut left, leftovers included, as it was.
            if (holds(id, folder, [after, "Round 3."], label) === after) {
              const now = tree(folder);
              for (const [entry, content] of before) assert.equal(now.get(entry), content, `${label}: ${entry}`);
            }
            engine.validateDraft(id, reply(4));
            const kept = JSON.parse(fs.readFileSync(path.join(folder, "draft.json"), "utf8")).preview.filesFolder;
            assert.deepEqual(fs.readdirSync(folder).sort(), ["draft.json", kept].sort(), label);
            assert.equal((engine.check(id) as { blocked: boolean }).blocked, false, label);
            engine.cancelDraft(id);
            tried += 1;
            if (made < second || !reached) break;
          }
          if (!reached) break;
        }
        if (!reached) break;
      }
    }
  }
  assert.ok(tried > 200, `tried ${tried} orders`);
});
