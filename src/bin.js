#!/usr/bin/env node
// Plain JavaScript, importing only Node's own modules and JSON statically: a TypeScript file read before the compile
// cache is enabled loads Node's type stripper on every start.
import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import discovery from "./cli-discovery.json" with { type: "json" };

try {
  const home = process.env.PACKDECK_HOME ?? path.join(os.homedir(), ".packdeck");
  const argv = process.argv.slice(2);
  const command = argv.find((arg) => arg !== "--json");
  const checkUpdates = command === "update" && argv.includes("--check");
  const noCacheCommands = new Set([
    ...discovery.diagnosticNoCacheCommands,
    ...discovery.discoveryCommands,
    ...discovery.helpFlags,
    ...discovery.versionFlags,
  ]);
  const asksHelp = argv.some((arg, index) =>
    discovery.helpFlags.includes(arg) && !discovery.freeTextFlags.includes(argv[index - 1] ?? ""),
  );
  // A diagnostic, help, version, or schema run must not write cache files even when the Packdeck home already exists.
  if (home && command && !noCacheCommands.has(command) && !asksHelp && !checkUpdates) {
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
