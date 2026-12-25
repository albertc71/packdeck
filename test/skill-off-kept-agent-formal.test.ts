// Intent: when packdeck skill off is given one name and no agent, and some agent keeps loading the skill because its
// folder has to stay, the command names that agent and the reason. Both the CLI and the desktop app's single-skill
// switch share this reporting.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { agentName } from "../src/harness-registry.ts";
import { homesFromEnv } from "../src/paths.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Importing the command file runs the command unless this is set, as the desktop app sets it.
(globalThis as { __packdeckDesktopCli?: boolean }).__packdeckDesktopCli = true;
const { runCli } = await import("../src/cli.ts");

const linkType = process.platform === "win32" ? "junction" : "dir";
const listFormat = new Intl.ListFormat("en-GB");

function setup(t: TestContext, agents: readonly string[]) {
  const home = scratchFolder(t, "packdeck-skill-kept-");
  const outside = { ...process.env };
  const use = (env: NodeJS.ProcessEnv) => {
    for (const name of Object.keys(process.env)) delete process.env[name];
    for (const [name, value] of Object.entries(env)) if (value !== undefined) process.env[name] = value;
  };
  t.after(() => use(outside));
  use({ ...fileOnlyEnv(home), PACKDECK_HOME: path.join(home, ".packdeck"), PACKDECK_GROK_SYSTEM_DIR: "" });
  const folders: Record<string, string> = {
    claude: ".claude",
    codex: ".codex",
    grok: ".grok",
    copilot: ".copilot",
    kimi: ".kimi",
    cursor: ".cursor",
  };
  for (const agent of agents) fs.mkdirSync(path.join(home, folders[agent]), { recursive: true });
  const skill = (folder: string, name = path.basename(folder)) => {
    fs.mkdirSync(path.join(home, folder), { recursive: true });
    fs.writeFileSync(path.join(home, folder, "SKILL.md"), `---\nname: ${name}\ndescription: Used for ${name}.\n---\n\nRead the project's instructions first.\n`);
  };
  let out: string[] = [];
  let err: string[] = [];
  t.mock.method(console, "log", (line: string) => { out.push(line); });
  t.mock.method(console, "error", (line: string) => { err.push(line); });
  const packdeck = async (...words: string[]) => {
    out = [];
    err = [];
    return { status: await runCli(words), stdout: out.join("\n"), stderr: err.join("\n") };
  };
  const read = (file: string) => fs.existsSync(path.join(home, file)) ? fs.readFileSync(path.join(home, file), "utf8") : "";
  const codexOff = () => [...read(".codex/config.toml").matchAll(/^path = '(.*)'\nenabled = false$/gm)]
    .map((match) => path.relative(home, path.dirname(match[1])).replaceAll("\\", "/")).sort();
  const grokOff = () => [...(/^disabled = \[(.*)\]$/m.exec(read(".grok/config.toml"))?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1]).sort();
  const files = () => {
    const entries: Array<[string, string | null]> = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(dir, entry.name);
        const rel = path.relative(home, full);
        if (entry.isSymbolicLink()) entries.push([rel, `->${fs.readlinkSync(full)}`]);
        else if (entry.isDirectory()) {
          entries.push([rel, null]);
          try { walk(full); } catch { entries.push([rel, "closed"]); }
        } else {
          entries.push([rel, fs.readFileSync(full, "utf8")]);
        }
      }
    };
    walk(home);
    return entries;
  };
  return { home, packdeck, skill, codexOff, grokOff, files };
}

