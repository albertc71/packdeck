import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setup, waitForDom, waitForResults } from "./panel-setup.ts";

// Regression: filtering same-name Claude plugins must not transfer one folder's open Details to its sibling.
test("Third-party plugins keeps the matching folder's Details open when filtering by its skill", async (t) => {
  const { doc, nav, type } = await setup(t, undefined, (dir) => {
    const claude = path.join(dir, "claude");
    fs.writeFileSync(path.join(claude, "settings.json"), '{"enabledPlugins":{"review-tools@skills-dir":true}}');
    for (const [folder, skill] of [["review-core", "check-changes"], ["review-docs", "check-docs"]]) {
      const root = path.join(claude, "skills", folder);
      fs.mkdirSync(path.join(root, ".claude-plugin"), { recursive: true });
      fs.writeFileSync(path.join(root, ".claude-plugin", "plugin.json"), '{"name":"review-tools","version":"1.2.0"}');
      fs.mkdirSync(path.join(root, "skills", skill), { recursive: true });
      fs.writeFileSync(path.join(root, "skills", skill, "SKILL.md"), `---\nname: ${skill}\ndescription: Check the proposed change.\n---\nReview the diff.\n`);
    }
    return {};
  });
  nav("skills");
  const tab = '[data-focus-key="hub-tab:native-plugins"]';
  await waitForDom(doc, "Third-party plugins tab", () => doc.querySelector(tab));
  doc.querySelector<HTMLButtonElement>(tab)!.click();
  const cards = () => doc.querySelectorAll('[data-native-plugin="claude:review-tools@skills-dir"]');
  await waitForDom(doc, "both local folders", () => cards().length === 2);
  const docs = [...cards()].find((card) => card.textContent?.includes("review-docs"));
  assert.ok(docs);
  docs.querySelector("summary")!.click();
  type(doc.querySelector<HTMLInputElement>('[aria-label="Search plugins"]')!, "check-docs");
  await waitForResults(doc);
  assert.equal(cards().length, 1, "only the folder providing check-docs should be visible");
  assert.match(cards()[0].textContent ?? "", /review-docs/);
  assert.ok(cards()[0].querySelector("details[open]"), "Details must stay open on the documentation folder");
});

test("Third-party plugins lists a claude plugin init folder with root SKILL.md and excludes ordinary standalone skills", async (t) => {
  const { doc, nav } = await setup(t, undefined, (dir) => {
    const claude = path.join(dir, "claude");
    const initDir = path.join(claude, "skills", "release-helper");
    fs.mkdirSync(path.join(initDir, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(path.join(initDir, ".claude-plugin", "plugin.json"), JSON.stringify({
      name: "release-helper",
      version: "0.1.0",
      description: "Guides release checks",
      skills: ["./"],
    }));
    fs.writeFileSync(path.join(initDir, "SKILL.md"), "---\nname: release-helper\ndescription: Guides release checks\n---\n");
    fs.writeFileSync(path.join(initDir, ".mcp.json"), JSON.stringify({ mcpServers: { "release-api": { command: "node" } } }));

    const standalone = path.join(claude, "skills", "plain-notes");
    fs.mkdirSync(standalone, { recursive: true });
    fs.writeFileSync(path.join(standalone, "SKILL.md"), "---\nname: plain-notes\ndescription: Ordinary standalone skill\n---\n");
    return {};
  });
  nav("skills");
  const tab = '[data-focus-key="hub-tab:native-plugins"]';
  await waitForDom(doc, "Third-party plugins tab", () => doc.querySelector(tab));
  doc.querySelector<HTMLButtonElement>(tab)!.click();
  await waitForDom(doc, "release-helper card", () => doc.querySelector('[data-native-plugin="claude:release-helper@skills-dir"]'));
  const card = doc.querySelector('[data-native-plugin="claude:release-helper@skills-dir"]')!;
  assert.match(card.textContent ?? "", /1 skill.*1 tool server \(release-api\)/);
  assert.equal(doc.querySelector('[data-native-plugin="claude:plain-notes@skills-dir"]'), null);
  assert.equal([...doc.querySelectorAll("[data-native-plugin]")].some((el) => el.textContent?.includes("plain-notes")), false);
});
