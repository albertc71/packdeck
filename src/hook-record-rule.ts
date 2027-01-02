import type { HookRecord } from "./types.ts";

// Packdeck lists these hooks and has never switched one.
export function isCodexConfigTomlHook(hook: Pick<HookRecord, "storage" | "rootId" | "relativePath">): boolean {
  return hook.storage === "inline-toml"
    && hook.rootId === "codex"
    && hook.relativePath === "config.toml";
}

// Packdeck switches a hook in an agent's settings off by moving it to disabled-hooks.json. Two kinds never go there, so none
// there can be identical to one of them: Codex's config.toml hooks, and those of Antigravity's named groups, as the group can
// be disabled in its own file; the hooks that file holds without a group move like any other agent's. A hook that only cannot
// be switched now is not such a kind: an identical one may have moved before.
export function movesToRecordWhenOff(hook: Pick<HookRecord, "storage" | "rootId" | "relativePath" | "groupName">): boolean {
  return (hook.storage === "inline-json" || hook.storage === "inline-toml") && hook.groupName === undefined && !isCodexConfigTomlHook(hook);
}
