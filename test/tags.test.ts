import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { loadTags } from "../src/store.ts";

function setup(t: import("node:test").TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-tags-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const homes = {
    packdeck: path.join(dir, "packdeck"),
    claude: path.join(dir, "claude"),
    codex: path.join(dir, "codex"),
    gemini: path.join(dir, "gemini"),
    grok: path.join(dir, "grok"),
    skillRoots: [],
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false });
  const requests = createPanelRequests(engine);
  return { dir, homes, engine, requests };
}

test("packdeck.tags.set and packdeck.tags.batch persist normalized tags to tags.json and prune empty entries", (t) => {
  const { homes, requests } = setup(t);

  const first = requests["packdeck.tags.set"]({
    key: "installed:claude:review-agent",
    tags: [" qa ", "Code", "QA", "", "  "],
  });
  assert.deepEqual(first.tags, ["qa", "Code"]);

  const raw = JSON.parse(fs.readFileSync(path.join(homes.packdeck, "tags.json"), "utf8"));
  assert.deepEqual(raw, { "installed:claude:review-agent": ["qa", "Code"] });

  const batch = requests["packdeck.tags.batch"]({
    keys: ["installed:claude:review-agent", "installed:codex:tdd"],
    add: ["workflow", "code"],
  });
  assert.equal(batch.updated, 2);
  assert.deepEqual(batch.allTags["installed:claude:review-agent"], ["qa", "Code", "workflow"]);
  assert.deepEqual(batch.allTags["installed:codex:tdd"], ["workflow", "code"]);

  const removed = requests["packdeck.tags.batch"]({
    keys: ["installed:claude:review-agent", "installed:codex:tdd"],
    remove: ["WORKFLOW", "code", "qa"],
  });
  assert.deepEqual(removed.allTags, {});
  assert.deepEqual(loadTags(homes.packdeck), {});

  assert.throws(() => requests["packdeck.tags.set"]({ key: "   ", tags: ["a"] }), /invalid skill key/);
});

test("property: tags.json satisfies normalization, pruning, unaffected-key preservation, and idempotence across any operation sequence (seed=20261207, 60 cases)", (t) => {
  const { homes, requests } = setup(t);
  let seed = 20261207;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const pick = <T,>(arr: T[]): T => arr[Math.floor(rand() * arr.length)];

  const keyPool = [
    "installed:claude:alpha",
    "installed:codex:beta",
    "installed:gemini:gamma",
    "matt:tdd",
    "pstack:blast-radius",
  ];
  const tagPool = ["qa", "QA", " code ", "workflow", "Review", "security", "", "  ", "ops"];

  for (let i = 0; i < 60; i++) {
    const beforeDisk = loadTags(homes.packdeck);
    const op = Math.floor(rand() * 3);
    const sampleTags = () => Array.from({ length: Math.floor(rand() * 5) }, () => pick(tagPool));
    const sampleKeys = () => {
      const count = 1 + Math.floor(rand() * 3);
      return [...new Set(Array.from({ length: count }, () => pick(keyPool)))];
    };

    let touchedKeys: string[] = [];
    if (op === 0) {
      const key = pick(keyPool);
      const tags = sampleTags();
      touchedKeys = [key];
      const res = requests["packdeck.tags.set"]({ key, tags });
      // Idempotence: setting the exact same tags again produces the same result.
      const res2 = requests["packdeck.tags.set"]({ key, tags });
      assert.deepEqual(res2.tags, res.tags);
      // Every non-empty trimmed tag from input is represented case-insensitively.
      const nonEmptyLower = new Set(tags.map((s) => s.trim().toLowerCase()).filter(Boolean));
      assert.equal(res.tags.length, nonEmptyLower.size);
      for (const expectedLower of nonEmptyLower) {
        assert.ok(res.tags.some((t) => t.toLowerCase() === expectedLower));
      }
    } else if (op === 1) {
      const keys = sampleKeys();
      const set = sampleTags();
      touchedKeys = keys;
      requests["packdeck.tags.batch"]({ keys, set });
      const nonEmptyLower = new Set(set.map((s) => s.trim().toLowerCase()).filter(Boolean));
      const disk = loadTags(homes.packdeck);
      for (const k of keys) {
        const actual = disk[k] ?? [];
        assert.equal(actual.length, nonEmptyLower.size);
        for (const expectedLower of nonEmptyLower) {
          assert.ok(actual.some((t) => t.toLowerCase() === expectedLower));
        }
      }
    } else {
      const keys = sampleKeys();
      const add = sampleTags();
      const remove = sampleTags();
      touchedKeys = keys;
      requests["packdeck.tags.batch"]({ keys, add, remove });
      const addLower = new Set(add.map((s) => s.trim().toLowerCase()).filter(Boolean));
      const removeLower = new Set(remove.map((s) => s.trim().toLowerCase()).filter(Boolean));
      const disk = loadTags(homes.packdeck);
      for (const k of keys) {
        const prev = beforeDisk[k] ?? [];
        const actual = disk[k] ?? [];
        const actualLower = new Set(actual.map((s) => s.toLowerCase()));
        // Every added tag must be present; removed tags not re-added must be absent; kept prior tags retain original casing.
        for (const a of addLower) assert.ok(actualLower.has(a), `added tag ${a} missing`);
        for (const r of removeLower) {
          if (!addLower.has(r)) assert.ok(!actualLower.has(r), `removed tag ${r} still present`);
        }
        for (const p of prev) {
          if (!removeLower.has(p.toLowerCase())) {
            assert.ok(actual.includes(p), `existing tag ${p} lost or changed casing`);
          }
        }
      }
    }

    const afterDisk = loadTags(homes.packdeck);
    // Global invariants on every key in tags.json: no empty strings, no empty arrays, no case-insensitive duplicates.
    for (const [k, list] of Object.entries(afterDisk)) {
      assert.ok(list.length > 0, `empty array not pruned for ${k}`);
      const seen = new Set<string>();
      for (const tag of list) {
        assert.equal(tag, tag.trim(), `untrimmed tag in ${k}`);
        assert.ok(tag.length > 0, `empty tag in ${k}`);
        const lower = tag.toLowerCase();
        assert.ok(!seen.has(lower), `duplicate tag ${tag} in ${k}`);
        seen.add(lower);
      }
    }
    // Unaffected keys must remain byte-for-byte identical.
    for (const k of keyPool) {
      if (!touchedKeys.includes(k)) {
        assert.deepEqual(afterDisk[k], beforeDisk[k], `unaffected key ${k} mutated at step ${i}`);
      }
    }
  }
});
