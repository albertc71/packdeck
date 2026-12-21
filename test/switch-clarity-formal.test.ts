import assert from "node:assert/strict";
import test from "node:test";
import { packSwitchState, skillSwitchText } from "../desktop/src/panel/hub-shared.ts";
import type { HarnessSkillState, Pack, Profile } from "../desktop/src/panel/model.ts";

// PACK-391: user-level switch-clarity rules — Active in profile only when on and in an active profile,
// split per-agent switches always show their fraction, library skills on without an active profile read In library,
// excluded library skills read Excluded, and installed skills keep On/Off/No agent/Locked.
test("bounded check: skillSwitchText obeys user-facing clarity rules across every bounded state", () => {
  const stateVariants: Array<{
    name: string;
    states: HarnessSkillState[];
    splitFraction: string | null;
  }> = [
    { name: "no-agents", states: [], splitFraction: null },
    {
      name: "read-only-all-on",
      states: [
        { harness: "claude", status: "on", mode: "config", canToggle: false },
        { harness: "codex", status: "on", mode: "config", canToggle: false },
      ],
      splitFraction: null,
    },
    {
      name: "split-1-of-2",
      states: [
        { harness: "claude", status: "on", mode: "config", canToggle: true },
        { harness: "codex", status: "off-packdeck", mode: "config", canToggle: true },
      ],
      splitFraction: "1/2 on",
    },
    {
      name: "all-toggleable-on",
      states: [
        { harness: "claude", status: "on", mode: "config", canToggle: true },
        { harness: "codex", status: "on", mode: "config", canToggle: true },
      ],
      splitFraction: null,
    },
    {
      name: "all-toggleable-off",
      states: [
        { harness: "claude", status: "off-packdeck", mode: "config", canToggle: true },
        { harness: "codex", status: "off-packdeck", mode: "config", canToggle: true },
      ],
      splitFraction: null,
    },
  ];
  let cases = 0;
  for (const installed of [false, true]) {
    for (const canToggle of [false, true]) {
      for (const isOn of [false, true]) {
        for (const activeInProfile of [false, true]) {
          for (const variant of stateVariants) {
            cases++;
            const ctx = `installed=${installed} canToggle=${canToggle} isOn=${isOn} active=${activeInProfile} states=${variant.name}`;
            const label = skillSwitchText({
              installed: installed
                ? {
                    packId: "installed:claude",
                    name: "tdd",
                    relativePath: "tdd",
                    harnesses: ["claude"],
                    states: variant.states,
                    system: false,
                    quarantined: false,
                    isSymlink: false,
                  }
                : undefined,
              states: variant.states,
              canToggle,
              isOn,
              activeInProfile,
            });

            // Rule 1: An installed folder with no found reading agent shows "No agent" when on and "Off" when off.
            if (installed && variant.states.length === 0) {
              assert.equal(label, isOn ? "No agent" : "Off", ctx);
              continue;
            }
            // Rule 2: A locked skill cannot be switched and always reads "Locked".
            if (!canToggle) {
              assert.equal(label, "Locked", ctx);
              continue;
            }
            // Rule 3: Any split per-agent state must display its exact fraction and never collapse to a single label.
            if (variant.splitFraction !== null) {
              assert.equal(label, variant.splitFraction, ctx);
              assert.doesNotMatch(label, /^(On|Off|Active in profile|In library|Excluded)$/, ctx);
              continue;
            }
            // Rule 4: Library skills never use ambiguous "On" or "Off": Active in profile iff on & in an active profile,
            // In library iff on & not in an active profile, and Excluded iff off.
            if (!installed) {
              assert.doesNotMatch(label, /^(On|Off)$/, ctx);
              assert.equal(label === "Active in profile", isOn && activeInProfile, ctx);
              assert.equal(label === "In library", isOn && !activeInProfile, ctx);
              assert.equal(label === "Excluded", !isOn, ctx);
              continue;
            }
            // Rule 5: Installed skills with active readers use On/Off and never library-only labels.
            assert.doesNotMatch(label, /^(Active in profile|In library|Excluded)$/, ctx);
            assert.equal(label, isOn ? "On" : "Off", ctx);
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
