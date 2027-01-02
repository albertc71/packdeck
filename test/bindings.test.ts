// Intent: PACK-417 / PACK-393 folder_bindings — local directory-to-profile bindings stored strictly in
// ~/.packdeck/bindings.json, packdeck bind/use CLI flows, symlink/corrupt refusal, zero repo writes,
// and preservation across packdeck restore and portable export.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  BINDINGS_FILE,
  canonicalizeDirectory,
  isWithinDirectory,
  loadBindings,
  resolveBindingFromList,
} from "../src/bindings.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = path.join(rootDir, "test", "fixtures");
const cliPath = path.join(rootDir, "src", "cli.ts");

function makeEnv(base: string) {
  const home = path.join(base, "home");
  const packdeck = path.join(home, ".packdeck");
  const claude = path.join(home, ".claude");
  const codex = path.join(home, ".codex");
  const gemini = path.join(home, ".gemini", "config");
  const grok = path.join(home, ".grok");
  const gitconfig = path.join(base, "gitconfig");
  fs.writeFileSync(gitconfig, "");
  for (const dir of [claude, codex, gemini, grok]) fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(fixtures, "settings", "claude-settings.json"), path.join(claude, "settings.json"));
  fs.copyFileSync(path.join(fixtures, "settings", "codex-config.toml"), path.join(codex, "config.toml"));
  fs.copyFileSync(path.join(fixtures, "settings", "gemini-config.json"), path.join(gemini, "config.json"));
  fs.copyFileSync(path.join(fixtures, "settings", "gemini-skills.json"), path.join(gemini, "skills.json"));
  fs.copyFileSync(path.join(fixtures, "settings", "grok-config.toml"), path.join(grok, "config.toml"));
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith("GIT_"))),
    HOME: home,
    USERPROFILE: home,
    PACKDECK_HOME: packdeck,
    PACKDECK_CLAUDE_HOME: claude,
    PACKDECK_CODEX_HOME: codex,
    PACKDECK_GEMINI_HOME: gemini,
    PACKDECK_GROK_HOME: grok,
    PACKDECK_REGISTER_CLI: "0",
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  return { home, packdeck, claude, env };
}

function runCli(args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
  return spawnSync(process.execPath, ["--experimental-strip-types", cliPath, ...args], {
    env,
    cwd,
    encoding: "utf8",
  });
}

function dirSnapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full);
      if (entry.isDirectory()) {
        out.push(`${rel}/`);
        walk(full);
      } else {
        out.push(`${rel}:${fs.readFileSync(full, "utf8")}`);
      }
    }
  };
  walk(dir);
  return out;
}

test("read-only bind list, bind resolve, and use --dry-run create zero files in missing PACKDECK_HOME or repo", (t) => {
  const base = scratchFolder(t, "packdeck-bind-ro-");
  const { packdeck, env } = makeEnv(base);
  const repo = path.join(base, "repo");
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  const beforeRepo = dirSnapshot(repo);

  const list = runCli(["bind", "list", "--json"], env, repo);
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(JSON.parse(list.stdout), []);
  assert.equal(fs.existsSync(packdeck), false);

  const resolve = runCli(["bind", "resolve", repo, "--json"], env, repo);
  assert.equal(resolve.status, 0, resolve.stderr);
  assert.equal(JSON.parse(resolve.stdout).binding, null);
  assert.equal(fs.existsSync(packdeck), false);

  const dryUse = runCli(["use", "--dry-run", "--json"], env, repo);
  assert.equal(dryUse.status, 3);
  assert.match(dryUse.stderr, /no folder binding matches/);
  assert.equal(fs.existsSync(packdeck), false);
  assert.deepEqual(dirSnapshot(repo), beforeRepo);
});

