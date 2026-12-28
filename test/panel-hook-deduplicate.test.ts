import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { installStandIns } from "./agent-env.ts";
import { setup, waitForDom } from "./panel-setup.ts";

installStandIns("echo");

// The Inspector's Deduplicate must remove at least one of this hook's duplicate loads. As the README explains,
// regeneration can leave a hook out of a plugin, but never removes settings entries or merges separate profiles.
test("bounded check: the Hook Inspector offers Deduplicate only for a matching load the profile can drop", async (t) => {
  const { dir, requests, doc, button, nav, until } = await setup(t);
  const write = (file: string, value: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  };
  const group = (command: string, matcher?: string) => ({ matcher, hooks: [{ type: "command", command }] });
  const settings = [
    { agent: "codex", before: "echo audit", files: ["codex/hooks.json", "codex/hooks/extra.json"] },
    { agent: "claude", before: "echo lint", files: ["claude/settings.json", "claude/settings.local.json"] },
  ];
  const commands = settings.map(({ before }) => before);
  const events = ["Stop", "Notification"];
  const declared = (commands: string[]) => Object.fromEntries(events.map((event) => [event, commands.map((command) => group(command))]));
  const putSettings = (all: boolean) => {
    for (const { files, before } of settings) {
      const hooks = declared(all ? commands : [before]);
      for (const file of files) write(path.join(dir, file), { hooks });
    }
  };
  const inspect = async (id: string, expected: boolean, where: string) => {
    const card = `.hook-card[data-hook-id="${id}"]`;
    await until(`duplicate warning for ${where}`, () => doc.querySelector(card)?.textContent?.includes("Duplicate load"));
    doc.querySelector<HTMLButtonElement>(`${card} [data-focus-key="hook-inspect:${id}"]`)!.click();
    const drawer = () => doc.querySelector(".inspector-drawer");
    await waitForDom(doc, `active duplicate in ${where}`, () => drawer()?.textContent?.includes("Active duplicate load"));
    const offer = [...drawer()!.querySelectorAll("button")].some((item) => item.textContent?.trim() === "Deduplicate");
    assert.equal(offer, expected, where);
    button("Close inspector").click();
    await waitForDom(doc, "the Inspector closes", () => !drawer());
  };
  const check = async (stage: "settings only" | "profile on" | "regenerated") => {
    const list = requests["packdeck.hooks.list"]({});
    for (const { agent, before } of settings) {
      for (const event of events) {
        for (const command of commands) {
          const copies = list.filter((hook) => hook.rootId === agent && hook.rawEvent === event && hook.command === command);
          const where = `${stage}: ${agent} ${event} ${command}`;
          assert.equal(copies.length, 2, where);
          // An existing setting prevents delivery at switch time. Codex never gets Notification.
          const delivered = command !== before && (agent !== "codex" || event !== "Notification");
          for (const hook of copies) await inspect(hook.id, stage === "profile on" && delivered, `${where} in ${hook.relativePath}`);
        }
      }
    }
  };
  putSettings(true);
  nav("skills");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  button("Refresh").click();
  await check("settings only");

  const finish = { SessionEnd: [group("echo finish")] };
  const bash = { PreToolUse: [group("echo review", "Bash")] };
  for (const [name, hooks] of [["guard", { ...declared(commands), ...bash, ...finish }], ["other", finish]] as const) {
    const pack = path.join(dir, name);
    write(path.join(pack, ".claude-plugin/plugin.json"), { name, version: "1.0.0" });
    write(path.join(pack, "hooks/hooks.json"), { hooks });
    requests["packdeck.add"]({ source: pack, folders: [] });
  }
  for (const { id, approvalHash } of requests["packdeck.hooks.list"]({ sourceKind: "library" })) requests["packdeck.part.allow"]({ id, hash: approvalHash! });
  putSettings(false);
  for (const [name, packs] of [["Work", ["guard", "other"]], ["Home", ["other"]]] as const) {
    requests["packdeck.profile.create"]({ name });
    for (const pack of packs) requests["packdeck.profile.add"]({ name, pack });
    requests["packdeck.profile.switch"]({ name, enabled: true });
  }
  putSettings(true);
  write(path.join(dir, "codex/hooks.json"), { hooks: { ...declared(commands), ...bash } });
  const run = group("echo review", "run_command");
  write(path.join(dir, ".agents/hooks.json"), { hooks: { PreToolUse: [run, run] } });
  button("Refresh").click();
  const list = requests["packdeck.hooks.list"]({});
  const other = list.find((hook) => hook.packId === "other")!;
  await inspect(other.id, false, "Work omitted this hook but Home still loads it");
  await inspect(list.find((hook) => hook.rootId === "agents")!.id, false, "only Antigravity reads run_command as Bash, not Codex");
  await check("profile on");
  requests["packdeck.dedupe"]({ fix: true });
  button("Refresh").click();
  const packBash = list.find((hook) => hook.matcher === "Bash" && hook.sourceKind === "library")!;
  await until("the pack no longer duplicates Bash in Codex", () => doc.querySelector(`.hook-card[data-hook-id="${packBash.id}"]`)?.textContent?.includes("Duplicate, not loaded"));
  await check("regenerated");

  // The README promises to leave a Grok Build folder edited by hand, even if its hooks file still matches.
  write(path.join(dir, "grok/hooks/own.json"), { hooks: bash });
  const grok = requests["packdeck.snapshot"]().hooks.find((hook) => hook.rootId === "grok")!;
  assert.equal(grok.canDeduplicate, true, "Grok Build still has the plugin Packdeck published");
  fs.writeFileSync(path.join(dir, "grok/plugins/pd-work/notes.txt"), "Reviewed locally");
  button("Refresh").click();
  await inspect(grok.id, false, "Grok Build keeps the edited plugin folder");
  await inspect(packBash.id, false, "the only remaining duplicate is in the edited Grok Build folder");
});
