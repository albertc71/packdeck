import fs from "node:fs";
import path from "node:path";
import { checkWriteRoute } from "./plugin-writes.ts";

type Agent = "claude" | "codex";

const place = (home: string) => path.join(home, "agent-installs.json");

// The profile plugins, by id, each agent reported installed since their files and their on or off setting last changed.
// Claude Code gives every version of a profile's plugin the same number, so its own records cannot show that an install
// failed or was never sent. An id that is not listed is asked for again, and so is every one when the file is missing or
// unreadable. It stands apart from the settings journal, which History compares byte for byte.
function done(home: string): Record<Agent, string[]> {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(place(home), "utf8"));
    const ids = (agent: Agent) => (isObject(value) && Array.isArray(value[agent]) ? value[agent].filter((id) => typeof id === "string") : []);
    return { claude: ids("claude"), codex: ids("codex") };
  } catch {
    return { claude: [], codex: [] };
  }
}

function write(home: string, installs: Record<Agent, string[]>): void {
  const file = place(home);
  checkWriteRoute(file);
  fs.writeFileSync(`${file}.next`, JSON.stringify(installs, null, 2) + "\n");
  fs.renameSync(`${file}.next`, file);
}

export const installsDone = (home: string, agent: Agent): Set<string> => new Set(done(home)[agent]);

export function rememberInstall(home: string, agent: Agent, id: string): void {
  const installs = done(home);
  if (!installs[agent].includes(id)) write(home, { ...installs, [agent]: [...installs[agent], id].sort() });
}

// Without an agent and id, every install.
export function forgetInstall(home: string, agent?: Agent, id?: string): void {
  if (agent === undefined) {
    checkWriteRoute(place(home));
    fs.rmSync(place(home), { force: true });
    return;
  }
  const installs = done(home);
  if (installs[agent].some((item) => item === id)) write(home, { ...installs, [agent]: installs[agent].filter((item) => item !== id) });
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
