// Intent: PACK-417 / PACK-393 folder_bindings + captain PACK-488 one-rule decision —
// tray menu quick switcher template, ampersand escaping, bound-folder submenu state,
// and controller routing every switch and Turn off all through the window's shared rules while a window is open;
// PACK-586: with none open, a switch asks the engine first and opens the window only for a preview or a failure.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTrayMenuTemplate,
  createTrayController,
  escapeMenuLabel,
  switchNotice,
  trayTooltip,
  type QuietAnswer,
  type TrayActions,
  type TrayCommand,
  type TraySnapshot,
  type TraySwitch,
} from "../desktop/src/tray.ts";

function recordActions() {
  const calls: string[] = [];
  const actions: TrayActions = {
    toggleProfile: (name, nextEnabled) => calls.push(`toggle:${name}:${nextEnabled}`),
    useBinding: (profile, directory) => calls.push(`use:${profile}:${directory}`),
    allProfilesOff: () => calls.push("allOff"),
    showWindow: () => calls.push("show"),
    quit: () => calls.push("quit"),
  };
  return { calls, actions };
}

test("escapeMenuLabel escapes ampersands so Electron menus do not consume them as mnemonics", () => {
  assert.equal(escapeMenuLabel("R&D & Ops"), "R&&D && Ops");
  assert.equal(escapeMenuLabel("Daily"), "Daily");
});

test("buildTrayMenuTemplate renders loading, empty, active, clash, and bound folders cleanly", () => {
  const { calls, actions } = recordActions();

  const loading = buildTrayMenuTemplate(null, actions);
  assert.equal(loading[0].label, "Loading Packdeck…");
  assert.equal(trayTooltip(null), "Packdeck");

  const empty = buildTrayMenuTemplate({ profiles: [] }, actions);
  assert.equal(empty[0].label, "No profiles on");
  assert.equal(empty.find((item) => item.label === "No profiles yet")?.enabled, false);
  assert.equal(empty.find((item) => item.label === "Turn off all profiles")?.enabled, false);
  assert.equal(trayTooltip({ profiles: [] }), "Packdeck — No profiles on");

  const snap: TraySnapshot = {
    profiles: [
      { name: "Daily & Core", on: true },
      { name: "API", on: false },
    ],
    bindings: [
      { directory: "/home/dev/work/alpha", profile: "Daily & Core", exists: true, profileExists: true, active: true },
      { directory: "/home/dev/work/missing", profile: "API", exists: false, profileExists: true, active: false },
      { directory: "/home/dev/work/gone", profile: "Deleted", exists: true, profileExists: false, active: false },
    ],
    clashes: [{ name: "tdd", profiles: ["Daily & Core"] }],
  };

  const menu = buildTrayMenuTemplate(snap, actions);
  assert.equal(menu[0].label, "1 profile on");
  assert.equal(trayTooltip(snap), "Packdeck — 1 profile on");

  const daily = menu.find((item) => item.label === "Daily && Core (clash)");
  assert.ok(daily);
  assert.equal(daily.type, "checkbox");
  assert.equal(daily.checked, true);
  daily.click?.();

  const api = menu.find((item) => item.label === "API");
  assert.ok(api);
  assert.equal(api.checked, false);
  api.click?.();

  const boundMenu = menu.find((item) => item.label === "Bound folders");
  assert.ok(boundMenu?.submenu);
  assert.equal(boundMenu.submenu.length, 3);
  assert.equal(boundMenu.submenu[0].label, "alpha → Daily && Core");
  assert.equal(boundMenu.submenu[0].checked, true);
  assert.equal(boundMenu.submenu[0].toolTip, "/home/dev/work/alpha");
  boundMenu.submenu[0].click?.();

  assert.equal(boundMenu.submenu[1].label, "missing → API (missing folder)");
  assert.equal(boundMenu.submenu[1].enabled, true);

  assert.equal(boundMenu.submenu[2].label, "gone → Deleted (profile removed)");
  assert.equal(boundMenu.submenu[2].enabled, false);

  const allOff = menu.find((item) => item.label === "Turn off all profiles");
  assert.equal(allOff?.enabled, true);
  allOff?.click?.();
  menu.find((item) => item.label === "Show Packdeck")?.click?.();
  menu.find((item) => item.label === "Quit Packdeck")?.click?.();

  assert.deepEqual(calls, [
    "toggle:Daily & Core:false",
    "toggle:API:true",
    "use:Daily & Core:/home/dev/work/alpha",
    "allOff",
    "show",
    "quit",
  ]);
});

test("stacked active bindings clear the exclusive checkmark and label themselves stacked", () => {
  const { actions } = recordActions();
  const snap: TraySnapshot = {
    profiles: [
      { name: "Daily", on: true },
      { name: "Review", on: true },
    ],
    bindings: [
      { directory: "/work/daily", profile: "Daily", exists: true, profileExists: true, active: true },
    ],
  };
  const bound = buildTrayMenuTemplate(snap, actions).find((item) => item.label === "Bound folders")?.submenu?.[0];
  assert.equal(bound?.checked, false);
  assert.equal(bound?.label, "daily → Daily (stacked)");
});

