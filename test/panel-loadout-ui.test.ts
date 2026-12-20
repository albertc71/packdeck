import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setup, waitForDom } from "./panel-setup.ts";

test("Loadout view renders per-agent cost, profile deltas, and accurate workspace detection badges", async (t) => {
  const { dir, doc, dom, nav } = await setup(t);
  const fullWorkspace = path.join(dir, "repo-full");
  for (const rel of [".claude/skills/repo-skill", ".agents/skills/shared-ws", ".cursor/skills/cursor-ws", ".github/skills/gh-ws", ".opencode/skills/oc-ws"]) {
    const folder = path.join(fullWorkspace, ...rel.split("/"));
    fs.mkdirSync(folder, { recursive: true });
    const name = path.basename(folder);
    fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: Repo override for ${name}\n---\n\nDetails.\n`, "utf8");
  }
  const claudeOnlyWorkspace = path.join(dir, "repo-claude-only");
  fs.mkdirSync(path.join(claudeOnlyWorkspace, ".claude", "skills", "only-claude"), { recursive: true });
  fs.writeFileSync(
    path.join(claudeOnlyWorkspace, ".claude", "skills", "only-claude", "SKILL.md"),
    "---\nname: only-claude\ndescription: Single folder workspace\n---\n\nDetails.\n",
    "utf8",
  );

  let nextWorkspace = fullWorkspace;
  let pickedCalls = 0;
  dom.window.packdeckPickDirectory = async () => {
    pickedCalls++;
    return nextWorkspace;
  };

  nav("loadout");
  await waitForDom(doc, "Loadout view loads", () => doc.querySelector('[data-testid="loadout-view"] [data-testid="loadout-summary-tokens"]'));

  assert.ok(doc.querySelector('[data-testid="loadout-summary-loaded"]'));
  assert.ok(doc.querySelector('[data-testid="loadout-profile-impacts"]'));

  const pickBtn = doc.querySelector<HTMLButtonElement>('[data-testid="loadout-pick-workspace"]');
  assert.ok(pickBtn, "Browse folder button renders when packdeckPickDirectory is present");
  pickBtn.click();

  await waitForDom(doc, "Workspace preview detects all 5 folders", () =>
    doc.querySelectorAll('[data-testid="loadout-workspace-status"] [data-detected="true"]').length === 5,
  );
  assert.equal(pickedCalls, 1);
  const detectedAll = [...doc.querySelectorAll('[data-testid="loadout-workspace-status"] [data-detected="true"]')].map((el) => el.textContent?.trim());
  assert.deepEqual(detectedAll, [".claude", ".agents", ".cursor", ".github/skills", ".opencode"]);

  // Switch to a workspace with ONLY .claude and confirm only .claude reads data-detected="true"
  nextWorkspace = claudeOnlyWorkspace;
  pickBtn.click();
  await waitForDom(doc, "Workspace preview updates to only .claude detected", () =>
    doc.querySelectorAll('[data-testid="loadout-workspace-status"] [data-detected="true"]').length === 1,
  );
  const detectedOne = [...doc.querySelectorAll('[data-testid="loadout-workspace-status"] [data-detected="true"]')].map((el) => el.textContent?.trim());
  assert.deepEqual(detectedOne, [".claude"]);

  const clearBtn = doc.querySelector<HTMLButtonElement>('[data-testid="loadout-clear-workspace"]');
  assert.ok(clearBtn);
  clearBtn.click();
  await waitForDom(doc, "Workspace status clears", () => !doc.querySelector('[data-testid="loadout-workspace-status"]'));
});