test("packdeck bind and use manage bindings strictly in ~/.packdeck, switch exclusively or stacked, and survive restore and export", (t) => {
  const base = scratchFolder(t, "packdeck-bind-cli-");
  const { packdeck, claude, env } = makeEnv(base);
  const originalClaudeBytes = fs.readFileSync(path.join(claude, "settings.json"), "utf8");
  const repo = path.join(base, "work", "alpha");
  const nested = path.join(repo, "packages", "api");
  const sibling = path.join(base, "work", "alpha2");
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(sibling, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repo, env });
  fs.writeFileSync(path.join(repo, "index.ts"), "export const ok = true;\n");
  execFileSync("git", ["add", "index.ts"], { cwd: repo, env });
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: repo, env });
  const beforeRepo = dirSnapshot(repo);

  const mattCopy = path.join(base, "matt");
  fs.cpSync(path.join(fixtures, "matt"), mattCopy, { recursive: true });
  assert.equal(runCli(["add", mattCopy], env).status, 0);
  assert.equal(runCli(["profile", "create", "Daily"], env).status, 0);
  assert.equal(runCli(["profile", "add", "Daily", "--pack", "matt", "--skill", "tdd"], env).status, 0);
  assert.equal(runCli(["profile", "create", "API"], env).status, 0);
  assert.equal(runCli(["profile", "add", "API", "--pack", "matt", "--skill", "grill-with-docs"], env).status, 0);
  // A profile literally named "list" can still be bound through `packdeck bind add`.
  assert.equal(runCli(["profile", "create", "list"], env).status, 0);

  // Bind repo to Daily and nested package to API.
  const bindRepo = runCli(["bind", "Daily", repo, "--json"], env);
  assert.equal(bindRepo.status, 0, bindRepo.stderr);
  assert.equal(JSON.parse(bindRepo.stdout).binding.profile, "Daily");

  const bindNested = runCli(["bind", "API", nested, "--json"], env);
  assert.equal(bindNested.status, 0, bindNested.stderr);
  assert.equal(JSON.parse(bindNested.stdout).binding.profile, "API");

  // Bind sibling via `bind add` to profile named "list".
  const bindListProfile = runCli(["bind", "add", "list", sibling, "--json"], env);
  assert.equal(bindListProfile.status, 0, bindListProfile.stderr);
  assert.equal(JSON.parse(bindListProfile.stdout).binding.profile, "list");

  // Sibling prefix never matches parent repo binding if unbound.
  const siblingUnbound = path.join(base, "work", "alpha-other");
  fs.mkdirSync(siblingUnbound, { recursive: true });
  const resolveUnbound = runCli(["bind", "resolve", siblingUnbound, "--json"], env);
  assert.equal(resolveUnbound.status, 0);
  assert.equal(JSON.parse(resolveUnbound.stdout).binding, null);

  // Deepest ancestor wins inside nested/deep.
  const deep = path.join(nested, "src");
  fs.mkdirSync(deep, { recursive: true });
  const resolveDeep = runCli(["bind", "resolve", deep, "--json"], env);
  assert.equal(resolveDeep.status, 0);
  assert.equal(JSON.parse(resolveDeep.stdout).binding.profile, "API");

  // Dry-run use reports what would change without switching.
  const dryRun = runCli(["use", "--dir", repo, "--dry-run", "--json"], env);
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.deepEqual(JSON.parse(dryRun.stdout).profile, "Daily");
  assert.equal(JSON.parse(runCli(["status", "--json"], env).stdout).profiles.some((p: { on: boolean }) => p.on), false);

  // Exclusive use activates Daily.
  const useRepo = runCli(["use", "--json"], env, repo);
  assert.equal(useRepo.status, 0, useRepo.stderr);
  const useRepoJson = JSON.parse(useRepo.stdout);
  assert.equal(useRepoJson.profile, "Daily");
  assert.equal(useRepoJson.exclusive, true);
  assert.equal(useRepoJson.activated, true);
  assert.deepEqual(useRepoJson.deactivated, []);

  // Stacked use keeps Daily on and activates API.
  const useStack = runCli(["use", "--dir", deep, "--stack", "--json"], env);
  assert.equal(useStack.status, 0, useStack.stderr);
  const afterStack = JSON.parse(runCli(["status", "--json"], env).stdout).profiles as Array<{ name: string; on: boolean }>;
  assert.deepEqual(afterStack.filter((p) => p.on).map((p) => p.name).sort(), ["API", "Daily"]);

  // Exclusive use from nested turns Daily off and keeps API on.
  const useExclusive = runCli(["use", "--json"], env, deep);
  assert.equal(useExclusive.status, 0, useExclusive.stderr);
  assert.deepEqual(JSON.parse(useExclusive.stdout).deactivated, ["Daily"]);
  const afterExclusive = JSON.parse(runCli(["status", "--json"], env).stdout).profiles as Array<{ name: string; on: boolean }>;
  assert.deepEqual(afterExclusive.filter((p) => p.on).map((p) => p.name), ["API"]);

  // Explicit profile name rejects combining with --dir.
  const badCombo = runCli(["use", "Daily", "--dir", repo], env);
  assert.equal(badCombo.status, 64);
  assert.match(badCombo.stderr, /cannot combine a profile name with --dir/);

  // Portable profile export never leaks local bound directory paths.
  const exported = runCli(["profile", "export"], env);
  assert.equal(exported.status, 0, exported.stderr);
  assert.equal(exported.stdout.includes(repo), false);
  assert.equal(exported.stdout.includes("bindings"), false);

  // Restore reverts agent settings bytes exactly while keeping bindings.json intact.
  const bindingsBeforeRestore = fs.readFileSync(path.join(packdeck, BINDINGS_FILE), "utf8");
  const restore = runCli(["restore"], env);
  assert.equal(restore.status, 0, restore.stderr);
  assert.equal(fs.readFileSync(path.join(claude, "settings.json"), "utf8"), originalClaudeBytes);
  assert.equal(fs.readFileSync(path.join(packdeck, BINDINGS_FILE), "utf8"), bindingsBeforeRestore);

  // Remove binding cleanly.
  const removed = runCli(["bind", "remove", sibling, "--json"], env);
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(JSON.parse(removed.stdout).removed.profile, "list");

  // Bound git repository has zero created or modified files.
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: repo, env, encoding: "utf8" }).trim(), "");
  assert.ok(beforeRepo.some((entry) => entry.startsWith("index.ts:")));
  assert.deepEqual(fs.readFileSync(path.join(repo, "index.ts"), "utf8"), "export const ok = true;\n");
  assert.deepEqual(fs.readdirSync(repo).sort(), [".git", "index.ts", "packages"]);
});

