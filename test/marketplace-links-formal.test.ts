// Intent: PACK-1832 — an ordinary profile switch and its rollback refuse links below the Packdeck home before
// creating, overwriting or clearing generated marketplace files and plugin trees, leaving the linked targets
// untouched. VISION.md: Packdeck changes only what it can match to its own record.
//
// Rule (bounded check):
// - Pre-existing links: across all 3 home layouts (plain home, linked parent, linked home), both starting states
//   (fresh switch, existing published), all 10 generated marketplace/plugin/staging positions below Packdeck home,
//   and both target kinds (existing target with sentinels, missing target), an ordinary switch refuses the link
//   before creating, overwriting or clearing anything through it, leaving the link and target untouched.
// - Pre-rollback links: across all 3 home layouts, all 10 positions and both target kinds, plus plain-home mid-rollback,
//   multi-profile failure and unchanged-plugin rollback cases, rollback refuses links below Packdeck home without
//   touching linked targets, while clean rollback still restores the prior plugin.
// - Mid-switch swaps: in a plain home across 9 named synchronous swaps during writeMarketplace and writeProfilePlugin,
//   the switch refuses the newly linked path without modifying the linked target (including staging cleanup).
// - writeProfilePlugins callers: grants and quarantine rollback refuse links below Packdeck home, while taking back a
//   yes leaves and names each linked plugin and still strips the withdrawn part from every plain plugin.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { PackdeckError } from "../src/store.ts";
import type { Homes } from "../src/types.ts";
import { installStandIns } from "./agent-env.ts";
import { canLinkFiles, contents } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

installStandIns("echo");

type HomeLayout = "plain home" | "linked parent" | "linked home";
type TargetKind = "existing target" | "dangling target";
type StartState = "fresh switch" | "existing published";

interface LinkPosition {
  rel: string;
  kind: "dir" | "file";
}

const POSITIONS: readonly LinkPosition[] = [
  { rel: "generated", kind: "dir" },
  { rel: "generated/marketplace", kind: "dir" },
  { rel: "generated/marketplace/.claude-plugin", kind: "dir" },
  { rel: "generated/marketplace/.claude-plugin/marketplace.json", kind: "file" },
  { rel: "generated/marketplace/.agents", kind: "dir" },
  { rel: "generated/marketplace/.agents/plugins", kind: "dir" },
  { rel: "generated/marketplace/.agents/plugins/marketplace.json", kind: "file" },
  { rel: "generated/marketplace/plugins", kind: "dir" },
  { rel: "generated/marketplace/plugins/pd-work", kind: "dir" },
  { rel: "generated/marketplace/plugins/pd-work.next", kind: "dir" },
];

const LAYOUTS: readonly HomeLayout[] = ["plain home", "linked parent", "linked home"];
const STARTS: readonly StartState[] = ["fresh switch", "existing published"];
const TARGETS: readonly TargetKind[] = ["existing target", "dangling target"];

function writeFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function makePack(dir: string, skillName: string, body: string, withHook = false): void {
  writeFile(path.join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: skillName, version: "1.0.0" }) + "\n");
  writeFile(
    path.join(dir, "skills", skillName, "SKILL.md"),
    `---\nname: ${skillName}\ndescription: ${skillName} helper\n---\n\n${body}\n`,
  );
  if (withHook) {
    writeFile(
      path.join(dir, "hooks", "hooks.json"),
      JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "echo ok" }] }] } }) + "\n",
    );
  }
}

function makeFixture(
  t: TestContext,
  layout: HomeLayout,
  options: { beforeWrite?: (file: string, homes: Homes) => void; extraProfile?: string; withHook?: boolean } = {},
) {
  const root = scratchFolder(t, "packdeck-market-links-");
  let userHome = path.join(root, "home");
  let homes: Homes;
  let realPackdeck: string;
  if (layout === "plain home") {
    homes = defaultHomes(userHome);
    realPackdeck = homes.packdeck;
  } else if (layout === "linked parent") {
    const realParent = path.join(root, "real-parent");
    fs.mkdirSync(realParent, { recursive: true });
    userHome = path.join(root, "linked-parent");
    fs.symlinkSync(realParent, userHome, "junction");
    homes = defaultHomes(userHome);
    realPackdeck = path.join(realParent, ".packdeck");
  } else {
    fs.mkdirSync(userHome, { recursive: true });
    realPackdeck = path.join(root, "real-packdeck");
    fs.mkdirSync(realPackdeck, { recursive: true });
    homes = defaultHomes(userHome);
    fs.symlinkSync(realPackdeck, homes.packdeck, "junction");
  }
  for (const dir of [homes.claude, homes.codex]) fs.mkdirSync(dir, { recursive: true });
  writeFile(path.join(homes.claude, "settings.json"), "{}\n");
  writeFile(path.join(homes.codex, "config.toml"), "# codex\n");
  let armed = false;
  const engine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [root],
    registerWithCli: false,
    beforeWrite: options.beforeWrite ? (file) => { if (armed) options.beforeWrite!(file, homes); } : undefined,
  });
  const packA = path.join(root, "pack-alpha");
  const packB = path.join(root, "pack-beta");
  makePack(packA, "alpha", "Alpha body.", options.withHook);
  makePack(packB, "beta", "Beta body.");
  const idA = engine.add(packA).id;
  const idB = engine.add(packB).id;
  engine.createProfile("Work");
  engine.addToProfile("Work", idA);
  if (options.extraProfile) {
    engine.createProfile(options.extraProfile);
    engine.addToProfile(options.extraProfile, idA);
  }
  return { root, homes, realPackdeck, engine, idA, idB, arm: () => { armed = true; } };
}

