// Intent: PACK-417 / PACK-393 folder_bindings — tray menu quick switcher model, approval/clash
// preview gating, ampersand escaping, bound-folder submenu state, and busy/empty behavior.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTrayMenuTemplate,
  escapeMenuLabel,
  trayProfileNeedsPreview,
  trayTooltip,
  type TrayActions,
  type TraySnapshot,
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

test("buildTrayMenuTemplate renders loading, empty, active, bound folders, and busy states cleanly", () => {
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
      { name: "Daily & Core", on: true, members: [{ packId: "matt" }] },
      { name: "API", on: false, members: [{ packId: "api-pack" }] },
    ],
    bindings: [
      { directory: "/home/dev/work/alpha", profile: "Daily & Core", exists: true, profileExists: true, active: true },
      { directory: "/home/dev/work/missing", profile: "API", exists: false, profileExists: true, active: false },
      { directory: "/home/dev/work/gone", profile: "Deleted", exists: true, profileExists: false, active: false },
    ],
    partSummaries: [{ id: "hook:1", packId: "api-pack", status: "needs-yes" }],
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

  const api = menu.find((item) => item.label === "API (review needed)");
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

  // While busy, switching actions are disabled while Show/Quit stay available.
  const busyMenu = buildTrayMenuTemplate(snap, actions, { busy: true });
  assert.equal(busyMenu.find((item) => item.label === "Daily && Core (clash)")?.enabled, false);
  assert.equal(busyMenu.find((item) => item.label === "Bound folders")?.enabled, false);
  assert.equal(busyMenu.find((item) => item.label === "Turn off all profiles")?.enabled, false);
  assert.notEqual(busyMenu.find((item) => item.label === "Show Packdeck")?.enabled, false);
  assert.notEqual(busyMenu.find((item) => item.label === "Quit Packdeck")?.enabled, false);
});

test("stacked active bindings clear the exclusive checkmark and label themselves stacked", () => {
  const { actions } = recordActions();
  const snap: TraySnapshot = {
    profiles: [
      { name: "Daily", on: true, members: [] },
      { name: "Review", on: true, members: [] },
    ],
    bindings: [
      { directory: "/work/daily", profile: "Daily", exists: true, profileExists: true, active: true },
    ],
  };
  const bound = buildTrayMenuTemplate(snap, actions).find((item) => item.label === "Bound folders")?.submenu?.[0];
  assert.equal(bound?.checked, false);
  assert.equal(bound?.label, "daily → Daily (stacked)");
});

test("trayProfileNeedsPreview gates unapproved/changed/refused parts, errors, clashes, and single-skill takeover", () => {
  const baseProfile = { name: "Safe", on: false, members: [{ packId: "matt", skillName: "tdd" }] };
  const packProfile = { name: "WithHook", on: false, members: [{ packId: "hooks-pack" }] };
  const memberProfile = { name: "DirectMcp", on: false, members: [{ packId: "hooks-pack", kind: "mcp", memberId: "mcp:1" }] };

  const safeSnap: TraySnapshot = { profiles: [baseProfile], partSummaries: [{ id: "mcp:1", packId: "hooks-pack", status: "allowed" }], clashes: [] };
  assert.equal(trayProfileNeedsPreview(baseProfile, safeSnap, true), false);
  assert.equal(trayProfileNeedsPreview(packProfile, safeSnap, true), false);
  assert.equal(trayProfileNeedsPreview(baseProfile, safeSnap, false), false);

  // Turning on with single-skill takeover always previews.
  assert.equal(trayProfileNeedsPreview(baseProfile, { ...safeSnap, singleSkillSwitch: "on" }, true), true);
  assert.equal(trayProfileNeedsPreview(baseProfile, { ...safeSnap, singleSkillSwitch: "on" }, false), true);

  // Unapproved, changed, or refused parts always preview in both stacked and exclusive modes.
  for (const status of ["needs-yes", "changed", "refused"]) {
    const snap: TraySnapshot = { profiles: [packProfile, memberProfile], partSummaries: [{ id: "mcp:1", packId: "hooks-pack", status }] };
    assert.equal(trayProfileNeedsPreview(packProfile, snap, true, { exclusive: false }), true, status);
    assert.equal(trayProfileNeedsPreview(packProfile, snap, true, { exclusive: true }), true, status);
    assert.equal(trayProfileNeedsPreview(memberProfile, snap, true, { exclusive: true }), true, status);
  }

  // Unavailable part status fails closed to preview.
  assert.equal(trayProfileNeedsPreview(baseProfile, { ...safeSnap, partsError: "unreadable" }, true, { exclusive: true }), true);

  // Active clashes preview when stacking on, not when switching exclusively (other profiles turn off).
  const clashSnap: TraySnapshot = { ...safeSnap, clashes: [{ name: "tdd", profiles: ["Safe", "Other"] }] };
  assert.equal(trayProfileNeedsPreview(baseProfile, clashSnap, true, { exclusive: false }), true);
  assert.equal(trayProfileNeedsPreview(baseProfile, clashSnap, true, { exclusive: true }), false);
});
