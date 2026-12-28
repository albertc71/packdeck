import { normalizeHookEvent } from "./dedupe.ts";
import { agentName } from "./harness-registry.ts";
import type { HookDialect } from "./hook-runner.ts";

// How a tested hook answered, as far as an agent's documentation tells such answers apart when it says what blocks.
export type BlockingAnswer =
  | "exit" // exit code 2
  | "decision" // JSON that denies, blocks or, for Antigravity, stops the loop or keeps it running
  | "stop" // JSON with continue: false
  | "crash" // no usable exit: could not start, another exit code, a signal or Packdeck's output limit
  | "http" // an HTTP hook's failed request or status outside 2xx
  | "output" // exit 0 with output the agent cannot use
  | "timeout";

const ANSWERS: Record<BlockingAnswer, string> = {
  exit: "exit code 2",
  decision: "this decision",
  stop: "continue: false",
  crash: "a failed hook",
  http: "a failed HTTP hook",
  output: "unusable output",
  timeout: "a hook timeout",
};

// Packdeck reads these as an attempt to block only from a hook set to fail closed.
const FAILED: BlockingAnswer[] = ["crash", "http", "output", "timeout"];

type Rule = readonly [events: string, ...answers: BlockingAnswer[]];

// The events each agent documents, with the answers it documents as blocking the event or, for a stop event, as keeping
// the agent working. An event listed with no answer cannot be blocked. An event left out is not in the documentation.
const DOCUMENTED: Record<HookDialect, readonly Rule[]> = {
  // https://code.claude.com/docs/en/hooks, "Exit code 2 behavior per event", "Decision control" and "Block the action
  // when a hook fails". PermissionRequest is denied by decision.behavior, never by exit code 2 or a plain decision.
  claude: [
    ["PreToolUse PreCompact PreModelSwitch TaskCreated ConfigChange Elicitation ElicitationResult", "exit", "decision", ...FAILED],
    ["UserPromptSubmit UserPromptExpansion PreSkillShellCommand PostToolBatch", "exit", "decision", "stop", ...FAILED],
    ["Stop SubagentStop TeammateIdle TaskCompleted", "exit", "decision"],
    ["WorktreeCreate WorktreeRemove", "exit", ...FAILED],
    ["PermissionRequest", ...FAILED],
    ["PostToolUse PostToolUseFailure PermissionDenied StopFailure Interrupt Notification SubagentStart SessionStart Setup SessionEnd"],
    ["CwdChanged DirectoryAdded FileChanged PostCompact PostModelSwitch InstructionsLoaded MessageDisplay"],
  ],
  // https://docs.x.ai/build/features/hooks and the user guide's hooks page in https://github.com/xai-org/grok-build.
  grok: [
    ["PreToolUse UserPromptSubmit", "exit", "decision", ...FAILED],
    ["Stop SubagentStop SubagentEnd", "exit", "decision"],
    ["PostToolUse PostToolUseFailure PermissionDenied StopFailure StopCancelled Notification SubagentStart SessionStart SessionEnd PreCompact PostCompact"],
  ],
  // https://antigravity.google/docs/hooks. Every exit code but 0 is a failure, so none is a decision.
  antigravity: [
    ["PreToolUse", "decision", ...FAILED],
    ["PreInvocation PostInvocation Stop", "decision"],
    ["PostToolUse SessionStart"],
  ],
  // https://learn.chatgpt.com/docs/hooks. The page gives PermissionRequest only decision.behavior, but Codex's published
  // source, codex-rs/hooks/src/events/permission_request.rs in https://github.com/openai/codex, also denies the request
  // on exit code 2. SessionStart's continue: false ends the turn before its model request. The page has no setting that
  // makes a failed hook block.
  codex: [
    ["PreToolUse Stop SubagentStop", "exit", "decision"],
    ["UserPromptSubmit", "exit", "decision", "stop"],
    ["PermissionRequest", "exit"],
    ["PreCompact SessionStart", "stop"],
    ["PreModelRequest PostModelRequest PostToolUse PostCompact SessionEnd SubagentStart Interrupt"],
  ],
  // https://cursor.com/docs/hooks, which opens Grok Build's page for its desktop app.
  cursor: [
    ["preToolUse beforeShellExecution beforeMCPExecution beforeReadFile beforeTabFileRead subagentStart", "exit", "decision", ...FAILED],
    ["beforeSubmitPrompt", "exit", "stop", ...FAILED],
    ["postToolUse postToolUseFailure subagentStop afterShellExecution afterMCPExecution afterFileEdit afterTabFileEdit"],
    ["afterAgentResponse afterAgentThought stop sessionStart sessionEnd preCompact workspaceOpen"],
  ],
  // https://docs.github.com/en/copilot/reference/hooks-reference. A preToolUse command that fails denies the call, while
  // a timeout, a failed HTTP request and output that is not JSON all let it through.
  copilot: [
    ["preToolUse", "exit", "decision", "crash"],
    ["permissionRequest", "exit"],
    ["agentStop subagentStop", "decision"],
    ["postToolUse postToolUseFailure userPromptSubmitted userPromptTransformed sessionStart sessionEnd errorOccurred notification preCompact subagentStart"],
  ],
};

const BLOCKING = Object.fromEntries(Object.entries(DOCUMENTED).map(([dialect, rules]) => [
  dialect,
  new Map(rules.flatMap(([events, ...answers]) => events.split(" ").map((event) => [normalizeHookEvent(event), answers] as const))),
])) as Record<HookDialect, Map<string, BlockingAnswer[]>>;

// Whether the agent documents that this answer blocks the event, and the sentence to show when it does not. `answer` is
// null for a hook that did not try to block; only an event nothing can block has a sentence then.
export function documentedBlocking(dialect: HookDialect, event: string, answer: BlockingAnswer | null): { blocks: boolean; note?: string } {
  const answers = BLOCKING[dialect].get(normalizeHookEvent(event));
  const agent = agentName(dialect);
  if (answers?.length === 0) return { blocks: false, note: `A hook cannot block ${event} in ${agent}.` };
  if (answer === null) return { blocks: false };
  if (!answers) return { blocks: false, note: `${agent}'s documentation does not say that a hook can block ${event}.` };
  if (answers.includes(answer)) return { blocks: true };
  return { blocks: false, note: `${agent}'s documentation does not say that ${ANSWERS[answer]} blocks ${event}.` };
}
