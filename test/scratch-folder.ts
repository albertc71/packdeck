import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { removeTree } from "../src/remove-tree.ts";

// Makes a folder, in the system's temporary folder unless told otherwise, and returns its real path. Packdeck refuses to
// write through a linked folder, and macOS reaches its own temporary folder through the /var link.
export function plainFolder(prefix: string, parent = os.tmpdir()): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(parent, prefix)));
}

// Makes a folder for one test in the system's temporary folder and removes it when the test ends, passed or failed.
// The removal is registered before the caller can do anything that fails, and node:test runs after hooks in the order
// they were registered and skips the rest once one throws, so it runs ahead of any hook the test adds later.
// removeTree also clears the read-only files a Git repository holds, which some Node versions cannot remove on Windows.
export function scratchFolder(t: TestContext, prefix: string): string {
  const folder = plainFolder(prefix);
  t.after(() => removeTree(folder, true));
  return folder;
}
