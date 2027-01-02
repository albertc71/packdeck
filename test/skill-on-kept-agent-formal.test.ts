// Intent: when packdeck skill on is given one name and no agent, and an agent's own settings (such as Grok's
// ignore list, folder-name disabled entry, or an uncheckable Codex config) keep that skill off, the command names
// that agent and says why using the same wording as skill off (<name> was not switched for <agent(s)>: <reason>).
// Both the CLI and single-skill desktop switches share this reporting.
// Rule (bounded check): When packdeck skill on is given one installed or library skill name and no single agent
// (without a --harness all library-copy refusal), every found agent reading that skill either loads it afterward or is
// named with the reason its settings keep the skill off (<name> was not switched for <agent(s)>: <reason>); when no
// agent or library copy can be switched on and at least one agent's settings keep the skill off (every reader for
// --harness all), the command exits 1, names every such agent with its reason, never suggests --anyway, and changes
// nothing on disk.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { agentName } from "../src/harness-registry.ts";
import { homesFromEnv } from "../src/paths.ts";
import { loadSwitches } from "../src/store.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Importing the command file runs the command unless this is set, as the desktop app sets it.
(globalThis as { __packdeckDesktopCli?: boolean }).__packdeckDesktopCli = true;
const { runCli } = await import("../src/cli.ts");

const linkType = process.platform === "win32" ? "junction" : "dir";
const GROK_OFF = "Disabled in ~/.grok/config.toml";
const CODEX_DUP = "more than one Codex setting names this skill file";