// Bounded check of one rule on the real command function: when packdeck skill off is given one name and no agent, every
// agent found on the computer that loads the skill either ends up switched off or is named with the reason its folder
// had to stay; when no agent can switch the skill, the command exits 1, names every kept-on agent with its reason, and
// changes nothing on disk.
// Bound: all 15 non-empty subsets of {codex, grok, copilot, kimi} reading ~/.agents/skills across every folder-staying
// reason (plain control, nested skill, symlink target with and without --pack, folder linking to another skill with and
// without --anyway, and closed subfolder where permissions apply), plus Codex and Grok Build desktop built-in system
// skills, running off, repeat off and on.
test("packdeck skill off with one name and no agent names every kept-on agent and reason across every subset of agents and folder-staying reason", async (t) => {
  const pool = ["codex", "grok", "copilot", "kimi"] as const;
  const subsets = Array.from({ length: 2 ** pool.length - 1 }, (_, mask) => pool.filter((_, i) => (mask + 1) & (1 << i)));
  const configSet = new Set(["codex", "grok"]);
  let commands = 0;

  for (const agents of subsets) {
    const { home, packdeck, skill, codexOff, grokOff, files } = setup(t, agents);
    const configAgents = agents.filter((agent) => configSet.has(agent));
    const folderAgents = agents.filter((agent) => !configSet.has(agent));

    skill(".agents/skills/plain");
    skill(".agents/skills/outer");
    skill(".agents/skills/outer/inner");
    skill(".agents/skills/suite");
    fs.symlinkSync(path.join(home, ".agents/skills/plain"), path.join(home, ".agents/skills/suite/related"), linkType);

    // Put the symlink pointing to base in the first folder-only agent present (or claude if none) so base is always a link target.
    const linkHolder = folderAgents[0] ?? "claude";
    fs.mkdirSync(path.join(home, `.${linkHolder}/skills`), { recursive: true });
    skill(".agents/skills/base");
    fs.symlinkSync(path.join(home, ".agents/skills/base"), path.join(home, `.${linkHolder}/skills/linked`), linkType);
    const linkId = `installed:${linkHolder}:linked`;

    let reopen = () => {};
    let hostsPath = "";
    if (!readsEverything) {
      skill(".agents/skills/deploy");
      hostsPath = path.join(home, ".agents/skills/deploy/hosts");
      fs.mkdirSync(hostsPath);
      reopen = denyRead(hostsPath);
    }

    try {
      assert.equal((await packdeck("scan")).status, 0);
      const specs: Array<{
        name: string;
        folder: string;
        args: string[];
        onArgs: string[];
        stays: boolean;
        reason?: RegExp;
        exactReason?: string;
        expectMove?: boolean;
      }> = [
        { name: "plain", folder: ".agents/skills/plain", args: ["plain"], onArgs: ["plain"], stays: false, expectMove: folderAgents.length > 0 },
        { name: "outer", folder: ".agents/skills/outer", args: ["outer"], onArgs: ["outer"], stays: true, exactReason: "Contains nested skills; cannot quarantine" },
        { name: "base", folder: ".agents/skills/base", args: ["base", "--pack", "installed:agents"], onArgs: ["base", "--pack", "installed:agents"], stays: true, exactReason: `Targeted by linked skill (${linkId})` },
        // Without --pack, base resolves to both installed:agents:base and the symlink copy, taking toggleInstalledMany.
        ...(folderAgents.length > 0 ? [{ name: "base", folder: ".agents/skills/base", args: ["base"], onArgs: ["base"], stays: true, exactReason: `Targeted by linked skill (${linkId})` }] : []),
        { name: "suite", folder: ".agents/skills/suite", args: ["suite"], onArgs: ["suite"], stays: true, exactReason: "suite links to another skill (plain), so Packdeck leaves its folder in place" },
        { name: "suite", folder: ".agents/skills/suite", args: ["suite", "--anyway"], onArgs: ["suite"], stays: false, expectMove: folderAgents.length > 0 },
        ...(!readsEverything ? [{ name: "deploy", folder: ".agents/skills/deploy", args: ["deploy"], onArgs: ["deploy"], stays: true, reason: new RegExp(`^Packdeck could not open ${hostsPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\((?:EACCES|EPERM)\\), so it does not move the folder that holds it$`) }] : []),
      ];

      for (const spec of specs) {
        const label = `agents=[${agents.join(",")}] packdeck skill off ${spec.args.join(" ")}`;
        const keptAgents = spec.stays ? folderAgents : [];
        const canSwitchAny = configAgents.length > 0 || !spec.stays || (spec.name === "base" && !spec.args.includes("--pack") && folderAgents.length > 0);
        const before = files();
        const off = await packdeck("skill", "off", ...spec.args);
        commands += 1;

        if (!canSwitchAny) {
          assert.equal(off.status, 1, label);
          assert.equal(off.stdout, "", label);
          assert.deepEqual(files(), before, label);
          const expectedAgents = listFormat.format(keptAgents.map((id) => agentName(id)));
          const prefix = `${spec.name} was not switched for ${expectedAgents}: `;
          assert.ok(off.stderr.startsWith(prefix), `${label}: got ${off.stderr}`);
          const rest = off.stderr.slice(prefix.length);
          if (spec.name === "suite") {
            assert.ok(rest.startsWith(`${spec.exactReason}. Switching suite off anyway`), `${label}: ${off.stderr}`);
            assert.ok(rest.endsWith("To do that, run the same command with --anyway."), `${label}: ${off.stderr}`);
          } else {
            if (spec.exactReason) assert.equal(rest, spec.exactReason, label);
            if (spec.reason) assert.match(rest, spec.reason, label);
          }
          continue;
        }

        assert.equal(off.status, 0, `${label}: ${off.stderr}`);
        const folderExists = fs.existsSync(path.join(home, spec.folder, "SKILL.md"));
        assert.equal(folderExists, spec.stays || !spec.expectMove, `folder presence: ${label}`);
        const stillLoads = agents.filter((agent) =>
          folderExists && !(agent === "codex" && codexOff().includes(spec.folder)) && !(agent === "grok" && grokOff().includes(spec.name)),
        );
        assert.deepEqual(stillLoads, keptAgents, `agents still loading after off: ${label}`);

        const keptLines = off.stderr.split("\n").filter((line) => line.includes(" was not switched for "));
        if (keptAgents.length === 0) {
          assert.deepEqual(keptLines, [], `no kept-on line expected for ${label}: ${off.stderr}`);
        } else {
          const expectedAgents = listFormat.format(keptAgents.map((id) => agentName(id)));
          assert.equal(keptLines.length, 1, `${label}: ${off.stderr}`);
          const prefix = `${spec.name} was not switched for ${expectedAgents}: `;
          assert.ok(keptLines[0].startsWith(prefix), `${label}: got ${keptLines[0]}`);
          const detail = keptLines[0].slice(prefix.length).replace(/\.$/, "");
          if (spec.exactReason) assert.equal(detail, spec.exactReason, label);
          if (spec.reason) assert.match(detail, spec.reason, label);
        }

        // Repeat off while config agents are already off: must still name kept-on agents (except base without --pack,
        // where the first off quarantined the symlink itself so the second off can now quarantine base).
        if (keptAgents.length > 0 && !(spec.name === "base" && !spec.args.includes("--pack"))) {
          const again = await packdeck("skill", "off", ...spec.args);
          commands += 1;
          assert.equal(again.status, 0, `repeat ${label}: ${again.stderr}`);
          const againLines = again.stderr.split("\n").filter((line) => line.includes(" was not switched for "));
          assert.deepEqual(againLines, keptLines, `repeat ${label}`);
        }

        // Switch back on: no kept-on line, and every config agent and moved folder comes back.
        const on = await packdeck("skill", "on", ...spec.onArgs);
        commands += 1;
        assert.equal(on.status, 0, `on ${label}: ${on.stderr}`);
        assert.deepEqual(on.stderr.split("\n").filter((line) => line.includes(" was not switched for ")), [], `on ${label}: ${on.stderr}`);
        assert.ok(fs.existsSync(path.join(home, spec.folder, "SKILL.md")), `restored ${label}`);
        assert.deepEqual(codexOff(), [], `codex on ${label}`);
        assert.deepEqual(grokOff(), [], `grok on ${label}`);
      }
    } finally {
      reopen();
    }
  }

  // Built-in system skills: Codex's .system/sys (with Codex alone, and with Kimi Code CLI also reading ~/.codex/skills)
  // and Grok Build desktop's skills-cursor/builtin (where no agent has a config switch, so switching off refuses).
  for (const agents of [["codex"], ["codex", "kimi"]] as const) {
    const { home, packdeck, skill, codexOff } = setup(t, agents);
    skill(".codex/skills/.system/sys");
    assert.equal((await packdeck("scan")).status, 0);
    const label = `codex system skill agents=[${agents.join(",")}]`;
    const off = await packdeck("skill", "off", "sys");
    commands += 1;
    assert.equal(off.status, 0, `${label}: ${off.stderr}`);
    assert.deepEqual(codexOff(), [".codex/skills/.system/sys"], label);
    const keptLines = off.stderr.split("\n").filter((line) => line.includes(" was not switched for "));
    const expected = agents.includes("kimi") ? ["sys was not switched for Kimi Code CLI: Built-in system skill cannot be quarantined."] : [];
    assert.deepEqual(keptLines, expected, label);
    if (agents.includes("kimi")) {
      const again = await packdeck("skill", "off", "sys");
      commands += 1;
      assert.equal(again.status, 0, again.stderr);
      assert.deepEqual(again.stderr.split("\n").filter((line) => line.includes(" was not switched for ")), expected);
    }
    const on = await packdeck("skill", "on", "sys");
    commands += 1;
    assert.equal(on.status, 0, on.stderr);
    assert.deepEqual(on.stderr.split("\n").filter((line) => line.includes(" was not switched for ")), []);
    assert.ok(fs.existsSync(path.join(home, ".codex/skills/.system/sys/SKILL.md")));
  }
  {
    const { packdeck, skill, files } = setup(t, ["cursor"]);
    skill(".cursor/skills-cursor/builtin");
    assert.equal((await packdeck("scan")).status, 0);
    const before = files();
    const off = await packdeck("skill", "off", "builtin");
    commands += 1;
    assert.equal(off.status, 1);
    assert.equal(off.stderr, `builtin was not switched for ${agentName("cursor")}: Built-in system skill cannot be quarantined`);
    assert.deepEqual(files(), before);
  }

  assert.equal(commands, readsEverything ? 198 : 234);
});

