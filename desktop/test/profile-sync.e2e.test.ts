import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { chromium, type Browser, type Page } from "playwright-core";
import electron from "electron";
import { runElectronProof } from "./electron-cleanup.ts";

const desktopDir = path.resolve(import.meta.dirname, "..");

async function freePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const address = srv.address();
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  assert.ok(address && typeof address === "object");
  return address.port;
}

async function waitForDebugger(app: { exitCode: number | null; signalCode: NodeJS.Signals | null }, port: number, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (app.exitCode !== null || app.signalCode !== null) {
      throw new Error(`Electron exited before debugger ready (${app.exitCode ?? app.signalCode})`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return;
    } catch {
      // retry until Electron opens CDP
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for CDP port ${port}`);
}

function seedPack(packdeckHome: string, id: string, source: string, commit: string | null, skills: string[], withHook = false) {
  const encoded = id.replace(/:/g, "--").replace(/\//g, "__");
  const filesDir = path.join(packdeckHome, "library", encoded, "files");
  fs.mkdirSync(path.join(filesDir, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(filesDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: id.split("/").pop() ?? id }));
  const skillRecords = skills.map((name) => {
    const dir = path.join(filesDir, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} test skill\n---\n# ${name}\n`);
    return { packId: id, name, author: "acme", directory: dir, relativePath: name };
  });
  if (withHook) {
    fs.mkdirSync(path.join(filesDir, "hooks"), { recursive: true });
    fs.writeFileSync(path.join(filesDir, "check.js"), "console.log('ok');\n");
    fs.writeFileSync(
      path.join(filesDir, "hooks", "hooks.json"),
      JSON.stringify({
        hooks: {
          PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/check.js" }] }],
        },
      }),
    );
  }
  fs.writeFileSync(
    path.join(packdeckHome, "library", encoded, "pack.json"),
    JSON.stringify({
      id,
      source,
      author: "acme",
      commit,
      branch: commit ? "main" : null,
      defaultBranch: commit ? "main" : null,
      skills: skillRecords,
      installedPluginNames: [id.split("/").pop() ?? id],
    }, null, 2) + "\n",
  );
}

async function openPage(browser: Browser): Promise<Page> {
  const context = browser.contexts()[0];
  const page = context.pages()[0] ?? (await context.waitForEvent("page"));
  await page.waitForLoadState("domcontentloaded");
  return page;
}