test("bind rejects missing directory, plain file, unknown profile, symlinked bindings.json, and corrupt JSON", (t) => {
  const base = scratchFolder(t, "packdeck-bind-err-");
  const { packdeck, env } = makeEnv(base);
  const plainFile = path.join(base, "file.txt");
  fs.writeFileSync(plainFile, "hi\n");
  const missingDir = path.join(base, "nope");
  const repo = path.join(base, "repo");
  fs.mkdirSync(repo, { recursive: true });

  assert.equal(runCli(["profile", "create", "Daily"], env).status, 0);
  assert.match(runCli(["bind", "Missing", repo], env).stderr, /no profile Missing/);
  assert.match(runCli(["bind", "Daily", missingDir], env).stderr, /directory not found/);
  assert.match(runCli(["bind", "Daily", plainFile], env).stderr, /not a directory/);

  // Corrupt JSON refuses without overwriting the file.
  const bindingsFile = path.join(packdeck, BINDINGS_FILE);
  fs.writeFileSync(bindingsFile, "{bad json");
  assert.throws(() => loadBindings(packdeck), /not valid JSON/);
  assert.equal(fs.readFileSync(bindingsFile, "utf8"), "{bad json");

  // Wrong version refuses cleanly.
  fs.writeFileSync(bindingsFile, JSON.stringify({ version: 2, bindings: [] }));
  assert.throws(() => loadBindings(packdeck), /not a folder bindings file/);

  // Symlinked bindings.json refuses cleanly.
  for (const kind of ["folder link", "file link"] as const) {
    if (kind === "file link" && !canLinkFiles(t, base)) continue;
    const outside = path.join(base, `outside ${kind}`);
    if (kind === "folder link") fs.mkdirSync(outside);
    else fs.writeFileSync(outside, JSON.stringify({ version: 1, bindings: [] }));
    fs.rmSync(bindingsFile);
    fs.symlinkSync(outside, bindingsFile, kind === "folder link" ? "junction" : "file");
    assert.throws(() => loadBindings(packdeck), /plain file, not a link/, kind);
  }
});

test("cross-platform path boundaries fold case on win32/darwin and stay strict on linux", () => {
  assert.equal(isWithinDirectory("C:\\Work\\Api\\src", "c:\\work\\api", "win32"), true);
  assert.equal(isWithinDirectory("C:\\Work\\Api2", "C:\\Work\\Api", "win32"), false);
  assert.equal(isWithinDirectory("D:\\Work\\Api", "C:\\Work\\Api", "win32"), false);
  assert.equal(isWithinDirectory("/Users/Dev/Repo/sub", "/users/dev/repo", "darwin"), true);
  assert.equal(isWithinDirectory("/home/dev/Repo", "/home/dev/repo", "linux"), false);
  assert.equal(isWithinDirectory("/repo/sub", "/", "linux"), true);
  assert.equal(canonicalizeDirectory("C:\\Work\\Api\\", { platform: "win32", requireExists: false }), "C:\\Work\\Api");

  const resolved = resolveBindingFromList(
    [
      { directory: "C:\\Work", profile: "Base", updatedAt: "2026-01-01T00:00:00Z" },
      { directory: "C:\\Work\\Api", profile: "Api", updatedAt: "2026-01-01T00:00:00Z" },
    ],
    "c:\\work\\api\\packages\\core",
    { platform: "win32" },
  );
  assert.equal(resolved?.profile, "Api");
});