test("packdeck skill off with one name names kept-on agents for multi-copy, library+installed, Claude symlink, and refuses when every copy is locked", async (t) => {
  const { home, packdeck, skill, codexOff, grokOff, files } = setup(t, ["claude", "codex", "grok", "copilot", "kimi"]);
  skill(".agents/skills/outer");
  skill(".agents/skills/outer/inner");
  skill(".codex/skills/outer");
  skill(".agents/skills/sharedlib");
  skill(".agents/skills/sharedlib/part");
  skill("team-pack/skills/sharedlib");
  skill(".copilot/skills/locked");
  skill(".copilot/skills/locked/part");
  skill(".kimi/skills/locked");
  skill(".kimi/skills/locked/part");
  skill(".copilot/skills/linkedpair");
  skill(".copilot/skills/other-c");
  fs.symlinkSync(path.join(home, ".copilot/skills/other-c"), path.join(home, ".copilot/skills/linkedpair/ref"), linkType);
  skill(".kimi/skills/linkedpair");
  skill(".kimi/skills/other-k");
  fs.symlinkSync(path.join(home, ".kimi/skills/other-k"), path.join(home, ".kimi/skills/linkedpair/ref"), linkType);
  skill(".copilot/skills/liblocked");
  skill(".copilot/skills/liblocked/part");
  skill(".kimi/skills/liblocked");
  skill(".kimi/skills/liblocked/part");
  skill("team-pack/skills/liblocked");
  // Claude Code switches by settings rather than moving the link, so the symlink keeps base in place across repeated offs.
  skill(".agents/skills/base");
  fs.mkdirSync(path.join(home, ".claude/skills"), { recursive: true });
  fs.symlinkSync(path.join(home, ".agents/skills/base"), path.join(home, ".claude/skills/linked"), linkType);

  assert.equal((await packdeck("scan")).status, 0);
  assert.equal((await packdeck("add", path.join(home, "team-pack"))).status, 0);

  const multi = await packdeck("skill", "off", "outer");
  assert.equal(multi.status, 0, multi.stderr);
  assert.deepEqual(
    multi.stderr.split("\n").filter((line) => line.includes(" was not switched for ")),
    ["outer was not switched for GitHub Copilot CLI and Kimi Code CLI: Contains nested skills; cannot quarantine."],
  );
  assert.ok(codexOff().includes(".agents/skills/outer") && codexOff().includes(".codex/skills/outer"));
  assert.ok(grokOff().includes("outer"));

  const withLib = await packdeck("skill", "off", "sharedlib");
  assert.equal(withLib.status, 0, withLib.stderr);
  assert.deepEqual(
    withLib.stderr.split("\n").filter((line) => line.includes(" was not switched for ")),
    ["sharedlib was not switched for GitHub Copilot CLI and Kimi Code CLI: Contains nested skills; cannot quarantine."],
  );
  assert.ok(codexOff().includes(".agents/skills/sharedlib"));

  const beforeLocked = files();
  for (const args of [["locked"], ["locked", "--harness", "all"]]) {
    const bothLocked = await packdeck("skill", "off", ...args);
    assert.equal(bothLocked.status, 1, bothLocked.stderr);
    assert.equal(bothLocked.stderr, "locked was not switched for GitHub Copilot CLI and Kimi Code CLI: Contains nested skills; cannot quarantine");
    assert.deepEqual(files(), beforeLocked);
  }

  // Two locked copies already on: skill on exits 0, changes no skill or agent file, and never suggests --anyway.
  const withoutReceipts = (list: ReturnType<typeof files>) => list.filter(([rel]) => rel !== ".packdeck/switch-receipts.json");
  for (const name of ["locked", "linkedpair"]) {
    const onLocked = await packdeck("skill", "on", name);
    assert.equal(onLocked.status, 0, `${name}: ${onLocked.stderr}`);
    assert.equal(onLocked.stderr, "", name);
  }
  assert.deepEqual(withoutReceipts(files()), withoutReceipts(beforeLocked));

  // Two locked installed copies beside an identical library copy: library copy still switches off and kept-on agents are named.
  const libLockedOff = await packdeck("skill", "off", "liblocked");
  assert.equal(libLockedOff.status, 0, libLockedOff.stderr);
  assert.deepEqual(
    libLockedOff.stderr.split("\n").filter((line) => line.includes(" was not switched for ")),
    ["liblocked was not switched for GitHub Copilot CLI and Kimi Code CLI: Contains nested skills; cannot quarantine."],
  );
  const switches = JSON.parse(fs.readFileSync(path.join(home, ".packdeck/switches.json"), "utf8")) as Array<{ packId: string; name: string; enabled: boolean }>;
  assert.ok(switches.some((item) => item.packId === "team-pack" && item.name === "liblocked" && item.enabled === false));
  const libLockedOn = await packdeck("skill", "on", "liblocked");
  assert.equal(libLockedOn.status, 0, libLockedOn.stderr);
  assert.deepEqual(libLockedOn.stderr.split("\n").filter((line) => line.includes(" was not switched for ")), []);

  for (let round = 0; round < 2; round += 1) {
    const linked = await packdeck("skill", "off", "base");
    assert.equal(linked.status, 0, linked.stderr);
    assert.deepEqual(
      linked.stderr.split("\n").filter((line) => line.includes(" was not switched for ")),
      ["base was not switched for GitHub Copilot CLI and Kimi Code CLI: Targeted by linked skill (installed:claude:linked)."],
    );
  }
});

