// Built panel and tray against the real engine, with every answer copied as it is between processes.
// Intent: PACK-575 lesson 4 - after a switch the panel gets only the parts that changed, and an answer made for a
// version it does not hold is never put onto what it shows: it asks for the whole library instead.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createTrayController } from "../desktop/src/tray.ts";
import { createSnapshotHolder } from "../src/snapshot-parts.ts";
import { setup } from "./panel-setup.ts";

type Asked = { since: unknown; answer: any };

test("the panel asks from the version it holds, shows a switch from the changes alone, and asks for everything when they do not fit", async (t) => {
  const asked: Asked[] = [];
  let breakNext = false;
  const panel = await setup(t, (name, result, input) => {
    if (name !== "packdeck.snapshot") return result;
    const answer = structuredClone(result);
    if (breakNext) {
      breakNext = false;
      // As if the panel had missed an answer: these changes build on a version it never got.
      answer.from += 5;
      answer.stamp.version += 5;
    }
    asked.push({ since: input?.since, answer });
    return answer;
  });
  const { doc, nav, until, button, requests } = panel;
  assert.equal(asked[0].since, null);
  assert.ok(!("changes" in asked[0].answer), "the first answer is the whole library");
  nav("skills");
  const master = () => doc.querySelector<HTMLButtonElement>('[data-skill-key="matt:skills/tdd"] button[role="switch"]')!;
  await until("the tdd row is drawn", master);
  const press = async (on: boolean) => {
    const before = asked.length;
    master().click();
    await until(`tdd shows ${on ? "on" : "off"}`, () => asked.length > before && doc.querySelector("#app[aria-busy=false]") && master().getAttribute("aria-checked") === String(on));
    return asked.slice(before);
  };

  const shown = asked.at(-1)!.answer.stamp;
  const [switched, ...more] = await press(false);
  assert.deepEqual(more, []);
  assert.deepEqual(switched.since, shown);
  assert.equal(switched.answer.from, shown.version);
  assert.ok(JSON.stringify(switched.answer).length < JSON.stringify(asked[0].answer).length / 5);

  breakNext = true;
  const [refused, whole, ...rest] = await press(true);
  assert.deepEqual(rest, []);
  assert.ok("changes" in refused.answer);
  assert.equal(whole.since, null);
  assert.ok(!("changes" in whole.answer));

  // A file change outside Packdeck, which Refresh picks up.
  fs.writeFileSync(path.join(panel.dir, "matt", "skills", "tdd", "SKILL.md"), "---\nname: tdd\ndescription: Red, green, refactor\n---\n\nTest first.\n");
  const before = asked.length;
  button("Refresh").click();
  await until("Refresh finishes", () => asked.length > before && doc.querySelector("#app[aria-busy=false]"));
  assert.deepEqual(asked[before].since, whole.answer.stamp);
  const held = createSnapshotHolder<any>();
  held.take(whole.answer);
  assert.deepStrictEqual(held.take(asked[before].answer), structuredClone(requests["packdeck.snapshot"]()));
});

test("the tray follows the panel's partial answers, and refuses one that builds on a version it does not hold", async (t) => {
  const { requests } = await setup(t);
  requests["packdeck.profile.create"]({ name: "Daily" });
  let menus = 0;
  const tray = () => createTrayController({ showWindow() {}, sendIfReady: () => true, onMenuChange: () => { menus++; }, quit() {} });
  const names = (controller: ReturnType<typeof tray>) => controller.menuTemplate().map((item) => item.label);
  const first = tray();
  const full = structuredClone(requests["packdeck.snapshot"]({ since: null })) as any;
  assert.equal(first.updateSnapshot(full), true);
  requests["packdeck.profile.create"]({ name: "Review" });
  const partial = structuredClone(requests["packdeck.snapshot"]({ since: full.stamp })) as any;
  assert.ok("changes" in partial);
  assert.equal(first.updateSnapshot(partial), true);
  assert.ok(names(first).includes("Daily") && names(first).includes("Review"), names(first).join(", "));
  assert.equal(menus, 2);
  const late = tray();
  assert.equal(late.updateSnapshot(partial), false);
  assert.equal(menus, 2);
  assert.ok(!names(late).includes("Daily"));
});
