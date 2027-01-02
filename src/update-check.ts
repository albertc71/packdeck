import path from "node:path";
import { BUILTIN_SOURCE } from "./builtin-packs.ts";
import { marketplaceRepository, matchGithubSource, parseLink, githubRepo } from "./link-source.ts";
import { checkLink, fetchPublic, type NetworkOptions } from "./net-guard.ts";
import { linkSourceId, pluginEffects } from "./plugins.ts";
import { loadPacks } from "./store.ts";
import type { PackRecord } from "./types.ts";

export type UpdateCheck = { id: string } & (
  | { status: "available"; saved: string; upstream: string }
  | { status: "current"; saved: string; upstream: string }
  | { status: "pinned" | "unavailable" | "not-tracked"; reason: string }
);

const SHA = /^[0-9a-f]{40}$/i;
const REF_LIMIT_BYTES = 4 * 1024 * 1024;

function sourceOf(pack: PackRecord): { remote: string; plugin: string; defaultTip: boolean } | null {
  const entry = pack.refresh?.entry;
  if (entry !== undefined && !pack.source.endsWith(`#${entry}`)) return null;
  const source = entry === undefined ? pack.source : pack.source.slice(0, -entry.length - 1);
  try {
    const parsed = parseLink(source);
    const plugin = linkSourceId(parsed);
    if (parsed.kind === "git") return { remote: pack.refresh?.gitRemote ?? parsed.remote, plugin, defaultTip: !parsed.refpath && !parsed.ref && !parsed.at && !parsed.version };
    if (pack.refresh?.gitRemote) return { remote: pack.refresh.gitRemote, plugin, defaultTip: false };
    if (parsed.kind === "marketplace") {
      const repo = marketplaceRepository(parsed.url, entry ?? "");
      const id = pack.id.toLowerCase();
      const catalog = repo?.packBase.toLowerCase();
      if (repo && (id === catalog || id.startsWith(`${catalog}/`))) return { remote: repo.remote, plugin, defaultTip: !repo.refpath };
    }
    if (parsed.kind === "skills-sh") {
      // The saved id comes from the repository the listing selected, which need not match its display URL.
      const [owner, name] = pack.id.split("/");
      if (owner && name) return { remote: githubRepo(owner, name).remote, plugin, defaultTip: true };
    }
  } catch {
    // Direct Add also accepts GitHub's bare and SSH spelling, but records and clones a public HTTPS repository.
    const direct = matchGithubSource(source.split("#")[0]);
    if (direct) return { remote: githubRepo(direct.owner, direct.repo).remote, plugin: "github", defaultTip: !direct.rawRefpath && !source.includes("#") };
  }
  return null;
}

// The smart HTTP advertisement uses a four-hex-byte length before each packet and a zero packet at the end.
// Parse exact ref names; capabilities on the first ref start after its NUL and are not ref text.
function advertisedRefs(bytes: Buffer): Map<string, string> {
  const header = "001e# service=git-upload-pack\n0000";
  if (!bytes.subarray(0, header.length).equals(Buffer.from(header))) throw new Error("not a Git ref advertisement");
  const refs = new Map<string, string>();
  for (let at = header.length; at + 4 <= bytes.length;) {
    const size = bytes.toString("ascii", at, at + 4);
    if (!/^[\da-f]{4}$/i.test(size)) break;
    const length = Number.parseInt(size, 16);
    if (length === 0 && at + 4 === bytes.length) return refs;
    if (length < 4 || at + length > bytes.length) break;
    const line = bytes.toString("utf8", at + 4, at + length).split("\0", 1)[0].trimEnd();
    const ref = /^([0-9a-f]{40}) (HEAD|refs\/[^\s]+)$/.exec(line);
    if (ref) {
      if (refs.has(ref[2])) throw new Error("duplicate Git ref");
      refs.set(ref[2], ref[1]);
    }
    at += length;
  }
  throw new Error("incomplete Git ref advertisement");
}

// Discovery reads public refs only. It never opens a checkout, an engine write lock or the approval store.
export async function checkPackUpdates(home: string, network?: NetworkOptions, signal?: AbortSignal): Promise<UpdateCheck[]> {
  const off = pluginEffects(home).off;
  const packs = loadPacks(home).filter((pack) => pack.origin !== "installed");
  const remotes = new Map<string, Promise<Map<string, string>>>();
  const refsOf = (remote: string) => {
    let found = remotes.get(remote);
    if (!found) {
      const url = checkLink(remote);
      url.pathname = `${url.pathname.replace(/\/+$/, "")}/info/refs`;
      url.search = "?service=git-upload-pack";
      url.hash = "";
      const timeout = AbortSignal.timeout(15_000);
      found = fetchPublic(url, network, { maxBytes: REF_LIMIT_BYTES, sameOrigin: url.origin, signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
        .then(({ bytes }) => advertisedRefs(bytes));
      remotes.set(remote, found);
    }
    return found;
  };
  const check = async (pack: PackRecord): Promise<UpdateCheck> => {
    const { id, commit, branch, refKind } = pack;
    if (typeof commit !== "string" || !SHA.test(commit) || typeof pack.source !== "string" || pack.source === BUILTIN_SOURCE || path.isAbsolute(pack.source) || pack.manifestHome || pack.builtWithAi || pack.disabledOnSave || pack.refresh?.kind === "parser") {
      return { id, status: "not-tracked", reason: "No tracked Git revision" };
    }
    if (refKind === "commit" || (!refKind && (!branch || (SHA.test(branch) && branch === commit)))) return { id, status: "pinned", reason: "Pinned to a commit" };
    try {
      const source = sourceOf(pack);
      if (!source) return { id, status: "not-tracked", reason: "No tracked Git source" };
      if (off.has(`link-source:${source.plugin}`)) return { id, status: "unavailable", reason: "Source switched off in Plugins" };
      const refs = await refsOf(source.remote);
      const tag = `refs/tags/${branch}`;
      const upstream = refKind === "tag" ? refs.get(`${tag}^{}`) ?? refs.get(tag)
        : source.defaultTip || !branch ? refs.get("HEAD") : refs.get(`refs/heads/${branch}`);
      if (!upstream || /^0+$/.test(upstream)) return { id, status: "unavailable", reason: "Tracked revision not found" };
      return { id, status: commit.toLowerCase() === upstream ? "current" : "available", saved: commit, upstream };
    } catch {
      return { id, status: "unavailable", reason: "Could not read upstream revisions" };
    }
  };
  const results: UpdateCheck[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(packs.length, 4) }, async () => {
    while (next < packs.length) {
      signal?.throwIfAborted();
      const index = next++;
      results[index] = await check(packs[index]);
    }
  }));
  return results;
}