test("packdeck skill off with Grok external ignore does not falsely name Grok and blames only the kept-on agent when nothing can switch", async (t) => {
  // Case A: Grok ignores outer externally + Codex can switch + Copilot keeps loading it.
  {
    const { home, packdeck, skill, codexOff } = setup(t, ["codex", "grok", "copilot"]);
    fs.writeFileSync(path.join(home, ".grok/config.toml"), '[skills]\nignore = ["outer"]\n');
    skill(".agents/skills/outer");
    skill(".agents/skills/outer/inner");
    assert.equal((await packdeck("scan")).status, 0);
    const res = await packdeck("skill", "off", "outer");
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(codexOff(), [".agents/skills/outer"]);
    assert.deepEqual(
      res.stderr.split("\n").filter((line) => line.includes(" was not switched for ")),
      ["outer was not switched for GitHub Copilot CLI: Contains nested skills; cannot quarantine."],
    );
  }

  // Case B: Grok ignores outer externally + Grok Build desktop keeps loading it (no agent can switch -> exits 1 naming desktop, not Grok).
  {
    const { home, packdeck, skill, files } = setup(t, ["grok", "cursor"]);
    fs.writeFileSync(path.join(home, ".grok/config.toml"), '[skills]\nignore = ["outer"]\n');
    skill(".cursor/skills/outer");
    skill(".cursor/skills/outer/inner");
    assert.equal((await packdeck("scan")).status, 0);
    const before = files();
    const res = await packdeck("skill", "off", "outer");
    assert.equal(res.status, 1, res.stderr);
    assert.equal(res.stderr, `outer was not switched for ${agentName("cursor")}: Contains nested skills; cannot quarantine`);
    assert.deepEqual(files(), before);
  }

  // Case C: Grok ignores two identical copies externally with no kept-on agent: skill off exits 0 and changes no skill or agent file.
  {
    const { home, packdeck, skill, files } = setup(t, ["grok"]);
    fs.writeFileSync(path.join(home, ".grok/config.toml"), '[skills]\nignore = ["muted"]\n');
    skill(".agents/skills/muted");
    skill(".grok/skills/muted");
    assert.equal((await packdeck("scan")).status, 0);
    const withoutReceipts = (list: ReturnType<typeof files>) => list.filter(([rel]) => rel !== ".packdeck/switch-receipts.json");
    const before = withoutReceipts(files());
    const res = await packdeck("skill", "off", "muted");
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, "");
    assert.deepEqual(withoutReceipts(files()), before);
  }
});

