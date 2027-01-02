// Intent: a report that packdeck skill on naming one skill whose folder only links to another skill and that no agent
// can switch exited 1 suggesting --anyway, which only skill off takes, and described switching the skill off though it
// was on already.
// Rule (bounded check): Switching one skill on never suggests --anyway or a switch-off warning.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { homesFromEnv } from "../src/paths.ts";
import { LinkedSkillKept, PackdeckError, loadSwitches } from "../src/store.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Importing the command file runs the command unless this is set, as the desktop app sets it.
(globalThis as { __packdeckDesktopCli?: boolean }).__packdeckDesktopCli = true;
const { runCli } = await import("../src/cli.ts");

const linkType = process.platform === "win32" ? "junction" : "dir";

function setup(t: TestContext, agents = [".claude", ".codex", ".grok", ".copilot", ".cursor"]) {
  const home = scratchFolder(t, "packdeck-skill-on-locked-");
  const outside = { ...process.env };
  const use = (env: NodeJS.ProcessEnv) => {
    for (const name of Object.keys(process.env)) delete process.env[name];
    for (const [name, value] of Object.entries(env)) if (value !== undefined) process.env[name] = value;
  };
  t.after(() => use(outside));
  use({ ...fileOnlyEnv(home), PACKDECK_HOME: path.join(home, ".packdeck"), PACKDECK_GROK_SYSTEM_DIR: "" });
  for (const agent of agents) fs.mkdirSync(path.join(home, agent), { recursive: true });

  const skill = (folder: string, name = path.basename(folder)) => {
    const full = path.join(home, folder);
    fs.mkdirSync(full, { recursive: true });
    fs.writeFileSync(path.join(full, "SKILL.md"), `---\nname: ${name}\ndescription: Runs ${name}.\n---\n\nCheck every rule first.\n`);
    return full;
  };
  const link = (target: string, at: string) => {
    const dest = path.join(home, at);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.symlinkSync(path.join(home, target), dest, linkType);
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
  const files = () => fs.readdirSync(home, { recursive: true, withFileTypes: true })
    .map((entry) => path.join(entry.parentPath, entry.name)).sort()
    .map((file) => {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) return [path.relative(home, file), `link:${fs.readlinkSync(file)}`];
      if (!stat.isFile()) return [path.relative(home, file), "dir"];
      try { return [path.relative(home, file), fs.readFileSync(file, "utf8")]; }
      catch (error) { return [path.relative(home, file), `unreadable:${(error as NodeJS.ErrnoException).code}`]; }
    });
  // Successful switches always append a receipt to switch-receipts.json ("No agent settings files changed.");
  // refusals write nothing at all.
  const withoutReceipts = (list: ReturnType<typeof files>) => list.filter(([rel]) => rel !== ".packdeck/switch-receipts.json");
  const read = (file: string) => fs.existsSync(path.join(home, file)) ? fs.readFileSync(path.join(home, file), "utf8") : "";
  const off = () => ({
    codex: [...read(".codex/config.toml").matchAll(/^path = '(.*)'\nenabled = false$/gm)]
      .map((match) => path.relative(home, path.dirname(match[1])).replaceAll("\\", "/")).sort(),
    grok: [...(/^disabled = \[(.*)\]$/m.exec(read(".grok/config.toml"))?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1]).sort(),
  });
  const engine = () => openEngine({ home: path.join(home, ".packdeck"), homes: homesFromEnv(process.env), allowRoots: [home], registerWithCli: false });

  return { home, skill, link, packdeck, files, withoutReceipts, off, engine };
}

