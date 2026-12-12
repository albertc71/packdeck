#!/usr/bin/env node
import module from "node:module";
import path from "node:path";
import { homesFromEnv } from "./paths.ts";

try {
  const home = homesFromEnv(process.env).packdeck;
  if (home) module.enableCompileCache(path.join(home, "compile-cache"));
} catch {
  // A cache failure must leave the command free to run.
}

// A static import would load the engine before the cache was enabled.
await import("./cli-main.ts");
