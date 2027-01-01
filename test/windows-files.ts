import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";

const HOST = process.platform;
const CARRIED_FOR_MS = 15_000;

// Selects Packdeck's Windows rules for the rest of the test. The access checks keep this computer's own tools.
function windowsRules(t: TestContext): void {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  t.after(() => Object.defineProperty(process, "platform", { ...platform, value: HOST }));
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
}

// A program that opens a settings copy just before Packdeck removes that name, as a virus scanner can, and closes it when the
// returned function is called. Windows then moves the change time of the file, which file names now; elsewhere the call moves it.
export function lateReader(t: TestContext, reads: (place: string) => boolean): (file?: string) => void {
  windowsRules(t);
  const { unlinkSync } = fs;
  let held: number | undefined;
  t.mock.method(fs, "unlinkSync", (place: fs.PathLike) => {
    if (held === undefined && reads(String(place))) held = fs.openSync(place, "r");
    unlinkSync(place);
  });
  return (file) => {
    assert.notEqual(held, undefined);
    if (!file) return fs.closeSync(held!);
    const look = () => fs.lstatSync(file, { bigint: true });
    const before = look();
    // Windows stamps files from a clock that moves only every 16 ms, and Linux before 6.13 from one that moves every 1 to 10 ms,
    // so a close within that time would show no change.
    const nextTick = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    const move = () => fs.chmodSync(file, Number(before.mode) & 0o777);
    if (HOST === "win32") nextTick();
    fs.closeSync(held!);
    if (HOST !== "win32") move();
    if (HOST !== "win32" && look().ctimeNs === before.ctimeNs) {
      nextTick();
      move();
    }
    assert.notEqual(look().ctimeNs, before.ctimeNs, "closing a removed link moves the change time");
  };
}

// Also gives real files the creation times NTFS gives them: a file that takes a name gets the creation time of the file that left it
// in the last 15 seconds, and moving a folder forgets its names (Microsoft's MS-FSA 2.1.5.15.12). Replacing a file in place does not
// count as leaving. A file written straight to a name keeps its own time here, as one written there after the 15 seconds does, which
// is the harder case. Windows itself needs no stand-in.
export function carryCreationTimes(t: TestContext): void {
  windowsRules(t);
  if (HOST === "win32") return;
  const real = { ...fs };
  const carried = new Map<string, bigint>();
  const left = new Map<string, { at: number; birth: bigint }>();
  const id = (stat: fs.BigIntStats) => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
  const birth = (stat: fs.BigIntStats) => carried.get(id(stat)) ?? stat.birthtimeNs;
  const look = (file: fs.PathLike) => real.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  const name = (file: fs.PathLike) => {
    const folder = real.statSync(path.dirname(String(file)), { bigint: true });
    return `${folder.dev}:${folder.ino}/${path.basename(String(file)).toLowerCase()}`;
  };
  const leave = (from: string, stat: fs.BigIntStats | undefined) => {
    if (stat?.isFile()) left.set(from, { at: performance.now(), birth: birth(stat) });
    else if (stat) for (const key of left.keys()) if (key.startsWith(`${stat.dev}:${stat.ino}/`)) left.delete(key);
  };
  const arrive = (file: fs.PathLike) => {
    const before = left.get(name(file));
    const stat = look(file);
    if (before && stat?.isFile() && performance.now() - before.at < CARRIED_FOR_MS) carried.set(id(stat), before.birth);
  };
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    const stat = look(from), old = name(from);
    real.renameSync(from, to);
    leave(old, stat);
    arrive(to);
  });
  t.mock.method(fs, "unlinkSync", (file: fs.PathLike) => {
    const stat = look(file), old = name(file);
    real.unlinkSync(file);
    leave(old, stat);
  });
  for (const method of ["lstatSync", "statSync", "fstatSync"] as const) {
    t.mock.method(fs, method, (...args: unknown[]) => {
      const stat = Reflect.apply(real[method], fs, args) as fs.BigIntStats | undefined;
      if (typeof stat?.ino === "bigint") stat.birthtimeNs = birth(stat);
      return stat;
    });
  }
}
