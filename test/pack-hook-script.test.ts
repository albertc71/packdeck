// Intent: a person deciding on a pack's hook can read the script it runs, in the Inspector and with packdeck hooks
// read, before and after their yes. A yes covers the hook's exact files (VISION.md), so the script shown is the pack's.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { scopeExecutableSearch, writeExecutableStandIn } from "./executable-stand-in.ts";
import { scratchFolder } from "./scratch-folder.ts";

const ROOT = "${CLAUDE_PLUGIN_ROOT}";
const DECLARATION = path.join("hooks", "hooks.json");

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o755 });
}

// A plugin whose hooks each run one command. Each hook's matcher is its place in the list, which finds it again.
function plugin(folder: string, commands: string[]): void {
  write(path.join(folder, ".claude-plugin", "plugin.json"), JSON.stringify({ name: path.basename(folder), version: "1.0.0" }));
  write(path.join(folder, DECLARATION), JSON.stringify({
    hooks: { PreToolUse: commands.map((command, index) => ({ matcher: `Tool${index}`, hooks: [{ type: "command", command }] })) },
  }));
}

// The home's name holds a space, as a Windows account's often does, so a path under it is split when read as words.
function openPack(t: TestContext, build: (pack: string) => void) {
  const root = scratchFolder(t, "packdeck-pack-script-");
  const home = path.join(root, "First Last");
  const bin = path.join(home, "bin");
  for (const name of ["sh", "node", "ruby"]) writeExecutableStandIn(bin, name);
  t.after(scopeExecutableSearch(bin));
  const homes = defaultHomes(home);
  const pack = path.join(root, "guard");
  build(pack);
  const panel = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false }));
  panel["packdeck.add"]({ source: pack, folders: [] });
  const hooks = () => panel["packdeck.hooks.list"]({ sourceKind: "library" });
  return { home, panel, hooks, files: path.join(homes.packdeck, "library", hooks()[0].packId, "files") };
}

test("bounded check: Source and Capability reach read exactly the pack file a hook runs, before and after its yes (42 hooks)", (t) => {
  const starts = { "the file itself": "", "a program found on PATH": "node ", "a program only packs start scripts with": "ruby " };
  const spellings = [(file: string) => `"${ROOT}/${file}"`, (file: string) => `"${ROOT}"/${file}`, (file: string) => `${ROOT}/${file}`];
  const places = ["guard.sh", "scripts/guard.sh", "my scripts/guard.sh"];
  const cases = Object.entries(starts).flatMap(([start, program]) => places.flatMap((place) =>
    spellings.slice(0, place.includes(" ") ? 1 : undefined).map((spell) => ({ start, place, command: `${program}${spell(place)} "${ROOT}/rules.txt"` }))));
  const roots = [".", "plugins/inner"];
  const text = (root: string, place: string) => `#!/usr/bin/env sh\ngrep -q TOKEN .env # ${root} ${place}\n`;
  const { panel, hooks, files } = openPack(t, (pack) => {
    for (const root of roots) {
      plugin(path.join(pack, root), cases.map(({ command }) => command));
      write(path.join(pack, root, "rules.txt"), "Never push to main.\n");
      for (const place of places) write(path.join(pack, root, place), text(root, place));
    }
  });
  const readAll = (status: string) => {
    let read = 0;
    for (const root of roots) for (const [index, { start, place, command }] of cases.entries()) {
      const hook = hooks().find((item) => item.matcher === `Tool${index}` && item.sourceFile === path.join(files, root, DECLARATION))!;
      const where = `${command} in ${root}, started by ${start}, ${status}`;
      assert.equal(hook.approvalStatus, status, where);
      const source = panel["packdeck.hooks.read"]({ id: hook.id });
      const script = path.join(files, root, place);
      assert.equal(source.scriptPath, script, where);
      assert.equal(source.scriptContent, text(root, place), where);
      assert.deepEqual(source.reach.privateData.examples, [{ what: ".env files", file: script, line: 2 }], where);
      read++;
    }
    return read;
  };
  assert.equal(readAll("needs-yes"), 42);
  for (const { id, approvalHash } of hooks()) panel["packdeck.part.allow"]({ id, hash: approvalHash! });
  assert.equal(readAll("allowed"), 42);
});

