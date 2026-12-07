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

test("property: tags.json round-trips any sequence of set and batch operations without corrupting unaffected keys (seed=20261207, 60 cases)", (t) => {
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

  const normalizeRef = (list: string[]): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of list) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      out.push(trimmed);
    }
    return out;
  };

  const model = new Map<string, string[]>();

  for (let i = 0; i < 60; i++) {
    const op = Math.floor(rand() * 4);
    const sampleTags = () => Array.from({ length: Math.floor(rand() * 5) }, () => pick(tagPool));
    const sampleKeys = () => {
      const count = 1 + Math.floor(rand() * 3);
      return [...new Set(Array.from({ length: count }, () => pick(keyPool)))];
    };

    if (op === 0) {
      const key = pick(keyPool);
      const tags = sampleTags();
      requests["packdeck.tags.set"]({ key, tags });
      const norm = normalizeRef(tags);
      if (norm.length) model.set(key, norm);
      else model.delete(key);
    } else if (op === 1) {
      const keys = sampleKeys();
      const set = sampleTags();
      requests["packdeck.tags.batch"]({ keys, set });
      const norm = normalizeRef(set);
      for (const k of keys) {
        if (norm.length) model.set(k, [...norm]);
        else model.delete(k);
      }
    } else {
      const keys = sampleKeys();
      const add = sampleTags();
      const remove = sampleTags();
      requests["packdeck.tags.batch"]({ keys, add, remove });
      const removeSet = new Set(normalizeRef(remove).map((x) => x.toLowerCase()));
      const addList = normalizeRef(add);
      for (const k of keys) {
        const base = (model.get(k) ?? []).filter((x) => !removeSet.has(x.toLowerCase()));
        const next = normalizeRef([...base, ...addList]);
        if (next.length) model.set(k, next);
        else model.delete(k);
      }
    }

    const disk = loadTags(homes.packdeck);
    const expected: Record<string, string[]> = {};
    for (const [k, v] of [...model.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      expected[k] = v;
    }
    assert.deepEqual(disk, expected, `mismatch at step ${i}`);
  }
});
