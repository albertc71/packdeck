import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(root, "dist");
const shared = { bundle: true, platform: "node", target: "node22", external: ["electron"], logLevel: "warning" };

fs.rmSync(dist, { recursive: true, force: true });
await build({ ...shared, format: "esm", entryPoints: [path.join(root, "src/main.ts")], outfile: path.join(dist, "main.mjs") });
await build({ ...shared, format: "esm", entryPoints: [path.join(root, "src/engine-worker.ts")], outfile: path.join(dist, "engine-worker.mjs") });
// Electron loads a sandboxed preload only as CommonJS.
await build({ ...shared, format: "cjs", entryPoints: [path.join(root, "src/preload.ts")], outfile: path.join(dist, "preload.cjs") });
fs.cpSync(path.join(root, "src", "panel"), path.join(dist, "panel"), { recursive: true });
