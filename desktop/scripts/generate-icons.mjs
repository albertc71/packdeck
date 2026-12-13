// Deterministic icon generator: rasterizes desktop/assets/icon.svg with Electron's Chromium
// renderer and packages icon.png (512x512), icon-256.png (256x256), multi-resolution
// Windows icon.ico (16/24/32/48/64/128/256), and macOS icon.icns.
import { offlineArgs } from "../platform/offline.ts";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..");
const assets = path.join(desktop, "assets");
const defaultSvg = path.join(assets, "icon.svg");

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const ICNS_CHUNKS = [
  ["icp4", 16],
  ["icp5", 32],
  ["icp6", 64],
  ["ic07", 128],
  ["ic08", 256],
  ["ic09", 512],
  ["ic10", 1024],
];
const ALL_SIZES = [...new Set([...ICO_SIZES, ...ICNS_CHUNKS.map(([, size]) => size)])].sort((a, b) => a - b);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function assertValidPng(png, expectedSize) {
  if (png.length < 24 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error(`Invalid PNG header for ${expectedSize}x${expectedSize}`);
  }
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (width !== expectedSize || height !== expectedSize) {
    throw new Error(`Expected ${expectedSize}x${expectedSize} PNG, got ${width}x${height}`);
  }
}

function buildIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);

  const dirSize = entries.length * 16;
  const directory = Buffer.alloc(dirSize);
  let offset = 6 + dirSize;

  for (let i = 0; i < entries.length; i += 1) {
    const { size, data } = entries[i];
    const base = i * 16;
    directory.writeUInt8(size >= 256 ? 0 : size, base);
    directory.writeUInt8(size >= 256 ? 0 : size, base + 1);
    directory.writeUInt8(0, base + 2);
    directory.writeUInt8(0, base + 3);
    directory.writeUInt16LE(1, base + 4);
    directory.writeUInt16LE(32, base + 6);
    directory.writeUInt32LE(data.length, base + 8);
    directory.writeUInt32LE(offset, base + 12);
    offset += data.length;
  }

  return Buffer.concat([header, directory, ...entries.map((entry) => entry.data)]);
}

function buildIcns(chunks) {
  const blocks = chunks.map(({ type, data }) => {
    const header = Buffer.alloc(8);
    header.write(type, 0, 4, "ascii");
    header.writeUInt32BE(8 + data.length, 4);
    return Buffer.concat([header, data]);
  });
  const totalSize = 8 + blocks.reduce((sum, block) => sum + block.length, 0);
  const fileHeader = Buffer.alloc(8);
  fileHeader.write("icns", 0, 4, "ascii");
  fileHeader.writeUInt32BE(totalSize, 4);
  return Buffer.concat([fileHeader, ...blocks]);
}

function rasterizeSvg(svgText, sizes) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-icons-"));
  const outPath = path.join(tmp, "renders.json");
  const htmlPath = path.join(tmp, "render.html");
  const scriptPath = path.join(tmp, "rasterize.mjs");
  const userDataDir = path.join(tmp, "user-data");
  const svgDataUrl = `data:image/svg+xml;base64,${Buffer.from(svgText, "utf8").toString("base64")}`;

  fs.writeFileSync(
    htmlPath,
    `<!doctype html><html><body style="margin:0;background:transparent"></body></html>`,
    "utf8",
  );

  const workerSource = `
import fs from "node:fs";
import { app, BrowserWindow } from "electron";

const sizes = ${JSON.stringify(sizes)};
const svgDataUrl = ${JSON.stringify(svgDataUrl)};
const htmlPath = ${JSON.stringify(htmlPath)};
const outPath = ${JSON.stringify(outPath)};

app.disableHardwareAcceleration();
app.commandLine.appendSwitch("force-device-scale-factor", "1");

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1024,
    height: 1024,
    useContentSize: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  try {
    await win.loadFile(htmlPath);
    const result = await win.webContents.executeJavaScript(\`
      (async () => {
        const img = new Image();
        img.src = \${JSON.stringify(svgDataUrl)};
        await img.decode();
        const out = {};
        for (const size of \${JSON.stringify(sizes)}) {
          const canvas = document.createElement("canvas");
          canvas.width = size;
          canvas.height = size;
          const ctx = canvas.getContext("2d");
          ctx.clearRect(0, 0, size, size);
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = "high";
          ctx.drawImage(img, 0, 0, size, size);
          out[size] = canvas.toDataURL("image/png").split(",")[1];
        }
        return out;
      })()
    \`);
    fs.writeFileSync(outPath, JSON.stringify(result), "utf8");
  } finally {
    app.quit();
  }
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
`;
  fs.writeFileSync(scriptPath, workerSource, "utf8");

  try {
    const electron = createRequire(import.meta.url)("electron");
    const run = spawnSync(electron, [scriptPath, ...offlineArgs, `--user-data-dir=${userDataDir}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (run.error) throw run.error;
    if (run.status !== 0 || !fs.existsSync(outPath)) {
      throw new Error(`Icon rasterizer failed (exit ${run.status}): ${run.stderr || run.stdout}`);
    }
    const raw = JSON.parse(fs.readFileSync(outPath, "utf8"));
    const buffers = new Map();
    for (const size of sizes) {
      const b64 = raw[String(size)];
      if (typeof b64 !== "string" || b64.length === 0) {
        throw new Error(`Missing rasterized PNG for size ${size}`);
      }
      const png = Buffer.from(b64, "base64");
      assertValidPng(png, size);
      buffers.set(size, png);
    }
    return buffers;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}

export function generateIcons(svgPath = defaultSvg, outDir = assets) {
  if (!fs.existsSync(svgPath)) {
    throw new Error(`SVG source not found: ${svgPath}`);
  }
  const svgText = fs.readFileSync(svgPath, "utf8");
  if (!svgText.includes("<svg") || !svgText.includes("</svg>")) {
    throw new Error(`Invalid SVG source: ${svgPath}`);
  }

  const pngs = rasterizeSvg(svgText, ALL_SIZES);
  const ico = buildIco(ICO_SIZES.map((size) => ({ size, data: pngs.get(size) })));
  const icns = buildIcns(ICNS_CHUNKS.map(([type, size]) => ({ type, data: pngs.get(size) })));

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "icon.png"), pngs.get(512));
  fs.writeFileSync(path.join(outDir, "icon-256.png"), pngs.get(256));
  fs.writeFileSync(path.join(outDir, "icon.ico"), ico);
  fs.writeFileSync(path.join(outDir, "icon.icns"), icns);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const svgArg = process.argv[2] ? path.resolve(process.argv[2]) : defaultSvg;
  const outArg = process.argv[3] ? path.resolve(process.argv[3]) : assets;
  generateIcons(svgArg, outArg);
  console.log(`Generated icons in ${outArg}`);
}
