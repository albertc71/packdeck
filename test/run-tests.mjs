import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_AGENT_ROOTS } from "../desktop/platform/boundary.mjs";
import { stripAgentEnv } from "./agent-env.ts";

export function parseConcurrency(value) {
  if (value === undefined) return 4;
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error("PACKDECK_TEST_CONCURRENCY must be a whole number of at least 1");
  }
  return Number(value);
}

export function testRunnerEnv(base, home, cache, platform = process.platform) {
  const env = { ...stripAgentEnv(base), HOME: home, USERPROFILE: home };
  if (platform === "win32") {
    // Node copies HOMEDRIVE and HOMEPATH from the parent on Windows whenever a child env omits them.
    const drive = win32.parse(home).root.replace(/\\+$/, "");
    if (/^[A-Za-z]:$/.test(drive)) {
      env.HOMEDRIVE = drive;
      env.HOMEPATH = home.slice(drive.length) || "\\";
    }
    env.LOCALAPPDATA = win32.join(home, "AppData", "Local");
    env.APPDATA = win32.join(home, "AppData", "Roaming");
  }
  if (cache) env.NODE_COMPILE_CACHE = cache;
  return env;
}

export function selectTestArgs(argv, dir = import.meta.dirname, cwd = process.cwd()) {
  const firstFlag = argv.findIndex((arg) => arg.startsWith("-"));
  const named = firstFlag === -1 ? argv : argv.slice(0, firstFlag);
  const flags = firstFlag === -1 ? [] : argv.slice(firstFlag);
  if (named.length > 0) return { flags, files: named };
  // Node sorts the CLI's expanded paths again. Absolute names sort before test/…
  // from the project root, letting the long suites start while short ones can
  // still fill the other slots. Order is only a hint, never a discovery filter.
  // Keep the slowest suites and heavy alphabetical-tail files here so parallel
  // slots stay balanced locally and under round-robin --test-shard.
  const early = new Set([
    "agent-removal-set-formal.test.ts",
    "closed-folder-switches.test.ts",
    "command-timeout.test.ts",
    "fetch-any-link.test.ts",
    "folder-closes-mid-set.test.ts",
    "folder-closes-mid-switch.test.ts",
    "gone-skill.test.ts",
    "panel-interactions.test.ts",
    "plugin-parts.test.ts",
    "same-name-skill.test.ts",
    "skill-switch-presence-formal.test.ts",
    "staged-transactions.test.ts",
    "unopened-folder.test.ts",
    "unreadable-pack-settings.test.ts",
    "unreadable-skill.test.ts",
  ]);
  const prioritize = relative(cwd, dir) === "test";
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
    .map(({ name }) => join(prioritize && !early.has(name) ? "test" : dir, name))
    .sort();
  return { flags, files };
}

export function createdAgentFolders(home) {
  return DEFAULT_AGENT_ROOTS.filter((entry) => lstatSync(join(home, entry), { throwIfNoEntry: false }) !== undefined);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  let concurrency;
  try {
    concurrency = parseConcurrency(process.env.PACKDECK_TEST_CONCURRENCY);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  const { flags, files } = selectTestArgs(process.argv.slice(2));
  const cache = process.env.NODE_COMPILE_CACHE === undefined ? mkdtempSync(join(tmpdir(), "packdeck-compile-")) : undefined;
  const scratchHome = mkdtempSync(join(tmpdir(), "packdeck-test-home-"));
  try {
    if (process.platform === "win32") {
      mkdirSync(join(scratchHome, "AppData", "Local"), { recursive: true });
      mkdirSync(join(scratchHome, "AppData", "Roaming"), { recursive: true });
    }
    const env = testRunnerEnv(process.env, scratchHome, cache);
    const result = spawnSync(process.execPath, [
      "--experimental-strip-types", "--test", `--test-concurrency=${concurrency}`, ...flags, ...files,
    ], { stdio: "inherit", env });
    if (result.error) console.error(result.error.message);
    process.exitCode = result.status ?? 1;
    const written = createdAgentFolders(scratchHome);
    if (written.length > 0) {
      console.error(`Test run wrote to default agent folders under scratch HOME: ${written.join(", ")}`);
      process.exitCode = 1;
    }
  } finally {
    if (cache) rmSync(cache, { recursive: true, force: true });
    rmSync(scratchHome, { recursive: true, force: true });
  }
}
