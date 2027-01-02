// Intent: Settings -> Command line exposes a calm borderless Agent tools pack row (no framed cards or pills)
// to install or update builtin:packdeck-tools without modifying agent settings.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { addBuiltinPack, builtinPackFiles, builtinPackStatus, PACKDECK_TOOLS_ID } from "../src/builtin-packs.ts";
import { packDir } from "../src/paths.ts";
import { setup, tick } from "./panel-setup.ts";
import { scratchFolder } from "./scratch-folder.ts";

async function until(label: string, ready: () => unknown) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const value = ready();
    if (value) return value;
    await tick();
  }
  assert.fail(`timed out waiting for ${label}`);
}

// Formal verification (bounded check 3):
// Rule: Across every combination of pack record state (absent, current, outdated, foreign-source) and files slot
// state (present, gone, unexpected-extra, partial, symlink, plain-file), builtinPackStatus reports the unique
// expected state, and installing or updating builtin:packdeck-tools refuses symlinked, non-directory, unexpected,
// or current-version partial slots without overwriting them while upgrading outdated copies cleanly.
test("formal bounded check: builtinPackStatus and addBuiltinPack cover every pack/files state safely", (t) => {
  const packStates = ["absent", "current", "outdated", "foreign-source"] as const;
  const fileStates = ["present", "gone", "unexpected", "partial", "symlink", "file"] as const;
  let cases = 0;

  for (const packState of packStates) {
    for (const fileState of fileStates) {
      if (packState === "absent" && fileState !== "present") continue;
      cases += 1;
      const root = scratchFolder(t, `packdeck-agent-tools-state-${packState}-${fileState}-`);
      const home = path.join(root, "packdeck");
      const outside = path.join(root, "outside");
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(outside, "keep.txt"), "keep\n");

      if (packState !== "absent") {
        addBuiltinPack(home, PACKDECK_TOOLS_ID);
        const dir = packDir(home, PACKDECK_TOOLS_ID);
        const recordFile = path.join(dir, "pack.json");
        const record = JSON.parse(fs.readFileSync(recordFile, "utf8")) as Record<string, unknown>;
        if (packState === "outdated") {
          record.version = "0".repeat(64);
          fs.writeFileSync(recordFile, JSON.stringify(record, null, 2) + "\n");
        } else if (packState === "foreign-source") {
          record.source = "https://example.com/other";
          fs.writeFileSync(recordFile, JSON.stringify(record, null, 2) + "\n");
        }

        const filesDir = path.join(dir, "files");
        if (fileState === "gone") {
          fs.rmSync(filesDir, { recursive: true, force: true });
        } else if (fileState === "unexpected") {
          fs.rmSync(filesDir, { recursive: true, force: true });
          fs.writeFileSync(path.join(dir, "extra.txt"), "unexpected\n");
        } else if (fileState === "partial") {
          fs.rmSync(path.join(filesDir, "packdeck-change"), { recursive: true, force: true });
        } else if (fileState === "symlink") {
          fs.rmSync(filesDir, { recursive: true, force: true });
          fs.symlinkSync(outside, filesDir, process.platform === "win32" ? "junction" : "dir");
        } else if (fileState === "file") {
          fs.rmSync(filesDir, { recursive: true, force: true });
          fs.writeFileSync(filesDir, "not a directory\n");
        }
      }

      const status = builtinPackStatus(home, PACKDECK_TOOLS_ID);
      const expectedState =
        packState === "absent"
          ? "not-installed"
          : fileState === "symlink" || fileState === "file" || fileState === "unexpected" || (fileState === "partial" && packState === "current")
            ? "problem"
            : fileState === "gone"
              ? "files-missing"
              : packState === "current"
                ? "installed"
                : "update-available";

      assert.equal(status.state, expectedState, `case ${packState}/${fileState}`);
      assert.deepEqual(status.skills, ["packdeck-build", "packdeck-change"]);

      if (expectedState === "problem") {
        assert.ok(status.message, `problem must include a message (${packState}/${fileState})`);
        assert.throws(() => addBuiltinPack(home, PACKDECK_TOOLS_ID), /is not a plain pack folder|files|unexpected|extra|Packdeck did not replace/);
        // Outside target untouched
        assert.equal(fs.readFileSync(path.join(outside, "keep.txt"), "utf8"), "keep\n");
      } else {
        const result = addBuiltinPack(home, PACKDECK_TOOLS_ID);
        assert.equal(result.id, PACKDECK_TOOLS_ID);
        const after = builtinPackStatus(home, PACKDECK_TOOLS_ID);
        assert.equal(after.state, "installed", `after addBuiltinPack for ${packState}/${fileState}`);
        const shipped = builtinPackFiles(PACKDECK_TOOLS_ID)!;
        for (const [rel, text] of Object.entries(shipped)) {
          assert.equal(
            fs.readFileSync(path.join(packDir(home, PACKDECK_TOOLS_ID), "files", ...rel.split("/")), "utf8"),
            text,
          );
        }
      }
    }
  }
  assert.equal(cases, 19);
});

