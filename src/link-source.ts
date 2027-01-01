import { checkLink } from "./net-guard.ts";
import { safeSegments } from "./archive-reader.ts";
import { PackdeckError } from "./store.ts";
import type { PackRecord } from "./types.ts";

export type LinkSource =
  | GitSource
  | { kind: "archive"; url: URL; sha256?: string; skill?: string }
  | { kind: "skill-file"; url: URL }
  | { kind: "skills-sh"; url: URL; owner: string; repo: string; skill: string }
  | { kind: "well-known"; url: URL; skill?: string }
  | { kind: "marketplace"; url: URL };

// refpath is a link's "<ref>/<path>" tail, split once the remote's refs are known; fileDepth drops
// that many trailing segments from the path it names (a marketplace file's own folder) before
// subpath is joined on. sha pins the exact commit and is checked after the fetch. catalog names
// a marketplace file and one of its entries: the entry is chosen from that file at the fetched
// commit, so the choice and the files come from one commit. A relative entry carries it too,
// marking that its folder lies in the marketplace's own repository.
export interface GitSource {
  kind: "git";
  remote: string;
  packBase: string;
  author: string;
  refpath?: string;
  blob?: boolean;
  fileDepth?: number;
  at?: string;
  ref?: string;
  // What follows "#" on a link to a whole GitHub repository. It is fetched when the repository has a branch or tag of
  // that name, or when it is a full commit; anything else, such as #readme, is no version and is ignored.
  version?: string;
  sha?: string;
  subpath?: string;
  skill?: string;
  catalog?: { link: string; entry: string };
}

const segment = /^[A-Za-z0-9_.-]+$/;

export function githubRepo(owner: string, repo: string, extra: Partial<GitSource> = {}): GitSource {
  if (!segment.test(owner) || !segment.test(repo) || [owner, repo].some((part) => part === "." || part === "..")) throw new PackdeckError("invalid GitHub repository", "INVALID_USAGE");
  const name = repo.replace(/\.git$/, "");
  return { kind: "git", remote: `https://github.com/${owner}/${name}.git`, packBase: `${owner}/${name}`, author: owner, ...extra };
}

// Anchors GitHub URL, SSH and bare github.com/owner/repo forms at the start so a local path that
// merely contains github.com/owner/repo never matches as a remote repository.
export function matchGithubSource(trimmed: string): {
  explicit: boolean;
  owner: string;
  repo: string;
  kind: "tree" | "blob" | null;
  rawRefpath: string | null;
} | null {
  const explicit = trimmed.match(/^(?:[a-z][a-z\d+.-]*:\/\/(?:[^/\\@]+@)?(?:www\.)?github\.com[:/]|[^/\\:@\s]+@github\.com:)([^/]+)\/([^/]+)(?:\/(tree|blob)\/(.+))?$/i);
  const bare = explicit ? null : trimmed.match(/^github\.com\/([^/]+)\/([^/]+)(?:\/(tree|blob)\/(.+))?$/i);
  const match = explicit ?? bare;
  if (!match) return null;
  return {
    explicit: explicit !== null,
    owner: match[1],
    repo: match[2].replace(/\.git$/, ""),
    kind: match[3] === "blob" ? "blob" : match[3] === "tree" ? "tree" : null,
    rawRefpath: match[4] ?? null,
  };
}

// Turns "rest@name" into its two parts; "@" is a ref when the remote has that branch, tag or
// commit, and otherwise a skill name, which the Git stage decides once it can list the refs.
function splitAt(value: string): { base: string; at?: string } {
  const index = value.lastIndexOf("@");
  if (index <= 0) return { base: value };
  const at = value.slice(index + 1);
  if (!at || !/^[A-Za-z0-9_.:/-]+$/.test(at)) throw new PackdeckError("invalid ref or skill after @", "INVALID_USAGE");
  return { base: value.slice(0, index), at };
}

// A link's text before its first "#", and the part after it as the person wrote it.
export function splitLinkPart(source: string): { link: string; part?: string } {
  const index = source.indexOf("#");
  if (index < 0) return { link: source };
  const part = source.slice(index + 1).trim();
  return { link: source.slice(0, index).trim(), ...(part ? { part } : {}) };
}

