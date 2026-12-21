import assert from "node:assert/strict";
import test from "node:test";
import { packSwitchState, skillSwitchText } from "../desktop/src/panel/hub-shared.ts";
import type { HarnessSkillState, Pack, Profile } from "../desktop/src/panel/model.ts";

// PACK-391: library switches distinguish Active in profile, In library, and Excluded without masking partial overrides.
test("bounded check: skillSwitchText preserves partial overrides and never conflates library states", () => {
  const stateVariants: HarnessSkillState[][] = [
    [],
    [{ harness: "claude", status: "on", mode: "config", canToggle: false }, { harness: "codex", status: "on", mode: "config", canToggle: false }],
    [{ harness: "claude", status: "on", mode: "config", canToggle: true }, { harness: "codex", status: "off-packdeck", mode: "config", canToggle: true }],
    [{ harness: "claude", status: "on", mode: "config", canToggle: true }, { harness: "codex", status: "on", mode: "config", canToggle: true }],
    [{ harness: "claude", status: "off-packdeck", mode: "config", canToggle: true }, { harness: "codex", status: "off-packdeck", mode: "config", canToggle: true }],
  ];
  let cases = 0;
  for (const installed of [false, true]) {
    for (const canToggle of [false, true]) {
      for (const isOn of [false, true]) {
        for (const activeInProfile of [false, true]) {
          for (const states of stateVariants) {
            cases++;
            const label = skillSwitchText({
              installed: installed ? ({ packId: "installed:claude", name: "tdd", relativePath: "tdd", harnesses: ["claude"], states, system: false, quarantined: false, isSymlink: false }) : undefined,
              states,
              canToggle,
              isOn,
              activeInProfile,
            });
            const toggleable = states.filter((s) => s.canToggle);
            const onCount = toggleable.filter((s) => s.status === "on" || s.status === "custom-external").length;
            if (installed && states.length === 0) {
              assert.equal(label, isOn ? "No agent" : "Off");
            } else if (!canToggle) {
              assert.equal(label, "Locked");
            } else if (onCount > 0 && onCount < toggleable.length) {
              assert.equal(label, `${onCount}/${toggleable.length} on`);
            } else if (!installed) {
              assert.equal(label, isOn ? (activeInProfile ? "Active in profile" : "In library") : "Excluded");
              if (!activeInProfile) assert.notEqual(label, "Active in profile");
              if (isOn) assert.notEqual(label, "Excluded");
            } else {
              assert.equal(label, isOn ? "On" : "Off");
            }
          }
        }
      }
    }
  }
  assert.equal(cases, 80);
});

test("bounded check: packSwitchState never reports active in profile unless an active profile holds an enabled skill", () => {
  const pack: Pack = {
    id: "matt",
    author: "matt",
    source: "/tmp/matt",
    skills: [
      { name: "tdd", packId: "matt" },
      { name: "review", packId: "matt" },
    ],
  };
  let cases = 0;
  for (const tddEnabled of [false, true]) {
    for (const reviewEnabled of [false, true]) {
      for (const profileOn of [false, true]) {
        for (const membership of ["none", "tdd", "whole"] as const) {
          cases++;
          const profiles: Profile[] = membership === "none"
            ? []
            : [{
              name: "Daily",
              on: profileOn,
              members: membership === "whole" ? [{ packId: "matt" }] : [{ packId: "matt", skillName: "tdd" }],
            }];
          const enabled = (_pack: string, name: string) => (name === "tdd" ? tddEnabled : reviewEnabled);
          const result = packSwitchState(pack, [], enabled, profiles);
          const expectedOn = Number(tddEnabled) + Number(reviewEnabled);
          const expectedActive = profileOn
            ? (membership === "whole" ? expectedOn : membership === "tdd" && tddEnabled ? 1 : 0)
            : 0;
          assert.equal(result.onCount, expectedOn);
          assert.equal(result.activeCount, expectedActive);
          assert.equal(result.checked, expectedOn > 0);
          if (expectedOn === 0) {
            assert.equal(result.statusText, "Excluded");
          } else if (expectedActive === 0) {
            assert.equal(result.statusText, `${expectedOn}/2 in library`);
            assert.doesNotMatch(result.statusText, /active/i);
          } else if (expectedActive === expectedOn) {
            assert.equal(result.statusText, `${expectedActive}/2 active in profile`);
          } else {
            assert.equal(result.statusText, `${expectedActive} active · ${expectedOn}/2 in library`);
          }
        }
      }
    }
  }
  assert.equal(cases, 24);
});
