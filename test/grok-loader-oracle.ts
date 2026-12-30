import fs from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";

// Grok Build 2.0.15 documented and empirically verified event list:
// [canonical snake_case name, group-numbering bucket, accepted spellings].
export const DOCUMENTED_GROK_EVENTS: ReadonlyArray<readonly [canonical: string, bucket: string, spellings: readonly string[]]> = [
  ["session_start", "session_start", ["session_start", "SessionStart", "sessionStart"]],
  ["user_prompt_submit", "user_prompt_submit", ["user_prompt_submit", "UserPromptSubmit", "beforeSubmitPrompt"]],
  ["pre_tool_use", "pre_tool_use", ["pre_tool_use", "PreToolUse", "preToolUse", "beforeShellExecution", "beforeMCPExecution", "beforeReadFile"]],
  ["post_tool_use", "post_tool_use", ["post_tool_use", "PostToolUse", "postToolUse", "afterShellExecution", "afterMCPExecution", "afterFileEdit", "afterAgentResponse", "afterAgentThought"]],
  ["post_tool_use_failure", "post_tool_use_failure", ["post_tool_use_failure", "PostToolUseFailure", "postToolUseFailure"]],
  ["stop", "stop", ["stop", "Stop"]],
  ["stop_failure", "stop_failure", ["stop_failure", "StopFailure", "stopFailure"]],
  ["stop_cancelled", "stop_cancelled", ["stop_cancelled", "StopCancelled", "stopCancelled"]],
  ["notification", "notification", ["notification", "Notification"]],
  ["permission_denied", "permission_denied", ["permission_denied", "PermissionDenied", "permissionDenied"]],
  ["subagent_start", "subagent_start", ["subagent_start", "SubagentStart", "subagentStart"]],
  ["subagent_stop", "subagent_stop", ["subagent_stop", "SubagentStop", "subagentStop"]],
  ["subagent_stop", "subagent_end", ["subagent_end", "SubagentEnd", "subagentEnd"]],
  ["pre_compact", "pre_compact", ["pre_compact", "PreCompact", "preCompact"]],
  ["post_compact", "post_compact", ["post_compact", "PostCompact", "postCompact"]],
  ["session_end", "session_end", ["session_end", "SessionEnd", "sessionEnd"]],
];

export function oracleEventSpec(rawEvent: string): { canonical: string; bucket: string } | null {
  for (const [canonical, bucket, spellings] of DOCUMENTED_GROK_EVENTS) {
    if (spellings.includes(rawEvent)) return { canonical, bucket };
  }
  return null;
}

export interface GrokLoadedHook {
  source: string;
  event: string;
  matcher: string;
  command: string;
}

export interface GrokOracleHook extends GrokLoadedHook {
  grokName: string;
  disabled: boolean;
}