test("createTrayController routes every action to the window and queues commands while loading", () => {
  let windowReady = false;
  let shown = 0;
  let menuUpdates = 0;
  let quitCalls = 0;
  const sent: TrayCommand[] = [];
  const controller = createTrayController({
    showWindow: () => { shown += 1; },
    sendIfReady: (command) => {
      if (!windowReady) return false;
      sent.push(command);
      return true;
    },
    onMenuChange: () => { menuUpdates += 1; },
    quit: () => { quitCalls += 1; },
    resting: () => false,
    switchQuietly: async () => assert.fail("an open window makes its own switches"),
  });

  const snap: TraySnapshot = {
    profiles: [
      { name: "Daily", on: false },
      { name: "Review", on: true },
    ],
  };
  controller.updateSnapshot(snap);
  assert.equal(menuUpdates, 1);

  // Unknown profile clicks are ignored.
  controller.actions.toggleProfile("Missing", true);
  controller.actions.useBinding("Missing", "/nowhere");
  assert.equal(shown, 0);

  // While window is loading, every action opens the window and queues in order.
  controller.actions.toggleProfile("Daily", true);
  controller.actions.useBinding("Review", "/work/review");
  controller.actions.allProfilesOff();
  assert.equal(shown, 3);
  assert.deepEqual(sent, []);

  assert.deepEqual(controller.takePending(), [
    { kind: "toggle", name: "Daily", enabled: true },
    { kind: "use", name: "Review", exclusive: true },
    { kind: "confirmOff" },
  ]);
  // Draining twice returns empty.
  assert.deepEqual(controller.takePending(), []);

  // Once ready, actions deliver straight to the renderer.
  windowReady = true;
  controller.actions.toggleProfile("Review", false);
  controller.actions.useBinding("Daily", "/work/daily");
  controller.actions.allProfilesOff();
  controller.actions.quit();
  assert.deepEqual(sent, [
    { kind: "toggle", name: "Review", enabled: false },
    { kind: "use", name: "Daily", exclusive: true },
    { kind: "confirmOff" },
  ]);
  assert.equal(quitCalls, 1);
});

test("with no window, tray switches ask the engine one at a time and open the window only for a preview, a failure or Turn off all", async () => {
  let resting = true;
  let shown = 0;
  const asked: TraySwitch[] = [];
  const answers: Array<(answer: QuietAnswer | Error) => void> = [];
  const controller = createTrayController({
    showWindow: () => { shown += 1; resting = false; },
    sendIfReady: () => false,
    onMenuChange: () => undefined,
    quit: () => undefined,
    resting: () => resting,
    switchQuietly: (command) => {
      asked.push(command);
      return new Promise((resolve, reject) => answers.push((answer) => answer instanceof Error ? reject(answer) : resolve(answer)));
    },
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const answer = async (value: QuietAnswer | Error) => { answers.shift()!(value); await settle(); };
  controller.updateSnapshot({ profiles: [{ name: "Daily", on: false }, { name: "Review", on: true }] });

  controller.actions.toggleProfile("Daily", true);
  controller.actions.useBinding("Review", "/work/review");
  await settle();
  assert.deepEqual(asked, [{ kind: "toggle", name: "Daily", enabled: true }], "the second press waits for the first");
  await answer({ switched: true });
  assert.deepEqual(asked.slice(1), [{ kind: "use", name: "Review", exclusive: true }]);
  await answer({ switched: true });
  assert.equal(shown, 0);

  // One that needs its preview opens the window, and a press queued behind it follows it there.
  controller.actions.toggleProfile("Review", false);
  controller.actions.toggleProfile("Daily", false);
  await settle();
  await answer({ switched: false });
  assert.equal(asked.length, 3);
  assert.deepEqual(controller.takePending(), [
    { kind: "toggle", name: "Review", enabled: false, preview: true },
    { kind: "toggle", name: "Daily", enabled: false },
  ]);

  // What the engine said beside either answer reaches the window with the command.
  resting = true;
  controller.actions.toggleProfile("Daily", true);
  await settle();
  await answer({ switched: false, notes: ["Left alone: a file you changed"] });
  assert.deepEqual(controller.takePending(), [{ kind: "toggle", name: "Daily", enabled: true, preview: true, notes: ["Left alone: a file you changed"] }]);
  resting = true;
  controller.actions.toggleProfile("Daily", true);
  await settle();
  await answer({ failed: "locked", notes: ["Left alone: a file you changed"] });
  assert.deepEqual(controller.takePending(), [{ kind: "failed", message: "locked", notes: ["Left alone: a file you changed"] }]);

  // A failure is shown, and later presses still work.
  for (const failure of [{ failed: "Daily was not switched: locked" }, new Error("Daily was not switched: locked")]) {
    resting = true;
    controller.actions.toggleProfile("Daily", true);
    await settle();
    await answer(failure);
    assert.deepEqual(controller.takePending(), [{ kind: "failed", message: "Daily was not switched: locked" }]);
  }

  resting = true;
  shown = 0;
  controller.actions.allProfilesOff();
  assert.equal(shown, 1);
  assert.deepEqual(controller.takePending(), [{ kind: "confirmOff" }]);
  assert.equal(asked.length, 7);
});

test("the notice of a switch with no window names a clash it made, the agents to reload and what was left alone", () => {
  const report = { clashes: [{ name: "tdd", profiles: ["Daily", "Review"] }, { name: "lint", profiles: ["Review", "Ops"] }], effects: ["Start a new Codex session"] };
  assert.deepEqual(switchNotice({ kind: "toggle", name: "Daily", enabled: true }, report, ["Left alone: a file you changed"]), {
    title: "Daily is on",
    body: "Clash: tdd is also in Review.\nStart a new Codex session\nLeft alone: a file you changed",
  });
  assert.deepEqual(switchNotice({ kind: "toggle", name: "Daily", enabled: false }, { clashes: [], effects: [] }), { title: "Daily is off", body: "" });
});