export function versionInPart(part: string): string {
  try { return decodeURIComponent(part); } catch { return part; }
}

// GitHub's own link to a branch, tag or commit, which is what Packdeck saves for a version given after "#". Writing the
// last dot of an archive or .git ending as %2E keeps it from being read as an archive link or dropped as a repository
// suffix. Null for a name no such link can carry, such as marketplace.json, which is always read as a marketplace file.
export function versionLink(repo: string, version: string): string | null {
  const link = `https://github.com/${repo}/tree/${version.split("/").map(encodeURIComponent).join("/")}`.replace(/\.(zip|gz|tgz|git)$/i, "%2E$1");
  const read = parseLink(link);
  return read.kind === "git" && read.refpath === version ? link : null;
}

export function parseLink(input: string): LinkSource {
  const source = input.trim();
  const { link, part } = splitLinkPart(source);
  const version = part === undefined ? {} : { version: versionInPart(part) };
  if (/^git@|^[^/:@\s]+@[^/:\s]+:/.test(source)) throw new PackdeckError("ssh links are refused; use a public https link", "REFUSED");
  const shorthand = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+(?:@[^\s]+)?)$/.exec(link);
  if (shorthand && !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(source)) {
    const { base, at } = splitAt(shorthand[2]);
    return githubRepo(shorthand[1], base, at ? { at } : version);
  }
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(source)) throw new PackdeckError("enter a public https link or owner/repo", "INVALID_USAGE");
  const url = checkLink(source);
  if (url.search) throw new PackdeckError("links with a query are refused; remove the part after ?", "REFUSED");
  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split("/").filter(Boolean).map((part) => {
    try { return decodeURIComponent(part); } catch { throw new PackdeckError("invalid link", "INVALID_USAGE"); }
  });
  const base = parts.at(-1)?.toLowerCase() ?? "";
  const fragment = url.hash.slice(1);
  if (host === "skills.sh" || host === "www.skills.sh") {
    if (parts.length !== 3 || !parts.every((part) => segment.test(part))) throw new PackdeckError("a skills.sh link must name an owner, a repository and a skill", "INVALID_USAGE");
    return { kind: "skills-sh", url, owner: parts[0], repo: parts[1], skill: parts[2] };
  }
  if (/\.(zip|tar\.gz|tgz)$/i.test(url.pathname)) {
    let sha256: string | undefined;
    let skill: string | undefined;
    for (const piece of fragment ? fragment.split("&") : []) {
      const pin = /^sha256[=:]([0-9a-fA-F]{64})$/.exec(piece);
      if (pin && sha256 === undefined) sha256 = pin[1].toLowerCase();
      else if (!pin && /^@[A-Za-z0-9_.:-]+$/.test(piece) && skill === undefined) skill = piece.slice(1);
      else throw new PackdeckError("an archive link may end with one #sha256=<64 hex characters> and one @<skill>, joined by &", "INVALID_USAGE");
    }
    url.hash = "";
    return { kind: "archive", url, sha256, skill };
  }
  const wellKnown = /\/\.well-known\/(agent-)?skills\/index\.json$/.test(url.pathname);
  if (wellKnown || ((url.pathname === "/" || url.pathname === "") && host !== "github.com")) {
    const skill = /^@[A-Za-z0-9_.:-]+$/.test(fragment) ? fragment.slice(1) : undefined;
    if (fragment && !skill) throw new PackdeckError("a site link may end with #@<skill>", "INVALID_USAGE");
    const index = new URL(wellKnown ? url.pathname : "/.well-known/agent-skills/index.json", url.origin);
    return { kind: "well-known", url: index, skill };
  }
  url.hash = "";
  if (base === "marketplace.json") return { kind: "marketplace", url };
  if (host === "github.com") {
    if (parts.length < 2) throw new PackdeckError("enter a public GitHub repository link", "INVALID_USAGE");
    const kind = parts[2];
    if (parts.length === 2) {
      const { base: repo, at } = splitAt(parts[1]);
      return githubRepo(parts[0], repo, at ? { at } : version);
    }
    if ((kind === "tree" || kind === "blob") && parts.length > 3) return githubRepo(parts[0], parts[1], { refpath: parts.slice(3).join("/"), blob: kind === "blob" });
    throw new PackdeckError("enter a GitHub repository, folder or SKILL.md link", "INVALID_USAGE");
  }
  if (base === "skill.md") return { kind: "skill-file", url };
  // Any other https link is read as a Git repository. GitLab-style "/-/tree/<ref>/<path>" links
  // name a folder at a revision; everything before "/-/" is the repository.
  const marker = parts.indexOf("-");
  const repoParts = marker >= 0 ? parts.slice(0, marker) : parts;
  if (repoParts.length === 0) throw new PackdeckError("enter a Git repository link", "INVALID_USAGE");
  const last = splitAt(repoParts.at(-1)!);
  const cleanParts = [...repoParts.slice(0, -1), last.base];
  for (const part of cleanParts) safeSegments(part);
  const remotePath = cleanParts.map(encodeURIComponent).join("/");
  const remote = `${url.origin}/${remotePath}`;
  const packBase = `${host}/${cleanParts.join("/").replace(/\.git$/, "")}`;
  const result: GitSource = { kind: "git", remote, packBase, author: host };
  if (last.at) result.at = last.at;
  if (marker >= 0) {
    const kind = parts[marker + 1];
    if ((kind !== "tree" && kind !== "blob") || parts.length <= marker + 2) throw new PackdeckError("enter a Git repository, folder or SKILL.md link", "INVALID_USAGE");
    result.refpath = parts.slice(marker + 2).join("/");
    result.blob = kind === "blob";
  }
  return result;
}

