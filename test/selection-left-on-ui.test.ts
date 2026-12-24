// Intent: when Packdeck cannot move a skill's folder away, other switches still go through and name the skill they left
// on. In the app, Disable sends the picked installed skills first and the library ones after, so a first answer that was
// an error left every picked library skill on.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { agentName } from "../src/harness-registry.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { setup } from "./panel-setup.ts";

test("Disable switches the picked library skill off and names each installed one that has to stay on", { skip: readsEverything }, async (t) => {
  const { dir, service, doc, button, nav, until } = await setup(t, undefined, (dir) => {
    const skills = path.join(dir, "cursor", "skills");
    for (const [name, description] of [["changelog", "Keeps CHANGELOG.md in order after each merge"], ["release-notes", "Drafts release notes from merged pull requests"]]) {
      fs.mkdirSync(path.join(skills, name), { recursive: true });
      fs.writeFileSync(path.join(skills, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n`);
    }
    const home = (name: string) => path.join(dir, name);
    return { homes: {
      packdeck: home("packdeck"), claude: home("claude"), codex: home("codex"), gemini: home("gemini"), grok: home("grok"), cursor: home("cursor"),
      skillRoots: [{ id: "cursor", path: skills, harnesses: ["cursor"], configHarnesses: [] }],
    } };
  });
  const taken = path.join(dir, "packdeck", "disabled", "cursor", "changelog");
  fs.mkdirSync(taken, { recursive: true });
  const unreadable = path.join(dir, "cursor", "skills", "release-notes", "SKILL.md");
  denyRead(unreadable);

  button("Refresh").click();
  await until("Refresh finishes", () => doc.querySelector("#app[aria-busy=false]"));
  nav("installed");
  const card = (key: string) => doc.querySelector<HTMLElement>(`.skill-card[data-skill-key="${key}"]`);
  const picked = ["installed:cursor:changelog", "installed:cursor:release-notes", "matt:skills/tdd"];
  await until("the three skills are listed", () => picked.every(card));
  for (const key of picked) card(key)!.querySelector<HTMLButtonElement>('[role="checkbox"]')!.click();
  [...doc.querySelectorAll<HTMLButtonElement>(".batch-toolbar button")].find((node) => node.textContent?.trim() === "Disable")!.click();
  await until("Disable finishes", () => doc.querySelector("#app[aria-busy=false]") && doc.querySelector("#messages")!.textContent);

  const said = doc.querySelector("#messages")!.textContent!;
  assert.ok(!doc.querySelector("#messages .error"), said);
  assert.equal(said.split(`changelog stays on for ${agentName("cursor")}: ${taken} already exists`).length, 2, said);
  assert.equal(said.split(`Packdeck could not read ${unreadable} (`).length, 2, said);
  assert.deepEqual(service.status().switches.map(({ packId, name, enabled }) => ({ packId, name, enabled })), [{ packId: "matt", name: "tdd", enabled: false }]);
  const shown = (key: string) => card(key)!.querySelector('[role="switch"]')!.getAttribute("aria-checked");
  assert.deepEqual([shown("installed:cursor:changelog"), shown("matt:skills/tdd")], ["true", "false"]);
});
