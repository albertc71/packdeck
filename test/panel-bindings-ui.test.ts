// Intent: PACK-417 / PACK-393 folder_bindings — Profiles folder bindings UI (typed path, Browse folder,
// reassignment, missing badge, unbind, delete warning, corrupt bindings banner), exclusive switching,
// and Command Palette bound-folder quick-switch items.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { BINDINGS_FILE } from "../src/bindings.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import type { TrayCommand } from "../desktop/src/tray.ts";
import { confirmProfileImpact, fixtures, markProfileConfirmed, panelWindow, setup, tick, waitForResults } from "./panel-setup.ts";

test("Profiles manages folder bindings without writing to bound repos, handles reassignment and delete warning, and exposes quick switching", async (t) => {
  const { dir, doc, dom, button, type, until, requests } = await setup(t);
  const alpha = path.join(dir, "alpha-api");
  const beta = path.join(dir, "beta-web");
  fs.mkdirSync(alpha, { recursive: true });
  fs.mkdirSync(beta, { recursive: true });
  dom.window.packdeckPickDirectory = async () => beta;

  requests["packdeck.profile.create"]({ name: "Daily" });
  requests["packdeck.profile.add"]({ name: "Daily", pack: "matt", skill: "tdd" });
  requests["packdeck.profile.create"]({ name: "Review" });
  requests["packdeck.profile.add"]({ name: "Review", pack: "matt", skill: "grill-with-docs" });
  button("Refresh").click();
  await until("profiles render with Folder bindings section", () =>
    doc.querySelector("#app[aria-busy=false]") && doc.querySelector('[data-testid="profile-folder-bindings"]'),
  );
  assert.match(doc.querySelector('[data-testid="profile-folder-bindings"]')!.textContent!, /bindings\.json/);
  assert.match(doc.querySelector('[data-testid="profile-folder-bindings"]')!.textContent!, /No folders bound yet/);

  // Bind alpha by typing its path into Daily.
  const input = doc.querySelector<HTMLInputElement>('[aria-label="Directory to bind to Daily"]')!;
  type(input, alpha);
  button("Bind folder").click();
  await until("alpha appears under Daily", () =>
    doc.querySelector("#app[aria-busy=false]") && doc.querySelector('[data-testid="profile-folder-bindings"]')!.textContent!.includes("alpha-api"),
  );
  assert.deepEqual(fs.readdirSync(alpha), []);

  // Browse folder fills beta and binds it to Daily too.
  button("Browse folder").click();
  await until("picker populates input", () => doc.querySelector<HTMLInputElement>('[aria-label="Directory to bind to Daily"]')?.value === beta);
  button("Bind folder").click();
  await until("beta appears under Daily", () =>
    doc.querySelector("#app[aria-busy=false]") && doc.querySelector('[data-testid="profile-folder-bindings"]')!.textContent!.includes("beta-web"),
  );

  // Switch to Review and rebind alpha from Daily to Review.
  const reviewRow = [...doc.querySelectorAll<HTMLButtonElement>(".list .row-main")].find((node) => node.querySelector("b")?.textContent === "Review")!;
  reviewRow.click();
  await until("Review opens", () => doc.querySelector(".detail h2")?.textContent === "Review");
  const reviewInput = doc.querySelector<HTMLInputElement>('[aria-label="Directory to bind to Review"]')!;
  type(reviewInput, alpha);
  button("Bind folder").click();
  await until("reassignment notice and alpha under Review", () =>
    doc.querySelector("#app[aria-busy=false]") &&
    doc.querySelector('[data-testid="profile-folder-bindings"]')!.textContent!.includes("alpha-api") &&
    /Rebound/.test(doc.querySelector("#messages")?.textContent ?? ""),
  );

  // Missing folder badge shows when a bound folder is removed from disk.
  fs.rmSync(beta, { recursive: true, force: true });
  button("Refresh").click();
  const dailyRow = [...doc.querySelectorAll<HTMLButtonElement>(".list .row-main")].find((node) => node.querySelector("b")?.textContent === "Daily")!;
  await until("Daily refreshed", () => doc.querySelector("#app[aria-busy=false]"));
  dailyRow.click();
  await until("Missing folder badge renders for beta", () =>
    doc.querySelector(".detail h2")?.textContent === "Daily" &&
    /Missing folder/.test(doc.querySelector('[data-testid="profile-folder-bindings"]')!.textContent ?? ""),
  );

  // Delete confirmation warns about removing bound folders.
  button("Delete").click();
  await until("delete warning mentions folder binding", () =>
    /1 folder binding will be removed/.test(doc.querySelector(".detail form")?.textContent ?? ""),
  );
  button("Confirm delete").click();
  await until("Daily deleted and Review selected", () =>
    doc.querySelector("#app[aria-busy=false]") && doc.querySelector(".detail h2")?.textContent === "Review",
  );
  assert.deepEqual(requests["packdeck.bindings.list"]().map((b) => path.basename(b.directory)), ["alpha-api"]);

  // Command palette shows the bound folder; under the single preview rule its first switch opens ProfileImpact.
  button("Open command palette").click();
  await until("palette opens", () => doc.querySelector('[aria-label="Command palette search"]'));
  type(doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!, "alpha-api");
  await waitForResults(doc);
  const option = [...doc.querySelectorAll<HTMLButtonElement>('.command-palette [role="listbox"] button')].find((b) => b.textContent?.includes("alpha-api → Review"));
  assert.ok(option, "palette lists bound folder quick-switch item");
  option.click();
  await tick();
  await until("first palette switch opens preview dialog", () =>
    /Switch to Review only\?|Turn on Review\?/.test(doc.querySelector('[role="dialog"]')?.textContent ?? ""),
  );
  await confirmProfileImpact(doc, until);
  assert.equal(requests["packdeck.snapshot"]().profiles.find((p: { name: string }) => p.name === "Review")?.on, true);

  // First Switch to Solo only opens the exclusive ProfileImpact dialog and switches atomically.
  requests["packdeck.profile.create"]({ name: "Solo" });
  requests["packdeck.profile.add"]({ name: "Solo", pack: "matt", skill: "tdd" });
  button("Refresh").click();
  await until("Solo ready", () => doc.querySelector("#app[aria-busy=false]"));
  const soloRow = [...doc.querySelectorAll<HTMLButtonElement>(".list .row-main")].find((node) => node.querySelector("b")?.textContent === "Solo")!;
  soloRow.click();
  await until("Solo detail opens", () => doc.querySelector(".detail h2")?.textContent === "Solo");
  button("Switch to Solo only").click();
  await until("exclusive preview opens for Solo", () =>
    /Switch to Solo only\?/.test(doc.querySelector('[role="dialog"]')?.textContent ?? "") &&
    /Turns off Review and turns on Solo/.test(doc.querySelector('[role="dialog"]')?.textContent ?? ""),
  );
  await confirmProfileImpact(doc, until);
  {
    const snap = requests["packdeck.snapshot"]();
    assert.equal(snap.profiles.find((p: { name: string }) => p.name === "Solo")?.on, true);
    assert.equal(snap.profiles.find((p: { name: string }) => p.name === "Review")?.on, false);
  }

  // Once both low-risk profiles are confirmed, repeating Switch to Review only runs directly with no dialog.
  const reviewRowSwitch = [...doc.querySelectorAll<HTMLButtonElement>(".list .row-main")].find((node) => node.querySelector("b")?.textContent === "Review")!;
  reviewRowSwitch.click();
  await until("Review detail opens", () => doc.querySelector(".detail h2")?.textContent === "Review");
  button("Switch to Review only").click();
  await until("Review switches back directly", () => {
    const snap = requests["packdeck.snapshot"]();
    return doc.querySelector("#app[aria-busy=false]") &&
      snap.profiles.find((p: { name: string }) => p.name === "Review")?.on === true &&
      snap.profiles.find((p: { name: string }) => p.name === "Solo")?.on === false;
  });
  assert.ok(!doc.querySelector('[role="dialog"]'));

  // Unbind button removes alpha-api.
  const reviewRow2 = [...doc.querySelectorAll<HTMLButtonElement>(".list .row-main")].find((node) => node.querySelector("b")?.textContent === "Review")!;
  reviewRow2.click();
  await until("Review shows Unbind", () => doc.querySelector(".detail h2")?.textContent === "Review" && [...doc.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Unbind"));
  button("Unbind").click();
  await until("alpha-api removed", () =>
    doc.querySelector("#app[aria-busy=false]") && requests["packdeck.bindings.list"]().length === 0,
  );

  // Corrupt bindings.json shows an error alert inside Folder bindings without blanking Profiles.
  const bindingsFile = path.join(dir, "packdeck", BINDINGS_FILE);
  fs.writeFileSync(bindingsFile, "{corrupt");
  button("Refresh").click();
  await until("corrupt bindings error renders cleanly", () =>
    doc.querySelector("#app[aria-busy=false]") &&
    /not valid JSON/.test(doc.querySelector('[data-testid="profile-folder-bindings"] [role="alert"]')?.textContent ?? ""),
  );
});

test("exclusive ProfileImpact dialog previews multi-profile switches and switches atomically", async (t) => {
  const { doc, button, until, requests } = await setup(t);
  requests["packdeck.profile.create"]({ name: "First" });
  requests["packdeck.profile.add"]({ name: "First", pack: "matt", skill: "tdd" });
  requests["packdeck.profile.create"]({ name: "Second" });
  requests["packdeck.profile.add"]({ name: "Second", pack: "matt", skill: "tdd" });
  requests["packdeck.profile.switch"]({ name: "First", enabled: true });
  button("Refresh").click();
  await until("both profiles loaded", () => doc.querySelector("#app[aria-busy=false]") && [...doc.querySelectorAll(".list .row-main b")].some((n) => n.textContent === "Second"));
  const secondRow = [...doc.querySelectorAll<HTMLButtonElement>(".list .row-main")].find((node) => node.querySelector("b")?.textContent === "Second")!;
  secondRow.click();
  await until("Second selected", () => doc.querySelector(".detail h2")?.textContent === "Second");

  // Turn on single-skill takeover so Switch to Second only opens the exclusive ProfileImpact dialog.
  requests["packdeck.setting"]({ enabled: true });
  button("Refresh").click();
  await until("takeover active", () => doc.querySelector("#app[aria-busy=false]") && requests["packdeck.snapshot"]().singleSkillSwitch === "on");
  button("Switch to Second only").click();
  await until("exclusive preview dialog opens", () =>
    /Switch to Second only\?/.test(doc.querySelector('[role="dialog"]')?.textContent ?? "") &&
    /Turns off First and turns on Second/.test(doc.querySelector('[role="dialog"]')?.textContent ?? ""),
  );
  await confirmProfileImpact(doc, until);
  const profiles = requests["packdeck.snapshot"]().profiles as Array<{ name: string; on: boolean }>;
  assert.deepEqual(profiles.filter((p) => p.on).map((p) => p.name), ["Second"]);
});

test("tray bridge drains queued commands after load, previews risky exclusive targets, and confirms Turn off all", async (t) => {
  const { dir, dom, mount } = panelWindow(t);
  const homes = {
    packdeck: path.join(dir, "packdeck"),
    claude: path.join(dir, "claude"),
    codex: path.join(dir, "codex"),
    gemini: path.join(dir, "gemini"),
    grok: path.join(dir, "grok"),
    skillRoots: [],
  };
  for (const [home, file, fixture] of [
    [homes.claude, "settings.json", "claude-settings.json"],
    [homes.codex, "config.toml", "codex-config.toml"],
    [homes.gemini, "config.json", "gemini-config.json"],
    [homes.gemini, "skills.json", "gemini-skills.json"],
    [homes.grok, "config.toml", "grok-config.toml"],
  ]) {
    fs.mkdirSync(home, { recursive: true });
    fs.copyFileSync(path.join(fixtures, "settings", fixture), path.join(home, file));
  }
  const requests = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [dir, fixtures], registerWithCli: false }));
  requests["packdeck.add"]({ source: path.join(fixtures, "matt"), folders: [] });
  requests["packdeck.add"]({ source: path.join(fixtures, "toolkit"), folders: [] });
  requests["packdeck.profile.create"]({ name: "Safe" });
  requests["packdeck.profile.add"]({ name: "Safe", pack: "matt", skill: "tdd" });
  requests["packdeck.profile.create"]({ name: "WithExec" });
  requests["packdeck.profile.add"]({ name: "WithExec", pack: "toolkit" });
  requests["packdeck.profile.switch"]({ name: "WithExec", enabled: true });
  markProfileConfirmed(dom, requests, "Safe");
  markProfileConfirmed(dom, requests, "WithExec");

  let send: ((command: TrayCommand) => void) | undefined;
  let taken = 0;
  const queuedAtLaunch: TrayCommand[] = [{ kind: "use", name: "Safe", exclusive: true }];
  dom.window.packdeckTray = {
    onCommand: (listener) => {
      send = listener;
      return () => { send = undefined; };
    },
    takePending: async () => {
      taken += 1;
      return queuedAtLaunch.splice(0);
    },
    keep: async () => ({ on: true, available: true }),
    setKeep: async (on) => ({ on, available: true }),
  };

  let releaseSnapshot: (() => void) | undefined;
  let snapshotAsked = false;
  const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });

  mount(async (name, input) => {
    const result = requests[name](input);
    if (name === "packdeck.snapshot" && !snapshotAsked) {
      snapshotAsked = true;
      await snapshotGate;
    }
    return result;
  });
  const doc = dom.window.document;
  const until = async (what: string, ready: () => unknown) => {
    for (const end = Date.now() + 10_000; !ready();) {
      assert.ok(Date.now() < end, what);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  };

  // While the initial snapshot is still in flight, the queued tray command stays deferred with no dialog opened yet.
  try {
    await until("takePending ran while initial snapshot is held", () => taken === 1 && snapshotAsked);
    await tick();
    await tick();
    assert.ok(!doc.querySelector('[role="dialog"]'), "queued tray command waits for the initial snapshot before opening a dialog");
  } finally {
    // Release before panelWindow's after hook drains pending bridge requests.
    releaseSnapshot?.();
  }

  // Once the snapshot finishes, the queued exclusive switch previews because active WithExec holds an executable part.
  await until("queued tray switch opens ProfileImpact after load", () =>
    doc.querySelector("#app[aria-busy=false]") &&
    /Switch to Safe only\?/.test(doc.querySelector('[role="dialog"]')?.textContent ?? "") &&
    /Turns off WithExec and turns on Safe/.test(doc.querySelector('[role="dialog"]')?.textContent ?? ""),
  );
  await confirmProfileImpact(doc, until);
  assert.deepEqual(
    (requests["packdeck.snapshot"]().profiles as Array<{ name: string; on: boolean }>).filter((p) => p.on).map((p) => p.name),
    ["Safe"],
  );

  // ConfirmOff from the tray asks first; Cancel leaves Safe turned on.
  send?.({ kind: "confirmOff" });
  await until("ConfirmOff dialog opens", () => /Turn off all profiles\?/.test(doc.querySelector('[role="dialog"]')?.textContent ?? ""));
  [...doc.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent?.trim() === "Cancel")!.click();
  await until("ConfirmOff closes", () => !doc.querySelector('[role="dialog"]'));
  assert.equal(requests["packdeck.snapshot"]().profiles.find((p: { name: string }) => p.name === "Safe")?.on, true);

  // Switching to confirmed WithExec via the tray previews because the target itself holds an executable part.
  send?.({ kind: "toggle", name: "WithExec", enabled: true });
  await until("WithExec toggle opens ProfileImpact", () =>
    /Turn on WithExec\?/.test(doc.querySelector('[role="dialog"]')?.textContent ?? "") &&
    /executable part/.test(doc.querySelector('[role="dialog"]')?.textContent ?? ""),
  );

  // PACK-586: a tray switch that needs the preview shows what Packdeck left alone where the person reads before confirming.
  [...doc.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent?.trim() === "Cancel")!.click();
  await until("the preview closes", () => !doc.querySelector('[role="dialog"]'));
  send?.({ kind: "toggle", name: "Safe", enabled: false, preview: true, notes: ["Left alone: a file you edited"] });
  await until("the note shows inside the preview", () =>
    /Turn off Safe\?/.test(doc.querySelector('[role="dialog"]')?.textContent ?? "") &&
    /Left alone: a file you edited/.test(doc.querySelector('[role="dialog"]')?.textContent ?? ""),
  );
  await confirmProfileImpact(doc, until);
  assert.equal(requests["packdeck.snapshot"]().profiles.find((p: { name: string }) => p.name === "Safe")?.on, false);

  // PACK-586: a switch that failed with no window opens it, and the reason is on it.
  send?.({ kind: "failed", message: "Switching Daily from the tray failed: another Packdeck is writing", notes: ["Left alone: a file you changed"] });
  await until("the failure shows", () => /another Packdeck is writing/.test(doc.querySelector("#messages")?.textContent ?? "") && /Left alone: a file you changed/.test(doc.querySelector("#messages")?.textContent ?? ""));
});
