import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { removeTree } from "../src/remove-tree.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Formal verification (bounded checks) of two rules for the copies History keeps for Undo in plugin-history/:
// 1. After every set, failed set and Undo, each set History names has its copy, and no other copy is left except one that
//    Undo of the newest set would bring back into History. A failed set also leaves the packs and History as they were.
// 2. A copy the system refuses to delete stops no other copy being deleted, and goes once the refusal ends.
// Every pack here holds a read-only folder. Source: "Undo's saved copies of a pack that holds a read-only folder are
// deleted once History drops their set, and pruning of other copies goes on."

const STEPS = ["set", "failed set", "undo"] as const;
const LENGTH = Number(process.env.PACKDECK_HISTORY_STEPS ?? 4);
// Each set removes one pack, so an order of sets alone needs as many packs as steps; the second check uses 3.
const PACKS = Math.max(LENGTH, 3);

function library(t: TestContext) {
  const root = scratchFolder(t, "packdeck-history-copies-");
  const homes = defaultHomes(root);
  const home = homes.packdeck;
  const open = () => openEngine({ home, homes, allowRoots: [root], registerWithCli: false });
  const engine = open();
  for (let n = 0; n < PACKS; n++) {
    const skill = path.join(root, `pack-${n}`, "skills", `skill-${n}`);
    fs.mkdirSync(path.join(skill, "assets"), { recursive: true });
    fs.writeFileSync(path.join(skill, "SKILL.md"), `---\nname: skill-${n}\ndescription: Example ${n}.\n---\nUse it.\n`);
    fs.writeFileSync(path.join(skill, "assets", "example.txt"), `example ${n}\n`);
    fs.chmodSync(path.join(skill, "assets"), 0o555);
    engine.add(path.join(root, `pack-${n}`));
  }
  const saved = path.join(root, "saved");
  fs.cpSync(home, saved, { recursive: true });
  const historyDir = path.join(home, "plugin-history");
  return {
    home,
    // A fresh engine on the library as it was with every pack added, whose History keeps this many sets.
    start(keep: number) {
      removeTree(home, true);
      fs.cpSync(saved, home, { recursive: true });
      fs.writeFileSync(path.join(home, "plugin-history.json"), JSON.stringify({ version: 1, keep, sets: [] }));
      return open();
    },
    copies: () => (fs.existsSync(historyDir) ? fs.readdirSync(historyDir).sort() : []),
    // What the copy of a set holds of the pack that set removed.
    example(id: string): string | undefined {
      const folder = path.join(historyDir, id);
      const file = fs.existsSync(folder) && fs.readdirSync(folder, { recursive: true }).map(String).find((name) => path.basename(name) === "example.txt");
      return file ? fs.readFileSync(path.join(folder, file), "utf8") : undefined;
    },
    // Node 22.18 drops a folder's mode as it copies, so the folders are made read-only here for every version to meet them.
    close() {
      for (const name of fs.readdirSync(home, { recursive: true }).map(String)) if (path.basename(name) === "assets") fs.chmodSync(path.join(home, name), 0o555);
    },
  };
}

const orders = (length: number): (typeof STEPS)[number][][] => (length === 0 ? [[]] : orders(length - 1).flatMap((order) => STEPS.map((step) => [...order, step])));

// The bound: every order of 4 steps, or of PACKDECK_HISTORY_STEPS, with History keeping 1 set and 2, so that sets are dropped within it.
test("only copies Undo can still use are left after every order of sets, failed sets and Undos", (t) => {
  const { start, copies, example, close } = library(t);
  for (const keep of [1, 2]) for (const order of orders(LENGTH)) {
    const engine = start(keep);
    close();
    const removed = new Map<string, string>();
    const namedBefore = new Map<string, string[]>();
    const named = () => engine.plugins.history().sets.map(({ id }) => id);
    for (const [at, step] of order.entries()) {
      const note = `History keeps ${keep}: ${order.slice(0, at + 1).join(", ")}`;
      const before = named();
      // Undo has nothing to take back here; the steps up to it are checked within the other orders.
      if (step === "undo" && before.length === 0) break;
      const packs = engine.list().packs.map(({ id }) => id);
      const pack = packs[0]!;
      const remove = () => engine.plugins.apply({ operations: [{ op: "remove", id: `pack:${pack}` }] });
      if (step === "undo") engine.plugins.undo();
      else if (step === "set") {
        const { id } = remove();
        removed.set(id, pack);
        namedBefore.set(id, before);
      } else {
        const rename = fs.renameSync;
        const refused = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
          if (path.basename(String(to)) === "plugin-history.json") {
            close();
            throw new Error("could not write History");
          }
          rename(from, to);
        });
        assert.throws(remove, /could not write History/);
        refused.mock.restore();
        assert.deepEqual(engine.list().packs.map(({ id }) => id), packs, `${note}: the packs`);
        assert.deepEqual(named(), before, `${note}: the sets History names`);
      }
      close();
      const now = named();
      for (const id of now) assert.equal(example(id), `example ${removed.get(id)!.slice("pack-".length)}\n`, `${note}: the copy of ${id}`);
      const usable = new Set([...now, ...(now[0] === undefined ? [] : namedBefore.get(now[0])!)]);
      assert.deepEqual(copies().filter((id) => !usable.has(id)), [], note);
    }
  }
});

// The bound: 4 leftover copies, and every choice of which of them the system refuses to delete.
test("a copy that cannot be deleted stops no other, and the next set tries it again", (t) => {
  const { start, home, copies, close } = library(t);
  const left = ["set-left-a", "set-left-b", "set-left-c", "set-left-d"];
  for (let choice = 0; choice < 2 ** left.length; choice++) {
    const engine = start(20);
    const remove = (n: number) => engine.plugins.apply({ operations: [{ op: "remove", id: `pack:pack-${n}` }] }).id;
    const kept = [remove(0)];
    for (const name of left) fs.cpSync(path.join(home, "plugin-history", kept[0]!), path.join(home, "plugin-history", name), { recursive: true });
    close();
    const stuck = left.filter((_, n) => choice & (1 << n));
    const rm = fs.rmSync;
    const refused = t.mock.method(fs, "rmSync", (target: fs.PathLike, options?: fs.RmOptions) => {
      if (stuck.includes(path.basename(String(target)))) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      rm(target, options);
    });
    kept.push(remove(1));
    refused.mock.restore();
    assert.deepEqual(copies(), [...kept, ...stuck].sort(), `refused: ${stuck.join(", ") || "none"}`);
    kept.push(remove(2));
    assert.deepEqual(copies(), [...kept].sort(), `after ${stuck.join(", ") || "none"} could be deleted again`);
  }
});
