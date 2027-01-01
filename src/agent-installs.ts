import fs from "node:fs";
import path from "node:path";
import { readRegularText } from "./paths.ts";

const place = (home: string) => path.join(home, "agent-installs.json");

// The profile plugins, by id, that each agent reported installed since their files and their on or off setting last
// changed, listed under the agent's settings file, since one library can serve several homes of an agent and each keeps
// its own copies. Claude Code's records cannot show that an install failed or was never sent: Packdeck writes 0.0.0 as
// the version of every Claude Code plugin, and keeps it fixed because a version that followed the files would still show
// nothing when an install that repairs unchanged files fails. An id that is not listed is asked for again, and so is
// every one when the file is missing or unreadable. It stands apart from the settings journal, which History compares
// byte for byte.
function done(home: string): Map<string, string[]> {
  try {
    const value: unknown = JSON.parse(readRegularText(place(home)));
    if (!isObject(value)) return new Map();
    return new Map(Object.entries(value).map(([settings, ids]) => [settings, Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : []]));
  } catch {
    return new Map();
  }
}

// Written past the set's recovery record on purpose: Restore empties this list while a failed set still waits to be put
// back, and recovery refuses a recorded file that changed since. A set that is put back without it only leaves an install
// to be asked for again.
function write(home: string, installs: Map<string, string[]>): void {
  const file = place(home);
  fs.writeFileSync(`${file}.next`, JSON.stringify(Object.fromEntries(installs), null, 2) + "\n");
  fs.renameSync(`${file}.next`, file);
}

export const installsDone = (home: string, settings: string): Set<string> => new Set(done(home).get(settings));

export function rememberInstall(home: string, settings: string, id: string): void {
  const installs = done(home);
  const ids = installs.get(settings) ?? [];
  if (!ids.includes(id)) write(home, installs.set(settings, [...ids, id].sort()));
}

// Without a settings file, in every home of every agent.
export function forgetInstall(home: string, id: string, settings?: string): void {
  const installs = done(home);
  const listed = [...installs].filter(([file, ids]) => (settings === undefined || file === settings) && ids.includes(id));
  for (const [file, ids] of listed) installs.set(file, ids.filter((item) => item !== id));
  if (listed.length > 0) write(home, installs);
}

export function forgetInstalls(home: string): void {
  if (done(home).size > 0) write(home, new Map());
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function sameFolder(one: unknown, other: string): boolean {
  if (typeof one !== "string" || !path.isAbsolute(one)) return false;
  try {
    return fs.realpathSync.native(one) === fs.realpathSync.native(other);
  } catch {
    return false;
  }
}

// Whether Claude Code's own records, read here and now, show a profile's plugin installed from this library. A record that
// is missing, unreadable or in another shape answers no, since a needless install costs a moment and a skipped one leaves
// the profile without its plugin.
export function claudeInstalls(claude: string, marketplace: string): (slug: string) => boolean {
  const read = (...file: string[]): Record<string, unknown> | "absent" | null => {
    try {
      const value: unknown = JSON.parse(fs.readFileSync(path.join(claude, ...file), "utf8"));
      return isObject(value) ? value : null;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : null;
    }
  };
  const inside = (value: unknown, key: string): unknown => (isObject(value) ? value[key] : undefined);
  const names = (entry: unknown) => {
    const source = inside(entry, "source");
    return inside(source, "source") === "directory" && sameFolder(inside(source, "path"), marketplace);
  };
  const known = inside(read("plugins", "known_marketplaces.json"), "packdeck");
  const settings = inside(inside(read("settings.json"), "extraKnownMarketplaces"), "packdeck");
  // Claude Code lets this file override settings.json, and most people have none.
  const local = read("settings.local.json");
  const override = inside(inside(local, "extraKnownMarketplaces"), "packdeck");
  const registered =
    names(known) && sameFolder(inside(known, "installLocation"), marketplace) &&
    names(settings) &&
    local !== null && (override === undefined || names(override));
  const plugins = inside(read("plugins", "installed_plugins.json"), "plugins");
  return (slug) => {
    if (!registered) return false;
    const entries = inside(plugins, `${slug}@packdeck`);
    const own = Array.isArray(entries) ? entries.filter((entry) => inside(entry, "scope") === "user") : [];
    const folder = own.length === 1 ? inside(own[0], "installPath") : undefined;
    if (typeof folder !== "string" || !sameFolder(path.dirname(folder), path.join(claude, "plugins", "cache", "packdeck", slug))) return false;
    try {
      return fs.lstatSync(folder).isDirectory();
    } catch {
      return false;
    }
  };
}
