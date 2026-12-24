import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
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
    env.LOCALAPPDATA = join(home, "AppData", "Local");
    env.APPDATA = join(home, "AppData", "Roaming");
  }
  if (cache) env.NODE_COMPILE_CACHE = cache;
  return env;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  let concurrency;
  try {
    concurrency = parseConcurrency(process.env.PACKDECK_TEST_CONCURRENCY);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  // Node sorts the CLI's expanded paths again. Absolute names sort before test/…
  // from the project root, letting the long suites start while short ones can
  // still fill the other slots. Order is only a hint, never a discovery filter.
  const early = new Set(["command-timeout.test.ts", "fetch-any-link.test.ts", "panel-interactions.test.ts", "plugin-parts.test.ts", "staged-transactions.test.ts"]);
  const prioritize = relative(process.cwd(), import.meta.dirname) === "test";
  const files = readdirSync(import.meta.dirname, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
    .map(({ name }) => join(prioritize && !early.has(name) ? "test" : import.meta.dirname, name))
    .sort();
  const cache = process.env.NODE_COMPILE_CACHE === undefined ? mkdtempSync(join(tmpdir(), "packdeck-compile-")) : undefined;
  const scratchHome = mkdtempSync(join(tmpdir(), "packdeck-test-home-"));
  try {
    if (process.platform === "win32") {
      mkdirSync(join(scratchHome, "AppData", "Local"), { recursive: true });
      mkdirSync(join(scratchHome, "AppData", "Roaming"), { recursive: true });
    }
    const env = testRunnerEnv(process.env, scratchHome, cache);
    const result = spawnSync(process.execPath, [
      "--experimental-strip-types", "--test", `--test-concurrency=${concurrency}`, ...process.argv.slice(2), ...files,
    ], { stdio: "inherit", env });
    if (result.error) console.error(result.error.message);
    process.exitCode = result.status ?? 1;
  } finally {
    if (cache) rmSync(cache, { recursive: true, force: true });
    rmSync(scratchHome, { recursive: true, force: true });
  }
}
