import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { scanNativePlugins } from "../src/native-plugins.ts";
import { defaultHomes } from "../src/paths.ts";
import { passesThrough } from "./agent-folders.ts";
import { readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const SECRET = "SKILLS_DIR_FORMAL_SECRET_TOKEN_42";

// The reported missing-folder bug: enabledPlugins supplies state without hiding a local plugin's parts or requiring a catalog entry.
test("bounded check: Claude plugin settings retain skills-dir records and distinguish genuinely unmatched entries", (t) => {
  const root = scratchFolder(t, "packdeck-claude-skills-dir-");
  const missingWarning = "Listed in settings.json enabledPlugins without an installed_plugins.json entry";
  const settings = [
    { name: "disabled", value: false, state: "off", detail: "Disabled in settings.json enabledPlugins", warnings: [] },
    { name: "enabled", value: true, state: "on", detail: "Enabled in settings.json enabledPlugins", warnings: [] },
    { name: "omitted", value: undefined, state: "unknown", detail: "Installed without an explicit enabledPlugins entry", warnings: [] },
    { name: "invalid", value: "false", state: "unknown", detail: "Unrecognized enabledPlugins value", warnings: ["Non-boolean value in settings.json enabledPlugins"] },
  ];

  for (const setting of settings) {
    for (const folder of ["missing", "manifest-name", "long-name", "folder-name"] as const) {
      const name = folder === "long-name"
        ? "engineering-playbooks-for-release-management-and-quality-assurance-in-cross-platform-product-releases"
        : "review-tools";
      const pluginId = `${name}@skills-dir`;
      for (const catalog of [false, true]) {
        const context = `${setting.name}-${folder}-${catalog ? "catalog" : "no-catalog"}`;
        const homes = defaultHomes(path.join(root, context));
        const localPath = path.join(homes.claude, "skills", folder === "folder-name" ? name : "review-tools-local");
        const catalogPath = path.join(homes.claude, "plugins", "cache", "skills-dir", "review-tools", "1.2.0");
        write(path.join(homes.claude, "settings.json"), JSON.stringify({ enabledPlugins: { [pluginId]: setting.value } }));
        if (folder !== "missing") {
          const manifest = { version: "1.2.0", ...(folder === "folder-name" ? {} : { name }) };
          write(path.join(localPath, ".claude-plugin", "plugin.json"), JSON.stringify(manifest));
          write(path.join(localPath, "skills", "review-changes", "SKILL.md"), "---\nname: review-changes\ndescription: Review a change before it is shared.\n---\nCheck the diff for unintended changes.\n");
        }
        if (catalog) {
          write(path.join(homes.claude, "plugins", "installed_plugins.json"), JSON.stringify({
            version: 2, plugins: { [pluginId]: [{ scope: "user", installPath: catalogPath, version: "1.2.0" }] },
          }));
          write(path.join(catalogPath, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version: "1.2.0" }));
          write(path.join(catalogPath, "skills", "review-release", "SKILL.md"), "---\nname: review-release\ndescription: Review the release diff.\n---\nCheck release notes against the changes.\n");
        }

        const report = scanNativePlugins(homes);
        const records = report.plugins.map(({ id, source, installPath, parts, state, stateDetail, warnings }) => ({
          id, source, installPath, skills: parts.skills, state, stateDetail, warnings,
        }));
        if (folder === "missing" && !catalog && setting.value === undefined) {
          assert.deepEqual(records, [], context);
          continue;
        }
        const local = folder !== "missing" && !catalog;
        const presentByDefault = local && setting.value === undefined;
        assert.deepEqual(records, [{
          id: `claude:${pluginId}`,
          source: catalog ? "installed_plugins.json" : local ? "skills-dir" : "settings.json",
          installPath: catalog ? catalogPath : local ? localPath : null,
          skills: catalog ? ["review-release"] : local ? ["review-changes"] : [],
          state: presentByDefault ? "on" : setting.state,
          stateDetail: presentByDefault ? "Enabled by presence in ~/.claude/skills" : setting.detail,
          warnings: !catalog && !local ? [missingWarning, ...setting.warnings] : setting.warnings,
        }], context);
      }
    }
  }
});

