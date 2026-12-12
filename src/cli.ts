#!/usr/bin/env node
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { homesFromEnv } from "./paths.ts";

try {
  const home = homesFromEnv(process.env).packdeck;
  // Caching must not be what creates the home: a refused command leaves none behind.
  if (home && fs.existsSync(home)) module.enableCompileCache(path.join(home, "compile-cache"));
} catch {
  // A cache failure must leave the command free to run.
}

// A static import would load the engine before the cache was enabled.
await import("./cli-main.ts");