// Bounded check on the real command: every single-name packdeck skill on form across every lock kind (linked folder,
// nested skill, link target, built-in system skill, shared folder with switchable + linked agents, shared folder with
// Codex switchable + Grok ignore + linked agents, mixed linked + Grok ignore, installed linked + library copy, and
// unreadable SKILL.md), with every combination of --harness (none, all, each reader), --pack (none, installed pack) and
// --path (none, relative path).
test("bounded check: Switching one skill on never suggests --anyway or a switch-off warning.", async (t) => {
  const { home, skill, link, packdeck, files, withoutReceipts, off } = setup(t);
  fs.writeFileSync(path.join(home, ".grok/config.toml"), '[skills]\nignore = ["mixed", "partial"]\n');

  skill(".copilot/skills/lint");
  skill(".copilot/skills/suite");
  link(".copilot/skills/lint", ".copilot/skills/suite/related");
  skill(".copilot/skills/bundle");
  skill(".copilot/skills/bundle/part");
  skill(".copilot/skills/target");
  link(".copilot/skills/target", ".cursor/skills/target-link");
  skill(".cursor/skills-cursor/sys");
  skill(".agents/skills/plain");
  skill(".agents/skills/shared");
  link(".agents/skills/plain", ".agents/skills/shared/related");
  skill(".agents/skills/partial");
  link(".agents/skills/plain", ".agents/skills/partial/related");
  skill(".cursor/skills/cursor-plain");
  skill(".cursor/skills/mixed");
  link(".cursor/skills/cursor-plain", ".cursor/skills/mixed/related");
  skill(".copilot/skills/hybrid");
  link(".copilot/skills/lint", ".copilot/skills/hybrid/related");
  skill("team-pack/skills/hybrid");
  const shutFile = path.join(skill(".copilot/skills/shut"), "SKILL.md");

  for (const words of [["scan"], ["add", path.join(home, "team-pack")]]) {
    assert.equal((await packdeck(...words)).status, 0);
  }
  const allowShut = readsEverything ? () => {} : denyRead(shutFile);
  try {
    if (!readsEverything) {
      // Scan once while unreadable so the inventory matches the unreadable state before snapshots.
      assert.equal((await packdeck("scan")).status, 0);
    }

  type CaseSpec = {
    name: string;
    pack: string;
    relPath: string;
    readers: string[];
    inLibrary?: boolean;
    grokIgnored?: boolean;
    hasSwitchable?: boolean;
    unreadable?: boolean;
    turnOff?: () => Promise<void>;
    assertOn?: (startOff: boolean, harness?: string, pack?: string, relPath?: string) => void;
  };

  const cases: CaseSpec[] = [
    { name: "suite", pack: "installed:copilot", relPath: "suite", readers: ["copilot"] },
    { name: "bundle", pack: "installed:copilot", relPath: "bundle", readers: ["copilot"] },
    { name: "target", pack: "installed:copilot", relPath: "target", readers: ["copilot"] },
    { name: "sys", pack: "installed:cursor-system", relPath: "sys", readers: ["cursor"] },
    {
      name: "shared",
      pack: "installed:agents",
      relPath: "shared",
      readers: ["codex", "grok", "copilot", "cursor"],
      hasSwitchable: true,
      turnOff: async () => {
        assert.equal((await packdeck("skill", "off", "shared", "--harness", "codex")).status, 0);
        assert.equal((await packdeck("skill", "off", "shared", "--harness", "grok")).status, 0);
      },
      assertOn: (startOff, harness) => {
        const now = off();
        assert.equal(now.codex.includes(".agents/skills/shared"), startOff && Boolean(harness && harness !== "all" && harness !== "codex"));
        assert.equal(now.grok.includes("shared"), startOff && Boolean(harness && harness !== "all" && harness !== "grok"));
      },
    },
    {
      name: "partial",
      pack: "installed:agents",
      relPath: "partial",
      readers: ["codex", "grok", "copilot", "cursor"],
      grokIgnored: true,
      hasSwitchable: true,
      turnOff: async () => {
        assert.equal((await packdeck("skill", "off", "partial", "--harness", "codex")).status, 0);
      },
      assertOn: (startOff, harness) => {
        const now = off();
        assert.equal(now.codex.includes(".agents/skills/partial"), startOff && Boolean(harness && harness !== "all" && harness !== "codex"));
      },
    },
    { name: "mixed", pack: "installed:cursor", relPath: "mixed", readers: ["cursor", "grok"], grokIgnored: true },
    {
      name: "hybrid",
      pack: "installed:copilot",
      relPath: "hybrid",
      readers: ["copilot"],
      inLibrary: true,
      turnOff: async () => {
        assert.equal((await packdeck("skill", "off", "hybrid", "--pack", "team-pack")).status, 0);
      },
      assertOn: (startOff, harness, pack, relPath) => {
        const libOff = loadSwitches(path.join(home, ".packdeck")).some((sw) => sw.packId === "team-pack" && sw.name === "hybrid" && !sw.enabled);
        assert.equal(libOff, startOff && Boolean(harness || pack || relPath), "hybrid library copy switches on only when neither --harness, --pack nor --path excludes it");
      },
    },
    ...(readsEverything ? [] : [{ name: "shut", pack: "installed:copilot", relPath: "shut", readers: ["copilot"], unreadable: true }]),
  ];

  let tried = 0;
  let succeeded = 0;
  let refused = 0;
  for (const spec of cases) {
    const harnesses = [undefined, "all", ...spec.readers];
    const packs = [undefined, spec.pack];
    const paths = [undefined, spec.relPath];
    const initialStates = spec.turnOff ? [false, true] : [false];

    for (const startOff of initialStates) {
      for (const harness of harnesses) {
        for (const pack of packs) {
          for (const relPath of paths) {
            if (startOff) await spec.turnOff!();
            const words = [
              "skill", "on", spec.name,
              ...(harness ? ["--harness", harness] : []),
              ...(pack ? ["--pack", pack] : []),
              ...(relPath ? ["--path", relPath] : []),
            ];
            const said = `packdeck ${words.join(" ")}${startOff ? " (from off)" : ""}`;
            const before = files();
            const result = await packdeck(...words);
            tried += 1;

            assert.doesNotMatch(result.stderr, /--anyway|off anyway/i, `${said}: ${result.stderr}`);
            assert.doesNotMatch(result.stdout, /--anyway|off anyway/i, `${said}: ${result.stdout}`);

            let expectedError: RegExp | undefined;
            if (spec.unreadable) {
              expectedError = new RegExp(`Packdeck could not read ${shutFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(`);
            } else if (spec.inLibrary && harness === "all" && !pack && !relPath) {
              expectedError = /^hybrid is also a library skill in team-pack, switched only by itself and without --harness all \(add --pack installed:copilot for the installed copy alone\); nothing was switched$/;
            } else if (spec.grokIgnored && harness === "grok") {
              expectedError = /^Disabled in ~\/\.grok\/config\.toml$/;
            } else if (spec.grokIgnored && !harness && !spec.hasSwitchable) {
              expectedError = new RegExp(`^${spec.name} was not switched for Grok Build terminal: Disabled in ~/\\.grok/config\\.toml$`);
            }

            if (expectedError) {
              refused += 1;
              assert.equal(result.status, spec.unreadable ? 1 : 4, `${said}: expected error, got status ${result.status}`);
              assert.equal(result.stdout, "", said);
              assert.match(result.stderr, expectedError, `${said}: ${result.stderr}`);
              assert.deepEqual(files(), before, `${said}: refusal changed disk`);
            } else {
              succeeded += 1;
              assert.equal(result.status, 0, `${said}: ${result.stderr}`);
              const notSwitched = result.stderr.split("\n").filter((line) => line.includes(" was not switched for "));
              const namesGrok = spec.grokIgnored && (harness === "all" || (!harness && spec.hasSwitchable));
              if (namesGrok) {
                assert.deepEqual(notSwitched, [`${spec.name} was not switched for Grok Build terminal: Disabled in ~/.grok/config.toml.`], said);
                if (!startOff && !spec.hasSwitchable) assert.deepEqual(withoutReceipts(files()), withoutReceipts(before), said);
                else spec.assertOn?.(startOff, harness, pack, relPath);
              } else if (!startOff) {
                assert.deepEqual(notSwitched, [], said);
                const lockedOnly = !spec.turnOff
                  && (spec.name !== "target" || Boolean(pack || relPath || harness === "copilot"));
                if (lockedOnly) assert.deepEqual(withoutReceipts(files()), withoutReceipts(before), `${said}: already-on locked skill changed disk`);
                else {
                  spec.assertOn?.(false, harness, pack, relPath);
                  const folder = spec.name === "shared" ? ".agents/skills/shared/SKILL.md"
                    : spec.name === "partial" ? ".agents/skills/partial/SKILL.md"
                    : spec.name === "hybrid" ? ".copilot/skills/hybrid/SKILL.md"
                    : ".copilot/skills/target/SKILL.md";
                  assert.equal(fs.existsSync(path.join(home, folder)), true, said);
                }
              } else {
                assert.deepEqual(notSwitched, [], said);
                spec.assertOn?.(true, harness, pack, relPath);
                // Put switchable copies back on so the next case starts clean.
                assert.equal((await packdeck("skill", "on", spec.name, ...(spec.inLibrary ? [] : ["--harness", "all"]))).status, 0);
              }
              if (startOff && namesGrok) {
                assert.equal((await packdeck("skill", "on", spec.name, "--harness", "all")).status, 0);
              }
            }
          }
        }
      }
    }
  }

  assert.equal(tried, readsEverything ? 184 : 196);
  assert.ok(succeeded > 0 && refused > 0);
  t.diagnostic(`${tried} command lines: ${succeeded} succeeded, ${refused} refused`);
  } finally {
    allowShut();
  }
});