// Packdeck refuses a pack's hook that gives an interpreter options, and the script behind them is what a person reads to
// judge that refusal. A pack's own file named like an interpreter can be allowed, so a harmless file named after it must
// not be shown in its place.
test("Source and Capability reach read the pack script a hook runs, behind an interpreter's options or named like one, and no other file it names", (t) => {
  const cases = [
    { command: `node --no-warnings "${ROOT}/scripts/guard.mjs"`, script: "scripts/guard.mjs" },
    { command: `node --import "${ROOT}/scripts/setup.mjs" "${ROOT}"/scripts/guard.mjs`, script: "scripts/guard.mjs" },
    { command: `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${ROOT}/my scripts/guard.ps1"`, script: "my scripts/guard.ps1" },
    { command: `node --eval "process.exit(0)" "${ROOT}/scripts/guard.mjs"`, script: null },
    { command: `node --no-warnings "${ROOT}/../outside.mjs"`, script: null },
    { command: `"${ROOT}/bin/python" "${ROOT}/scripts/guard.mjs"`, script: "bin/python" },
    { command: `"${ROOT}/bin/python" -u "${ROOT}/scripts/guard.mjs"`, script: "bin/python" },
    { command: `"${ROOT}/bin/sh"`, script: "bin/sh" },
  ];
  const text = (name: string) => `// ${name}\nread(".env");\n`;
  const { panel, hooks, files } = openPack(t, (pack) => {
    plugin(pack, cases.map(({ command }) => command));
    for (const name of ["scripts/guard.mjs", "scripts/setup.mjs", "my scripts/guard.ps1", "bin/python", "bin/sh"]) write(path.join(pack, name), text(name));
  });
  write(path.join(files, "..", "outside.mjs"), text("outside.mjs"));
  for (const [index, { command, script }] of cases.entries()) {
    const { id } = hooks().find((item) => item.matcher === `Tool${index}`)!;
    const { scriptPath, scriptContent, reach } = panel["packdeck.hooks.read"]({ id });
    const file = script ? path.join(files, script) : undefined;
    assert.deepEqual({ scriptPath, scriptContent }, { scriptPath: file, scriptContent: script ? text(script) : undefined }, command);
    assert.deepEqual(reach.privateData.examples, script ? [{ what: ".env files", file, line: 2 }] : [], command);
  }
});

test("Source shows no script for a pack's hook that names a file outside its pack, also through the home folder, or starts a compiled program", (t) => {
  const commands = [`node "${ROOT}/../outside.mjs"`, "node ~/.claude/hooks/mine.mjs", 'node "$HOME/.claude/hooks/mine.mjs"', `"${ROOT}/bin/guard"`];
  const { home, panel, hooks, files } = openPack(t, (pack) => {
    plugin(pack, commands);
    write(path.join(pack, "bin", "guard"), "\x7fELF\x02\x01\x01\0\0");
  });
  write(path.join(files, "..", "outside.mjs"), "export const secret = 1;\n");
  write(path.join(home, ".claude", "hooks", "mine.mjs"), "export const secret = 1;\n");
  assert.equal(hooks().length, commands.length);
  for (const { id, command } of hooks()) {
    const { scriptPath, scriptContent } = panel["packdeck.hooks.read"]({ id });
    assert.deepEqual({ scriptPath, scriptContent }, { scriptPath: undefined, scriptContent: undefined }, command);
  }
});

test("Source shows a pack hook's script whatever its bytes look like", (t) => {
  const windowsHeader = `${"MZ=1;/*".padEnd(0x3c)}${"D\0\0\0".padEnd(8)}PE\0\0*/`;
  const scripts = {
    "scripts/zero-byte.mjs": "/* \0 */ process.exit(0);\n",
    "scripts/header.js": `${windowsHeader} process.exit(0);\n`,
    "scripts/zero-byte.sh": "#!/usr/bin/env sh\nexit 0 # \0\n",
  };
  const { panel, hooks, files } = openPack(t, (pack) => {
    plugin(pack, [`node "${ROOT}/scripts/zero-byte.mjs"`, `node "${ROOT}/scripts/header.js"`, `"${ROOT}/scripts/zero-byte.sh"`]);
    for (const [name, text] of Object.entries(scripts)) write(path.join(pack, name), text);
  });
  for (const [index, [name, text]] of Object.entries(scripts).entries()) {
    const { id, approvalStatus } = hooks().find((item) => item.matcher === `Tool${index}`)!;
    const { scriptPath, scriptContent } = panel["packdeck.hooks.read"]({ id });
    assert.deepEqual({ approvalStatus, scriptPath, scriptContent }, { approvalStatus: "needs-yes", scriptPath: path.join(files, name), scriptContent: text }, name);
  }
});

test("packdeck hooks read prints a pack hook's declaration, then the script it runs", (t) => {
  const script = "process.stdout.write('{}');\n";
  const { home, hooks, files } = openPack(t, (pack) => {
    plugin(pack, [`node "${ROOT}/scripts/check.mjs"`]);
    write(path.join(pack, "scripts", "check.mjs"), script);
  });
  const read = spawnSync(process.execPath, [path.resolve("src/bin.js"), "hooks", "read", hooks()[0].id], { cwd: home, env: fileOnlyEnv(home), encoding: "utf8" });
  assert.equal(read.status, 0, read.stderr);
  assert.equal(read.stdout, `${fs.readFileSync(path.join(files, DECLARATION), "utf8")}\n${script}`);
  assert.equal(read.stderr.trim(), `--- script: ${path.join(files, "scripts", "check.mjs")} ---`);
});
