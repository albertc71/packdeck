import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(root, "dist");
const shared = { bundle: true, nodePaths: [path.join(root, "node_modules")], platform: "node", target: "node22", external: ["electron"], logLevel: "warning" };

// Builds a design system page: its TSX with esbuild into <name>.js, and src/ui/styles/globals.css
// with the Tailwind CLI into ui.css, beside the Geist files that stylesheet loads from ./fonts.
async function buildUi(entry, outdir, splitting = false) {
  await build({
    bundle: true,
    platform: "browser",
    format: splitting ? "esm" : "iife",
    splitting,
    target: "chrome140",
    jsx: "automatic",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"', INLINE_PANEL: String(!splitting) },
    logLevel: "warning",
    entryPoints: [entry],
    outdir,
  });
  const tailwind = path.join(root, "node_modules", "@tailwindcss", "cli", "dist", "index.mjs");
  execFileSync(process.execPath, [tailwind, "--input", path.join(root, "src/ui/styles/globals.css"), "--output", path.join(outdir, "ui.css"), "--minify"], { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
  const geist = path.join(root, "node_modules", "@fontsource-variable", "geist");
  const fonts = path.join(outdir, "fonts");
  fs.mkdirSync(fonts, { recursive: true });
  for (const file of ["geist-latin-wght-normal.woff2", "geist-latin-ext-wght-normal.woff2"]) fs.copyFileSync(path.join(geist, "files", file), path.join(fonts, file));
  // Geist's licence (SIL Open Font License) travels with the font files.
  fs.copyFileSync(path.join(geist, "LICENSE"), path.join(fonts, "OFL.txt"));
}

const panelOnly = process.argv.indexOf("--panel");
if (panelOnly !== -1) {
  // node build.mjs --panel <folder> builds only the panel page into <folder>, leaving dist alone, for the panel tests.
  const out = path.resolve(process.argv[panelOnly + 1]);
  await buildUi(path.join(root, "src/panel/panel.tsx"), out);
  const html = fs.readFileSync(path.join(root, "src/panel/panel.html"), "utf8");
  fs.writeFileSync(path.join(out, "panel.html"), html.replace('<script type="module"', "<script"));
} else if (process.argv.includes("--gallery")) {
  // The gallery builds into dist-gallery, outside dist, so the installer never packs it.
  const out = path.join(root, "dist-gallery");
  fs.rmSync(out, { recursive: true, force: true });
  await build({ ...shared, format: "esm", entryPoints: [path.join(root, "src/ui/gallery/gallery-main.ts")], outfile: path.join(out, "gallery-main.mjs") });
  await buildUi(path.join(root, "src/ui/gallery/gallery.tsx"), out);
  fs.copyFileSync(path.join(root, "src/ui/gallery/gallery.html"), path.join(out, "gallery.html"));
  fs.copyFileSync(path.join(root, "assets", "icon.png"), path.join(out, "icon.png"));
  fs.copyFileSync(path.join(root, "assets", "icon.ico"), path.join(out, "icon.ico"));
} else {
  fs.rmSync(dist, { recursive: true, force: true });
  await build({ ...shared, external: ["electron", "./cli.mjs"], format: "esm", entryPoints: [path.join(root, "src/main.ts")], outfile: path.join(dist, "main.mjs") });
  await build({ ...shared, format: "esm", entryPoints: [path.join(root, "../src/cli.ts")], outfile: path.join(dist, "cli.mjs") });
  await build({ ...shared, format: "esm", entryPoints: [path.join(root, "src/engine-worker.ts")], outfile: path.join(dist, "engine-worker.mjs") });
  // Electron loads a sandboxed preload only as CommonJS.
  await build({ ...shared, format: "cjs", entryPoints: [path.join(root, "src/preload.ts")], outfile: path.join(dist, "preload.cjs") });
  await buildUi(path.join(root, "src/panel/panel.tsx"), path.join(dist, "panel"), true);
  fs.copyFileSync(path.join(root, "src/panel/panel.html"), path.join(dist, "panel", "panel.html"));
  fs.copyFileSync(path.join(root, "assets", "icon.png"), path.join(dist, "icon.png"));
  fs.copyFileSync(path.join(root, "assets", "icon.ico"), path.join(dist, "icon.ico"));
}
