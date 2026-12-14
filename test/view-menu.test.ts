import assert from "node:assert/strict";
import test from "node:test";
import { nextZoom, viewItems } from "../desktop/src/zoom.ts";

// PACK-87: View must use the panel's limits and offer no reload or developer commands.
test("View keeps every saved percentage within 75–150% and offers only zoom and fullscreen", () => {
  let factor = 1;
  const items = viewItems((action) => { factor = nextZoom(factor, action); });
  assert.deepEqual(items.map((item) => item.role ?? item.label ?? item.type), [
    "Actual Size", "Zoom In", "Zoom Out", "separator", "togglefullscreen",
  ]);
  const stops = [75, 80, 90, 100, 110, 120, 130, 140, 150];
  for (let percent = 75; percent <= 150; percent++) {
    const expected = [100, stops.find((n) => n > percent) ?? 150, stops.findLast((n) => n < percent) ?? 75];
    for (const [index, target] of expected.entries()) {
      factor = percent / 100;
      items[index].click!();
      assert.equal(factor, target / 100, `${items[index].label} from ${percent}%`);
    }
  }
});