// README's library switch notice must include a skill kept by a second folder with the same plugin ID, without naming it twice.
test("bounded check: any enabled Claude plugin folder can keep a switched-off library skill", (t) => {
  const root = scratchFolder(t, "packdeck-kept-plugin-");
  const pluginId = "review-tools@skills-dir";
  const skill = "---\nname: check-docs\ndescription: Check the documentation for changes.\n---\nRead the release notes.\n";
  for (const enabled of [true, false]) {
    for (const providers of [[], ["core"], ["docs"], ["core", "docs"]]) {
      const context = `${enabled}-${providers.join("-") || "neither"}`;
      const home = path.join(root, context);
      const homes = defaultHomes(home);
      write(path.join(homes.claude, "settings.json"), JSON.stringify({ enabledPlugins: { [pluginId]: enabled } }));
      for (const folder of ["core", "docs"]) {
        const dir = path.join(homes.claude, "skills", `review-${folder}`);
        write(path.join(dir, ".claude-plugin", "plugin.json"), '{"name":"review-tools","version":"1.2.0"}');
        if (providers.includes(folder)) write(path.join(dir, "skills", "check-docs", "SKILL.md"), skill);
      }
      const source = path.join(home, "review-tools");
      write(path.join(source, "skills", "check-docs", "SKILL.md"), skill);
      const engine = openEngine({ homes, home: homes.packdeck, allowRoots: [home], registerWithCli: false });
      const packId = engine.add(source).id;
      engine.skillSwitch("check-docs", false, packId, { harness: "claude" });
      const kept = enabled && providers.length > 0;
      assert.deepEqual(engine.skillsKeptByPlugins(), kept ? [{ harness: "claude", pluginId, packId, name: "check-docs" }] : [], context);
    }
  }
  // A claude plugin init layout (root SKILL.md + .claude-plugin/plugin.json) also keeps a switched-off library skill when enabled.
  for (const enabled of [true, false]) {
    const home = path.join(root, `root-skill-${enabled}`);
    const homes = defaultHomes(home);
    const dir = path.join(homes.claude, "skills", "check-docs");
    write(path.join(dir, "SKILL.md"), skill);
    write(path.join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "check-docs", version: "0.1.0", skills: ["./"] }));
    write(path.join(homes.claude, "settings.json"), JSON.stringify({ enabledPlugins: { "check-docs@skills-dir": enabled } }));
    const source = path.join(home, "check-docs");
    write(path.join(source, "skills", "check-docs", "SKILL.md"), skill);
    const engine = openEngine({ homes, home: homes.packdeck, allowRoots: [home], registerWithCli: false });
    const packId = engine.add(source).id;
    engine.skillSwitch("check-docs", false, packId, { harness: "claude" });
    assert.deepEqual(engine.skillsKeptByPlugins(), enabled ? [{ harness: "claude", pluginId: "check-docs@skills-dir", packId, name: "check-docs" }] : [], `root-skill-${enabled}`);
  }
});

