import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { closed, passesThrough } from "./agent-folders.ts";
import { denyEntry, denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";
import { linearSpec, linearUrl, translationSettings } from "./mcp-translate-fixture.ts";

// VISION.md: settings are written only after approval of the exact translation, and Restore owns only its entries.
for (const state of ["unchanged", "user formatted elsewhere", "user changed server", "user removed file", "new file"] as const) {
  test(`bounded Restore: every native format with ${state}`, (t) => {
    const { homes, files, current } = translationSettings(scratchFolder(t, "packdeck-translate-restore-"));
    const engines = () => openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes) });
    const engine = engines();
    const paths = Object.keys(files) as Array<keyof typeof files>;
    if (state === "new file") {
      for (const harness of paths) if (harness !== "opencode" && harness !== "gemini-cli") fs.unlinkSync(files[harness]);
      fs.writeFileSync(path.join(homes.geminiCli!, "GEMINI.md"), "# Linear workflow\n");
      fs.unlinkSync(files["gemini-cli"]);
      files.opencode = path.join(homes.opencode!, "opencode.json");
      fs.unlinkSync(path.join(homes.opencode!, "opencode.jsonc"));
    }
    const preview = engine.previewMcpTranslation(linearSpec);
    assert.equal(preview.writes.length, paths.length);
    engine.applyMcpTranslation(linearSpec, preview.sha256);
    const userWritten = new Map<string, string>();
    for (const harness of paths) {
      const file = files[harness];
      const written = fs.readFileSync(file, "utf8");
      assert.ok(written.includes(linearUrl), harness);
      if (state === "user formatted elsewhere") fs.writeFileSync(file, "\n" + written);
      if (state === "user changed server") {
        const changed = written.replace(linearUrl, "https://mcp.linear.app/mcp?workspace=engineering");
        fs.writeFileSync(file, changed);
        userWritten.set(file, changed);
      }
      if (state === "user removed file") fs.unlinkSync(file);
    }
    const notices = engines().restore();
    for (const harness of paths) {
      const file = files[harness];
      if (state === "new file" || state === "user removed file") assert.equal(fs.existsSync(file), false, harness);
      else if (state === "user changed server") assert.equal(fs.readFileSync(file, "utf8"), userWritten.get(file), harness);
      else assert.equal(fs.readFileSync(file, "utf8"), `${state === "user formatted elsewhere" ? "\n" : ""}${current[harness]}`, harness);
      if (state === "user removed file" || state === "user changed server") assert.ok(notices.some((line) => line.includes(file)), harness);
    }
    const journal = JSON.parse(fs.readFileSync(path.join(homes.packdeck, "translated-mcp.json"), "utf8"));
    assert.equal(journal.entries.length, state === "user changed server" || state === "user removed file" ? paths.length : 0);
  });
}

// VISION.md: Restore removes only Packdeck's entry and leaves valid settings when a person adds a key ahead of it in
// settings Packdeck started or a server list it found empty, where cutting only the entry would leave a dangling comma.
test("bounded Restore: every native format with a key added ahead of an entry written last", (t) => {
  const { homes, files } = translationSettings(scratchFolder(t, "packdeck-translate-ahead-"));
  for (const harness of ["claude", "codex", "grok", "gemini-cli", "opencode"] as const) fs.unlinkSync(files[harness]);
  fs.writeFileSync(path.join(homes.geminiCli!, "GEMINI.md"), "# Linear workflow\n");
  files.opencode = path.join(homes.opencode!, "opencode.json");
  fs.writeFileSync(files.antigravity, '{"mcpServers":{}}\n');
  const engines = () => openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes) });
  const engine = engines();
  engine.applyMcpTranslation(linearSpec, engine.previewMcpTranslation(linearSpec).sha256);
  const ahead = {
    claude: ["{", '\n  "theme": "dark",'], "gemini-cli": ["{", '\n  "general": {"preferredEditor":"vim"},'],
    opencode: ["{", '\n  "$schema": "https://opencode.ai/config.json",'],
    antigravity: ['{"mcpServers":{', '"sentry":{"serverUrl":"https://mcp.sentry.dev/mcp"},'],
    codex: ["", 'model = "gpt-5.4"\n'], grok: ["", "# Work profile\n"],
  } as const;
  for (const [harness, [after, key]] of Object.entries(ahead) as Array<[keyof typeof files, readonly [string, string]]>) {
    const written = fs.readFileSync(files[harness], "utf8");
    assert.ok(written.startsWith(after) && written.includes(linearUrl), harness);
    fs.writeFileSync(files[harness], after + key + written.slice(after.length));
  }
  assert.deepEqual(engines().restore().filter((line) => Object.values(files).some((file) => line.includes(file))), []);
  assert.deepEqual(Object.fromEntries(Object.entries(files).map(([harness, file]) => [harness, fs.readFileSync(file, "utf8")])), {
    claude: '{\n  "theme": "dark"}\n', codex: 'model = "gpt-5.4"\n', grok: "# Work profile\n",
    antigravity: '{"mcpServers":{"sentry":{"serverUrl":"https://mcp.sentry.dev/mcp"}}}\n',
    opencode: '{\n  "$schema": "https://opencode.ai/config.json"}\n', "gemini-cli": '{\n  "general": {"preferredEditor":"vim"}}\n',
  });
});

