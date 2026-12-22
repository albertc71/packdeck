#!/usr/bin/env node
// Plain JavaScript, importing only Node's own modules statically: a TypeScript file read before the compile cache is
// enabled loads Node's type stripper on every start.
import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";

try {
  const home = process.env.PACKDECK_HOME ?? path.join(os.homedir(), ".packdeck");
  const command = process.argv.slice(2).find((arg) => arg !== "--json");
  // A diagnostic run must not write cache files even when the Packdeck home already exists.
  if (home && command !== "blind-spots" && command !== "doctor" && command !== "trigger") {
    const cache = path.join(home, "compile-cache");
    // Caching must not be what creates the home (a refused command leaves none behind), and a linked cache folder
    // would have Node write outside it.
    if (fs.existsSync(home) && !fs.lstatSync(cache, { throwIfNoEntry: false })?.isSymbolicLink()) module.enableCompileCache(cache);
  }
} catch {
  // A cache failure must leave the command free to run.
}

// A static import would load the engine before the cache was enabled.
await import("./cli.ts");