test("engine switch-on routes never throw LinkedSkillKept and name only the blocking agent when another agent is off-external", (t) => {
  const { home, skill, link, engine: open } = setup(t, [".claude", ".grok", ".copilot", ".cursor"]);
  fs.writeFileSync(path.join(home, ".grok/config.toml"), '[skills]\nignore = ["mixed"]\n');
  skill(".copilot/skills/lint");
  skill(".copilot/skills/suite");
  link(".copilot/skills/lint", ".copilot/skills/suite/related");
  skill(".cursor/skills/plain");
  skill(".cursor/skills/mixed");
  link(".cursor/skills/plain", ".cursor/skills/mixed/related");
  const engine = open();
  engine.scan();

  assert.deepEqual(engine.toggleInstalledSkill({ packId: "installed:copilot", relativePath: "suite", enabled: true }).effects, []);
  assert.deepEqual(engine.toggleInstalledSkill({ packId: "installed:copilot", relativePath: "suite", harness: "copilot", enabled: true }).effects, []);
  assert.deepEqual(engine.skillSwitch("suite", true).effects, []);
  assert.deepEqual(engine.skillSwitch("suite", true, "installed:copilot", { harness: "copilot" }).effects, []);
  assert.deepEqual(engine.skillSwitchMany([{ packId: "installed:copilot", relativePath: "suite", name: "suite", harness: "copilot", enabled: true }]).effects, []);
  assert.deepEqual(engine.toggleInstalledMany({ items: [{ packId: "installed:copilot", relativePath: "suite", harness: "all" }], enabled: true }).effects, []);

  assert.deepEqual(engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "mixed", harness: "cursor", enabled: true }).effects, []);
  assert.deepEqual(engine.skillSwitchMany([{ packId: "installed:cursor", relativePath: "mixed", name: "mixed", harness: "cursor", enabled: true }]).effects, []);
  const checkGrokRefusal = (label: string, expected: string, fn: () => unknown) => {
    assert.throws(fn, (error: unknown) => {
      assert.ok(error instanceof PackdeckError, `${label}: expected PackdeckError`);
      assert.equal(error instanceof LinkedSkillKept, false, `${label}: must not throw LinkedSkillKept on enabled=true`);
      assert.equal(error.message, expected, label);
      return true;
    });
  };
  const namedGrok = "mixed was not switched for Grok Build terminal: Disabled in ~/.grok/config.toml";
  const bareGrok = "Disabled in ~/.grok/config.toml";
  checkGrokRefusal("toggleInstalledSkill(all)", namedGrok, () => engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "mixed", enabled: true }));
  checkGrokRefusal("toggleInstalledSkill(grok)", bareGrok, () => engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "mixed", harness: "grok", enabled: true }));
  checkGrokRefusal("skillSwitch(all)", namedGrok, () => engine.skillSwitch("mixed", true));
  checkGrokRefusal("skillSwitch(grok)", bareGrok, () => engine.skillSwitch("mixed", true, undefined, { harness: "grok" }));
  checkGrokRefusal("skillSwitchMany(grok)", bareGrok, () => engine.skillSwitchMany([{ packId: "installed:cursor", relativePath: "mixed", name: "mixed", harness: "grok", enabled: true }]));
  checkGrokRefusal("toggleInstalledMany(single item)", namedGrok, () => engine.toggleInstalledMany({ items: [{ packId: "installed:cursor", relativePath: "mixed", harness: "all" }], enabled: true }));
});

