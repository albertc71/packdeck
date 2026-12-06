import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HarnessId, Homes, SkillRoot } from "./types.ts";

export function harnessesForRoot(rootId: string): HarnessId[] {
  switch (rootId) {
    case "claude":
      return ["claude"];
    case "agents":
      return ["codex", "antigravity", "grok"];
    case "grok":
      return ["grok"];
    case "codex":
      return ["codex"];
    case "gemini":
      return ["antigravity"];
    case "cursor":
    case "cursor-system":
      return ["cursor"];
    case "pi":
      return ["pi"];
    default:
      return ["custom"];
  }
}

export function defaultHomes(home = os.homedir()): Homes {
  return {
    packdeck: path.join(home, ".packdeck"),
    claude: path.join(home, ".claude"),
    codex: path.join(home, ".codex"),
    gemini: path.join(home, ".gemini", "config"),
    grok: path.join(home, ".grok"),
    skillRoots: [
      { id: "claude", path: path.join(home, ".claude", "skills"), harnesses: ["claude"] },
      { id: "agents", path: path.join(home, ".agents", "skills"), harnesses: ["codex", "antigravity", "grok"] },
      { id: "grok", path: path.join(home, ".grok", "skills"), harnesses: ["grok"] },
      { id: "codex", path: path.join(home, ".codex", "skills"), harnesses: ["codex"] },
      { id: "gemini", path: path.join(home, ".gemini", "config", "skills"), harnesses: ["antigravity"] },
      { id: "cursor", path: path.join(home, ".cursor", "skills"), harnesses: ["cursor"] },
      { id: "cursor-system", path: path.join(home, ".cursor", "skills-cursor"), harnesses: ["cursor"], system: true },
      { id: "pi", path: path.join(home, ".pi", "agent", "skills"), harnesses: ["pi"] },
    ],
  };
}

export function homesFromEnv(env: NodeJS.ProcessEnv, fallback = os.homedir()): Homes {
  const base = defaultHomes(fallback);
  const claude = env.PACKDECK_CLAUDE_HOME || env.CLAUDE_CONFIG_DIR || base.claude;
  const codex = env.PACKDECK_CODEX_HOME || env.CODEX_HOME || base.codex;
  const grok = env.PACKDECK_GROK_HOME || env.GROK_HOME || base.grok;
  return {
    packdeck: env.PACKDECK_HOME ?? base.packdeck,
    claude,
    codex,
    gemini: env.PACKDECK_GEMINI_HOME ?? base.gemini,
    grok,
    skillRoots: [
      { id: "claude", path: env.PACKDECK_CLAUDE_SKILLS ?? path.join(claude, "skills"), harnesses: ["claude"] },
      { id: "agents", path: env.PACKDECK_AGENTS_SKILLS ?? base.skillRoots[1].path, harnesses: ["codex", "antigravity", "grok"] },
      { id: "grok", path: env.PACKDECK_GROK_SKILLS ?? path.join(grok, "skills"), harnesses: ["grok"] },
      { id: "codex", path: env.PACKDECK_CODEX_SKILLS ?? path.join(codex, "skills"), harnesses: ["codex"] },
      { id: "gemini", path: env.PACKDECK_GEMINI_SKILLS ?? base.skillRoots[4].path, harnesses: ["antigravity"] },
      { id: "cursor", path: env.PACKDECK_CURSOR_SKILLS ?? base.skillRoots[5].path, harnesses: ["cursor"] },
      { id: "cursor-system", path: env.PACKDECK_CURSOR_SYSTEM_SKILLS ?? base.skillRoots[6].path, harnesses: ["cursor"], system: true },
      { id: "pi", path: env.PACKDECK_PI_SKILLS ?? base.skillRoots[7].path, harnesses: ["pi"] },
    ],
  };
}

export function withCustomSkillRoots(homes: Homes, customRoots: Array<{ id: string; path: string }>): Homes {
  if (!customRoots.length) return homes;
  const existing = new Set(homes.skillRoots.map((root) => root.id));
  const extra: SkillRoot[] = customRoots
    .filter((root) => root.id && root.path && !existing.has(root.id))
    .map((root) => ({ id: root.id, path: path.resolve(root.path), harnesses: ["custom"], custom: true }));
  if (!extra.length) return homes;
  return { ...homes, skillRoots: [...homes.skillRoots, ...extra] };
}