// Seeds a separate library target with sentinel files at every path that following a link at `pos` could hit.
function seedSentinelTarget(root: string, pos: LinkPosition, targetKind: TargetKind, tag: string): { target: string; sentinelRoot: string } {
  const sentinelRoot = path.join(root, `other-${tag}`);
  if (targetKind === "dangling target") {
    return { target: path.join(sentinelRoot, "missing-target"), sentinelRoot };
  }
  if (pos.kind === "file") {
    const target = path.join(sentinelRoot, "sentinel-manifest.json");
    writeFile(target, JSON.stringify({ sentinel: tag, keep: true }) + "\n");
    return { target, sentinelRoot };
  }
  const target = path.join(sentinelRoot, "linked-dir");
  fs.mkdirSync(target, { recursive: true });
  writeFile(path.join(target, "SENTINEL.md"), `sentinel ${tag}\n`);
  if (pos.rel === "generated") {
    writeFile(path.join(target, "marketplace", ".claude-plugin", "marketplace.json"), `{"sentinel":"${tag}-claude"}\n`);
    writeFile(path.join(target, "marketplace", ".agents", "plugins", "marketplace.json"), `{"sentinel":"${tag}-codex"}\n`);
    writeFile(path.join(target, "marketplace", "plugins", "pd-work", "SENTINEL.md"), `other pd-work ${tag}\n`);
    writeFile(path.join(target, "marketplace", "plugins", "pd-work.next", "SENTINEL.md"), `other pd-work.next ${tag}\n`);
  } else if (pos.rel === "generated/marketplace") {
    writeFile(path.join(target, ".claude-plugin", "marketplace.json"), `{"sentinel":"${tag}-claude"}\n`);
    writeFile(path.join(target, ".agents", "plugins", "marketplace.json"), `{"sentinel":"${tag}-codex"}\n`);
    writeFile(path.join(target, "plugins", "pd-work", "SENTINEL.md"), `other pd-work ${tag}\n`);
    writeFile(path.join(target, "plugins", "pd-work.next", "SENTINEL.md"), `other pd-work.next ${tag}\n`);
  } else if (pos.rel === "generated/marketplace/.claude-plugin" || pos.rel === "generated/marketplace/.agents/plugins") {
    writeFile(path.join(target, "marketplace.json"), `{"sentinel":"${tag}-manifest"}\n`);
  } else if (pos.rel === "generated/marketplace/.agents") {
    writeFile(path.join(target, "plugins", "marketplace.json"), `{"sentinel":"${tag}-codex"}\n`);
  } else if (pos.rel === "generated/marketplace/plugins") {
    writeFile(path.join(target, "pd-work", "SENTINEL.md"), `other pd-work ${tag}\n`);
    writeFile(path.join(target, "pd-work.next", "SENTINEL.md"), `other pd-work.next ${tag}\n`);
    writeFile(path.join(target, "pd-extra", "SENTINEL.md"), `other pd-extra ${tag}\n`);
  }
  return { target, sentinelRoot };
}