test("Settings -> Command line shows calm borderless Agent tools pack row and installs, updates, restores, and flags blocked copies", async (t) => {
  const { dom, dir } = await setup(t);
  const doc = dom.window.document;
  const packdeckHome = path.join(dir, "packdeck");
  const claudeSettingsFile = path.join(dir, "claude", "settings.json");
  const claudeBefore = fs.readFileSync(claudeSettingsFile, "utf8");

  // Open Settings -> Advanced
  const settingsBtn = await until("Settings nav", () =>
    [...doc.querySelectorAll("button")].find((b) => b.getAttribute("data-focus-key") === "nav:settings"),
  ) as HTMLButtonElement;
  settingsBtn.click();

  const details = await until("Advanced details", () => doc.querySelector(".settings details")) as HTMLDetailsElement;
  if (!details.open) (details.querySelector("summary") as HTMLElement).click();

  const section = await until("Command line section", () => doc.querySelector('[data-testid="settings-cli-shim"]')) as HTMLElement;
  // Calm Settings look: no framed Card and no Badge pills inside Command line.
  assert.equal(section.querySelector('[data-slot="card"]'), null, "Command line must not render a framed Card");
  assert.equal(section.querySelector('[data-slot="badge"]'), null, "Command line must not render Badge pills");

  const heading = section.querySelector("h3");
  assert.equal(heading?.textContent?.trim(), "Command line");

  const row = section.querySelector('[data-testid="settings-agent-tools"]') as HTMLElement;
  assert.ok(row, "Agent tools pack row must render even without window.packdeckCliShim");
  const installBtn = [...row.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Install") as HTMLButtonElement;
  assert.ok(installBtn, "Install button must appear when builtin:packdeck-tools is not installed");

  // One-click Install writes builtin:packdeck-tools without touching agent settings.
  installBtn.click();
  await until("Agent tools Installed status", () =>
    doc.querySelector('[data-testid="agent-tools-status"]')?.textContent?.trim() === "Installed"
      && doc.querySelector('#app[aria-busy="false"]'),
  );
  assert.equal(fs.readFileSync(claudeSettingsFile, "utf8"), claudeBefore, "Installing Agent tools pack must not touch agent settings");
  assert.equal(builtinPackStatus(packdeckHome, PACKDECK_TOOLS_ID).state, "installed");

  // Trigger a real engine refresh via the Allow pack updates switch (which runs through run() -> packdeck.snapshot).
  const refreshSettings = () => {
    const toggle = [...doc.querySelectorAll('button[role="switch"]')].find((b) => b.getAttribute("aria-label") === "Allow pack updates") as HTMLButtonElement;
    assert.ok(toggle, "Allow pack updates switch must exist");
    toggle.click();
  };

  // Click Show in Library to verify navigation from the Installed state, then come back to Settings.
  const showLibBtn = [...row.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Show in Library") as HTMLButtonElement;
  assert.ok(showLibBtn, "Show in Library button must appear when installed");
  showLibBtn.click();
  await until("Library showing builtin:packdeck-tools", () => doc.querySelector('[data-pack-heading="builtin:packdeck-tools"]'));
  (doc.querySelector('[data-focus-key="nav:settings"]') as HTMLButtonElement).click();
  const adv2 = await until("Advanced details 2", () => doc.querySelector(".settings details")) as HTMLDetailsElement;
  if (!adv2.open) (adv2.querySelector("summary") as HTMLElement).click();

  // Outdated version on disk -> Update available -> one-click Update refreshes to shipped version.
  const recordFile = path.join(packDir(packdeckHome, PACKDECK_TOOLS_ID), "pack.json");
  const record = JSON.parse(fs.readFileSync(recordFile, "utf8")) as Record<string, unknown>;
  record.version = "0".repeat(64);
  fs.writeFileSync(recordFile, JSON.stringify(record, null, 2) + "\n");

  refreshSettings();
  await until("Update available status", () =>
    doc.querySelector('[data-testid="agent-tools-status"]')?.textContent?.trim() === "Update available"
      && doc.querySelector('#app[aria-busy="false"]'),
  );
  const updateBtn = [...doc.querySelectorAll('[data-testid="settings-agent-tools"] button')].find((b) => b.textContent?.trim() === "Update") as HTMLButtonElement;
  assert.ok(updateBtn, "Update button must appear when outdated");
  updateBtn.click();
  await until("Updated back to Installed", () =>
    doc.querySelector('[data-testid="agent-tools-status"]')?.textContent?.trim() === "Installed"
      && doc.querySelector('#app[aria-busy="false"]'),
  );
  assert.equal(builtinPackStatus(packdeckHome, PACKDECK_TOOLS_ID).state, "installed");

  // Missing files -> Files missing + Restore files -> restores files cleanly.
  const filesDir = path.join(packDir(packdeckHome, PACKDECK_TOOLS_ID), "files");
  fs.rmSync(filesDir, { recursive: true, force: true });
  refreshSettings();
  await until("Files missing status", () =>
    doc.querySelector('[data-testid="agent-tools-status"]')?.textContent?.trim() === "Files missing"
      && doc.querySelector('#app[aria-busy="false"]'),
  );
  const restoreBtn = [...doc.querySelectorAll('[data-testid="settings-agent-tools"] button')].find((b) => b.textContent?.trim() === "Restore files") as HTMLButtonElement;
  assert.ok(restoreBtn, "Restore files button must appear when files are missing");
  restoreBtn.click();
  await until("Restored back to Installed", () =>
    doc.querySelector('[data-testid="agent-tools-status"]')?.textContent?.trim() === "Installed"
      && doc.querySelector('#app[aria-busy="false"]'),
  );
  assert.equal(builtinPackStatus(packdeckHome, PACKDECK_TOOLS_ID).state, "installed");

  // Symlinked files slot -> Blocked with message and no destructive button.
  const outside = path.join(dir, "outside-tools");
  fs.mkdirSync(outside, { recursive: true });
  fs.rmSync(filesDir, { recursive: true, force: true });
  fs.symlinkSync(outside, filesDir, process.platform === "win32" ? "junction" : "dir");
  refreshSettings();
  await until("Blocked status", () =>
    doc.querySelector('[data-testid="agent-tools-status"]')?.textContent?.trim() === "Blocked"
      && doc.querySelector('#app[aria-busy="false"]'),
  );
  assert.ok(doc.querySelector('[data-testid="agent-tools-message"]')?.textContent?.includes("builtin:packdeck-tools"));
  assert.equal(doc.querySelectorAll('[data-testid="settings-agent-tools"] button').length, 0);
});
