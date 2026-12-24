// Intent: PACK-417 / PACK-393 folder_bindings + captain PACK-488 one-rule decision —
// tray menu quick switcher template, ampersand escaping, bound-folder submenu state,
// and controller routing every switch and Turn off all through the window's shared rules while a window is open;
// PACK-586: with none open, a switch asks the engine first and opens the window only for a preview or a failure.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTrayMenuTemplate,
  changesTrayMenu,
  createTrayController,
  escapeMenuLabel,
  permissionNotice,
  switchNotice,
  trayTooltip,
  type QuietAnswer,
  type TrayActions,
  type TrayCommand,
  type TraySend,
  type TraySnapshot,
  type TraySwitch,
} from "../desktop/src/tray.ts";
import { EventEmitter } from "node:events";
import { createRequests, type Answer, type EngineRequest } from "../desktop/src/requests.ts";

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

function rows(snapshot: TraySnapshot | null) {
  return buildTrayMenuTemplate(snapshot, recordActions().actions).map((item) => item.type === "separator" ? "---" : [item.label, item.enabled]);
}

test("escapeMenuLabel escapes ampersands so Electron menus do not consume them as mnemonics", () => {
  assert.equal(escapeMenuLabel("R&D & Ops"), "R&&D && Ops");
  assert.equal(escapeMenuLabel("Daily"), "Daily");
});

