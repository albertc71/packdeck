import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const root = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const dist = path.join(root, "dist");
const shared = { bundle: true, platform: "node", target: "node22", external: ["electron"], logLevel: "warning" };

fs.rmSync(dist, { recursive: true, force: true });
await build({ ...shared, format: "esm", entryPoints: [path.join(root, "src/main.ts")], outfile: path.join(dist, "main.mjs") });
await build({ ...shared, format: "esm", entryPoints: [path.join(root, "src/engine-worker.ts")], outfile: path.join(dist, "engine-worker.mjs") });
// Electron loads a sandboxed preload only as CommonJS.
await build({ ...shared, format: "cjs", entryPoints: [path.join(root, "src/preload.ts")], outfile: path.join(dist, "preload.cjs") });

// The panel is the Orca plugin's own page; copying the folder its manifest names keeps one copy of its code.
const pluginDir = path.join(root, "..", "orca-plugin");
const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "orca-plugin.json"), "utf8"));
const entry = path.join(pluginDir, manifest.contributes.panels[0].entry);
fs.cpSync(path.dirname(entry), path.join(dist, "panel"), { recursive: true, filter: (file) => !file.endsWith(".ts") });
fs.renameSync(path.join(dist, "panel", path.basename(entry)), path.join(dist, "panel", "panel.html"));
