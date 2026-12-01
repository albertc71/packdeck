import os from "node:os";
import path from "node:path";
import type { Homes } from "./types.ts";

export function defaultHomes(home = os.homedir()): Homes {
  return {
    packdeck: path.join(home, ".packdeck"),
    claude: path.join(home, ".claude"),
    codex: path.join(home, ".codex"),
    gemini: path.join(home, ".gemini", "config"),
    grok: path.join(home, ".grok"),
    skillRoots: [
      { id: "claude", path: path.join(home, ".claude", "skills") },
      { id: "agents", path: path.join(home, ".agents", "skills") },
      { id: "grok", path: path.join(home, ".grok", "skills") },
      { id: "codex", path: path.join(home, ".codex", "skills") },
      { id: "gemini", path: path.join(home, ".gemini", "config", "skills") },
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
      { id: "claude", path: env.PACKDECK_CLAUDE_SKILLS ?? path.join(claude, "skills") },
      { id: "agents", path: env.PACKDECK_AGENTS_SKILLS ?? base.skillRoots[1].path },
      { id: "grok", path: env.PACKDECK_GROK_SKILLS ?? path.join(grok, "skills") },
      { id: "codex", path: env.PACKDECK_CODEX_SKILLS ?? path.join(codex, "skills") },
      { id: "gemini", path: env.PACKDECK_GEMINI_SKILLS ?? base.skillRoots[4].path },
    ],
  };
}

export function packDir(home: string, packId: string): string {
  return path.join(home, "library", encodePackId(packId));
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
