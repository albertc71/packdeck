// Intent: the Hooks list and the Inspector mark a pack's hook that an agent's own settings already run, where they used to
// call it unique, and offer Deduplicate only where it changes something.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { installStandIns } from "./agent-env.ts";
import { setup, waitForDom } from "./panel-setup.ts";

installStandIns("echo");

test("a pack's hook shows Duplicate, not loaded until its plugin runs it beside the same settings hook, then Duplicate load", async (t) => {
  const { dir, requests, doc, button, until } = await setup(t);
  const declared = JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo hi" }] }] } });
  const pack = path.join(dir, "guard"), settings = path.join(dir, "claude", "settings.json"), plain = fs.readFileSync(settings);
  fs.mkdirSync(path.join(pack, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(pack, "hooks"));
  fs.writeFileSync(path.join(pack, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }));
  fs.writeFileSync(path.join(pack, "hooks", "hooks.json"), declared);
  requests["packdeck.add"]({ source: pack, folders: [] });
  const [{ id, approvalHash }] = requests["packdeck.hooks.list"]({ sourceKind: "library" });
  requests["packdeck.part.allow"]({ id, hash: approvalHash! });
  fs.writeFileSync(settings, declared);
  doc.querySelector<HTMLButtonElement>('#nav [data-focus-key="nav:skills"]')!.click();
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();

  const known = ["Duplicate load", "Duplicate, not loaded"];
  const badges = (within: string) => [...doc.querySelectorAll(`${within} [data-slot="badge"]`)].map((badge) => badge.textContent!.trim()).filter((text) => known.includes(text));
  const shows = async (label: string, offersDeduplicate: boolean) => {
    button("Refresh").click();
    const card = `.hook-card[data-hook-id="${id}"]`;
    await until(`the list shows ${label}`, () => badges(card).includes(label));
    assert.deepEqual(badges(card), [label]);
    doc.querySelector<HTMLButtonElement>(`${card} [data-focus-key="hook-inspect:${id}"]`)!.click();
    const section = () => [...doc.querySelectorAll(".inspector-drawer section")].find((item) => item.textContent!.includes("Duplicate / shadow status"));
    await waitForDom(doc, "the Inspector's duplicate section", section);
    assert.deepEqual(badges(".inspector-drawer"), [label]);
    assert.equal([...section()!.querySelectorAll("button")].some((item) => item.textContent!.trim() === "Deduplicate"), offersDeduplicate, label);
    button("Close inspector").click();
    await waitForDom(doc, "the Inspector closes", () => !doc.querySelector(".inspector-drawer"));
  };
  await shows("Duplicate, not loaded", false);
  fs.writeFileSync(settings, plain);
  requests["packdeck.profile.create"]({ name: "Work" });
  requests["packdeck.profile.add"]({ name: "Work", pack: "guard" });
  requests["packdeck.profile.switch"]({ name: "Work", enabled: true });
  fs.writeFileSync(settings, declared);
  await shows("Duplicate load", true);
});