export function packDir(home: string, packId: string): string {
  return path.join(home, "library", encodePackId(packId));
}

// The folder every saved pack lives in. Reads for a mix of library packs stay inside it and never pass through a
// link; skills already on this computer are held to their configured skill root instead.
export function libraryRoot(home: string): string {
  return path.join(home, "library");
}

export function packFilesRoot(home: string, packId: string): string {
  return path.join(packDir(home, packId), "files");
}

// True when target is a link, sits outside within, or is reached from within (itself included) through a link.
// It uses lstat only, so it never reads what a link points to.
export function reachedThroughLink(target: string, within: string): boolean {
  const base = path.resolve(within);
  const full = path.resolve(target);
  // path.relative folds case on Windows even in a folder that tells case apart, and keeps it on a macOS volume
  // that does not, so neither its answer nor a string comparison says which folder target names. The chain is
  // walked as target spells it: its leading part must be within itself or, spelled another way, the same plain
  // folder on disk, never one beside it.
  const start = full.slice(0, base.length);
  const rest = full.slice(base.length);
  if (rest && !rest.startsWith(path.sep) && !base.endsWith(path.sep)) return true;
  if (start !== base && !sameFolderSpelledPlainly(start, base)) return true;
  const steps = rest.split(path.sep).filter(Boolean);
  let current = start;
  for (const step of ["", ...steps]) {
    current = step ? path.join(current, step) : current;
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return true;
    } catch {
      return true;
    }
  }
  return false;
}

// Two spellings of one plain folder: the file system gives both the same identity, and every folder the other
// spelling names from where it first differs is a plain folder, not a link, since lstat on the last folder alone
// would not see a link earlier on the way. lstat only, as above.
export function sameFolderSpelledPlainly(alias: string, folder: string): boolean {
  try {
    const [a, b] = [fs.lstatSync(alias, { bigint: true }), fs.lstatSync(folder, { bigint: true })];
    if (!a.isDirectory() || !b.isDirectory() || a.dev !== b.dev || a.ino !== b.ino) return false;
    const parts = alias.split(path.sep);
    const known = folder.split(path.sep);
    let at = 0;
    while (at < parts.length && parts[at] === known[at]) at++;
    for (let end = Math.max(at, 1); end <= parts.length; end++) {
      // A drive or root alone ("C:" or "") names the current folder there, so it is read with its separator.
      const prefix = parts.slice(0, end).join(path.sep);
      const step = fs.lstatSync(end === 1 ? prefix + path.sep : prefix);
      if (step.isSymbolicLink() || !step.isDirectory()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function skillLinkName(name: string): string {
  // Windows rejects a colon in a folder name, and some installed skills use one.
  const safe = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-").replace(/[. ]+$/g, "");
  return safe || "skill";
}

export function encodePackId(packId: string): string {
  return packId.replaceAll(":", "--").replaceAll("/", "__");
}

export function pluginSlug(profileName: string): string {
  const slug = profileName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `pd-${slug || "profile"}`;
}

export function insideRoot(target: string, roots: string[]): boolean {
  const resolved = path.resolve(target);
  return roots.some((root) => {
    const allowed = path.resolve(root);
    return resolved === allowed || resolved.startsWith(allowed + path.sep);
  });
}

// For a source folder only, never a settings boundary: the source may be a file system root, which already ends in
// its separator, and Windows names one drive or share in either case while Node's realpathSync keeps the spelling
// it was given ("c:\" beside "C:\Users"). Only the root is compared without case; folders under it keep their
// exact spelling.
export function insideSource(target: string, source: string): boolean {
  const full = path.resolve(target);
  const base = path.resolve(source);
  const fullRoot = path.parse(full).root;
  const baseRoot = path.parse(base).root;
  if (process.platform === "win32" ? fullRoot.toLowerCase() !== baseRoot.toLowerCase() : fullRoot !== baseRoot) return false;
  const rest = full.slice(fullRoot.length);
  const within = base.slice(baseRoot.length);
  return within === "" || rest === within || rest.startsWith(within + path.sep);
}