for (const changed of ["no approval", "spec", "JSON", "JSONC", "TOML"] as const) {
  test(`bounded approval: no settings are written with ${changed === "no approval" ? changed : `changed ${changed} bytes`}`, (t) => {
    const { homes, files, current } = translationSettings(scratchFolder(t, "packdeck-translate-approval-"));
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes) });
    const preview = engine.previewMcpTranslation(linearSpec);
    let spec = linearSpec;
    const changedFile = { JSON: "claude", JSONC: "opencode", TOML: "codex" } as const;
    if (changed === "spec") spec = Buffer.concat([linearSpec, Buffer.from("\n")]);
    if (changed !== "spec" && changed !== "no approval") {
      const key = changedFile[changed];
      current[key] += "\n";
      fs.writeFileSync(files[key], current[key]);
    }
    assert.throws(() => engine.applyMcpTranslation(spec, changed === "no approval" ? "" : preview.sha256), /needs approval|changed; preview it again/);
    assert.deepEqual(Object.values(files).map((file) => fs.readFileSync(file, "utf8")), Object.values(current));
    assert.equal(fs.existsSync(path.join(homes.packdeck, "translated-mcp.json")), false);
  });
}

// VISION.md: a switch that fails part way is undone, or it names the settings that still hold the change.
for (const changed of ["claude", "codex", "grok", "antigravity", "opencode", "gemini-cli"] as const) {
  test(`bounded rollback: a concurrent hand edit stops translation at ${changed}`, (t) => {
    const { homes, files, current } = translationSettings(scratchFolder(t, "packdeck-translate-rollback-"));
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), beforeWrite(file) {
      if (file === files[changed]) fs.appendFileSync(file, "\n");
    } });
    const preview = engine.previewMcpTranslation(linearSpec);
    assert.throws(() => engine.applyMcpTranslation(linearSpec, preview.sha256), /changed while Packdeck prepared the write/);
    current[changed] += "\n";
    assert.deepEqual(Object.values(files).map((file) => fs.readFileSync(file, "utf8")), Object.values(current));
    assert.equal(fs.existsSync(path.join(homes.packdeck, "translated-mcp.json")), false);
  });
}