// Rule: Every direct folder in ~/.claude/skills/ with .claude-plugin/plugin.json is recognized as a @skills-dir plugin
// with its readable parts and settings/defaultEnabled state whether or not a root SKILL.md is also present, and no
// folder without .claude-plugin/plugin.json (including ordinary standalone skills, root plugin.json only, empty
// .claude-plugin/, or a file named .claude-plugin) is treated as a plugin.
// Bounded: 2 root SKILL.md states x 10 manifest layouts x 3 extra-part layouts x 4 settings.json states = 240 cases.
test("bounded check: skills-directory discovery recognizes .claude-plugin/plugin.json with or without root SKILL.md and never treats standalone skills as plugins", (t) => {
  const root = scratchFolder(t, "packdeck-skills-dir-dual-");
  const missingWarning = "Listed in settings.json enabledPlugins without an installed_plugins.json entry";
  const settings = [
    { name: "omitted", value: undefined, state: "unknown", detail: "Installed without an explicit enabledPlugins entry", warnings: [] as string[] },
    { name: "enabled", value: true, state: "on", detail: "Enabled in settings.json enabledPlugins", warnings: [] as string[] },
    { name: "disabled", value: false, state: "off", detail: "Disabled in settings.json enabledPlugins", warnings: [] as string[] },
    { name: "invalid", value: "false", state: "unknown", detail: "Unrecognized enabledPlugins value", warnings: ["Non-boolean value in settings.json enabledPlugins"] },
  ] as const;
  const manifestKinds = [
    "none",
    "root-plugin-json",
    "empty-manifest-dir",
    "manifest-dir-is-file",
    "valid-init",
    "valid-default-off",
    "valid-minimal",
    "valid-nameless",
    "invalid-json",
    "manifest-is-dir",
  ] as const;
  const extraPartsKinds = ["none", "parts", "mod"] as const;

  let cases = 0;
  for (const hasRootSkill of [false, true]) {
    for (const manifestKind of manifestKinds) {
      for (const extraParts of extraPartsKinds) {
        for (const setting of settings) {
          cases += 1;
          const folderName = "my-tool";
          const manifestName = manifestKind === "valid-init" || manifestKind === "valid-default-off" || manifestKind === "valid-minimal"
            ? "tool-plugin" : folderName;
          const pluginId = `${manifestName}@skills-dir`;
          const context = `rootSkill=${hasRootSkill} manifest=${manifestKind} extra=${extraParts} setting=${setting.name}`;
          const homes = defaultHomes(path.join(root, String(cases)));
          const folder = path.join(homes.claude, "skills", folderName);
          fs.mkdirSync(folder, { recursive: true });

          if (hasRootSkill) {
            write(path.join(folder, "SKILL.md"), "---\nname: my-tool\ndescription: Root skill\n---\n\nRun checks.\n");
          }
          if (manifestKind === "root-plugin-json") {
            write(path.join(folder, "plugin.json"), JSON.stringify({ name: "tool-plugin", version: "1.0.0" }));
          } else if (manifestKind === "empty-manifest-dir") {
            fs.mkdirSync(path.join(folder, ".claude-plugin"), { recursive: true });
          } else if (manifestKind === "manifest-dir-is-file") {
            write(path.join(folder, ".claude-plugin"), "not a directory\n");
          } else if (manifestKind === "valid-init" || manifestKind === "valid-default-off") {
            write(path.join(folder, ".claude-plugin", "plugin.json"), JSON.stringify({
              $schema: "https://anthropic.com/claude-code/plugin.schema.json",
              name: "tool-plugin",
              version: "0.1.0",
              description: "Starter plugin",
              ...(manifestKind === "valid-default-off" ? { defaultEnabled: false } : {}),
              skills: ["./"],
            }));
          } else if (manifestKind === "valid-minimal") {
            write(path.join(folder, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "tool-plugin", version: "0.1.0" }));
          } else if (manifestKind === "valid-nameless") {
            write(path.join(folder, ".claude-plugin", "plugin.json"), "{}");
          } else if (manifestKind === "invalid-json") {
            write(path.join(folder, ".claude-plugin", "plugin.json"), "{ broken");
          } else if (manifestKind === "manifest-is-dir") {
            fs.mkdirSync(path.join(folder, ".claude-plugin", "plugin.json"), { recursive: true });
          }

          if (extraParts === "parts") {
            write(path.join(folder, "skills", "extra-skill", "SKILL.md"), "---\nname: extra-skill\ndescription: Extra\n---\n");
            write(path.join(folder, "agents", "reviewer.md"), "# Reviewer\n");
            write(path.join(folder, "commands", "check.md"), "# Check\n");
            write(path.join(folder, "hooks", "hooks.json"), JSON.stringify({
              hooks: { SessionStart: [{ hooks: [{ type: "command", command: `echo ${SECRET}` }] }] },
            }));
            write(path.join(folder, ".mcp.json"), JSON.stringify({
              mcpServers: { "tool-api": { command: "node", env: { TOKEN: SECRET } } },
            }));
          } else if (extraParts === "mod") {
            write(path.join(folder, "hooks", "hooks.json"), JSON.stringify({ modules: ["./register.js"] }));
            write(path.join(folder, "hooks", "register.js"), "export function register() {}\n");
          }

          if (setting.value !== undefined) {
            write(path.join(homes.claude, "settings.json"), JSON.stringify({ enabledPlugins: { [pluginId]: setting.value } }));
          }

          const report = scanNativePlugins(homes);
          assert.equal(JSON.stringify(report).includes(SECRET), false, `${context}: secret leaked`);

          // Independent expected outcome derived solely from the rule.
          const isSkillsDirPlugin = manifestKind === "valid-init" || manifestKind === "valid-default-off"
            || manifestKind === "valid-minimal" || manifestKind === "valid-nameless"
            || manifestKind === "invalid-json" || manifestKind === "manifest-is-dir";

          if (!isSkillsDirPlugin) {
            if (setting.value === undefined) {
              assert.deepEqual(report.plugins, [], `${context}: standalone folder must not become a plugin`);
            } else {
              assert.equal(report.plugins.length, 1, context);
              const rec = report.plugins[0];
              assert.equal(rec.id, `claude:${pluginId}`, context);
              assert.equal(rec.source, "settings.json", context);
              assert.equal(rec.installPath, null, context);
              assert.equal(rec.state, setting.state, context);
              assert.equal(rec.stateDetail, setting.detail, context);
              assert.deepEqual(rec.parts.skills, [], context);
              assert.deepEqual(rec.warnings, [missingWarning, ...setting.warnings], context);
            }
            continue;
          }

          assert.equal(report.plugins.length, 1, `${context}: expected one skills-dir plugin`);
          const rec = report.plugins[0];
          assert.equal(rec.id, `claude:${pluginId}`, context);
          assert.equal(rec.source, "skills-dir", context);
          assert.equal(rec.marketplace, "skills-dir", context);
          assert.equal(rec.origin, "third-party", context);
          assert.equal(rec.installPath, folder, context);
          const expectedState = setting.value !== undefined
            ? setting.state
            : manifestKind === "valid-default-off" ? "off" : "on";
          const expectedDetail = setting.value !== undefined
            ? setting.detail
            : manifestKind === "valid-default-off" ? "Manifest defaultEnabled is false" : "Enabled by presence in ~/.claude/skills";
          assert.equal(rec.state, expectedState, context);
          assert.equal(rec.stateDetail, expectedDetail, context);
          assert.equal(rec.warnings.includes(missingWarning), false, `${context}: must not warn missing catalog`);

          // Expected parts from the fixture layout alone:
          const expectedSkills: string[] = [];
          if (extraParts === "parts") expectedSkills.push("extra-skill");
          if (hasRootSkill) {
            if (manifestKind === "valid-init" || manifestKind === "valid-default-off") {
              expectedSkills.push(folderName);
            } else if (expectedSkills.length === 0) {
              expectedSkills.push(manifestKind === "valid-minimal" ? manifestName : folderName);
            }
          }
          expectedSkills.sort((a, b) => a.localeCompare(b));
          assert.deepEqual(rec.parts.skills, expectedSkills, `${context}: skills`);
          assert.deepEqual(rec.parts.agents, extraParts === "parts" ? ["reviewer"] : [], `${context}: agents`);
          assert.deepEqual(rec.parts.commands, extraParts === "parts" ? ["check"] : [], `${context}: commands`);
          assert.deepEqual(rec.parts.hooks, extraParts === "parts" ? { count: 1, events: ["SessionStart"] } : { count: 0, events: [] }, `${context}: hooks`);
          assert.deepEqual(rec.parts.mcpServers, extraParts === "parts" && manifestKind !== "invalid-json" ? ["tool-api"] : [], `${context}: mcpServers`);
          assert.equal(Boolean(rec.mods?.some((mod) => !mod.unknown)), extraParts === "mod", `${context}: declared mod`);
          assert.equal(rec.warnings.some((w) => w.startsWith("Invalid JSON in ")), manifestKind === "invalid-json", `${context}: invalid JSON warning`);
        }
      }
    }
  }
  assert.equal(cases, 240);
});

