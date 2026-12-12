import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function parseConcurrency(value) {
  if (value === undefined) return 4;
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error("PACKDECK_TEST_CONCURRENCY must be a whole number of at least 1");
  }
  return Number(value);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  let concurrency;
  try {
    concurrency = parseConcurrency(process.env.PACKDECK_TEST_CONCURRENCY);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  const files = readdirSync(import.meta.dirname, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
    .map((entry) => join(import.meta.dirname, entry.name))
    .sort();
  const cache = process.env.NODE_COMPILE_CACHE === undefined ? mkdtempSync(join(tmpdir(), "packdeck-compile-")) : undefined;
  try {
    const env = cache ? { ...process.env, NODE_COMPILE_CACHE: cache } : process.env;
    const result = spawnSync(process.execPath, [
      "--experimental-strip-types", "--test", `--test-concurrency=${concurrency}`, ...process.argv.slice(2), ...files,
    ], { stdio: "inherit", env });
    if (result.error) console.error(result.error.message);
    process.exitCode = result.status ?? 1;
  } finally {
    if (cache) rmSync(cache, { recursive: true, force: true });
  }
}
