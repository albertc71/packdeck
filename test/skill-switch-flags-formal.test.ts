// Intent: a report that packdeck skill off tidy --agent codex exited 0 and switched tidy off for every agent, because the
// command passed over a flag it did not know. Such a flag must stop packdeck skill on or off, be named and change
// nothing, and the flags README.md lists must still switch what they name.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileOnlyEnv } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Importing the command file runs the command unless this is set, as the desktop app sets it.
(globalThis as { __packdeckDesktopCli?: boolean }).__packdeckDesktopCli = true;
const { runCli } = await import("../src/cli.ts");

// The command as a person runs it in a home where Codex and Grok Build both read ~/.agents/skills, and Codex alone reads
// the copy of review in ~/.codex/skills. The whole environment is replaced: a variable such as CODEX_HOME left from the
// outside would lead a switch to real settings.
function setup(t: TestContext) {
  const home = scratchFolder(t, "packdeck-skill-flags-");
  const outside = { ...process.env };
  const use = (env: NodeJS.ProcessEnv) => {
    for (const name of Object.keys(process.env)) delete process.env[name];
    for (const [name, value] of Object.entries(env)) if (value !== undefined) process.env[name] = value;
  };
  t.after(() => use(outside));
  use({ ...fileOnlyEnv(home), PACKDECK_HOME: path.join(home, ".packdeck"), PACKDECK_GROK_SYSTEM_DIR: "" });
  for (const agent of [".claude", ".codex", ".grok"]) fs.mkdirSync(path.join(home, agent));
  for (const folder of [".agents/skills/tidy", ".agents/skills/review", ".agents/skills/drafts/tidy", ".codex/skills/review"]) {
    const name = path.basename(folder);
    fs.mkdirSync(path.join(home, folder), { recursive: true });
    fs.writeFileSync(path.join(home, folder, "SKILL.md"), `---\nname: ${name}\ndescription: Used for ${name}.\n---\n\nRead the project's instructions first.\n`);
  }
  let out: string[] = [];
  let err: string[] = [];
  t.mock.method(console, "log", (line: string) => { out.push(line); });
  t.mock.method(console, "error", (line: string) => { err.push(line); });
  const packdeck = async (...words: string[]) => {
    out = [];
    err = [];
    return { status: await runCli(words), stdout: out.join("\n"), stderr: err.join("\n") };
  };
  const files = () => fs.readdirSync(home, { recursive: true, withFileTypes: true })
    .map((entry) => path.join(entry.parentPath, entry.name)).sort()
    .map((file) => [path.relative(home, file), fs.lstatSync(file).isFile() ? fs.readFileSync(file, "utf8") : null]);
  const read = (file: string) => fs.existsSync(path.join(home, file)) ? fs.readFileSync(path.join(home, file), "utf8") : "";
  // What each agent's own settings switch off: Codex by folder, Grok Build by name.
  const off = () => ({
    codex: [...read(".codex/config.toml").matchAll(/^path = '(.*)'\nenabled = false$/gm)]
      .map((match) => path.relative(home, path.dirname(match[1])).replaceAll("\\", "/")).sort(),
    grok: [...(/^disabled = \[(.*)\]$/m.exec(read(".grok/config.toml"))?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1]).sort(),
  });
  return { home, packdeck, files, off };
}

// Each word packdeck skill does not know, with how the refusal names it. The refusal also lists the flags the command
// takes, so finding --harness somewhere in it would not show that -harness or --harness=codex was named.
const UNKNOWN: Record<string, RegExp> = {
  "--agent": / does not take --agent;/,
  "--help": / does not take --help;/,
  "-harness": / does not take -harness;/,
  "--harness=codex": /^--harness takes its value as the next argument/,
};
const KNOWN = ["tidy", "codex", "--pack", "--harness", "--path", "--anyway"];

// Bounded check of one rule: whatever words follow packdeck skill on or off, a flag it does not know stops it, is the
// one named, and nothing on disk changes. Every line of up to four words is run, whether the flag stands before the
// name, after it or where another flag's value belongs.
test("packdeck skill on or off refuses a flag it does not know wherever it stands, names it and changes nothing", async (t) => {
  const { packdeck, files } = setup(t);
  assert.equal((await packdeck("scan")).status, 0);
  const before = files();
  const words = [...KNOWN, ...Object.keys(UNKNOWN)];
  let lines: string[][] = [[]];
  let refused = 0;
  for (let length = 1; length <= 4; length += 1) {
    lines = lines.flatMap((line) => words.map((word) => [...line, word]));
    for (const line of lines) {
      const unknown = line.find((word) => word in UNKNOWN);
      if (!unknown) continue;
      for (const which of ["on", "off"]) {
        const result = await packdeck("skill", which, ...line);
        const said = `packdeck skill ${which} ${line.join(" ")}`;
        assert.equal(result.status, 1, said);
        assert.match(result.stderr, UNKNOWN[unknown], said);
        assert.equal(result.stdout, "", said);
        refused += 1;
      }
    }
  }
  // Ten words in every order less the six known ones in every order, for one to four words, on and off.
  assert.equal(refused, 2 * ((10 + 100 + 1000 + 10000) - (6 + 36 + 216 + 1296)));
  assert.deepEqual(files(), before);
});

test("packdeck skill refuses a flag it does not know, or one without its value, before it makes a folder of its own", async (t) => {
  const { home, packdeck } = setup(t);
  assert.match((await packdeck("skill", "off", "tidy", "--agent", "codex")).stderr, UNKNOWN["--agent"]);
  for (const words of [["--harness"], ["--harness", ""], ["--harness", "--pack", "installed:agents"], ["--harness", "--anyway"]]) {
    const result = await packdeck("skill", "off", "tidy", ...words);
    assert.equal(result.status, 1, words.join(" "));
    assert.equal(result.stderr, "--harness needs a value", words.join(" "));
  }
  assert.equal(fs.existsSync(path.join(home, ".packdeck")), false);
});

test("packdeck skill switches the skills, agents, pack and folder its own flags name", async (t) => {
  const { packdeck, off } = setup(t);
  assert.equal((await packdeck("scan")).status, 0);
  const everything = ["skill", "on", "tidy", "review", "--harness", "all"];
  const [drafts, review, tidy, codexReview] = [".agents/skills/drafts/tidy", ".agents/skills/review", ".agents/skills/tidy", ".codex/skills/review"];
  const forms: Array<[string, { codex: string[]; grok: string[] }]> = [
    ["skill off review --harness codex", { codex: [review, codexReview], grok: [] }],
    ["skill off --harness grok review", { codex: [], grok: ["review"] }],
    ["skill off review --pack installed:agents --json", { codex: [review], grok: ["review"] }],
    ["skill off review --pack installed:codex", { codex: [codexReview], grok: [] }],
    ["skill off tidy --path drafts/tidy --harness codex", { codex: [drafts], grok: [] }],
    ["skill off tidy review --harness codex", { codex: [drafts, review, tidy, codexReview], grok: [] }],
    ["skill off tidy review --harness all", { codex: [drafts, review, tidy, codexReview], grok: ["review", "tidy"] }],
  ];
  for (const [line, expected] of forms) {
    const result = await packdeck(...line.split(" "));
    assert.equal(result.status, 0, `${line}: ${result.stderr}`);
    assert.deepEqual(off(), expected, line);
    assert.equal((await packdeck(...everything)).status, 0);
    assert.deepEqual(off(), { codex: [], grok: [] }, `on again after ${line}`);
  }
});