test("Profiles UI exports deterministic JSON and imports after preview without auto-fetching or auto-approving", async () => {
  // Intent: goal Profiles UI export and import with preview of missing packs, differences, and fresh approval requirements.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-sync-e2e-"));
  const home = path.join(tmp, "home");
  const packdeckHome = path.join(tmp, "packdeck");
  const accountsHome = path.join(tmp, "accounts");
  const profileDir = path.join(tmp, "electron-profile");
  const proofDir = process.env.PACKDECK_PROOF_DIR;
  if (proofDir) fs.mkdirSync(proofDir, { recursive: true });

  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.mkdirSync(accountsHome, { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(path.join(packdeckHome, "library"), { recursive: true });
  fs.mkdirSync(path.join(packdeckHome, "backups"), { recursive: true });
  fs.mkdirSync(path.join(packdeckHome, "generated"), { recursive: true });

  seedPack(packdeckHome, "acme/starter", "https://github.com/acme/starter", "0123456789abcdef0123456789abcdef01234567", ["alpha"], true);
  fs.writeFileSync(
    path.join(packdeckHome, "profiles.json"),
    JSON.stringify([{ name: "Daily", on: false, members: [{ packId: "acme/starter" }] }], null, 2) + "\n",
  );
  fs.writeFileSync(path.join(packdeckHome, "tags.json"), JSON.stringify({ "acme/starter:alpha": ["core", "writing"] }, null, 2) + "\n");
  fs.writeFileSync(path.join(packdeckHome, "plugin-history.json"), JSON.stringify({ version: 1, keep: 20, sets: [{ id: "CANARY_UI_HISTORY", targets: [] }] }));
  fs.writeFileSync(path.join(accountsHome, "accounts.json"), JSON.stringify({ codex: { access: "CANARY_UI_ACCOUNT" } }));

  const importBundle = JSON.stringify({
    format: "packdeck-profiles",
    version: 1,
    packs: [
      {
        id: "acme/starter",
        source: "https://github.com/acme/starter",
        sourceKind: "github",
        commit: "fedcba9876543210fedcba9876543210fedcba98",
        branch: "main",
        defaultBranch: "main",
        author: "acme",
        skills: [{ name: "alpha", relativePath: "alpha" }, { name: "gamma", relativePath: "gamma" }],
        parts: [{
          id: "hook-remote-1",
          kind: "hook",
          root: ".",
          config: "hooks/hooks.json",
          key: "PostToolUse/0/0",
          label: "hook on PostToolUse matching Write",
          hash: "a".repeat(64),
          refused: false,
        }],
      },
      {
        id: "acme/missing-pack",
        source: "https://github.com/acme/missing-pack",
        sourceKind: "github",
        commit: "1111111111111111111111111111111111111111",
        branch: "main",
        defaultBranch: "main",
        author: "acme",
        skills: [{ name: "remote-only" }],
        parts: [{
          id: "hook-missing-1",
          kind: "hook",
          root: ".",
          config: "hooks/hooks.json",
          key: "PreToolUse/0/0",
          label: "hook on PreToolUse matching Bash",
          hash: "b".repeat(64),
          refused: false,
        }],
      },
    ],
    profiles: [
      {
        name: "Synced Review",
        members: [
          { packId: "acme/starter", kind: "skill", skillName: "gamma" },
          { packId: "acme/missing-pack", kind: "skill" },
        ],
      },
    ],
    tags: { "acme/starter:alpha": ["synced"] },
    excluded: { approvals: true, pluginHistory: true, state: true, codeViews: true, localPaths: true, accounts: true },
  }, null, 2);

  const port = await freePort();
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PACKDECK_HOME: packdeckHome,
    PACKDECK_ACCOUNTS_HOME: accountsHome,
  };

  try {
    await runElectronProof(
      electron,
      [desktopDir, `--user-data-dir=${profileDir}`, `--remote-debugging-port=${port}`],
      { env },
      async (app, connected) => {
        await waitForDebugger(app, port);
        const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
        connected(browser);
        const page = await openPage(browser);
        await page.waitForSelector(".detail-head", { timeout: 30_000 });
        await page.getByRole("button", { name: "Export" }).waitFor({ timeout: 10_000 });
        await page.getByRole("button", { name: "Import" }).waitFor({ timeout: 10_000 });

        if (proofDir) {
          await page.waitForTimeout(250);
          await page.screenshot({ path: path.join(proofDir, "after-profiles.png") });
        }

        // Export dialog shows deterministic JSON and excludes local-only files/secrets.
        await page.getByRole("button", { name: "Export" }).click();
        const exportBox = page.locator("#profile-export-json");
        await exportBox.waitFor({ timeout: 10_000 });
        await page.waitForFunction(() => {
          const el = document.querySelector<HTMLTextAreaElement>("#profile-export-json");
          return Boolean(el && el.value.includes("packdeck-profiles"));
        });
        const exportedText = await exportBox.inputValue();
        assert.equal(exportedText.includes("CANARY_UI_HISTORY"), false);
        assert.equal(exportedText.includes("CANARY_UI_ACCOUNT"), false);
        assert.equal(exportedText.includes(home), false);
        assert.equal(exportedText.includes(packdeckHome), false);
        assert.match(exportedText, /"commit": "0123456789abcdef0123456789abcdef01234567"/);
        if (proofDir) {
          await page.waitForTimeout(200);
          await page.screenshot({ path: path.join(proofDir, "after-export-dialog.png") });
        }
        await page.getByRole("button", { name: "Close" }).first().click();

        // Import dialog keeps Apply disabled until Preview is run, shows every diff, and never approves/fetches.
        await page.getByRole("button", { name: "Import" }).click();
        const importBox = page.locator("#profile-import-json");
        await importBox.waitFor({ timeout: 10_000 });
        const applyBtn = page.getByRole("button", { name: "Import profiles" });
        assert.equal(await applyBtn.isDisabled(), true);

        await importBox.fill(importBundle);
        assert.equal(await applyBtn.isDisabled(), true);
        await page.getByRole("button", { name: "Preview import" }).click();

        const preview = page.getByTestId("profile-import-preview");
        await preview.waitFor({ timeout: 10_000 });
        const previewText = await preview.innerText();
        assert.match(previewText, /acme\/missing-pack/);
        assert.match(previewText, /gamma/);
        assert.match(previewText, /fedcba9/);
        assert.match(previewText, /fresh local exact-byte approval/i);
        assert.equal(await applyBtn.isEnabled(), true);

        if (proofDir) {
          await page.waitForTimeout(200);
          await page.screenshot({ path: path.join(proofDir, "after-import-preview.png") });
          // Compact 760x560 dark mode verification.
          await page.setViewportSize({ width: 760, height: 560 });
          await page.emulateMedia({ colorScheme: "dark" });
          await page.waitForTimeout(250);
          await page.screenshot({ path: path.join(proofDir, "after-import-preview-compact-dark.png") });
          await page.setViewportSize({ width: 1180, height: 760 });
          await page.emulateMedia({ colorScheme: "light" });
        }

        await applyBtn.click();
        await page.getByRole("listitem").filter({ hasText: "Synced Review" }).first().waitFor({ timeout: 10_000 }).catch(() => undefined);
        await page.waitForFunction(() => document.body.innerText.includes("Synced Review"), { timeout: 10_000 });

        const savedProfiles = JSON.parse(fs.readFileSync(path.join(packdeckHome, "profiles.json"), "utf8"));
        const imported = savedProfiles.find((p: { name: string }) => p.name === "Synced Review");
        assert.ok(imported, "Synced Review profile saved");
        assert.equal(imported.on, false, "Imported profile must start off");
        assert.equal(fs.existsSync(path.join(packdeckHome, "approvals.json")), false, "approvals.json must never be written on import");
        assert.equal(fs.existsSync(path.join(packdeckHome, "library", "acme__missing-pack")), false, "missing pack must never be auto-fetched");
      },
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