test("skill off still offers --anyway, restores via skill on and stays idempotent, while skill on --anyway and readerless skills stay refused", async (t) => {
  const { home, skill, link, packdeck, files, withoutReceipts, engine: open } = setup(t, [".copilot", ".cursor", ".grok"]);
  fs.writeFileSync(path.join(home, ".grok/config.toml"), '[skills]\nignore = ["mixed"]\n');
  skill(".copilot/skills/lint");
  const suiteDir = skill(".copilot/skills/suite");
  link(".copilot/skills/lint", ".copilot/skills/suite/related");
  skill(".cursor/skills/plain");
  const mixedDir = skill(".cursor/skills/mixed");
  link(".cursor/skills/plain", ".cursor/skills/mixed/related");
  const customRoot = path.join(home, "team-skills");
  skill("team-skills/other");
  skill("team-skills/custom-suite");
  link("team-skills/other", "team-skills/custom-suite/related");
  open().addCustomSkillRoot(customRoot);
  assert.equal((await packdeck("scan")).status, 0);

  for (const args of [["suite"], ["suite", "--harness", "copilot"], ["mixed"], ["mixed", "--harness", "cursor"]]) {
    const res = await packdeck("skill", "off", ...args);
    assert.equal(res.status, 4, args.join(" "));
    assert.match(res.stderr, /To do that, run the same command with --anyway\.$/, args.join(" "));
  }

  assert.equal((await packdeck("skill", "off", "suite", "--anyway")).status, 0);
  assert.equal(fs.existsSync(suiteDir), false);
  assert.equal((await packdeck("skill", "on", "suite")).status, 0);
  assert.equal(fs.existsSync(path.join(suiteDir, "related", "SKILL.md")), true);
  const beforeRepeat = withoutReceipts(files());
  const repeat = await packdeck("skill", "on", "suite");
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.equal(repeat.stderr, "");
  assert.deepEqual(withoutReceipts(files()), beforeRepeat);

  assert.equal((await packdeck("skill", "off", "mixed", "--anyway")).status, 0);
  assert.equal(fs.existsSync(mixedDir), false);
  const mixedRestored = await packdeck("skill", "on", "mixed");
  assert.equal(mixedRestored.status, 0, mixedRestored.stderr);
  assert.ok(mixedRestored.stderr.split("\n").includes("mixed was not switched for Grok Build terminal: Disabled in ~/.grok/config.toml."), mixedRestored.stderr);
  assert.equal(fs.existsSync(path.join(mixedDir, "related", "SKILL.md")), true);
  const mixedAgain = await packdeck("skill", "on", "mixed");
  assert.equal(mixedAgain.status, 4);
  assert.equal(mixedAgain.stderr, "mixed was not switched for Grok Build terminal: Disabled in ~/.grok/config.toml");

  const customOn = await packdeck("skill", "on", "custom-suite");
  assert.equal(customOn.status, 0, customOn.stderr);
  assert.equal(customOn.stderr, "");

  const withFlag = await packdeck("skill", "on", "suite", "--anyway");
  assert.equal(withFlag.status, 64);
  assert.equal(withFlag.stderr, "--anyway goes with skill off");

  const empty = setup(t, []);
  empty.skill(".agents/skills/ghost");
  assert.equal((await empty.packdeck("scan")).status, 0);
  const ghost = await empty.packdeck("skill", "on", "ghost");
  assert.equal(ghost.status, 4);
  assert.match(ghost.stderr, /^no agent Packdeck found on this computer reads ghost/);
});