test("buildTrayMenuTemplate renders loading, active, clash, and bound folders cleanly", () => {
  const { calls, actions } = recordActions();

  assert.deepEqual(rows(null), [["Loading Packdeck…", false], "---", ["Loading profiles…", false], "---", ["Turn off all profiles", false], "---", ["Show Packdeck", undefined], ["Quit Packdeck", undefined]]);
  assert.equal(trayTooltip(null), "Packdeck");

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

// Intent source: PACK-609, whose hidden window reads nothing, so the tray menu follows its files by its own small read.
test("the tray menu follows its own small answer, which leaves the window's version in place", () => {
  let menus = 0;
  const controller = createTrayController({ showWindow() {}, sendIfReady: () => true, onMenuChange: () => { menus++; }, quit() {}, resting: () => false, switchQuietly: async () => ({ switched: false }) });
  const headline = () => controller.menuTemplate()[0].label;
  const profiles = (on: boolean) => [{ name: "Daily", on }];
  const stamp = (version: number) => ({ session: "s1", version });
  controller.updateSnapshot({ stamp: stamp(1), profiles: profiles(false), bindings: [], clashes: [] });
  controller.updateState({ profiles: profiles(true), bindings: [], clashes: [] });
  assert.equal(headline(), "1 profile on");
  assert.equal(menus, 2);
  assert.equal(controller.updateSnapshot({ stamp: stamp(2), from: 1, changes: { fields: [["profiles", { put: profiles(false) }]] } }), true, "the window's next partial answer still has its base");
  assert.equal(headline(), "No profiles on");
});

test("only a change to profiles or folder bindings, or a report too full to name every path, reads the tray menu again", () => {
  assert.equal(changesTrayMenu(["/home/dev/.packdeck/bindings.json"]), true);
  assert.equal(changesTrayMenu(["/home/dev/.claude/settings.json", "/home/dev/.packdeck/profiles.json"]), true);
  assert.equal(changesTrayMenu(["/home/dev/.packdeck/switches.json", "/home/dev/.claude/skills/tdd"]), false);
  assert.equal(changesTrayMenu(Array.from({ length: 64 }, (_, i) => `/home/dev/.claude/skills/s${i}`)), true);
});

function sampleSend(overrides: Partial<TraySend> = {}): TraySend {
  return {
    send: "send-1",
    target: "11111111-1111-4111-8111-111111111111",
    scope: "draft",
    title: "Mix: Testing & QA",
    request: "a".repeat(64),
    kind: "mix",
    label: "Antigravity",
    model: null,
    startedAt: 1000,
    cancelling: false,
    permission: null,
    ...overrides,
  };
}

// Intent: while a Send runs or waits for the person's permission answer, the tray menu and tooltip surface
// it and open Packdeck directly to that Send, without carrying raw call detail in the OS notification.
test("tray menu, tooltip, and permission notice show running and waiting Sends and open the chosen Send", () => {
  const opened: TraySend[] = [];
  const actions: TrayActions = {
    toggleProfile: () => undefined,
    useBinding: () => undefined,
    allProfilesOff: () => undefined,
    openSend: (send) => opened.push(send),
    showWindow: () => undefined,
    quit: () => undefined,
  };
  const snap: TraySnapshot = { profiles: [{ name: "Daily", on: true }] };
  const waiting = sampleSend({ permission: { number: 1, title: "Run command & edit\nfile" } });
  const running = sampleSend({ send: "send-2", target: "22222222-2222-4222-8222-222222222222", title: "Build helper", label: "Claude Code" });

  assert.equal(trayTooltip(snap, [running]), "Packdeck — Sending to Claude Code");
  assert.equal(trayTooltip(snap, [waiting, running]), "Packdeck — Antigravity asks: Run command & edit file");
  assert.equal(trayTooltip(snap, [waiting, sampleSend({ send: "send-3", permission: { number: 2, title: "Write" } })]), "Packdeck — 2 Sends waiting for your answer");
  assert.equal(trayTooltip(snap, [running, sampleSend({ send: "send-4" })]), "Packdeck — 2 Sends running");

  assert.deepEqual(permissionNotice(waiting), {
    title: "Antigravity asks for permission",
    body: "Mix: Testing & QA: Run command & edit file\nOpen Packdeck to review and answer.",
  });

  const menu = buildTrayMenuTemplate(snap, actions, [running, waiting]);
  assert.equal(menu[0].label, "Answer Antigravity: Run command && edit file", "waiting permission questions come first");
  assert.equal(menu[0].sublabel, "Mix: Testing & QA");
  assert.equal(menu[1].label, "Sending to Claude Code: Build helper");
  assert.equal(menu[2].type, "separator");
  assert.equal(menu[3].label, "1 profile on");

  menu[0].click?.();
  menu[1].click?.();
  assert.deepEqual(opened.map((item) => item.send), ["send-1", "send-2"]);
});

// Intent: when Packdeck stays in the tray and a Send waits for the person's answer, the person is told and can answer.
// Rule: Whenever a Send is waiting for the person's permission answer while Packdeck stays in the tray with no visible
// window and is not quitting, Packdeck notifies the person once per unanswered question and offers a clickable tray
// menu item to open that Send; answering, cancelling, ending the Send, or an engine exit clears both the menu entry
// and any notification for it, and reopening the window dismisses open notifications without notifying again for a
// question already told or notifying during quit.
// Bounded check: every reachable order of up to 7 events across one running Send with up to two sequential permission
// questions, window close (staying in tray or quitting), window reopen, clicking an active notification or tray Send
// item, engine exit, and quit, exercised directly on createTrayController and createRequests.
test("formal bounded check: tray permission notices, menu entries, and openSend delivery hold across every reachable event order", async (t) => {
  class StubEngine extends EventEmitter {
    postMessage(message: EngineRequest): void {
      if ("id" in message) {
        if (message.name === "packdeck.stop-ai") setImmediate(() => this.emit("message", { id: message.id, ok: true, value: { stopped: true } }));
        else setImmediate(() => this.emit("message", { id: message.id, ok: true, value: null }));
      }
    }
    kill(): boolean { return true; }
    pushSends(sends: TraySend[]): void { this.emit("message", { sends }); }
  }

  type Ev = "start" | "ask1" | "answer1" | "ask2" | "end" | "exit" | "closeTray" | "closeQuit" | "reopen" | "clickNotice" | "clickMenu" | "quit";
  const EVENTS: readonly Ev[] = ["start", "ask1", "answer1", "ask2", "end", "exit", "closeTray", "closeQuit", "reopen", "clickNotice", "clickMenu", "quit"];
  const DEPTH = 7;

  async function checkOrder(order: readonly Ev[]): Promise<boolean> {
    let windowOpen = true;
    let rendererReady = true;
    let keepInTray = true;
    let quitting = false;
    let sendStarted = false;
    let sendRunning = false;
    let currentQuestion: 0 | 1 | 2 = 0;
    let askedCount = 0;
    let engine: StubEngine | null = null;

    const expectedNotified = new Set<number>();
    const expectedOpenNotices = new Set<number>();

    const noticedCounts = new Map<number, number>();
    const liveNotices = new Map<number, { click: () => void }>();
    const deliveredCommands: TrayCommand[] = [];

    const requests = createRequests({
      env: Promise.resolve({ PATH: "/bin" }),
      fork: () => (engine = new StubEngine()),
      quit: () => undefined,
      stopFailed: () => undefined,
      onSends: (sends) => controller.updateSends(sends),
    });

    const controller = createTrayController({
      showWindow: () => {
        if (!windowOpen) {
          windowOpen = true;
          rendererReady = false;
          controller.windowVisibilityChanged();
        }
      },
      sendIfReady: (command) => {
        if (!windowOpen || !rendererReady) return false;
        deliveredCommands.push(command);
        return true;
      },
      onMenuChange: () => undefined,
      quit: () => {
        quitting = true;
        controller.beginQuit();
      },
      resting: () => keepInTray && !windowOpen,
      windowVisible: () => windowOpen,
      canNotify: () => !quitting && !windowOpen && keepInTray,
      notifyPermission: (send, _notice, onClick) => {
        const num = send.permission!.number;
        noticedCounts.set(num, (noticedCounts.get(num) ?? 0) + 1);
        liveNotices.set(num, { click: onClick });
        return () => { liveNotices.delete(num); };
      },
      switchQuietly: async () => ({ switched: false }),
    });

    requests.launch();
    const pushState = () => {
      if (!engine) return;
      if (!sendRunning) {
        engine.pushSends([]);
        return;
      }
      engine.pushSends([sampleSend({
        permission: currentQuestion === 0 ? null : { number: currentQuestion, title: `Question ${currentQuestion}` },
      })]);
    };

    const syncExpected = () => {
      for (const n of [...expectedOpenNotices]) {
        if (currentQuestion !== n || !sendRunning || windowOpen || quitting) expectedOpenNotices.delete(n);
      }
      if (!quitting && !windowOpen && keepInTray && sendRunning && currentQuestion !== 0 && !expectedNotified.has(currentQuestion)) {
        expectedNotified.add(currentQuestion);
        expectedOpenNotices.add(currentQuestion);
      }
    };

    const assertInvariants = (stepLabel: string) => {
      const menu = controller.menuTemplate();
      const answerItems = menu.filter((item) => item.label?.startsWith("Answer "));
      const runningItems = menu.filter((item) => item.label?.startsWith("Sending to "));
      if (sendRunning && currentQuestion !== 0) {
        assert.equal(answerItems.length, 1, `expected Answer menu item at ${stepLabel}`);
        assert.equal(answerItems[0].label, `Answer Antigravity: Question ${currentQuestion}`, stepLabel);
        assert.equal(controller.tooltip(), `Packdeck — Antigravity asks: Question ${currentQuestion}`, stepLabel);
      } else if (sendRunning) {
        assert.equal(answerItems.length, 0, `no Answer item without question at ${stepLabel}`);
        assert.equal(runningItems.length, 1, `expected Sending item at ${stepLabel}`);
        assert.equal(controller.tooltip(), "Packdeck — Sending to Antigravity", stepLabel);
      } else {
        assert.equal(answerItems.length, 0, `no Answer item once Send ended at ${stepLabel}`);
        assert.equal(runningItems.length, 0, `no Sending item once Send ended at ${stepLabel}`);
      }
      assert.deepEqual([...liveNotices.keys()].sort(), [...expectedOpenNotices].sort(), `open notifications mismatch at ${stepLabel}`);
      for (const q of [1, 2] as const) {
        assert.equal(noticedCounts.get(q) ?? 0, expectedNotified.has(q) ? 1 : 0, `notification count for Q${q} at ${stepLabel}`);
      }
    };

    for (const ev of order) {
      if (quitting) return false;
      if (ev === "start") {
        if (sendStarted || !engine) return false;
        sendStarted = true;
        sendRunning = true;
        pushState();
      } else if (ev === "ask1") {
        if (!sendRunning || askedCount !== 0) return false;
        askedCount = 1;
        currentQuestion = 1;
        pushState();
      } else if (ev === "answer1") {
        if (!sendRunning || currentQuestion !== 1) return false;
        currentQuestion = 0;
        pushState();
      } else if (ev === "ask2") {
        if (!sendRunning || askedCount !== 1 || currentQuestion !== 0) return false;
        askedCount = 2;
        currentQuestion = 2;
        pushState();
      } else if (ev === "end") {
        if (!sendRunning) return false;
        sendRunning = false;
        currentQuestion = 0;
        pushState();
      } else if (ev === "exit") {
        if (!engine || !sendRunning) return false;
        const gone = engine;
        engine = null;
        sendRunning = false;
        currentQuestion = 0;
        gone.emit("exit", 1);
      } else if (ev === "closeTray") {
        if (!windowOpen) return false;
        keepInTray = true;
        windowOpen = false;
        rendererReady = false;
        controller.windowVisibilityChanged();
      } else if (ev === "closeQuit") {
        if (!windowOpen) return false;
        keepInTray = false;
        windowOpen = false;
        rendererReady = false;
        controller.windowVisibilityChanged();
        quitting = true;
        controller.beginQuit();
      } else if (ev === "reopen") {
        if (windowOpen) return false;
        windowOpen = true;
        rendererReady = true;
        controller.windowVisibilityChanged();
        controller.takePending();
      } else if (ev === "clickNotice") {
        if (liveNotices.size === 0) return false;
        const before = deliveredCommands.length;
        const notice = liveNotices.values().next().value!;
        notice.click();
        assert.equal(windowOpen, true, `clicking notification opens window (${order.join(", ")})`);
        const pending = controller.takePending();
        const delivered = deliveredCommands.slice(before);
        const commands = [...delivered, ...pending];
        assert.equal(commands.filter((c) => c.kind === "openSend").length, 1, `clicking notification delivers one openSend (${order.join(", ")})`);
        rendererReady = true;
      } else if (ev === "clickMenu") {
        const item = controller.menuTemplate().find((row) => row.label?.startsWith("Answer ") || row.label?.startsWith("Sending to "));
        if (!item) return false;
        const before = deliveredCommands.length;
        item.click?.();
        assert.equal(windowOpen, true, `clicking tray Send item opens window (${order.join(", ")})`);
        const pending = controller.takePending();
        const delivered = deliveredCommands.slice(before);
        const commands = [...delivered, ...pending];
        assert.equal(commands.filter((c) => c.kind === "openSend").length, 1, `clicking tray Send item delivers one openSend (${order.join(", ")})`);
        rendererReady = true;
      } else if (ev === "quit") {
        quitting = true;
        controller.beginQuit();
        requests.beginQuit();
      }
      syncExpected();
      assertInvariants(`${order.join(", ")} @ ${ev}`);
    }
    return true;
  }

  let checked = 0;
  async function walk(prefix: Ev[]): Promise<void> {
    for (const ev of EVENTS) {
      const next = [...prefix, ev];
      if (!(await checkOrder(next))) continue;
      checked++;
      if (next.length < DEPTH) await walk(next);
    }
  }
  await walk([]);
  assert.ok(checked > 5000, `expected broad state-space coverage, checked ${checked}`);
  t.diagnostic(`checked ${checked} reachable event orders up to depth ${DEPTH}`);
});

// Intent source: the ask that a damaged profiles.json is named. An empty list must not read as a library without profiles.
test("the tray names a profiles.json that cannot be read instead of saying there are no profiles", () => {
  const { calls, actions } = recordActions();
  const unread: TraySnapshot = { profiles: [], bindings: [], clashes: [], profilesError: "profiles.json is not a list of profiles; fix it or put back a working copy in the Packdeck folder" };
  const menu = buildTrayMenuTemplate(unread, actions);
  assert.deepEqual(menu.filter((item) => item.type !== "separator").map((item) => [item.label, item.enabled]), [
    ["Cannot read profiles.json", false],
    ["Profiles show here once it is fixed", false],
    ["Turn off all profiles", false],
    ["Show Packdeck", undefined],
    ["Quit Packdeck", undefined],
  ]);
  menu.find((item) => item.label === "Show Packdeck")!.click!();
  assert.deepEqual(calls, ["show"]);
  assert.equal(trayTooltip(unread), "Packdeck — Cannot read profiles.json");
});

// Intent source: the report that a menu with no saved profile read both "No profiles on" and "No profiles yet".
test("with no saved profile the tray says so once and offers no switch", () => {
  const none: TraySnapshot = { profiles: [], bindings: [], clashes: [] };
  assert.deepEqual(rows(none), [["No profiles yet", false], "---", ["Show Packdeck", undefined], ["Quit Packdeck", undefined]]);
  assert.equal(trayTooltip(none), "Packdeck — No profiles yet");

  // A folder binding can outlive its profile, and stays listed.
  const bound: TraySnapshot = { ...none, bindings: [{ directory: "/home/dev/work/alpha", profile: "Daily", exists: true, profileExists: false, active: false }] };
  assert.deepEqual(rows(bound), [["No profiles yet", false], "---", ["Bound folders", undefined], "---", ["Show Packdeck", undefined], ["Quit Packdeck", undefined]]);

  // A saved profile that is off keeps the line that says so, and the greyed switch.
  const off: TraySnapshot = { ...none, profiles: [{ name: "Daily", on: false }] };
  assert.deepEqual(rows(off), [["No profiles on", false], "---", ["Daily", undefined], "---", ["Turn off all profiles", false], "---", ["Show Packdeck", undefined], ["Quit Packdeck", undefined]]);
  assert.equal(trayTooltip(off), "Packdeck — No profiles on");
});