test("single-agent --harness switches do not print unrelated kept-on agents, and toggleInstalledSkill reports the same line for the desktop app", async (t) => {
  const { home, packdeck, skill } = setup(t, ["codex", "grok", "copilot"]);
  skill(".agents/skills/outer");
  skill(".agents/skills/outer/inner");
  assert.equal((await packdeck("scan")).status, 0);

  const codexOnly = await packdeck("skill", "off", "outer", "--harness", "codex");
  assert.equal(codexOnly.status, 0, codexOnly.stderr);
  assert.deepEqual(codexOnly.stderr.split("\n").filter((line) => line.includes(" was not switched for ")), []);

  const copilotOnly = await packdeck("skill", "off", "outer", "--harness", "copilot");
  assert.equal(copilotOnly.status, 1);
  assert.equal(copilotOnly.stderr, "Contains nested skills; cannot quarantine");

  const engine = openEngine({ home: path.join(home, ".packdeck"), homes: homesFromEnv(process.env), allowRoots: [home], registerWithCli: false });
  const offReport = engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "outer", enabled: false });
  assert.ok(offReport.effects.includes("outer was not switched for GitHub Copilot CLI: Contains nested skills; cannot quarantine."), offReport.effects.join("\n"));
  const onReport = engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "outer", enabled: true });
  assert.deepEqual(onReport.effects.filter((line) => line.includes(" was not switched for ")), []);
});
