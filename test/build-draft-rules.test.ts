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
  "..", ".", "", "C:", "c:", "con", "aux.md", "lpt1", "x.", "x ", "a:b", "a*b", "%2e%2e", "\\", "..\\..", "/", "~", "nul.txt"];
const CASES = 300;

test("every file of an accepted build reply lands inside the draft's scratch with its text, and a refused reply changes nothing", (t) => {
  const { env, engine } = workspace(t);
  const draft = engine.stageBuild("Keep notes", [], "skill") as { id: string };
  const home = env.PACKDECK_HOME;
  const folder = path.join(home, "drafts", draft.id);
  const scratch = path.join(folder, "files");
  const outside = () => new Map([...tree(path.dirname(home))].filter(([relative]) => !relative.startsWith(`library/drafts/${draft.id}/files`) && relative !== `library/drafts/${draft.id}/draft.json`));
  const { int, pick, next } = random(20261205);
  let accepted = 0;
  for (let index = 0; index < CASES; index += 1) {
    const files = [{ path: "notes/SKILL.md", text: SKILL }];
    const count = int(4) === 0 ? 38 + int(5) : int(5);
    for (let file = 0; file < count; file += 1) {
      const depth = 1 + int(3);
      const parts = Array.from({ length: depth }, () => pick(PIECES));
      const joined = parts.join(int(6) === 0 ? "\\" : "/");
      const relative = (next() < 0.75 ? "notes/" : "") + joined;
      const size = int(10) === 0 ? 120 * 1024 + int(20 * 1024) : int(200);
      files.push({ path: relative, text: "n".repeat(size) });
    }
    const reply = JSON.stringify({ name: "notes", description: "Keeps notes.", files });
    const before = { draft: fs.readFileSync(path.join(folder, "draft.json"), "utf8"), scratch: tree(scratch), outside: outside() };
    let ok = true;
    try { engine.validateDraft(draft.id, reply); } catch { ok = false; }
    const label = `case ${index}: ${JSON.stringify(files.map((file) => file.path))}`;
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

test("a request never carries a credential from the draft's files or this computer's home or library folders", (t) => {
  const { env, engine } = workspace(t);
  const home = os.homedir();
  const locals = [home, home.replaceAll("\\", "/"), env.PACKDECK_HOME, env.PACKDECK_HOME.replaceAll("\\", "/")];
  const { int, pick } = random(51220260);
  for (let index = 0; index < 60; index += 1) {
    const draft = engine.stageBuild("Keep notes", [], "skill") as { id: string };
    const secrets: string[] = [];
    const files = [{ path: "notes/SKILL.md", text: SKILL }];
    for (let file = 0; file < 1 + int(5); file += 1) {
      const lines = Array.from({ length: 1 + int(6) }, () => {
        const roll = int(4);
        if (roll === 0) { const secret = token(pick, int); secrets.push(secret); return `key ${secret} here`; }
        if (roll === 1) return `See ${pick(locals)}${pick(["/notes", "\\notes", ""])} for notes.`;
        return "Plain guidance line.";
      });
      files.push({ path: `notes/reference/f${file}.md`, text: lines.join("\n") + "\n" });
    }
    engine.validateDraft(draft.id, JSON.stringify({ name: "notes", description: "Keeps notes.", files }));
    for (const review of ["security", "compatibility"] as const) {
      const request = engine.draftRequest(draft.id, undefined, { review }) as { prompt: { text: string } };
      const text = request.prompt.text.toLowerCase();
      for (const secret of secrets) assert.equal(text.includes(secret.toLowerCase()), false, `case ${index} ${review}: ${secret}`);
      for (const local of [...locals, JSON.stringify(home).slice(1, -1), JSON.stringify(env.PACKDECK_HOME).slice(1, -1)]) {
        assert.equal(text.includes(local.toLowerCase()), false, `case ${index} ${review}: ${local}`);
      }
    }
    engine.cancelDraft(draft.id);
    assert.throws(() => engine.stageBuild(`Use ${token(pick, int)} for access`, [], "skill"), /looks like it holds a credential/, `case ${index}`);
  }
});