// Pack IDs become library folder names, so each URL segment keeps only characters that cannot
// act as a path separator or a special name on any system; percent escapes are never decoded.
function idSegments(url: URL): string[] {
  return url.pathname.split("/").map((part) => part.replace(/%[0-9A-Fa-f]{2}|[^A-Za-z0-9._-]/g, "-").replace(/^\.+/, "")).filter(Boolean);
}

export function archivePackId(url: URL): string {
  const parts = idSegments(url);
  const last = (parts.pop() ?? "archive").replace(/\.(zip|tar\.gz|tgz)$/i, "");
  return [url.hostname.toLowerCase(), ...parts, last].filter(Boolean).join("/");
}

export function fileFolderPackId(url: URL): string {
  return [url.hostname.toLowerCase(), ...idSegments(url).slice(0, -1)].join("/");
}

export function skillsShRepository(html: string, owner: string, repo: string, skill: string): { owner: string; repo: string; skill: string } {
  const text = html.replace(/&amp;/g, "&").replace(/&quot;/g, "\"").replace(/&#x2F;|&#47;/g, "/").replace(/<[^>]+>/g, " ");
  const command = /skills\s+add\s+(?:https:\/\/github\.com\/)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\s+--skill\s+([A-Za-z0-9_.:-]+)/.exec(text);
  if (command) return { owner: command[1], repo: command[2], skill: command[3] };
  if (new RegExp(`github\\.com/${owner.replace(/[.]/g, "\\.")}/${repo.replace(/[.]/g, "\\.")}(?![A-Za-z0-9_.-])`, "i").test(html)) return { owner, repo, skill };
  throw new PackdeckError("the skills.sh page does not list a GitHub source");
}

export interface MarketplaceEntry {
  name: string;
  description: string;
  source: string;
  stage: LinkSource | null;
  refused: string | null;
}

// A GitHub page link to a file serves HTML; the same file's bytes come from its raw link.
export function rawGithubFile(url: URL): URL {
  const parts = url.pathname.split("/");
  if (url.hostname !== "github.com" || parts[3] !== "blob") return url;
  return new URL(`https://raw.githubusercontent.com/${[...parts.slice(1, 3), ...parts.slice(4)].join("/")}`);
}

function marketplaceRoot(url: URL): { owner: string; repo: string; filePath: string; fileDepth: number } | null {
  const parts = url.pathname.split("/").filter(Boolean).map((part) => decodeURIComponent(part));
  let rest: string[];
  let owner: string;
  let repo: string;
  if (url.hostname === "github.com" && parts[2] === "blob" && parts.length > 4) [owner, repo, rest] = [parts[0], parts[1], parts.slice(3)];
  else if (url.hostname === "raw.githubusercontent.com" && parts.length > 3) [owner, repo, rest] = [parts[0], parts[1], parts.slice(2)];
  else return null;
  // Agent-specific catalog directories hold metadata; relative entries are rooted outside them.
  const directory = rest.at(-2);
  const fileDepth = rest.slice(-3).join("/") === ".agents/plugins/marketplace.json" ? 3
    : directory === ".claude-plugin" || directory === ".grok-plugin" ? 2
    : 1;
  return { owner, repo, filePath: rest.join("/"), fileDepth };
}

// The repository holding a GitHub marketplace file, to fetch at the file's revision; the entry
// named is then chosen from the marketplace file in the commit fetched.
export function marketplaceRepository(url: URL, entry: string): GitSource | null {
  const root = marketplaceRoot(url);
  return root ? githubRepo(root.owner, root.repo, { refpath: root.filePath, fileDepth: root.fileDepth, catalog: { link: url.href, entry } }) : null;
}

export function marketplaceSource(link: string, entry: string): string {
  return `${link.split("#", 1)[0]}#${entry}`;
}

export function matchesRecordedSource(pack: PackRecord, source: string): boolean {
  if (pack.source === source) return true;
  // 0.3.0 appended the entry after any fragment already on the link. Ignore that
  // earlier fragment only when the last one agrees with the recorded choice.
  const entry = pack.refresh?.entry;
  return entry !== undefined && pack.source.endsWith(`#${entry}`) && marketplaceSource(pack.source, entry) === source;
}

export function isMarketplaceEntryName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name);
}