function setup(t: TestContext, agents: readonly string[]) {
  const home = scratchFolder(t, "packdeck-skill-on-kept-");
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
    const dir = path.join(home, folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Runs ${name}.\n---\n\nCheck every rule first.\n`);
    return dir;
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
          try { entries.push([rel, fs.readFileSync(full, "utf8")]); } catch { entries.push([rel, "unreadable"]); }
        }
      }
    };
    walk(home);
    return entries;
  };
  return { home, packdeck, skill, read, codexOff, grokOff, files };
}

// Bounded check on the real CLI command: all 15 non-empty subsets of {codex, grok, copilot, cursor} reading
// ~/.agents/skills across every settings-off layout (plain control, Grok ignore, Grok folder-name disabled, Grok ignore
// beside nested-locked folder, Grok ignore beside linked-inside folder, Codex duplicate [[skills.config]], both Codex
// duplicate and Grok ignore beside a nested folder, quarantined skill restored while Grok ignores it, and closed
// subfolder beside Grok ignore where permissions apply), plus Codex built-in system skill with duplicate config across
// {codex} and {codex, kimi}.
test("bounded check: packdeck skill on with one name and no single agent names every agent whose settings keep it off", async (t) => {
  const pool = ["codex", "grok", "copilot", "cursor"] as const;
  const subsets = Array.from({ length: 2 ** pool.length - 1 }, (_, mask) => pool.filter((_, i) => (mask + 1) & (1 << i)));
  let commands = 0;

  for (const agents of subsets) {
    const { home, packdeck, skill, codexOff, grokOff, files } = setup(t, agents);
    const has = (id: typeof pool[number]) => agents.includes(id);

    skill(".agents/skills/plain");
    skill(".agents/skills/ignored");
    skill(".agents/skills/folder-disabled-dir", "folder-disabled");
    skill(".agents/skills/outer");
    skill(".agents/skills/outer/inner");
    skill(".agents/skills/suite");
    fs.symlinkSync(path.join(home, ".agents/skills/plain"), path.join(home, ".agents/skills/suite/related"), linkType);
    const codexDupDir = skill(".agents/skills/codex-dup");
    const bothDir = skill(".agents/skills/both-blocked");
    skill(".agents/skills/both-blocked/inner");
    skill(".agents/skills/qignored");

    if (has("grok")) {
      fs.writeFileSync(
        path.join(home, ".grok/config.toml"),
        '[skills]\nignore = ["ignored", "outer", "suite", "both-blocked", "qignored", "deploy"]\ndisabled = ["folder-disabled-dir"]\n',
      );
    }
    if (has("codex")) {
      const dupEntry = (dir: string) => {
        const md = path.join(dir, "SKILL.md");
        return `[[skills.config]]\npath = '${md}'\nenabled = false\n\n[[skills.config]]\npath = '${md}'\nenabled = false\n`;
      };
      fs.writeFileSync(path.join(home, ".codex/config.toml"), `${dupEntry(codexDupDir)}\n${dupEntry(bothDir)}`);
    }

    let reopen = () => {};
    if (!readsEverything) {
      const deployDir = skill(".agents/skills/deploy");
      const hosts = path.join(deployDir, "hosts");
      fs.mkdirSync(hosts);
      reopen = denyRead(hosts);
    }

    try {
      assert.equal((await packdeck("scan")).status, 0);

      type Spec = {
        name: string;
        folder: string;
        grokBlocked: boolean;
        codexBlocked: boolean;
        folderLocked: boolean;
        prepOff?: () => Promise<void>;
        expectRestoredFromQuarantine?: boolean;
      };

      const specs: Spec[] = [
        {
          name: "plain",
          folder: ".agents/skills/plain",
          grokBlocked: false,
          codexBlocked: false,
          folderLocked: false,
          prepOff: async () => { assert.equal((await packdeck("skill", "off", "plain")).status, 0); },
        },
        {
          name: "ignored",
          folder: ".agents/skills/ignored",
          grokBlocked: has("grok"),
          codexBlocked: false,
          folderLocked: false,
          prepOff: has("codex") ? async () => { assert.equal((await packdeck("skill", "off", "ignored", "--harness", "codex")).status, 0); } : undefined,
        },
        {
          name: "folder-disabled",
          folder: ".agents/skills/folder-disabled-dir",
          grokBlocked: has("grok"),
          codexBlocked: false,
          folderLocked: false,
        },
        {
          name: "outer",
          folder: ".agents/skills/outer",
          grokBlocked: has("grok"),
          codexBlocked: false,
          folderLocked: true,
        },
        {
          name: "suite",
          folder: ".agents/skills/suite",
          grokBlocked: has("grok"),
          codexBlocked: false,
          folderLocked: true,
        },
        {
          name: "codex-dup",
          folder: ".agents/skills/codex-dup",
          grokBlocked: false,
          codexBlocked: has("codex"),
          folderLocked: false,
        },
        {
          name: "both-blocked",
          folder: ".agents/skills/both-blocked",
          grokBlocked: has("grok"),
          codexBlocked: has("codex"),
          folderLocked: true,
        },
        ...((has("copilot") || has("cursor")) ? [{
          name: "qignored",
          folder: ".agents/skills/qignored",
          grokBlocked: has("grok"),
          codexBlocked: false,
          folderLocked: false,
          prepOff: async () => { assert.equal((await packdeck("skill", "off", "qignored")).status, 0); },
          expectRestoredFromQuarantine: true,
        }] : []),
        ...(!readsEverything ? [{
          name: "deploy",
          folder: ".agents/skills/deploy",
          grokBlocked: has("grok"),
          codexBlocked: false,
          folderLocked: true,
        }] : []),
      ];

      for (const spec of specs) {
        const expectedLines: string[] = [];
        if (spec.codexBlocked) expectedLines.push(`${spec.name} was not switched for ${agentName("codex")}: ${CODEX_DUP}.`);
        if (spec.grokBlocked) expectedLines.push(`${spec.name} was not switched for ${agentName("grok")}: ${GROK_OFF}.`);

        const toggleableCount = agents.filter((agent) => {
          if (spec.expectRestoredFromQuarantine) return true;
          if (agent === "codex") return !spec.codexBlocked;
          if (agent === "grok") return !spec.grokBlocked;
          return !spec.folderLocked;
        }).length;
        const alreadyOnCount = agents.filter((agent) => {
          if (spec.expectRestoredFromQuarantine) return false;
          if (agent === "codex") return !spec.codexBlocked;
          if (agent === "grok") return !spec.grokBlocked;
          return true;
        }).length;

        for (const harnessAll of [false, true]) {
          if (spec.prepOff) await spec.prepOff();
          const args = harnessAll ? ["skill", "on", spec.name, "--harness", "all"] : ["skill", "on", spec.name];
          const label = `agents=[${agents.join(",")}] packdeck ${args.join(" ")}`;
          const before = files();
          const res = await packdeck(...args);
          commands += 1;

          assert.doesNotMatch(res.stderr, /--anyway|off anyway/i, `${label}: ${res.stderr}`);
          assert.doesNotMatch(res.stdout, /--anyway|off anyway/i, `${label}: ${res.stdout}`);

          const expectRefuse = expectedLines.length > 0 && toggleableCount === 0 && (!harnessAll || alreadyOnCount === 0);
          if (expectRefuse) {
            assert.equal(res.status, 4, `${label}: expected refusal, got 0 (${res.stderr})`);
            assert.equal(res.stdout, "", label);
            assert.equal(res.stderr, expectedLines.map((line) => line.replace(/\.$/, "")).join("; "), label);
            assert.deepEqual(files(), before, `${label}: refusal changed disk`);
            continue;
          }

          assert.equal(res.status, 0, `${label}: ${res.stderr}`);
          assert.equal(fs.existsSync(path.join(home, spec.folder, "SKILL.md")), true, `${label}: folder present`);
          if (has("codex") && !spec.codexBlocked) assert.equal(codexOff().includes(spec.folder), false, `${label}: codex on`);
          if (has("grok") && !spec.grokBlocked) assert.equal(grokOff().includes(spec.name), false, `${label}: grok on`);
          const noticed = res.stderr.split("\n").filter((line) => line.includes(" was not switched for "));
          assert.deepEqual(noticed, expectedLines, `${label}: ${res.stderr}`);
        }
      }
    } finally {
      reopen();
    }
  }

  // Built-in Codex system skill with duplicate [[skills.config]]: Codex alone refuses naming Codex; with Kimi, plain
  // skill on refuses naming Codex only (not already-on Kimi), while --harness all exits 0 naming Codex.
  for (const agents of [["codex"], ["codex", "kimi"]] as const) {
    const { home, packdeck, skill, files } = setup(t, agents);
    const sysDir = skill(".codex/skills/.system/sys");
    const md = path.join(sysDir, "SKILL.md");
    fs.writeFileSync(path.join(home, ".codex/config.toml"), `[[skills.config]]\npath = '${md}'\nenabled = false\n\n[[skills.config]]\npath = '${md}'\nenabled = false\n`);
    assert.equal((await packdeck("scan")).status, 0);
    const before = files();

    const plain = await packdeck("skill", "on", "sys");
    commands += 1;
    assert.equal(plain.status, 4, `agents=[${agents.join(",")}] skill on sys`);
    assert.equal(plain.stderr, `sys was not switched for ${agentName("codex")}: ${CODEX_DUP}`);
    assert.deepEqual(files(), before);

    const all = await packdeck("skill", "on", "sys", "--harness", "all");
    commands += 1;
    if (agents.includes("kimi")) {
      assert.equal(all.status, 0, all.stderr);
      assert.deepEqual(
        all.stderr.split("\n").filter((line) => line.includes(" was not switched for ")),
        [`sys was not switched for ${agentName("codex")}: ${CODEX_DUP}.`],
      );
    } else {
      assert.equal(all.status, 4);
      assert.equal(all.stderr, `sys was not switched for ${agentName("codex")}: ${CODEX_DUP}`);
      assert.deepEqual(files(), before);
    }
  }

  assert.equal(commands, readsEverything ? 238 : 268);
});

test("packdeck skill on names Grok for multi-copy all-blocked --harness all, quarantined multi-copy, installed+library, and library-only skills", async (t) => {
  // 1. Two identical installed copies both ignored by Grok: both plain skill on and --harness all refuse naming Grok.
  {
    const { home, packdeck, skill, files } = setup(t, ["grok"]);
    fs.writeFileSync(path.join(home, ".grok/config.toml"), '[skills]\nignore = ["dup"]\n');
    skill(".agents/skills/dup");
    skill(".grok/skills/dup");
    assert.equal((await packdeck("scan")).status, 0);
    const before = files();
    for (const args of [["dup"], ["dup", "--harness", "all"]]) {
      const res = await packdeck("skill", "on", ...args);
      assert.equal(res.status, 4, args.join(" "));
      assert.equal(res.stderr, `dup was not switched for ${agentName("grok")}: ${GROK_OFF}`, args.join(" "));
      assert.deepEqual(files(), before, args.join(" "));
    }
  }

  // 2. Two identical installed copies where one is quarantined (Copilot + Grok) and Grok ignores the skill: restoring
  // exits 0 and names Grok Build terminal once.
  {
    const { home, packdeck, skill } = setup(t, ["grok", "copilot"]);
    fs.writeFileSync(path.join(home, ".grok/config.toml"), '[skills]\nignore = ["qdup"]\n');
    skill(".agents/skills/qdup");
    skill(".grok/skills/qdup");
    assert.equal((await packdeck("scan")).status, 0);
    assert.equal((await packdeck("skill", "off", "qdup", "--pack", "installed:agents")).status, 0);
    assert.equal(fs.existsSync(path.join(home, ".agents/skills/qdup")), false);
    const res = await packdeck("skill", "on", "qdup");
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.existsSync(path.join(home, ".agents/skills/qdup/SKILL.md")), true);
    assert.deepEqual(
      res.stderr.split("\n").filter((line) => line.includes(" was not switched for ")),
      [`qdup was not switched for ${agentName("grok")}: ${GROK_OFF}.`],
    );
  }

  // 3. One installed copy ignored by Grok beside an identical switched-off library copy: switches library copy on and names Grok.
  {
    const { home, packdeck, skill, read } = setup(t, ["claude", "grok"]);
    const grokBefore = '[skills]\nignore = ["combo"]\n';
    fs.writeFileSync(path.join(home, ".grok/config.toml"), grokBefore);
    skill(".agents/skills/combo");
    skill("team-pack/skills/combo");
    assert.equal((await packdeck("scan")).status, 0);
    assert.equal((await packdeck("add", path.join(home, "team-pack"))).status, 0);
    assert.equal((await packdeck("skill", "off", "combo", "--pack", "team-pack")).status, 0);
    assert.ok(loadSwitches(path.join(home, ".packdeck")).some((sw) => sw.packId === "team-pack" && sw.name === "combo" && !sw.enabled));

    const res = await packdeck("skill", "on", "combo");
    assert.equal(res.status, 0, res.stderr);
    assert.equal(loadSwitches(path.join(home, ".packdeck")).some((sw) => sw.packId === "team-pack" && sw.name === "combo" && !sw.enabled), false);
    assert.equal(read(".grok/config.toml"), grokBefore);
    assert.deepEqual(
      res.stderr.split("\n").filter((line) => line.includes(" was not switched for ")),
      [`combo was not switched for ${agentName("grok")}: ${GROK_OFF}.`],
    );
  }

  // 4. Library-only skills: Grok ignore and hand-written disabled both name Grok; Packdeck-owned disabled emits no notice.
  {
    const { home, packdeck, skill, read } = setup(t, ["claude", "grok"]);
    fs.writeFileSync(path.join(home, ".grok/config.toml"), '[skills]\nignore = ["libign"]\ndisabled = ["libhand"]\n');
    skill("team-pack/skills/libign");
    skill("team-pack/skills/libhand");
    skill("team-pack/skills/libown");
    assert.equal((await packdeck("add", path.join(home, "team-pack"))).status, 0);
    assert.equal((await packdeck("profile", "create", "Work")).status, 0);
    assert.equal((await packdeck("profile", "add", "Work", "--pack", "team-pack")).status, 0);
    assert.equal((await packdeck("on", "Work")).status, 0);
    for (const name of ["libign", "libhand", "libown"]) assert.equal((await packdeck("skill", "off", name)).status, 0);

    for (const name of ["libign", "libhand"]) {
      const on = await packdeck("skill", "on", name);
      assert.equal(on.status, 0, `${name}: ${on.stderr}`);
      assert.deepEqual(
        on.stderr.split("\n").filter((line) => line.includes(" was not switched for ")),
        [`${name} was not switched for ${agentName("grok")}: ${GROK_OFF}.`],
        name,
      );
    }
    assert.match(read(".grok/config.toml"), /ignore = \["libign"\]/);
    assert.match(read(".grok/config.toml"), /"libhand"/);

    const ownOn = await packdeck("skill", "on", "libown");
    assert.equal(ownOn.status, 0, ownOn.stderr);
    assert.deepEqual(ownOn.stderr.split("\n").filter((line) => line.includes(" was not switched for ")), []);
    assert.doesNotMatch(read(".grok/config.toml"), /"libown"/);
  }

  // 5. Library-only skill when Grok is absent, paused in Plugins, or blocked by a plain file: emits no Grok notice.
  {
    const { home, packdeck, skill } = setup(t, ["claude"]);
    skill("team-pack/skills/libonly");
    assert.equal((await packdeck("add", path.join(home, "team-pack"))).status, 0);
    assert.equal((await packdeck("skill", "off", "libonly")).status, 0);
    const on = await packdeck("skill", "on", "libonly");
    assert.equal(on.status, 0, on.stderr);
    assert.equal(fs.existsSync(path.join(home, ".grok")), false);
    assert.deepEqual(on.stderr.split("\n").filter((line) => line.includes(" was not switched for ")), []);
  }
  {
    const { home, packdeck, skill } = setup(t, ["claude", "grok"]);
    fs.writeFileSync(path.join(home, ".grok/config.toml"), '[skills]\nignore = ["pausedlib"]\n');
    skill("team-pack/skills/pausedlib");
    assert.equal((await packdeck("add", path.join(home, "team-pack"))).status, 0);
    assert.equal((await packdeck("plugins", "off", "agent:grok")).status, 0);
    const on = await packdeck("skill", "on", "pausedlib");
    assert.equal(on.status, 0, on.stderr);
    assert.deepEqual(on.stderr.split("\n").filter((line) => line.includes(" was not switched for ")), []);
  }
  {
    const { home, packdeck, skill } = setup(t, ["claude"]);
    fs.writeFileSync(path.join(home, ".grok"), "not a folder");
    skill("team-pack/skills/blockedlib");
    assert.equal((await packdeck("add", path.join(home, "team-pack"))).status, 0);
    const on = await packdeck("skill", "on", "blockedlib");
    assert.equal(on.status, 0, on.stderr);
    assert.deepEqual(on.stderr.split("\n").filter((line) => line.includes(" was not switched for ")), []);
  }
});

test("single-agent --harness stays scoped, skill on --anyway stays refused, and desktop single-skill engine calls report the same notice", async (t) => {
  const { home, packdeck, skill } = setup(t, ["claude", "codex", "grok", "copilot"]);
  fs.writeFileSync(path.join(home, ".grok/config.toml"), '[skills]\nignore = ["foo", "libfoo"]\n');
  const dupDir = skill(".agents/skills/codex-dup");
  const md = path.join(dupDir, "SKILL.md");
  fs.writeFileSync(path.join(home, ".codex/config.toml"), `[[skills.config]]\npath = '${md}'\nenabled = false\n\n[[skills.config]]\npath = '${md}'\nenabled = false\n`);
  skill(".agents/skills/foo");
  skill("team-pack/skills/libfoo");
  assert.equal((await packdeck("scan")).status, 0);
  assert.equal((await packdeck("add", path.join(home, "team-pack"))).status, 0);

  // Single-agent --harness refusals stay bare (no unrelated agents), and switching another agent prints no Grok notice.
  const grokOnly = await packdeck("skill", "on", "foo", "--harness", "grok");
  assert.equal(grokOnly.status, 4);
  assert.equal(grokOnly.stderr, GROK_OFF);

  const codexOnly = await packdeck("skill", "on", "codex-dup", "--harness", "codex");
  assert.equal(codexOnly.status, 4);
  assert.equal(codexOnly.stderr, CODEX_DUP);

  assert.equal((await packdeck("skill", "off", "foo", "--harness", "codex")).status, 0);
  const codexOn = await packdeck("skill", "on", "foo", "--harness", "codex");
  assert.equal(codexOn.status, 0, codexOn.stderr);
  assert.deepEqual(codexOn.stderr.split("\n").filter((line) => line.includes(" was not switched for ")), []);

  const anyway = await packdeck("skill", "on", "foo", "--anyway");
  assert.equal(anyway.status, 64);
  assert.equal(anyway.stderr, "--anyway goes with skill off");

  // Direct engine calls used by the desktop app's single-skill switches report the same line.
  assert.equal((await packdeck("skill", "off", "foo", "--harness", "copilot")).status, 0);
  assert.equal(fs.existsSync(path.join(home, ".agents/skills/foo")), false);
  const engine = openEngine({ home: path.join(home, ".packdeck"), homes: homesFromEnv(process.env), allowRoots: [home], registerWithCli: false });
  const restoredReport = engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "foo", enabled: true });
  assert.ok(restoredReport.effects.includes(`foo was not switched for ${agentName("grok")}: ${GROK_OFF}.`), restoredReport.effects.join("\n"));

  const libReport = engine.skillSwitch("libfoo", true, "team-pack");
  assert.ok(libReport.effects.includes(`libfoo was not switched for ${agentName("grok")}: ${GROK_OFF}.`), libReport.effects.join("\n"));
});

test("restoring a quarantined shared Claude skill with a custom-external override emits no false Claude notice", async (t) => {
  for (const mode of ["name-only", "user-invocable-only"] as const) {
    const { home, packdeck, skill, read } = setup(t, ["claude", "kimi"]);
    fs.writeFileSync(path.join(home, ".claude/settings.json"), JSON.stringify({ skillOverrides: { custom: mode } }));
    skill(".claude/skills/custom");
    assert.equal((await packdeck("scan")).status, 0);

    const off = await packdeck("skill", "off", "custom");
    assert.equal(off.status, 0, `${mode} off: ${off.stderr}`);
    assert.equal(fs.existsSync(path.join(home, ".claude/skills/custom")), false, `${mode}: folder quarantined`);

    const on = await packdeck("skill", "on", "custom");
    assert.equal(on.status, 0, `${mode} on: ${on.stderr}`);
    assert.equal(fs.existsSync(path.join(home, ".claude/skills/custom/SKILL.md")), true, `${mode}: folder restored`);
    assert.equal(JSON.parse(read(".claude/settings.json")).skillOverrides?.custom, mode, `${mode}: override restored`);
    assert.deepEqual(on.stderr.split("\n").filter((line) => line.includes(" was not switched for ")), [], `${mode}: ${on.stderr}`);
  }
});
