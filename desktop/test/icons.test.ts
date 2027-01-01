// Checks deterministic Stacked Deck icon asset generation, invalid SVG rejection, and build/manifest wiring.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { generateIcons } from "../scripts/generate-icons.mjs";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const assets = path.join(desktop, "assets");

function sha256(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function readPngSize(buf: Buffer): [number, number] {
  assert.ok(buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])));
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
}

function readIcoSizes(buf: Buffer): number[] {
  assert.equal(buf.readUInt16LE(0), 0);
  assert.equal(buf.readUInt16LE(2), 1);
  const count = buf.readUInt16LE(4);
  const sizes: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const base = 6 + i * 16;
    const w = buf.readUInt8(base) || 256;
    const h = buf.readUInt8(base + 1) || 256;
    const length = buf.readUInt32LE(base + 8);
    const offset = buf.readUInt32LE(base + 12);
    assert.equal(w, h);
    assert.deepEqual(readPngSize(buf.subarray(offset, offset + length)), [w, h]);
    sizes.push(w);
  }
  return sizes;
}

function readIcnsTypes(buf: Buffer): Array<[string, number]> {
  assert.equal(buf.subarray(0, 4).toString("ascii"), "icns");
  assert.equal(buf.readUInt32BE(4), buf.length);
  const chunks: Array<[string, number]> = [];
  let offset = 8;
  while (offset < buf.length) {
    const type = buf.subarray(offset, offset + 4).toString("ascii");
    const len = buf.readUInt32BE(offset + 4);
    assert.ok(len > 8 && offset + len <= buf.length);
    const [w] = readPngSize(buf.subarray(offset + 8, offset + len));
    chunks.push([type, w]);
    offset += len;
  }
  return chunks;
}

test("generateIcons deterministically produces all required PNG, ICO, and ICNS assets", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-icon-test-"));
  try {
    const first = path.join(tmp, "run1");
    const second = path.join(tmp, "run2");
    generateIcons(path.join(assets, "icon.svg"), first);
    generateIcons(path.join(assets, "icon.svg"), second);

    for (const name of ["icon.png", "icon-256.png", "icon.ico", "icon.icns"]) {
      assert.equal(sha256(path.join(first, name)), sha256(path.join(second, name)), `${name} should be deterministic`);
      assert.equal(sha256(path.join(first, name)), sha256(path.join(assets, name)), `committed ${name} should match generator`);
    }

    assert.deepEqual(readPngSize(fs.readFileSync(path.join(first, "icon.png"))), [512, 512]);
    assert.deepEqual(readPngSize(fs.readFileSync(path.join(first, "icon-256.png"))), [256, 256]);
    assert.deepEqual(readIcoSizes(fs.readFileSync(path.join(first, "icon.ico"))), [16, 24, 32, 48, 64, 128, 256]);
    assert.deepEqual(readIcnsTypes(fs.readFileSync(path.join(first, "icon.icns"))), [
      ["icp4", 16],
      ["icp5", 32],
      ["icp6", 64],
      ["ic07", 128],
      ["ic08", 256],
      ["ic09", 512],
      ["ic10", 1024],
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// The size Windows expects of a Store tile, from its name: the plain size, doubled for .scale-200, or N by N for
// .targetsize-N.
function storeTileSize(name: string): [number, number] {
  const target = /\.targetsize-(\d+)/.exec(name);
  if (target) return [Number(target[1]), Number(target[1])];
  const [width, height] = { StoreLogo: [50, 50], Square44x44Logo: [44, 44], Square150x150Logo: [150, 150], Wide310x150Logo: [310, 150] }[name.split(".")[0]]!;
  const scale = name.includes(".scale-200.") ? 2 : 1;
  return [width * scale, height * scale];
}

// Intent: the Store package's tiles are made from icon.svg.
test("the committed Store tiles are the ones generateIcons makes from icon.svg, at the sizes their names say", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-tile-test-"));
  try {
    generateIcons(path.join(assets, "icon.svg"), tmp);
    const made = fs.readdirSync(path.join(tmp, "appx")).sort();
    assert.deepEqual(fs.readdirSync(path.join(assets, "appx")).sort(), made);
    for (const base of ["StoreLogo", "Square44x44Logo", "Square150x150Logo", "Wide310x150Logo"]) assert.ok(made.includes(`${base}.png`), base);
    for (const name of made) {
      assert.equal(sha256(path.join(tmp, "appx", name)), sha256(path.join(assets, "appx", name)), `committed ${name} should match generator`);
      assert.deepEqual(readPngSize(fs.readFileSync(path.join(assets, "appx", name))), storeTileSize(name), name);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("generateIcons rejects missing or invalid SVG input", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-icon-err-"));
  try {
    assert.throws(() => generateIcons(path.join(tmp, "missing.svg"), tmp), /SVG source not found/);
    const badSvg = path.join(tmp, "bad.svg");
    fs.writeFileSync(badSvg, "not an svg", "utf8");
    assert.throws(() => generateIcons(badSvg, tmp), /Invalid SVG source/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("build.mjs copies runtime icons and package.json wires win, mac, and linux icons", () => {
  execFileSync(process.execPath, [path.join(desktop, "build.mjs")], { cwd: desktop, stdio: "ignore" });
  assert.ok(fs.existsSync(path.join(desktop, "dist", "icon.png")));
  assert.ok(fs.existsSync(path.join(desktop, "dist", "icon.ico")));

  const manifest = JSON.parse(fs.readFileSync(path.join(desktop, "package.json"), "utf8"));
  assert.equal(manifest.build.win.icon, "assets/icon.ico");
  assert.equal(manifest.build.mac.icon, "assets/icon.icns");
  assert.equal(manifest.build.linux.icon, "assets/icon.png");
  for (const rel of [manifest.build.win.icon, manifest.build.mac.icon, manifest.build.linux.icon]) {
    assert.ok(fs.existsSync(path.join(desktop, rel)), `Missing configured icon: ${rel}`);
  }
});