export function marketplaceEntries(url: URL, value: unknown): MarketplaceEntry[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PackdeckError("invalid marketplace file");
  const data = value as { plugins?: unknown; metadata?: { pluginRoot?: unknown } };
  if (!Array.isArray(data.plugins) || data.plugins.length > 1000) throw new PackdeckError("invalid marketplace file");
  const root = marketplaceRoot(url);
  const pluginRoot = typeof data.metadata?.pluginRoot === "string" ? data.metadata.pluginRoot : "";
  const names = new Set<string>();
  return data.plugins.map((raw): MarketplaceEntry => {
    const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const name = typeof item.name === "string" && isMarketplaceEntryName(item.name) ? item.name : null;
    const description = typeof item.description === "string" ? item.description.slice(0, 1024) : "";
    const refuse = (source: string, reason: string): MarketplaceEntry => ({ name: name ?? "(unnamed)", description, source, stage: null, refused: reason });
    if (!name) return refuse("", "entry has no valid name");
    if (names.has(name.toLowerCase())) return refuse("", "entry name is listed twice");
    names.add(name.toLowerCase());
    const sourceValue = item.source;
    let relative: string | null = null;
    if (typeof sourceValue === "string") relative = sourceValue.startsWith("./") || sourceValue === "." ? sourceValue : pluginRoot ? `${pluginRoot.replace(/\/+$/, "")}/${sourceValue}` : null;
    const object = sourceValue && typeof sourceValue === "object" && !Array.isArray(sourceValue) ? sourceValue as Record<string, unknown> : null;
    const type = typeof object?.source === "string" ? object.source : typeof object?.type === "string" ? object.type : null;
    if (object && type === "local") {
      if (object.ref !== undefined || object.sha !== undefined) return refuse("local", "a local entry is read at the marketplace's own revision and takes no ref or sha");
      if (typeof object.path === "string") relative = object.path;
    }
    if (relative !== null) {
      const cleaned = relative.replace(/^\.\/?/, "");
      if (cleaned) {
        try { safeSegments(cleaned); } catch { return refuse(relative, "entry path leaves the marketplace"); }
      }
      if (!root) return refuse(relative, "a relative entry needs a GitHub link to the marketplace file");
      return { name, description, source: relative, stage: githubRepo(root.owner, root.repo, { refpath: root.filePath, fileDepth: root.fileDepth, ...(cleaned ? { subpath: cleaned } : {}), catalog: { link: url.href, entry: name } }), refused: null };
    }
    if (!object || !type) return refuse(String(sourceValue ?? ""), "entry source is not recognised");
    if (type === "npm") return refuse("npm", "npm entries are refused; Packdeck never runs a package manager");
    if (type === "command") return refuse("command", "command entries are refused; Packdeck never runs a source's commands");
    // A pin the entry gives but Packdeck cannot honour refuses the entry rather than widening it.
    if (object.sha !== undefined && (typeof object.sha !== "string" || !/^[0-9a-f]{40}$/.test(object.sha))) return refuse(type, "entry sha is not a full 40-character commit");
    if (object.ref !== undefined && (typeof object.ref !== "string" || !/^[A-Za-z0-9_.\/-]+$/.test(object.ref) || object.ref.startsWith("-") || object.ref.includes(".."))) return refuse(type, "entry ref is invalid");
    const sha = object.sha as string | undefined;
    const ref = object.ref as string | undefined;
    const pins = { ...(ref ? { ref } : {}), ...(sha ? { sha } : {}) };
    const label = sha ? `@${sha}` : ref ? `@${ref}` : "";
    if (object.path !== undefined && typeof object.path !== "string") return refuse(type, "entry path is invalid");
    if (type === "git-subdir" && (typeof object.path !== "string" || !object.path.replace(/^\.\/?/, ""))) return refuse(type, "a git-subdir entry must name its folder in path");
    if (type === "archive" && (object.ref !== undefined || object.sha !== undefined || object.path !== undefined)) return refuse(type, "an archive entry takes no ref, sha or path");
    try {
      if (type === "github" && typeof object.repo === "string") {
        const [owner, repo, ...extra] = object.repo.split("/");
        if (extra.length) throw new PackdeckError("invalid repository", "INVALID_USAGE");
        const subpath = typeof object.path === "string" ? object.path.replace(/^\.\//, "") : "";
        if (subpath) safeSegments(subpath);
        return { name, description, source: `github ${object.repo}${label}`, stage: githubRepo(owner, repo, { ...pins, ...(subpath ? { subpath } : {}) }), refused: null };
      }
      if ((type === "url" || type === "git" || type === "git-subdir") && typeof object.url === "string") {
        const parsed = parseLink(object.url);
        if (parsed.kind !== "git") throw new PackdeckError("entry url is not a Git repository", "INVALID_USAGE");
        if (parsed.refpath !== undefined || parsed.at !== undefined || splitLinkPart(object.url).part !== undefined) throw new PackdeckError("entry url must name the repository only, with ref, sha and path given separately", "INVALID_USAGE");
        const subpath = typeof object.path === "string" ? object.path.replace(/^\.\//, "") : "";
        if (subpath) safeSegments(subpath);
        return { name, description, source: `${type} ${object.url}${label}`, stage: { ...parsed, ...pins, ...(subpath ? { subpath } : {}) }, refused: null };
      }
      if (type === "archive" && typeof object.url === "string") {
        const parsed = parseLink(object.url);
        if (parsed.kind !== "archive") throw new PackdeckError("entry url is not a zip or tar.gz archive", "INVALID_USAGE");
        if (object.sha256 !== undefined && (typeof object.sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(object.sha256))) throw new PackdeckError("entry sha256 is invalid", "INVALID_USAGE");
        const sha256 = typeof object.sha256 === "string" ? object.sha256.toLowerCase() : parsed.sha256;
        if (parsed.sha256 && sha256 !== parsed.sha256) throw new PackdeckError("entry sha256 and its link pin differ", "INVALID_USAGE");
        return { name, description, source: `archive ${object.url}`, stage: { ...parsed, sha256 }, refused: null };
      }
    } catch (error) {
      return refuse(`${type}`, error instanceof PackdeckError ? error.message : "entry source is invalid");
    }
    return refuse(type, `${type} entries are not supported`);
  });
}

export function isSkillName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) && !name.endsWith(".");
}