// Independent oracle derived from Grok Build 2.0.15's observed loader (never calling src/toml-edit.ts, src/dedupe.ts,
// or src/hooks.ts): every plain-object entry in a JSON or TOML event array occupies a group index (including flat
// entries without a hooks array and empty groups), raw hook array indices are preserved across invalid entries, and
// ~/.grok/disabled-hooks matches exact canonical names.
export function independentGrokHooks(home: string): GrokOracleHook[] {
  const grokDir = path.join(home, ".grok");
  const disabledFile = path.join(grokDir, "disabled-hooks");
  const disabled = new Set<string>();
  if (fs.existsSync(disabledFile) && fs.lstatSync(disabledFile).isFile()) {
    for (const line of fs.readFileSync(disabledFile, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) disabled.add(trimmed);
    }
  }
  const out: GrokOracleHook[] = [];

  const collectFromHooksMap = (hooksObj: Record<string, unknown>, sourceLabel: string, disabledPrefix: string): void => {
    const groupCounts = new Map<string, number>();
    for (const [rawEvent, groups] of Object.entries(hooksObj)) {
      if (!Array.isArray(groups)) continue;
      const spec = oracleEventSpec(rawEvent);
      if (!spec) continue;
      for (const group of groups) {
        if (!group || typeof group !== "object" || Array.isArray(group)) continue;
        const gi = groupCounts.get(spec.bucket) ?? 0;
        groupCounts.set(spec.bucket, gi + 1);
        const g = group as { matcher?: unknown; hooks?: unknown };
        if (!Array.isArray(g.hooks)) continue;
        const matcher = typeof g.matcher === "string" ? g.matcher : "";
        for (let hi = 0; hi < g.hooks.length; hi += 1) {
          const item = g.hooks[hi];
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const h = item as { command?: unknown; url?: unknown; prompt?: unknown };
          const cmd = typeof h.command === "string" && h.command !== ""
            ? h.command
            : typeof h.url === "string" && h.url !== ""
              ? h.url
              : typeof h.prompt === "string" && h.prompt !== ""
                ? h.prompt
                : "";
          if (!cmd) continue;
          const grokName = `${disabledPrefix}:${spec.canonical}[${gi}].hooks[${hi}]`;
          out.push({ source: sourceLabel, event: spec.canonical, matcher, command: cmd, grokName, disabled: disabled.has(grokName) });
        }
      }
    }
  };

  const readCompatEnabled = (): { claude: boolean; cursor: boolean } => {
    const cfgPath = path.join(grokDir, "config.toml");
    if (!fs.existsSync(cfgPath) || !fs.lstatSync(cfgPath).isFile()) return { claude: true, cursor: true };
    const raw = fs.readFileSync(cfgPath, "utf8");
    if (!raw.trim()) return { claude: true, cursor: true };
    const parsed = parseToml(raw) as Record<string, unknown>;
    const compat = parsed.compat && typeof parsed.compat === "object" && !Array.isArray(parsed.compat)
      ? (parsed.compat as Record<string, unknown>)
      : null;
    const isOn = (section: unknown): boolean => {
      if (!section || typeof section !== "object" || Array.isArray(section)) return true;
      const rec = section as Record<string, unknown>;
      return rec.enabled !== false && rec.hooks !== false;
    };
    return { claude: isOn(compat?.claude), cursor: isOn(compat?.cursor) };
  };

  // Grok Build 2.0.15 deduplicates JSON hook files by canonical path in load order:
  // ~/.grok/hooks/*.json (sorted), ~/.claude/settings.json, ~/.claude/settings.local.json, ~/.cursor/hooks.json.
  const seenJsonRealPaths = new Set<string>();
  const readJsonFile = (file: string, sourceLabel: string, stem: string): void => {
    if (!fs.existsSync(file)) return;
    let real: string;
    try {
      real = fs.realpathSync.native(file);
    } catch {
      return;
    }
    const realKey = process.platform === "win32" || process.platform === "darwin" ? real.normalize("NFC").toLowerCase() : real;
    if (seenJsonRealPaths.has(realKey)) return;
    seenJsonRealPaths.add(realKey);
    const doc = JSON.parse(fs.readFileSync(file, "utf8")) as { hooks?: Record<string, unknown> };
    if (!doc.hooks || typeof doc.hooks !== "object" || Array.isArray(doc.hooks)) return;
    collectFromHooksMap(doc.hooks, sourceLabel, `global/${stem}`);
  };

  const readTomlFile = (file: string, sourceLabel: string, disabledPrefix: string): void => {
    if (!fs.existsSync(file)) return;
    const raw = fs.readFileSync(file, "utf8");
    const parsed = raw.trim() ? (parseToml(raw) as Record<string, unknown>) : {};
    const hooksObj = parsed.hooks;
    if (!hooksObj || typeof hooksObj !== "object" || Array.isArray(hooksObj)) return;
    collectFromHooksMap(hooksObj as Record<string, unknown>, sourceLabel, disabledPrefix);
  };

  readTomlFile(path.join(grokDir, "config.toml"), "config.toml", "user");
  readTomlFile(path.join(grokDir, "requirements.toml"), "requirements.toml", "requirements/user");
  readTomlFile(path.join(grokDir, "managed_config.toml"), "managed_config.toml", "managed");

  const hooksDir = path.join(grokDir, "hooks");
  if (fs.existsSync(hooksDir)) {
    const names = fs.readdirSync(hooksDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      if (!name.toLowerCase().endsWith(".json")) continue;
      readJsonFile(path.join(hooksDir, name), `grok:${name}`, name.slice(0, -5));
    }
  }
  const compat = readCompatEnabled();
  if (compat.claude) {
    readJsonFile(path.join(home, ".claude", "settings.json"), "claude:settings.json", "settings");
    readJsonFile(path.join(home, ".claude", "settings.local.json"), "claude:settings.local.json", "settings.local");
  }
  if (compat.cursor) {
    readJsonFile(path.join(home, ".cursor", "hooks.json"), "cursor:hooks.json", "hooks");
  }

  return out;
}

export function independentGrokLoad(home: string): GrokLoadedHook[] {
  return independentGrokHooks(home)
    .filter((hook) => !hook.disabled)
    .map(({ source, event, matcher, command }) => ({ source, event, matcher, command }));
}
