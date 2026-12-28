import assert from "node:assert/strict";
import type { openEngine } from "../src/engine.ts";

// An update as a person takes it: read the review, then apply it. An update that changes no saved file has none.
export async function updateAndApply(engine: Pick<ReturnType<typeof openEngine>, "update">, id: string) {
  const preview = await engine.update(id);
  if (!preview.review) return preview;
  const applied = await engine.update(id, preview.review.stamp);
  assert.equal(applied.review, undefined, `${id}: the review just read was not applied`);
  return applied;
}