// Rule (bounded check): for every MCP translation target whose settings folder or an ancestor folder cannot be opened
// (including OpenCode with opencode.jsonc, opencode.json, empty, emptied+recorded, linked, or symlink-loop folder, every
// sibling agent folder, nested closures, custom Claude home with closed userHome, and all targets closed together, across
// mode 000 and mode 400), preview and apply skip every affected agent once with its outermost closed folder named in plain
// words, still offer and write every open detected agent, leave every closed folder untouched, refuse apply when folder
// availability changes after preview, and let Restore put every written open agent back byte-for-byte.
test("bounded closed folders: every closed MCP target folder skips only its agent(s) in plain words and preserves open writes and Restore", (t) => {
  const allHarnesses = ["antigravity", "claude", "codex", "gemini-cli", "grok", "opencode"] as const;
  type Harness = (typeof allHarnesses)[number];
  let cases = 0;

  const checkPreviewApplyRestore = (
    label: string,
    homes: ReturnType<typeof defaultHomes>,
    files: Record<Harness, string>,
    current: Record<Harness, string>,
    expectedSkipped: Array<{ harness: Harness; path: string; code: "EACCES" | "ELOOP" }>,
    runClosed: (work: () => void) => void,
    options: { checkStaleOnReopen?: boolean; restoreWhileClosed?: boolean; opencodeAbsent?: "empty" | "loop" } = {},
  ) => {
    cases += 1;
    const engines = () => openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes) });
    const skippedMap = new Map(expectedSkipped.map((item) => [item.harness, item]));
    const expectedOpen = allHarnesses.filter((harness) => !skippedMap.has(harness));
    let staleSha = "";

    runClosed(() => {
      const engine = engines();
      const preview = engine.previewMcpTranslation(linearSpec);
      staleSha = preview.sha256;
      assert.deepEqual(
        preview.writes.map((write) => write.harness).sort(),
        [...expectedOpen],
        `${label}: open writes`,
      );
      assert.deepEqual(
        [...preview.skipped].sort((a, b) => a.harness.localeCompare(b.harness)),
        expectedSkipped
          .map(({ harness, path: closedPath, code }) => ({ harness, reason: `Packdeck could not open ${closedPath} (${code})` }))
          .sort((a, b) => a.harness.localeCompare(b.harness)),
        `${label}: skipped reasons`,
      );
      for (const item of preview.skipped) {
        assert.doesNotMatch(item.reason, /\bl?stat\b/, `${label}: no raw stat text`);
      }

      if (expectedOpen.length === 0) {
        assert.throws(() => engine.applyMcpTranslation(linearSpec, preview.sha256), /no writable destinations/, `${label}: refuses empty apply`);
        assert.equal(fs.existsSync(path.join(homes.packdeck, "translated-mcp.json")), false, `${label}: no journal written`);
        return;
      }

      engine.applyMcpTranslation(linearSpec, preview.sha256);
      for (const harness of expectedOpen) {
        assert.ok(fs.readFileSync(files[harness], "utf8").includes(linearUrl), `${label}: ${harness} written`);
      }

      if (options.restoreWhileClosed) {
        const notices = engines().restore();
        assert.ok(notices.every((line) => !line.includes("kept the ownership record")), `${label}: restore notices: ${notices.join("\n")}`);
        for (const harness of expectedOpen) {
          assert.equal(fs.readFileSync(files[harness], "utf8"), current[harness], `${label}: ${harness} restored while closed`);
        }
        const journal = JSON.parse(fs.readFileSync(path.join(homes.packdeck, "translated-mcp.json"), "utf8"));
        assert.equal(journal.entries.length, 0, `${label}: journal emptied while closed`);
      }
    });

    // After reopening, Restore must return every open agent byte-for-byte, closed folders must remain untouched,
    // and stale preview hashes from the closed state must be refused once only folder availability differs.
    if (expectedOpen.length > 0 && !options.restoreWhileClosed) {
      const notices = engines().restore();
      assert.ok(notices.every((line) => !line.includes("kept the ownership record")), `${label}: restore notices: ${notices.join("\n")}`);
      const journal = JSON.parse(fs.readFileSync(path.join(homes.packdeck, "translated-mcp.json"), "utf8"));
      assert.equal(journal.entries.length, 0, `${label}: journal emptied`);
    }

    if (options.checkStaleOnReopen) {
      assert.throws(
        () => engines().applyMcpTranslation(linearSpec, staleSha),
        /changed; preview it again/,
        `${label}: stale hash refused after availability change`,
      );
      if (expectedOpen.length > 0) {
        const journal = JSON.parse(fs.readFileSync(path.join(homes.packdeck, "translated-mcp.json"), "utf8"));
        assert.equal(journal.entries.length, 0, `${label}: journal still empty after stale refusal`);
      }
    }

    for (const harness of allHarnesses) {
      if (harness === "opencode" && options.opencodeAbsent) {
        assert.equal(fs.existsSync(files.opencode), false, `${label}: opencode.jsonc stays absent`);
        assert.equal(fs.existsSync(path.join(homes.opencode!, "opencode.json")), false, `${label}: opencode.json stays absent`);
        if (options.opencodeAbsent === "loop") {
          assert.equal(fs.lstatSync(homes.opencode!).isSymbolicLink(), true, `${label}: opencode symlink loop stays untouched`);
        } else {
          assert.deepEqual(fs.readdirSync(homes.opencode!), [], `${label}: opencode folder stays empty`);
        }
        continue;
      }
      assert.equal(fs.existsSync(files[harness]), true, `${label}: ${harness} settings file still exists`);
      assert.equal(fs.readFileSync(files[harness], "utf8"), current[harness], `${label}: ${harness} untouched/restored`);
    }
  };

  // Symlink loop (ELOOP) at ~/.config/opencode works even under root on POSIX.
  const loopScratch = fs.realpathSync.native(scratchFolder(t, "packdeck-translate-eloop-"));
  const canLink = canLinkFiles(t, loopScratch);
  if (canLink) {
    const { homes, files, current } = translationSettings(loopScratch);
    fs.rmSync(homes.opencode!, { recursive: true });
    fs.symlinkSync("opencode", homes.opencode!, "dir");
    checkPreviewApplyRestore(
      "opencode ELOOP",
      homes,
      files,
      current,
      [{ harness: "opencode", path: homes.opencode!, code: "ELOOP" }],
      (work) => work(),
      { opencodeAbsent: "loop" },
    );
  }

  if (readsEverything || passesThrough) return;

  const modes = [
    { label: "000", deny: denyRead },
    { label: "400", deny: denyEntry },
  ] as const;

  // Exhaustive single-folder, nested, OpenCode-variant, linked, and all-closed matrix across both mode 000 and mode 400.
  for (const mode of modes) {
    for (const opencodeLayout of ["opencode.jsonc", "opencode.json", "empty", "emptied-recorded"] as const) {
      const root = fs.realpathSync.native(scratchFolder(t, `packdeck-translate-oc-${opencodeLayout}-${mode.label}-`));
      const { homes, files, current } = translationSettings(root);
      if (opencodeLayout === "opencode.json") {
        fs.unlinkSync(files.opencode);
        files.opencode = path.join(homes.opencode!, "opencode.json");
        current.opencode = '{\n  "mcp": {"sentry":{"type":"remote","url":"https://mcp.sentry.dev/mcp"}}\n}\n';
        fs.writeFileSync(files.opencode, current.opencode);
      } else if (opencodeLayout === "empty") {
        fs.unlinkSync(files.opencode);
      } else if (opencodeLayout === "emptied-recorded") {
        // Record a stashed skill under OpenCode, then empty the folder and close it: closed (EACCES) must win over emptied.
        const skillDir = path.join(homes.opencode!, "skills", "migrations");
        fs.mkdirSync(skillDir, { recursive: true });
        fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: migrations\ndescription: Checks migrations\n---\n\nCheck.\n");
        const setupEngine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes) });
        setupEngine.toggleInstalledSkill({ packId: "installed:opencode", relativePath: "migrations", enabled: false });
        for (const entry of fs.readdirSync(homes.opencode!)) fs.rmSync(path.join(homes.opencode!, entry), { recursive: true, force: true });
      }

      checkPreviewApplyRestore(
        `opencode (${opencodeLayout}) mode ${mode.label}`,
        homes,
        files,
        current,
        [{ harness: "opencode", path: homes.opencode!, code: "EACCES" }],
        (work) => closed([homes.opencode!], work, mode.deny),
        {
          checkStaleOnReopen: true,
          restoreWhileClosed: opencodeLayout === "opencode.jsonc",
          ...(opencodeLayout === "empty" || opencodeLayout === "emptied-recorded" ? { opencodeAbsent: "empty" as const } : {}),
        },
      );
    }

    // Standard folder layouts across all 6 targets, nested parents, and all targets closed simultaneously.
    const layouts: Array<{
      name: string;
      shut: (homes: ReturnType<typeof defaultHomes>) => string[];
      skipped: (homes: ReturnType<typeof defaultHomes>) => Array<{ harness: Harness; path: string; code: "EACCES" }>;
    }> = [
      {
        name: ".config (parent of opencode)",
        shut: (h) => [path.dirname(h.opencode!)],
        skipped: (h) => [{ harness: "opencode", path: path.dirname(h.opencode!), code: "EACCES" }],
      },
      {
        name: ".config + .config/opencode (nested)",
        shut: (h) => [path.dirname(h.opencode!), h.opencode!],
        skipped: (h) => [{ harness: "opencode", path: path.dirname(h.opencode!), code: "EACCES" }],
      },
      {
        name: ".claude",
        shut: (h) => [h.claude],
        skipped: (h) => [{ harness: "claude", path: h.claude, code: "EACCES" }],
      },
      {
        name: ".codex",
        shut: (h) => [h.codex],
        skipped: (h) => [{ harness: "codex", path: h.codex, code: "EACCES" }],
      },
      {
        name: ".grok",
        shut: (h) => [h.grok],
        skipped: (h) => [{ harness: "grok", path: h.grok, code: "EACCES" }],
      },
      {
        name: ".gemini/config (antigravity only)",
        shut: (h) => [h.gemini],
        skipped: (h) => [{ harness: "antigravity", path: h.gemini, code: "EACCES" }],
      },
      {
        name: ".gemini (antigravity + gemini-cli)",
        shut: (h) => [h.geminiCli!],
        skipped: (h) => [
          { harness: "antigravity", path: h.geminiCli!, code: "EACCES" },
          { harness: "gemini-cli", path: h.geminiCli!, code: "EACCES" },
        ],
      },
      {
        name: ".gemini + .gemini/config (nested)",
        shut: (h) => [h.geminiCli!, h.gemini],
        skipped: (h) => [
          { harness: "antigravity", path: h.geminiCli!, code: "EACCES" },
          { harness: "gemini-cli", path: h.geminiCli!, code: "EACCES" },
        ],
      },
      {
        name: "all six targets closed",
        shut: (h) => [h.claude, h.codex, h.grok, h.geminiCli!, h.opencode!],
        skipped: (h) => [
          { harness: "claude", path: h.claude, code: "EACCES" },
          { harness: "codex", path: h.codex, code: "EACCES" },
          { harness: "grok", path: h.grok, code: "EACCES" },
          { harness: "antigravity", path: h.geminiCli!, code: "EACCES" },
          { harness: "gemini-cli", path: h.geminiCli!, code: "EACCES" },
          { harness: "opencode", path: h.opencode!, code: "EACCES" },
        ],
      },
    ];

    for (const layout of layouts) {
      const root = fs.realpathSync.native(scratchFolder(t, `packdeck-translate-closed-${mode.label}-`));
      const { homes, files, current } = translationSettings(root);
      checkPreviewApplyRestore(
        `${layout.name} mode ${mode.label}`,
        homes,
        files,
        current,
        layout.skipped(homes),
        (work) => closed(layout.shut(homes), work, mode.deny),
        { checkStaleOnReopen: layout.name === ".config (parent of opencode)" },
      );
    }

    // Linked OpenCode folder pointing to a closed directory or inside a closed parent.
    for (const closeParent of [false, true]) {
      const root = fs.realpathSync.native(scratchFolder(t, `packdeck-translate-linked-oc-${mode.label}-`));
      if (!canLinkFiles(t, root)) break;
      const { homes, files, current } = translationSettings(root);
      const vault = path.join(root, "vault");
      const targetDir = path.join(vault, "opencode");
      fs.mkdirSync(vault, { recursive: true });
      fs.renameSync(homes.opencode!, targetDir);
      fs.symlinkSync(targetDir, homes.opencode!, "dir");
      const toClose = closeParent ? vault : targetDir;
      checkPreviewApplyRestore(
        `linked opencode (${closeParent ? "parent" : "target"} closed) mode ${mode.label}`,
        homes,
        files,
        current,
        [{ harness: "opencode", path: homes.opencode!, code: "EACCES" }],
        (work) => closed([toClose], work, mode.deny),
      );
    }

    // Custom open PACKDECK_CLAUDE_HOME beside a closed userHome (parent of ~/.claude.json): only Claude is skipped.
    const customRoot = fs.realpathSync.native(scratchFolder(t, `packdeck-translate-closed-userhome-${mode.label}-`));
    const openHome = path.join(customRoot, "open");
    const closedUserHome = path.join(customRoot, "closed-home");
    fs.mkdirSync(openHome, { recursive: true });
    fs.mkdirSync(closedUserHome, { recursive: true });
    fs.writeFileSync(path.join(closedUserHome, ".claude.json"), '{"mcpServers":{}}\n');
    const { homes: baseHomes, files: baseFiles, current: baseCurrent } = translationSettings(openHome);
    const customHomes = { ...baseHomes, userHome: closedUserHome };
    const customFiles = { ...baseFiles, claude: path.join(closedUserHome, ".claude.json") };
    const customCurrent = { ...baseCurrent, claude: '{"mcpServers":{}}\n' };
    checkPreviewApplyRestore(
      `closed userHome with open custom claude home mode ${mode.label}`,
      customHomes,
      customFiles,
      customCurrent,
      [{ harness: "claude", path: closedUserHome, code: "EACCES" }],
      (work) => closed([closedUserHome], work, mode.deny),
    );
  }
  assert.equal(cases, canLink ? 33 : 28);
});