function placeLink(realPackdeck: string, pos: LinkPosition, target: string): string {
  const linkPath = path.join(realPackdeck, ...pos.rel.split("/"));
  fs.rmSync(linkPath, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(target, linkPath, pos.kind === "file" ? "file" : "junction");
  return linkPath;
}

function snapshotTarget(sentinelRoot: string, target: string, targetKind: TargetKind): string[] | null {
  if (targetKind === "dangling target") return fs.lstatSync(target, { throwIfNoEntry: false }) ? ["EXISTS"] : null;
  return contents(sentinelRoot);
}

function snapshotGenerated(realPackdeck: string): string[] {
  return contents(realPackdeck).filter((line) => line === "generated/" || line.startsWith("generated/") || line.startsWith("generated\\") || line.startsWith("generated -> "));
}

test("bounded check: ordinary profile switches refuse every pre-existing link below Packdeck home across all home layouts and target kinds", (t) => {
  const probeDir = scratchFolder(t, "packdeck-probe-");
  const fileLinks = canLinkFiles(t, probeDir);
  let cases = 0;

  for (const layout of LAYOUTS) {
    // Positive control: a plain home, linked parent, or linked home with no links below it switches cleanly.
    const clean = makeFixture(t, layout);
    clean.engine.on("Work");
    assert.ok(fs.existsSync(path.join(clean.realPackdeck, "generated", "marketplace", ".claude-plugin", "marketplace.json")), `${layout}: claude manifest created`);
    assert.ok(fs.existsSync(path.join(clean.realPackdeck, "generated", "marketplace", ".agents", "plugins", "marketplace.json")), `${layout}: codex manifest created`);
    assert.ok(fs.existsSync(path.join(clean.realPackdeck, "generated", "marketplace", "plugins", "pd-work", "skills", "alpha", "SKILL.md")), `${layout}: plugin created`);
    clean.engine.addToProfile("Work", clean.idB);
    assert.ok(fs.existsSync(path.join(clean.realPackdeck, "generated", "marketplace", "plugins", "pd-work", "skills", "beta", "SKILL.md")), `${layout}: plugin updated`);
    if (layout === "plain home") {
      // A stray plain file (not a link) at a plugin or .next slot is still replaced, matching main.
      const pluginDir = path.join(clean.realPackdeck, "generated", "marketplace", "plugins", "pd-work");
      fs.rmSync(pluginDir, { recursive: true, force: true });
      fs.writeFileSync(pluginDir, "stray file\n");
      fs.writeFileSync(`${pluginDir}.next`, "stray staging file\n");
      clean.engine.off("Work");
      assert.ok(fs.lstatSync(pluginDir).isDirectory(), "stray plain file at plugin slot is replaced");
      assert.equal(fs.existsSync(`${pluginDir}.next`), false, "stray plain file at staging slot is cleared");
    } else {
      clean.engine.off("Work");
    }

    for (const start of STARTS) {
      for (const pos of POSITIONS) {
        if (pos.kind === "file" && !fileLinks) continue;
        for (const targetKind of TARGETS) {
          const label = `${layout} | ${start} | ${pos.rel} | ${targetKind}`;
          const f = makeFixture(t, layout);
          if (start === "existing published") f.engine.on("Work");
          const { target, sentinelRoot } = seedSentinelTarget(f.root, pos, targetKind, `${cases}`);
          const linkPath = placeLink(f.realPackdeck, pos, target);
          const beforeTarget = snapshotTarget(sentinelRoot, target, targetKind);
          const beforeGenerated = snapshotGenerated(f.realPackdeck);
          const beforeProfiles = fs.readFileSync(path.join(f.realPackdeck, "profiles.json"), "utf8");

          const fresh = () => openEngine({ home: f.homes.packdeck, homes: f.homes, allowRoots: [f.root], registerWithCli: false });
          for (const [opened, runEngine] of [["open engine", f.engine], ...(pos.rel === "generated" && start === "fresh switch" ? [["fresh engine", fresh()] as const] : [])] as const) {
            assert.throws(
              () => (start === "fresh switch" ? runEngine.on("Work") : runEngine.addToProfile("Work", f.idB)),
              (error) => error instanceof PackdeckError && /reached through a link/.test(error.message),
              `${label} (${opened}): switch is refused`,
            );
          }

          assert.ok(fs.lstatSync(linkPath, { throwIfNoEntry: false })?.isSymbolicLink(), `${label}: link stays`);
          assert.equal(path.resolve(path.dirname(linkPath), fs.readlinkSync(linkPath)), path.resolve(target), `${label}: link still points to target`);
          assert.deepEqual(snapshotTarget(sentinelRoot, target, targetKind), beforeTarget, `${label}: linked target is untouched`);
          assert.deepEqual(snapshotGenerated(f.realPackdeck), beforeGenerated, `${label}: nothing else under generated changed`);
          assert.equal(fs.readFileSync(path.join(f.realPackdeck, "profiles.json"), "utf8"), beforeProfiles, `${label}: profiles.json unchanged`);
          cases += 1;
        }
      }
    }
  }
  const expectedPositions = POSITIONS.filter((pos) => pos.kind === "dir" || fileLinks).length;
  assert.equal(cases, LAYOUTS.length * STARTS.length * expectedPositions * TARGETS.length);
  t.diagnostic(`checked ${cases} pre-existing link cases across ${LAYOUTS.length} home layouts`);
});

test("bounded check: mid-switch link swaps during marketplace and plugin publication refuse without touching linked targets", async (t) => {
  const probeDir = scratchFolder(t, "packdeck-mid-probe-");
  const fileLinks = canLinkFiles(t, probeDir);

  await t.test("generated swapped after mkdirSync before marketplace subdir", (t) => {
    const f = makeFixture(t, "plain home");
    const { target, sentinelRoot } = seedSentinelTarget(f.root, POSITIONS[0], "existing target", "mid-gen");
    const beforeTarget = contents(sentinelRoot);
    const generated = path.join(f.realPackdeck, "generated");
    // Remove the empty folder ensureHome created so ensurePlainDirectoryBelowBase creates it during the switch.
    fs.rmdirSync(generated);
    const mkdir = fs.mkdirSync;
    let swapped = false;
    t.mock.method(fs, "mkdirSync", ((file: fs.PathLike, ...rest: unknown[]) => {
      const result = (mkdir as (...args: unknown[]) => unknown)(file, ...rest);
      if (!swapped && path.resolve(String(file)) === generated) {
        swapped = true;
        fs.rmdirSync(generated);
        fs.symlinkSync(target, generated, "junction");
      }
      return result;
    }) as typeof fs.mkdirSync);

    assert.throws(() => f.engine.on("Work"), (e) => e instanceof AggregateError && /reached through a link/.test(e.message));
    t.mock.restoreAll();
    assert.ok(swapped);
    assert.ok(fs.lstatSync(generated).isSymbolicLink());
    assert.deepEqual(contents(sentinelRoot), beforeTarget);
  });

  await t.test("claude manifest parent swapped after staging temporary manifest", (t) => {
    const f = makeFixture(t, "plain home");
    const pos = POSITIONS[2];
    const { target, sentinelRoot } = seedSentinelTarget(f.root, pos, "existing target", "mid-claude-dir");
    const beforeTarget = contents(sentinelRoot);
    const claudeDir = path.join(f.realPackdeck, "generated", "marketplace", ".claude-plugin");
    const aside = path.join(f.root, "claude-dir-aside");
    const writeSync = fs.writeFileSync;
    let swapped = false;
    t.mock.method(fs, "writeFileSync", ((file: fs.PathLike, ...rest: unknown[]) => {
      const result = (writeSync as (...args: unknown[]) => unknown)(file, ...rest);
      const full = path.resolve(String(file));
      if (!swapped && path.dirname(full) === claudeDir && path.basename(full).startsWith(".marketplace.json.")) {
        swapped = true;
        fs.renameSync(claudeDir, aside);
        fs.symlinkSync(target, claudeDir, "junction");
      }
      return result;
    }) as typeof fs.writeFileSync);

    assert.throws(() => f.engine.on("Work"), (e) => /reached through a link/.test((e as Error).message));
    t.mock.restoreAll();
    assert.ok(swapped);
    assert.ok(fs.lstatSync(claudeDir).isSymbolicLink());
    assert.deepEqual(contents(sentinelRoot), beforeTarget);
  });

  if (fileLinks) {
    await t.test("claude manifest file swapped for a link after staging temporary manifest", (t) => {
      const f = makeFixture(t, "plain home");
      const pos = POSITIONS[3];
      const { target, sentinelRoot } = seedSentinelTarget(f.root, pos, "existing target", "mid-claude-file");
      const beforeTarget = contents(sentinelRoot);
      const claudeDir = path.join(f.realPackdeck, "generated", "marketplace", ".claude-plugin");
      const manifest = path.join(claudeDir, "marketplace.json");
      const writeSync = fs.writeFileSync;
      let swapped = false;
      t.mock.method(fs, "writeFileSync", ((file: fs.PathLike, ...rest: unknown[]) => {
        const result = (writeSync as (...args: unknown[]) => unknown)(file, ...rest);
        const full = path.resolve(String(file));
        if (!swapped && path.dirname(full) === claudeDir && path.basename(full).startsWith(".marketplace.json.")) {
          swapped = true;
          fs.symlinkSync(target, manifest, "file");
        }
        return result;
      }) as typeof fs.writeFileSync);

      assert.throws(() => f.engine.on("Work"), (e) => /reached through a link/.test((e as Error).message));
      t.mock.restoreAll();
      assert.ok(swapped);
      assert.ok(fs.lstatSync(manifest).isSymbolicLink());
      assert.deepEqual(contents(sentinelRoot), beforeTarget);
      assert.deepEqual(fs.readdirSync(claudeDir), ["marketplace.json"], "staged temporary manifest is cleaned up");
    });
  }

  await t.test("codex manifest parent swapped after claude manifest write", (t) => {
    const f = makeFixture(t, "plain home");
    const pos = POSITIONS[5];
    const { target, sentinelRoot } = seedSentinelTarget(f.root, pos, "existing target", "mid-codex-dir");
    const beforeTarget = contents(sentinelRoot);
    const claudeManifest = path.join(f.realPackdeck, "generated", "marketplace", ".claude-plugin", "marketplace.json");
    const codexDir = path.join(f.realPackdeck, "generated", "marketplace", ".agents", "plugins");
    const aside = path.join(f.root, "codex-dir-aside");
    const rename = fs.renameSync;
    let swapped = false;
    t.mock.method(fs, "renameSync", ((from: fs.PathLike, to: fs.PathLike) => {
      const result = rename(from, to);
      if (!swapped && path.resolve(String(to)) === claudeManifest) {
        swapped = true;
        fs.renameSync(codexDir, aside);
        fs.symlinkSync(target, codexDir, "junction");
      }
      return result;
    }) as typeof fs.renameSync);

    assert.throws(() => f.engine.on("Work"), (e) => /reached through a link/.test((e as Error).message));
    t.mock.restoreAll();
    assert.ok(swapped);
    assert.ok(fs.lstatSync(codexDir).isSymbolicLink());
    assert.deepEqual(contents(sentinelRoot), beforeTarget);
  });

  for (const stage of [
    "before staging mkdir",
    "after staging mkdir before writing files",
    "after staging files before clearing existing plugin",
    "after clearing existing plugin before rename (plugins linked)",
    "after clearing existing plugin before rename (slot linked)",
  ] as const) {
    await t.test(`plugin publish swap: ${stage}`, (t) => {
      const f = makeFixture(t, "plain home");
      f.engine.on("Work");
      const pluginsDir = path.join(f.realPackdeck, "generated", "marketplace", "plugins");
      const pluginDir = path.join(pluginsDir, "pd-work");
      const stagingDir = `${pluginDir}.next`;
      const isSlot = stage === "after clearing existing plugin before rename (slot linked)";
      const pos = isSlot ? POSITIONS[8] : POSITIONS[7];
      const { target, sentinelRoot } = seedSentinelTarget(f.root, pos, "existing target", stage.replace(/[^a-z0-9]+/g, "-"));
      const beforeTarget = contents(sentinelRoot);
      const aside = path.join(f.root, "plugins-aside");
      let swapped = false;
      const swap = () => {
        swapped = true;
        if (isSlot) {
          fs.symlinkSync(target, pluginDir, "junction");
        } else {
          fs.renameSync(pluginsDir, aside);
          fs.symlinkSync(target, pluginsDir, "junction");
        }
      };

      if (stage === "before staging mkdir") {
        const rm = fs.rmSync;
        t.mock.method(fs, "rmSync", ((file: fs.PathLike, ...rest: unknown[]) => {
          const result = (rm as (...args: unknown[]) => unknown)(file, ...rest);
          if (!swapped && path.resolve(String(file)) === stagingDir) swap();
          return result;
        }) as typeof fs.rmSync);
      } else if (stage === "after staging mkdir before writing files") {
        const mkdir = fs.mkdirSync;
        t.mock.method(fs, "mkdirSync", ((file: fs.PathLike, ...rest: unknown[]) => {
          const result = (mkdir as (...args: unknown[]) => unknown)(file, ...rest);
          if (!swapped && path.resolve(String(file)) === stagingDir) swap();
          return result;
        }) as typeof fs.mkdirSync);
      } else if (stage === "after staging files before clearing existing plugin") {
        const open = fs.openSync;
        t.mock.method(fs, "openSync", ((file: fs.PathLike, ...rest: unknown[]) => {
          const result = (open as (...args: unknown[]) => number)(file, ...rest);
          if (!swapped && path.resolve(String(file)) === path.join(stagingDir, ".codex-plugin", "plugin.json")) {
            // Delay the swap until after the file descriptor is written and closed by swapping on closeSync.
            const close = fs.closeSync;
            t.mock.method(fs, "closeSync", ((fd: number) => {
              close(fd);
              if (!swapped && fd === result) swap();
            }) as typeof fs.closeSync);
          }
          return result;
        }) as typeof fs.openSync);
      } else {
        const rm = fs.rmSync;
        t.mock.method(fs, "rmSync", ((file: fs.PathLike, ...rest: unknown[]) => {
          const result = (rm as (...args: unknown[]) => unknown)(file, ...rest);
          if (!swapped && path.resolve(String(file)) === pluginDir) swap();
          return result;
        }) as typeof fs.rmSync);
      }

      assert.throws(() => f.engine.addToProfile("Work", f.idB), (e) => /reached through a link/.test((e as Error).message));
      t.mock.restoreAll();
      assert.ok(swapped, `${stage}: swap ran`);
      assert.ok(fs.lstatSync(isSlot ? pluginDir : pluginsDir).isSymbolicLink(), `${stage}: link stays`);
      assert.deepEqual(contents(sentinelRoot), beforeTarget, `${stage}: linked target and its sentinel plugin/staging are untouched`);
      if (isSlot) assert.equal(fs.existsSync(stagingDir), false, `${stage}: own plain staging folder cleaned up`);
    });
  }
});

test("bounded check: rollback refuses every link below Packdeck home across all positions and home layouts, while clean rollback still restores", (t) => {
  const probeDir = scratchFolder(t, "packdeck-rb-probe-");
  const fileLinks = canLinkFiles(t, probeDir);

  // Clean rollback control across all three home layouts.
  for (const layout of LAYOUTS) {
    const f = makeFixture(t, layout, {
      beforeWrite: (file, homes) => {
        if (file === path.join(homes.codex, "config.toml")) fs.appendFileSync(file, "\n# external edit\n");
      },
    });
    f.engine.on("Work");
    const skills = path.join(f.realPackdeck, "generated", "marketplace", "plugins", "pd-work", "skills");
    const before = fs.readdirSync(skills).sort();
    f.arm();
    assert.throws(() => f.engine.addToProfile("Work", f.idB), /config\.toml changed while Packdeck was reading/);
    assert.deepEqual(fs.readdirSync(skills).sort(), before, `${layout}: clean rollback restored pd-work`);
  }

  // Every home layout x every link position x both target kinds injected right before settingsTransaction fails.
  let rbCases = 0;
  for (const layout of LAYOUTS) {
    for (const pos of POSITIONS) {
      if (pos.kind === "file" && !fileLinks) continue;
      for (const targetKind of TARGETS) {
        const label = `rollback | ${layout} | ${pos.rel} | ${targetKind}`;
        let sentinelRoot = "";
        let target = "";
        let linkPath = "";
        let beforeTarget: string[] | null = null;
        let injected = false;
        const f = makeFixture(t, layout, {
          beforeWrite: (file, homes) => {
            if (file !== path.join(homes.codex, "config.toml")) return;
            ({ target, sentinelRoot } = seedSentinelTarget(f.root, pos, targetKind, `rb-${rbCases}`));
            beforeTarget = snapshotTarget(sentinelRoot, target, targetKind);
            linkPath = placeLink(f.realPackdeck, pos, target);
            injected = true;
            fs.appendFileSync(file, "\n# external edit\n");
          },
        });
        f.engine.on("Work");
        f.arm();
        assert.throws(
          () => f.engine.addToProfile("Work", f.idB),
          (error) => error instanceof AggregateError && /Could not restore generated profiles/.test(error.message) && /reached through a link/.test(error.message),
          `${label}: rollback refuses link`,
        );
        assert.ok(injected, `${label}: link was injected before rollback`);
        assert.ok(fs.lstatSync(linkPath).isSymbolicLink(), `${label}: link stays`);
        assert.deepEqual(snapshotTarget(sentinelRoot, target, targetKind), beforeTarget, `${label}: linked target untouched by rollback`);
        assert.equal(f.engine.status().profiles[0].members.length, 1, `${label}: profile change did not commit`);
        rbCases += 1;
      }
    }
  }

  // Mid-rollback link swap: rollback's writeMarketplace succeeds, then plugins becomes a link before rollback rebuilds pd-work.
  {
    const f = makeFixture(t, "plain home", {
      beforeWrite: (file, homes) => {
        if (file === path.join(homes.codex, "config.toml")) fs.appendFileSync(file, "\n# external edit\n");
      },
    });
    f.engine.on("Work");
    const { target, sentinelRoot } = seedSentinelTarget(f.root, POSITIONS[7], "existing target", "mid-rb");
    const beforeTarget = contents(sentinelRoot);
    const pluginsDir = path.join(f.realPackdeck, "generated", "marketplace", "plugins");
    const codexManifest = path.join(f.realPackdeck, "generated", "marketplace", ".agents", "plugins", "marketplace.json");
    const aside = path.join(f.root, "mid-rb-aside");
    const rename = fs.renameSync;
    let manifestWrites = 0;
    let swapped = false;
    t.mock.method(fs, "renameSync", ((from: fs.PathLike, to: fs.PathLike) => {
      const result = rename(from, to);
      if (path.resolve(String(to)) === codexManifest && ++manifestWrites === 2 && !swapped) {
        swapped = true;
        fs.renameSync(pluginsDir, aside);
        fs.symlinkSync(target, pluginsDir, "junction");
      }
      return result;
    }) as typeof fs.renameSync);
    f.arm();
    assert.throws(
      () => f.engine.addToProfile("Work", f.idB),
      (error) => error instanceof AggregateError && /reached through a link/.test(error.message),
      "mid-rollback link swap is refused",
    );
    t.mock.restoreAll();
    assert.ok(swapped);
    assert.ok(fs.lstatSync(pluginsDir).isSymbolicLink());
    assert.deepEqual(contents(sentinelRoot), beforeTarget);
    rbCases += 1;
  }

  // Multi-profile mid-switch failure: first profile changes, second hits a link at plugins, and rollback leaves linked target untouched.
  {
    const f = makeFixture(t, "plain home", { extraProfile: "Extra" });
    f.engine.on("Work");
    f.engine.on("Extra");
    const { target, sentinelRoot } = seedSentinelTarget(f.root, POSITIONS[7], "existing target", "multi-profile");
    const beforeTarget = contents(sentinelRoot);
    const pluginsDir = path.join(f.realPackdeck, "generated", "marketplace", "plugins");
    const firstPlugin = path.join(pluginsDir, "pd-work");
    const aside = path.join(f.root, "multi-aside");
    const rename = fs.renameSync;
    let swapped = false;
    t.mock.method(fs, "renameSync", ((from: fs.PathLike, to: fs.PathLike) => {
      const result = rename(from, to);
      if (!swapped && path.resolve(String(to)) === firstPlugin) {
        swapped = true;
        fs.renameSync(pluginsDir, aside);
        fs.symlinkSync(target, pluginsDir, "junction");
      }
      return result;
    }) as typeof fs.renameSync);
    assert.throws(
      () => f.engine.addToProfile("Work", f.idB),
      (error) => error instanceof AggregateError && /reached through a link/.test(error.message),
      "second profile and rollback both refuse linked plugins folder",
    );
    t.mock.restoreAll();
    assert.ok(swapped);
    assert.ok(fs.lstatSync(pluginsDir).isSymbolicLink());
    assert.deepEqual(contents(sentinelRoot), beforeTarget);
    rbCases += 1;
  }

  // Rollback when no plugin changed (off switch fails in settingsTransaction) and plugins links to another library holding pd-work.
  {
    let sentinelRoot = "";
    let target = "";
    let linkPath = "";
    let beforeTarget: string[] | null = null;
    const f = makeFixture(t, "plain home", {
      beforeWrite: (file, homes) => {
        if (file !== path.join(homes.codex, "config.toml")) return;
        ({ target, sentinelRoot } = seedSentinelTarget(f.root, POSITIONS[7], "existing target", "rb-unchanged"));
        beforeTarget = snapshotTarget(sentinelRoot, target, "existing target");
        linkPath = placeLink(f.realPackdeck, POSITIONS[7], target);
        fs.appendFileSync(file, "\n# external edit\n");
      },
    });
    f.engine.on("Work");
    f.arm();
    assert.throws(
      () => f.engine.off("Work"),
      (error) => error instanceof AggregateError && /Could not restore generated profiles/.test(error.message) && /reached through a link/.test(error.message),
      "unchanged-plugin rollback refuses linked plugins folder instead of silently following pathExists",
    );
    assert.ok(fs.lstatSync(linkPath).isSymbolicLink());
    assert.deepEqual(snapshotTarget(sentinelRoot, target, "existing target"), beforeTarget);
    rbCases += 1;
  }

  const expectedPositions = POSITIONS.filter((pos) => pos.kind === "dir" || fileLinks).length;
  assert.equal(rbCases, LAYOUTS.length * expectedPositions * TARGETS.length + 3);
  t.diagnostic(`checked ${rbCases} rollback link cases across ${LAYOUTS.length} home layouts`);
});

test("writeProfilePlugins callers (off-profile approval grant, withdrawal and quarantine rollback) handle links below Packdeck home", async (t) => {
  await t.test("off-profile approval grant refuses links below Packdeck home", (t) => {
    for (const [pos, targetKind] of [
      [POSITIONS[7], "existing target"],
      [POSITIONS[8], "existing target"],
      [POSITIONS[8], "dangling target"],
      [POSITIONS[9], "existing target"],
    ] as const) {
      const f = makeFixture(t, "plain home", { withHook: true });
      f.engine.on("Work");
      f.engine.off("Work");
      const hook = f.engine.parts().find((item) => item.kind === "hook")!;
      const { target, sentinelRoot } = seedSentinelTarget(f.root, pos, targetKind, `grant-${pos.rel.replace(/[^a-z0-9]+/g, "-")}-${targetKind.replace(/\s+/g, "-")}`);
      const beforeTarget = snapshotTarget(sentinelRoot, target, targetKind);
      const linkPath = placeLink(f.realPackdeck, pos, target);
      assert.throws(
        () => f.engine.allowPart(hook.id!, hook.hash!),
        (error) => error instanceof PackdeckError && /reached through a link/.test(error.message),
        `off-profile grant refuses ${pos.rel} (${targetKind})`,
      );
      assert.ok(fs.lstatSync(linkPath).isSymbolicLink());
      assert.deepEqual(snapshotTarget(sentinelRoot, target, targetKind), beforeTarget);
    }
  });

  await t.test("quarantine toggle and its writeProfilePlugins rollback refuse linked plugins folder", (t) => {
    const f = makeFixture(t, "plain home");
    const cursorSkill = path.join(f.homes.cursor!, "skills", "custom-helper", "SKILL.md");
    const claudeSkill = path.join(f.homes.claude, "skills", "claude-helper", "SKILL.md");
    writeFile(cursorSkill, "---\nname: custom-helper\ndescription: Custom helper\n---\n\nRun checks.\n");
    writeFile(claudeSkill, "---\nname: claude-helper\ndescription: Claude helper\n---\n\nRun claude checks.\n");
    f.engine.scan();
    f.engine.on("Work");
    const { target, sentinelRoot } = seedSentinelTarget(f.root, POSITIONS[7], "existing target", "quarantine-rb");
    const beforeTarget = contents(sentinelRoot);
    const pluginsDir = path.join(f.realPackdeck, "generated", "marketplace", "plugins");
    const aside = path.join(f.root, "q-aside");
    // Move the cursor skill into quarantine, then link generated/marketplace/plugins before config apply and rollback run.
    const rename = fs.renameSync;
    let swapped = false;
    t.mock.method(fs, "renameSync", ((from: fs.PathLike, to: fs.PathLike) => {
      const result = rename(from, to);
      if (!swapped && path.resolve(String(from)) === path.dirname(cursorSkill)) {
        swapped = true;
        fs.renameSync(pluginsDir, aside);
        fs.symlinkSync(target, pluginsDir, "junction");
      }
      return result;
    }) as typeof fs.renameSync);
    const cursorItem = f.engine.installed().find((s) => s.name === "custom-helper")!;
    const claudeItem = f.engine.installed().find((s) => s.name === "claude-helper")!;
    assert.throws(
      () => f.engine.toggleInstalledMany({
        items: [
          { packId: cursorItem.packId, relativePath: cursorItem.relativePath, harness: "cursor" },
          { packId: claudeItem.packId, relativePath: claudeItem.relativePath, harness: "claude" },
        ],
        enabled: false,
      }),
      (error) => error instanceof AggregateError && /reached through a link/.test(error.message),
      "quarantine toggle and its writeProfilePlugins rollback both refuse linked plugins folder",
    );
    t.mock.restoreAll();
    assert.ok(swapped);
    assert.ok(fs.lstatSync(pluginsDir).isSymbolicLink());
    assert.deepEqual(contents(sentinelRoot), beforeTarget);
    assert.ok(fs.existsSync(cursorSkill), "quarantined skill was restored on rollback");
  });

  // Taking back a yes held by two profiles with one plugin linked still strips the withdrawn hook from the plain
  // plugin while leaving and naming the linked plugin untouched.
  await t.test("taking back a yes rewrites plain plugins while leaving and naming a linked sibling", (t) => {
    for (const profilesOn of [false, true]) {
      for (const [pos, targetKind] of [
        [POSITIONS[8], "existing target"],
        [POSITIONS[8], "dangling target"],
        [POSITIONS[9], "existing target"],
      ] as const) {
        const label = `denyPart (${profilesOn ? "profiles on" : "profiles off"}, ${pos.rel}, ${targetKind})`;
        const f = makeFixture(t, "plain home", { extraProfile: "Extra", withHook: true });
        const hook = f.engine.parts().find((item) => item.kind === "hook")!;
        f.engine.allowPart(hook.id!, hook.hash!);
        f.engine.on("Work");
        f.engine.on("Extra");
        if (!profilesOn) {
          f.engine.off("Work");
          f.engine.off("Extra");
        }
        const extraHooks = path.join(f.realPackdeck, "generated", "marketplace", "plugins", "pd-extra", "hooks", "hooks.json");
        assert.ok(fs.existsSync(extraHooks), `${label}: plain sibling holds approved hook before denial`);
        const { target, sentinelRoot } = seedSentinelTarget(f.root, pos, targetKind, `deny-${profilesOn}-${pos.rel.replace(/[^a-z0-9]+/g, "-")}-${targetKind.replace(/\s+/g, "-")}`);
        const beforeTarget = snapshotTarget(sentinelRoot, target, targetKind);
        const linkPath = placeLink(f.realPackdeck, pos, target);

        const result = f.engine.denyPart(hook.id!);

        assert.equal(fs.existsSync(extraHooks), false, `${label}: plain sibling lost the withdrawn hook`);
        assert.ok(fs.lstatSync(linkPath).isSymbolicLink(), `${label}: link stays`);
        assert.deepEqual(snapshotTarget(sentinelRoot, target, targetKind), beforeTarget, `${label}: linked target untouched`);
        assert.ok(
          result.effects.some((line) => line.includes("Packdeck left ") && line.includes("pd-work") && line.includes("reached through a link")),
          `${label}: linked plugin is named in effects: ${result.effects.join("\n")}`,
        );
      }
    }
  });
});
