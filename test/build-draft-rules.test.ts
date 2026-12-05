import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { engineFromEnv } from "../src/engine.ts";

// Intent: the approved plan's AI build and review part. A build reply may hold only safe relative paths and is
// written into the draft's scratch; requests never carry credentials or paths outside the draft. Both are rules for
// every input, so each is checked over generated inputs with a fixed seed, against the real engine.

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
  const env = { ...process.env, PACKDECK_HOME: path.join(dir, "library"), PACKDECK_CLAUDE_HOME: path.join(dir, "claude"), PACKDECK_CODEX_HOME: path.join(dir, "codex"), PACKDECK_GEMINI_HOME: path.join(dir, "gemini"), PACKDECK_GROK_HOME: path.join(dir, "grok"), PACKDECK_AGENTS_SKILLS: path.join(dir, "agents"), PACKDECK_REGISTER_CLI: "0" };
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
  for (let index = 0; index < CASES; index += 1) {
    const draft = pick(drafts);
    const folder = path.join(home, "drafts", draft.id);
    const scratch = path.join(folder, "files");
    const outside = () => new Map([...tree(path.dirname(home))].filter(([relative]) => !relative.startsWith(`library/drafts/${draft.id}/files`) && relative !== `library/drafts/${draft.id}/draft.json`));
    const name = pick(NAMES);
    const top = next() < 0.85 ? name : "notes";
    const files = [{ path: `${top}/SKILL.md`, text: SKILL }];
    const count = int(4) === 0 ? 38 + int(5) : int(5);
    for (let file = 0; file < count; file += 1) {
      const depth = 1 + int(3);
      const parts = Array.from({ length: depth }, () => pick(PIECES));
      const joined = parts.join(int(6) === 0 ? "\\" : "/");
      const relative = (next() < 0.75 ? `${top}/` : "") + joined;
      const size = int(10) === 0 ? 120 * 1024 + int(20 * 1024) : int(200);
      files.push({ path: relative, text: "n".repeat(size) });
    }
    // Now and then a second spelling of a folder already used, which Windows and macOS treat as the same folder.
    if (int(5) === 0) {
      const folder = pick(["reference", "Docs", "scripts"]);
      files.push({ path: `${top}/${folder}/one.md`, text: "o" }, { path: `${top}/${pick([folder.toUpperCase(), folder.toLowerCase(), folder])}/two.md`, text: "t" });
    }
    const reply = JSON.stringify({ name, description: "Keeps notes.", files });
    const before = { draft: fs.readFileSync(path.join(folder, "draft.json"), "utf8"), scratch: tree(scratch), outside: outside() };
    let ok = true;
    try { engine.validateDraft(draft.id, reply); } catch { ok = false; }
    const label = `case ${index} ${draft.kind} ${name}: ${JSON.stringify(files.map((file) => file.path))}`;
    if (ok) {
      accepted += 1;
      const written = tree(scratch);
      const expected = new Map<string, string>();
      for (const file of files) {
        const parts = file.path.split("/");
        for (let step = 1; step < parts.length; step += 1) expected.set(parts.slice(0, step).join("/"), "<folder>");
        expected.set(file.path, file.text);
      }
      assert.deepEqual(written, expected, label);
      assert.deepEqual(outside(), before.outside, label);
    } else {
      assert.deepEqual({ draft: fs.readFileSync(path.join(folder, "draft.json"), "utf8"), scratch: tree(scratch), outside: outside() }, before, label);
    }
  }
  // Both sides of the rule were reached.
  assert.ok(accepted > 20 && accepted < CASES - 20, `accepted ${accepted} of ${CASES}`);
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
  const locals = [...spellings(home), ...spellings(env.PACKDECK_HOME)];
  const { int, pick } = random(51220260);
  const line = (secrets: string[]) => {
    const roll = int(6);
    if (roll === 0) { const secret = token(pick, int); secrets.push(secret); return `key ${secret} here`; }
    if (roll === 1) { const secret = token(pick, int); secrets.push(secret); return `<!-- ${secret} -->`; }
    if (roll === 2) return `See ${pick(locals)}${pick(["/notes", "\\notes", "\\\\notes", ""])}${pick([".", "", " for notes."])}`;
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
  const holdsNothing = (text: string, secrets: string[], label: string) => {
    for (const secret of secrets) assert.equal(text.includes(secret.toLowerCase()), false, `${label}: ${secret}`);
    for (const local of locals) assert.equal(text.includes(local.toLowerCase()), false, `${label}: ${local}`);
  };
  for (let index = 0; index < 60; index += 1) {
    const secrets: string[] = [];
    // A build: credentials in file text, comments and file names, local folders in any spelling.
    const draft = engine.stageBuild("Keep notes", [], pick(["skill", "plugin"])) as { id: string };
    const files = [{ path: "notes/SKILL.md", text: SKILL.replace("Write notes.", Array.from({ length: 1 + int(3) }, () => line(secrets)).join("\n")) }];
    for (let file = 0; file < 1 + int(5); file += 1) {
      let name = `f${file}`;
      if (int(4) === 0) { name = nameToken(pick, int); secrets.push(name); }
      files.push({ path: `notes/reference/${name}.md`, text: Array.from({ length: 1 + int(6) }, () => line(secrets)).join("\n") + "\n" });
    }
    engine.validateDraft(draft.id, JSON.stringify({ name: "notes", description: "Keeps notes.", files }));
    for (const ask of [{ review: "security" as const }, { review: "compatibility" as const }, { fix: true }]) holdsNothing(request(draft.id, ask), secrets, `case ${index} build ${JSON.stringify(ask)}`);
    engine.cancelDraft(draft.id);

    // An import: a skill left out of the selection may be named with a credential, which the scan's findings repeat.
    const source = path.join(dir, `source-${index}`);
    const write = (relative: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(source, relative)), { recursive: true });
      fs.writeFileSync(path.join(source, relative), text);
    };
    write("skills/notes/SKILL.md", SKILL.replace("Write notes.", line(secrets)));
    const leftOut = nameToken(pick, int);
    secrets.push(leftOut);
    for (const folder of ["first", "second"].slice(0, 1 + int(2))) write(`skills/${folder}/SKILL.md`, `---\nname: ${leftOut}\ndescription: Left out.\n---\n\nLeft out.\n`);
    const staged = engine.stageFolder(source) as { id: string; choices: { code: string; name: string }[] };
    engine.validateDraft(staged.id, { selection: [staged.choices.find((choice) => choice.name === "notes")!.code] });
    for (const review of ["security", "compatibility"] as const) holdsNothing(request(staged.id, { review }), secrets, `case ${index} import ${review}`);
    engine.cancelDraft(staged.id);

    assert.throws(() => engine.stageBuild(`Use ${token(pick, int)} for access`, [], "skill"), /looks like it holds a credential/, `case ${index}`);
  }
  // Most requests went out, so the rule was checked on real request text and not only on refusals.
  assert.ok(sent > 150, `sent ${sent} of 300 requests`);
});