// Bounded check for POSIX folder permissions and manifest symlinks under ~/.claude/skills/.
// 2 root SKILL.md states x 8 folder/manifest access states = 16 cases.
test("bounded check: closed skill folders stay off the plugin list while closed .claude-plugin folders and valid manifest links follow the manifest rule", {
  skip: readsEverything || passesThrough,
}, (t) => {
  const root = fs.realpathSync(scratchFolder(t, "packdeck-skills-dir-perm-"));
  const accessStates = [
    "folder-closed-000-no-manifest",
    "folder-closed-000-with-manifest",
    "folder-closed-444-no-manifest",
    "folder-closed-111-no-manifest",
    "manifest-dir-closed",
    "manifest-link-valid",
    "manifest-link-closed-internal",
    "manifest-link-dangling",
  ] as const;

  let cases = 0;
  for (const hasRootSkill of [false, true]) {
    for (const access of accessStates) {
      cases += 1;
      const context = `rootSkill=${hasRootSkill} access=${access}`;
      const homes = defaultHomes(path.join(root, String(cases)));
      const folder = path.join(homes.claude, "skills", "tool-a");
      fs.mkdirSync(folder, { recursive: true });
      if (hasRootSkill) {
        write(path.join(folder, "SKILL.md"), "---\nname: tool-a\ndescription: Tool A\n---\n");
      }
      write(path.join(folder, "commands", "audit.md"), "# Audit\n");

      const toRestore: Array<{ target: string; mode: number }> = [];
      const lock = (target: string, mode: number) => {
        fs.chmodSync(target, mode);
        toRestore.push({ target, mode: 0o755 });
      };

      if (access === "folder-closed-000-no-manifest") {
        lock(folder, 0o000);
      } else if (access === "folder-closed-000-with-manifest") {
        write(path.join(folder, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "tool-a" }));
        lock(folder, 0o000);
      } else if (access === "folder-closed-444-no-manifest") {
        lock(folder, 0o444);
      } else if (access === "folder-closed-111-no-manifest") {
        lock(folder, 0o111);
      } else if (access === "manifest-dir-closed") {
        write(path.join(folder, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "tool-a" }));
        lock(path.join(folder, ".claude-plugin"), 0o000);
      } else if (access === "manifest-link-valid") {
        write(path.join(folder, "shared", "plugin.json"), JSON.stringify({ name: "linked-tool", version: "1.0.0" }));
        fs.mkdirSync(path.join(folder, ".claude-plugin"), { recursive: true });
        fs.symlinkSync(path.join("..", "shared", "plugin.json"), path.join(folder, ".claude-plugin", "plugin.json"));
      } else if (access === "manifest-link-closed-internal") {
        write(path.join(folder, "shared", "plugin.json"), JSON.stringify({ name: "linked-tool", version: "1.0.0" }));
        fs.mkdirSync(path.join(folder, ".claude-plugin"), { recursive: true });
        fs.symlinkSync(path.join("..", "shared", "plugin.json"), path.join(folder, ".claude-plugin", "plugin.json"));
        lock(path.join(folder, "shared"), 0o000);
      } else if (access === "manifest-link-dangling") {
        fs.mkdirSync(path.join(folder, ".claude-plugin"), { recursive: true });
        fs.symlinkSync("missing.json", path.join(folder, ".claude-plugin", "plugin.json"));
      }

      try {
        const report = scanNativePlugins(homes);
        if (access === "folder-closed-000-no-manifest" || access === "folder-closed-000-with-manifest" || access === "folder-closed-444-no-manifest") {
          assert.deepEqual(report.plugins, [], `${context}: closed folder must not be called a plugin`);
          assert.ok(
            report.unseenMods?.includes("Claude Code: skills/tool-a cannot be looked into for a plugin manifest, so Packdeck cannot tell whether it holds a mod"),
            `${context}: unseenMods must name closed folder`,
          );
        } else if (access === "folder-closed-111-no-manifest" || access === "manifest-link-dangling") {
          assert.deepEqual(report.plugins, [], `${context}: must not be treated as a plugin`);
          assert.deepEqual(report.warnings, [], `${context}: no warning expected`);
        } else if (access === "manifest-dir-closed") {
          if (hasRootSkill) {
            // Where root SKILL.md is present and .claude-plugin/ cannot be opened, no manifest was seen so it is not called a plugin.
            assert.deepEqual(report.plugins, [], `${context}: skill folder with closed .claude-plugin must not be called a plugin`);
            assert.ok(
              report.unseenMods?.includes("Claude Code: skills/tool-a cannot be looked into for a plugin manifest, so Packdeck cannot tell whether it holds a mod"),
              `${context}: unseenMods must name closed manifest dir`,
            );
          } else {
            assert.equal(report.plugins.length, 1, context);
            assert.equal(report.plugins[0].id, "claude:tool-a@skills-dir", context);
            assert.deepEqual(report.plugins[0].unopenedFolders?.map((u) => u.folder), [".claude-plugin"], context);
            assert.deepEqual(report.plugins[0].parts.commands, ["audit"], context);
          }
        } else if (access === "manifest-link-valid") {
          assert.equal(report.plugins.length, 1, context);
          assert.equal(report.plugins[0].id, "claude:linked-tool@skills-dir", context);
          assert.deepEqual(report.plugins[0].parts.commands, ["audit"], context);
          assert.deepEqual(report.plugins[0].parts.skills, hasRootSkill ? ["linked-tool"] : [], context);
        } else if (access === "manifest-link-closed-internal") {
          assert.equal(report.plugins.length, 1, context);
          assert.equal(report.plugins[0].id, "claude:tool-a@skills-dir", context);
          assert.deepEqual(report.plugins[0].unopenedFolders?.map((u) => u.folder), ["shared"], context);
          assert.deepEqual(report.plugins[0].parts.commands, ["audit"], context);
        }
      } finally {
        for (const item of toRestore.reverse()) fs.chmodSync(item.target, item.mode);
      }
    }
  }
  assert.equal(cases, 16);
});