test("packdeck skill off still offers --anyway beside an uncheckable Codex config, while skill on names the Codex error without --anyway", async (t) => {
  const { home, skill, link, packdeck, files } = setup(t, [".codex", ".copilot"]);
  skill(".agents/skills/plain");
  const suiteDir = skill(".agents/skills/suite");
  link(".agents/skills/plain", ".agents/skills/suite/related");
  const skillMd = path.join(suiteDir, "SKILL.md");
  fs.writeFileSync(
    path.join(home, ".codex/config.toml"),
    `[[skills.config]]\npath = '${skillMd}'\nenabled = true\n\n[[skills.config]]\npath = '${skillMd}'\nenabled = true\n`,
  );
  assert.equal((await packdeck("scan")).status, 0);

  const before = files();
  const offRefused = await packdeck("skill", "off", "suite");
  assert.equal(offRefused.status, 4);
  assert.match(offRefused.stderr, /^suite was not switched for Codex: more than one Codex setting names this skill file; suite was not switched for GitHub Copilot CLI: suite links to another skill \(plain\), so Packdeck leaves its folder in place\..*To do that, run the same command with --anyway\.$/);
  assert.deepEqual(files(), before);

  const onRefused = await packdeck("skill", "on", "suite");
  assert.equal(onRefused.status, 4);
  assert.equal(onRefused.stderr, "suite was not switched for Codex: more than one Codex setting names this skill file");
  assert.doesNotMatch(onRefused.stderr, /--anyway|off anyway/i);
  assert.deepEqual(files(), before);

  const offAnyway = await packdeck("skill", "off", "suite", "--anyway");
  assert.equal(offAnyway.status, 0, offAnyway.stderr);
  assert.equal(fs.existsSync(suiteDir), false);
  assert.equal((await packdeck("skill", "on", "suite", "--harness", "copilot")).status, 0);
  assert.equal(fs.existsSync(path.join(suiteDir, "related", "SKILL.md")), true);
});
