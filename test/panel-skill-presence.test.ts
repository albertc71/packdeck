import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { HARNESSES } from "../src/harness-registry.ts";
import { defaultHomes } from "../src/paths.ts";
import { fixtures, setup, waitForDom } from "./panel-setup.ts";

// Intent (skill switches and absent agents): a skill card shows switches only for agents whose folder Packdeck found,
// so its switch acts for them alone, and a folder no found agent reads says so instead of offering a switch.
test("on a computer with Claude Code alone, skill cards show and switch Claude Code only", async (t) => {
  let homes = defaultHomes("");
  const { doc, nav } = await setup(t, undefined, (dir) => {
    homes = { ...defaultHomes(path.join(dir, "home")), packdeck: path.join(dir, "packdeck") };
    fs.mkdirSync(homes.claude, { recursive: true });
    fs.writeFileSync(path.join(homes.claude, "settings.json"), "{}\n");
    fs.cpSync(path.join(fixtures, "ub", "skills", "ub-mode"), path.join(homes.claude, "skills", "ub-mode"), { recursive: true });
    fs.cpSync(path.join(fixtures, "toolkit", "skills", "review-pr"), path.join(homes.agents!, "skills", "review-pr"), { recursive: true });
    return { homes };
  });
  nav("installed");
  const results = doc.querySelector<HTMLElement>(".skill-results")!;
  Object.defineProperties(results, { clientWidth: { value: 1000 }, clientHeight: { value: 1200 }, scrollTop: { value: 0, writable: true } });
  results.dispatchEvent(new doc.defaultView!.Event("scroll"));
  const card = (key: string) => results.querySelector<HTMLElement>(`[data-skill-key="${key}"]`);
  await waitForDom(doc, "the skill cards", () => card("installed:claude:ub-mode") && card("installed:agents:review-pr") && card("matt:skills/grill-with-docs"));

  const claudeFolder = card("installed:claude:ub-mode")!;
  assert.deepEqual([...claudeFolder.querySelectorAll("button[aria-pressed]")].map((node) => node.querySelector(".truncate")?.textContent), ["Claude"]);
  assert.doesNotMatch(claudeFolder.textContent!, /moves a shared folder/);

  const library = card("matt:skills/grill-with-docs")!;
  assert.deepEqual([...library.querySelectorAll('[data-slot="badge"] .truncate')].map((node) => node.textContent), ["Claude"]);

  const shared = card("installed:agents:review-pr")!;
  assert.equal(shared.querySelectorAll("button[aria-pressed]").length, 0);
  assert.match(shared.textContent!, /No agent found on this computer reads this folder\./);
  assert.equal(shared.querySelector<HTMLButtonElement>('button[role="switch"]')!.disabled, true);

  claudeFolder.querySelector<HTMLButtonElement>('button[role="switch"]')!.click();
  await waitForDom(doc, "the reload steps", () => doc.querySelector("#messages .chip"));
  const steps = [...doc.querySelectorAll("#messages .chip")].map((chip) => chip.childNodes[0].textContent);
  assert.deepEqual(steps, [HARNESSES.find((spec) => spec.id === "claude")!.display]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")).skillOverrides, { "ub-mode": "off" });
  assert.ok(fs.existsSync(path.join(homes.claude, "skills", "ub-mode", "SKILL.md")), "the folder stays where Claude Code reads it");
  for (const missing of [homes.codex, homes.gemini, homes.grok, homes.kimi!]) assert.equal(fs.existsSync(missing), false, `${missing} is not created`);
});
