import type { HookRecord } from "./types.ts";

// Packdeck switches a hook in an agent's settings off by moving it to disabled-hooks.json. Only the hooks of Antigravity's
// named groups stay in their own file when off, as their group can be disabled there; the hooks its file holds without a
// group move like any other agent's.
export function movesToRecordWhenOff(hook: Pick<HookRecord, "storage" | "groupName">): boolean {
  return (hook.storage === "inline-json" || hook.storage === "inline-toml") && hook.groupName === undefined;
}
