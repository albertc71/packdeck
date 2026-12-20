import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setup, waitForDom } from "./panel-setup.ts";

test("Loadout view renders per-agent cost, profile deltas, and workspace picker preview", async (t) => {
  const { dir, doc, dom, nav } = await setup(t);
  const workspace = path.join(dir, "repo");
  for (const rel of [".claude/skills/repo-skill", ".agents/skills/shared-ws", ".cursor/skills/cursor-ws", ".github/skills/gh-ws", ".opencode/skills/oc-ws"]) {
    const folder = path.join(workspace, ...rel.split("/"));
    fs.mkdirSync(folder, { recursive: true });
    const name = path.basename(folder);
    fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: Repo override for ${name}\n---\n\nDetails.\n`, "utf8");
  }

  let pickedCalls = 0;
  dom.window.packdeckPickDirectory = async () => {
    pickedCalls++;
    return workspace;
  };

  nav("loadout");
  await waitForDom(doc, "Loadout view loads", () => doc.querySelector('[data-testid="loadout-view"] [data-testid="loadout-summary-tokens"]'));

  assert.ok(doc.querySelector('[data-testid="loadout-summary-loaded"]'));
  assert.ok(doc.querySelector('[data-testid="loadout-profile-impacts"]'));

  const pickBtn = doc.querySelector<HTMLButtonElement>('[data-testid="loadout-pick-workspace"]');
  assert.ok(pickBtn, "Browse folder button renders when packdeckPickDirectory is present");
  pickBtn.click();

  await waitForDom(doc, "Workspace preview shows all 5 folders", () =>
    doc.querySelector('[data-testid="loadout-workspace-status"]')?.textContent?.includes(".github/skills"),
  );
  assert.equal(pickedCalls, 1);
  const statusText = doc.querySelector('[data-testid="loadout-workspace-status"]')?.textContent ?? "";
  for (const folder of [".claude", ".agents", ".cursor", ".github/skills", ".opencode"]) {
    assert.ok(statusText.includes(folder), `Expected workspace status to list ${folder}`);
  }

  const clearBtn = doc.querySelector<HTMLButtonElement>('[data-testid="loadout-clear-workspace"]');
  assert.ok(clearBtn);
  clearBtn.click();
  await waitForDom(doc, "Workspace status clears", () => !doc.querySelector('[data-testid="loadout-workspace-status"]'));
});
