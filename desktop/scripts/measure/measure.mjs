// Measures the real app's start, switch, memory and data sent at two versions in one run, taking turns.
// Usage: npm --prefix desktop run measure -- [--before <commit>] [--after <commit>] [--rounds <n>] [--skills <n>] [--json <file>]
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs, promisify } from "node:util";
import { folders } from "./library.mjs";
import { compareRounds, FEWEST_ROUNDS, table } from "./readings.mjs";
import { inside, sandbox } from "./sandbox.mjs";

const run = promisify(execFile);
const repository = fs.realpathSync(path.resolve(import.meta.dirname, "..", "..", ".."));
const locks = ["package-lock.json", "desktop/package-lock.json"];

const git = async (...args) => (await run("git", args, { cwd: repository, encoding: "utf8", maxBuffer: 1 << 26 })).stdout;

function wholeNumber(name, value, least) {
  if (!/^\d+$/.test(value) || Number(value) < least) throw new Error(`--${name} must be a whole number of at least ${least}`);
  return Number(value);
}

async function commit(name) {
  const id = (await git("rev-parse", "--verify", "--end-of-options", `${name}^{commit}`).catch(() => { throw new Error(`${name} is not a commit in this repository`); })).trim();
  return { id, label: `${id.slice(0, 8)}${id.startsWith(name) ? "" : ` (${name})`}` };
}

async function branchPoint() {
  return (await git("merge-base", "HEAD", "origin/main").catch(() => { throw new Error("There is no origin/main to compare with; name a commit with --before"); })).trim();
}

// Copies a version into the scratch folder, so building it never touches this checkout.
async function copyVersion(version, folder, signal) {
  fs.mkdirSync(folder);
  if (version.id) {
    const archive = `${folder}.tar`;
    await run("git", ["archive", "-o", archive, version.id], { cwd: repository, signal });
    await run("tar", ["-xf", archive, "-C", folder], { signal });
    fs.rmSync(archive);
    return;
  }
  for (const file of new Set((await git("ls-files", "-z", "--cached", "--others", "--exclude-standard")).split("\0"))) {
    const from = path.join(repository, file);
    // A linked node_modules is not covered by the ignore rule for the folder, and buildVersion supplies its own.
    if (!file || path.basename(file) === "node_modules" || !fs.existsSync(from)) continue;
    fs.cpSync(from, path.join(folder, file), { recursive: true, verbatimSymlinks: true });
  }
}

async function buildVersion(name, version, folder, signal) {
  await copyVersion(version, folder, signal);
  const read = (root, file) => fs.readFileSync(path.join(root, file), "utf8");
  if (locks.every((file) => read(folder, file) === read(repository, file))) {
    for (const part of ["", "desktop"]) fs.symlinkSync(path.join(repository, part, "node_modules"), path.join(folder, part, "node_modules"));
  } else {
    console.error(`The ${name} version has other dependencies; installing them for it`);
    for (const part of ["", "desktop"]) await run("npm", ["ci", "--no-audit", "--no-fund"], { cwd: path.join(folder, part), signal, maxBuffer: 1 << 26 });
  }
  await run(process.execPath, ["build.mjs"], { cwd: path.join(folder, "desktop"), signal, maxBuffer: 1 << 26 })
    .catch((error) => { throw new Error(`The ${name} version, ${version.label}, does not build:\n${error.stderr || error.message}`); });
}

async function main(signal) {
  const { values } = parseArgs({ options: { before: { type: "string" }, after: { type: "string" }, rounds: { type: "string", default: String(FEWEST_ROUNDS) }, skills: { type: "string", default: "200" }, json: { type: "string" } } });
  const rounds = wholeNumber("rounds", values.rounds, FEWEST_ROUNDS);
  const skills = wholeNumber("skills", values.skills, 1);
  if (process.platform !== "linux") throw new Error("The speed check runs only on Linux, where it can give the app a private display and home");
  if (!["", "desktop"].every((part) => fs.existsSync(path.join(repository, part, "node_modules")))) throw new Error("Run npm ci in the repository and in desktop first");
  await run("bwrap", ["--version"]).catch(() => { throw new Error("The speed check needs Bubblewrap (bwrap)"); });
  const versions = {
    before: await commit(values.before ?? await branchPoint()),
    after: values.after === undefined ? { label: "this checkout, with its uncommitted changes" } : await commit(values.after),
  };
  console.error(`before: ${versions.before.label}\nafter:  ${versions.after.label}`);

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-measure-"));
  try {
    const built = await Promise.allSettled(Object.entries(versions).map(([name, version]) => buildVersion(name, version, path.join(scratch, folders[name]), signal)));
    for (const { reason } of built) if (reason) throw reason;
    // Electron's package downloads its program the first time it is asked for, which the sandbox's missing network would
    // stop. One version at a time, since both can share one package.
    for (const name of Object.keys(versions)) await run(process.execPath, ["-e", 'require("electron")'], { cwd: path.join(scratch, folders[name], "desktop"), signal });
    const launcher = path.join(repository, "desktop", "scripts", "with-xvfb.sh");
    const kept = [repository, ...["", "desktop"].map((part) => path.join(repository, part, "node_modules"))];
    const child = spawn("bwrap", [...sandbox(scratch, kept), "sh", launcher, process.execPath, path.join(import.meta.dirname, "launches.mjs"), inside, String(rounds), String(skills)], { stdio: ["ignore", "inherit", "inherit"], signal });
    const [code] = await once(child, "exit");
    if (code !== 0) throw new Error("The speed check stopped before it had every reading, so it compares nothing");
    const readings = JSON.parse(fs.readFileSync(path.join(scratch, "readings.json"), "utf8"));
    const load = os.loadavg()[0];
    console.log(`\n${skills} made-up skills, ${rounds} rounds in turns, load ${load.toFixed(1)} on ${os.availableParallelism()} processors\n`);
    console.log(table(compareRounds(readings)));
    console.log("\nEach value is the median of its rounds. Lower or higher is said only when the rounds agree more than chance would allow 1 time in 20.");
    // npm runs this in desktop, whatever folder the person named the file from.
    if (values.json) fs.writeFileSync(path.resolve(process.env.INIT_CWD ?? "", values.json), `${JSON.stringify({ before: versions.before.label, after: versions.after.label, skills, load, rounds: readings }, null, 2)}\n`);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}

const stop = new AbortController();
for (const name of ["SIGINT", "SIGTERM"]) process.once(name, () => stop.abort());
try {
  await main(stop.signal);
} catch (error) {
  console.error(stop.signal.aborted ? "Stopped" : error.message);
  process.exitCode = 1;
}
