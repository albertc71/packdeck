import { randomUUID } from "node:crypto";
import os from "node:os";
import { markAgentPluginDuplicates, type AgentSwitch } from "./agents.ts";
import { startsProgram } from "./ai-programs.ts";
import { packShortName } from "./draft-title.ts";
import { engineFromEnv, type SendStage } from "./engine.ts";
import { liveText } from "./live-text.ts";
import { AskRequestChanged } from "./conversation.ts";
import { collectingSettingsErrors, PackdeckError, StopNotConfirmed } from "./store.ts";
import type { ShownPart } from "./pack-review.ts";
import type { SignInEvent } from "./sign-in.ts";
import { AGENT_LABELS, DEFAULT_MODELS, SEND_OUTPUT_BYTES, sendableAgents, type AgentId } from "./ai-runner.ts";
import { CLAUDE_DEFAULT_MODEL } from "./claude-code.ts";
import type { RequestAsk } from "./threads.ts";
import type { HookDialect, HookGuardrailInput } from "./hook-runner.ts";
import { hookReach, mcpReach, skillDetails } from "./checks.ts";
import { PREVIEW_HASH_RE, type TerminalLaunchPreviewInput, type TerminalLaunchRunInput } from "./terminal-launch.ts";
import { insideClosed, whileShowing } from "./closed-folders.ts";
import { shownMod } from "./mods.ts";
import { createSharedReads } from "./dedupe.ts";
import { isExactExcludeMatch } from "./harness-state.ts";
import { savedCopySkillNames } from "./saved-copies.ts";
import { skillLinkName } from "./paths.ts";
import { createSnapshotSource, type SnapshotStamp } from "./snapshot-parts.ts";
import type { RestoreScope } from "./restore-groups.ts";
import type { RestoreLeftoverDetail } from "./restore-leftovers.ts";
import type { AntigravityHookFileRejection, HarnessId, PermissionAsk, ProfileMemberKind, UnopenedFolder } from "./types.ts";

type Engine = ReturnType<typeof engineFromEnv>;

// The profile dialog draws the individual clashes itself. The three change-set previews share the check's note.
function withClashNote(checked: ReturnType<Engine["plugins"]["check"]>) {
  if (!checked.clashes?.length) return checked;
  const warnings = checked.clashes.map(({ name, profiles }) => {
    const holders = `${profiles.slice(0, -1).join(", ")} and ${profiles.at(-1)}`;
    return `${holders} ${profiles.length === 2 ? "both" : "all"} have ${name}.`;
  });
  return { ...checked, note: [checked.note, ...warnings].filter(Boolean).join("\n") };
}

function withSkillDetails<T extends { text?: string }>(result: T, file?: string) {
  return file && /(?:^|\/)SKILL\.md$/.test(file) && result.text !== undefined
    ? { ...result, skillDetails: skillDetails(result.text, file) }
    : result;
}

// Counts the AI work that can run a program of its own, as startsProgram says, from before its program can start
// until the work has finished stopping. changed hears each time whether any runs, or a stop that could not be
// confirmed is kept, changes. The desktop engine process passes that on as it happens, so the main process still
// knows whether a program may run after the engine process itself is gone.
function programCount(kept: () => boolean, changed: (running: boolean) => void) {
  let count = 0;
  let last = false;
  const report = () => {
    const now = count > 0 || kept();
    if (now !== last) changed((last = now));
  };
  const begin = (): (() => void) => {
    count++;
    report();
    return () => {
      count--;
      report();
    };
  };
  return {
    begin,
    // Counts start's work until the promise it returns settles; an error start throws at once ends it at once.
    counted<T>(start: () => Promise<T>): Promise<T> {
      const finished = begin();
      let running: Promise<T>;
      try {
        running = start();
      } catch (error) {
        finished();
        throw error;
      }
      running.then(finished, finished);
      return running;
    },
  };
}

type Counted = ReturnType<typeof programCount>["counted"];

// The panel asks in single requests, so a sign-in is a session: start answers with the link or device code,
// paste hands over an address from the browser, wait answers once the account is saved, cancel stops it.
function signInSessions(engine: Engine) {
  const sessions = new Map<string, { controller: AbortController; done: Promise<unknown>; paste: (address: string) => void; settled: boolean }>();
  const find = (id: string) => {
    const session = sessions.get(id);
    if (!session) throw new PackdeckError("no such sign-in");
    return session;
  };
  return {
    // portBusy says the ChatGPT return port was taken, so the address must be pasted to finish.
    start(route: string): Promise<{ session: string; event: SignInEvent; portBusy: boolean }> {
      const session = crypto.randomUUID();
      const controller = new AbortController();
      let paste: (address: string) => void = () => undefined;
      return new Promise((resolve, reject) => {
        let first = true;
        let portBusy = false;
        const done = engine.connect(route, {
          signal: controller.signal,
          emit: (event) => {
            if (event.event === "port-busy") portBusy = true;
            if (first && (event.event === "link" || event.event === "device-code")) {
              first = false;
              resolve({ session, event, portBusy });
            }
          },
          pasted: () => new Promise<string>((give) => { paste = give; }),
        }).then((account) => ({ connected: account.route, account: account.label ?? null }));
        // A finished session stays a minute for a late wait; the timer never holds the process open.
        const entry = { controller, done, paste: (address: string) => paste(address), settled: false };
        done.catch(reject).finally(() => { entry.settled = true; setTimeout(() => sessions.delete(session), 60_000).unref(); });
        sessions.set(session, entry);
      });
    },
    // Settles once every stopped sign-in has finished its own cleanup, such as closing its return address.
    stopAll(): Promise<unknown> {
      for (const session of sessions.values()) session.controller.abort();
      return Promise.allSettled([...sessions.values()].map((session) => session.done));
    },
    paste(id: string, address: string) {
      find(id).paste(address);
      return { pasted: true };
    },
    wait(id: string) {
      return find(id).done;
    },
    running: () => [...sessions.values()].some((session) => !session.settled),
    cancel(id: string) {
      find(id).controller.abort();
      return { cancelled: true };
    },
  };
}

type ReplyKind = "reply" | "security" | "compatibility";

type AskInput = { conversation?: string | null; text: string; library?: boolean; attachment?: string };

type PackDecision = { packId: string; shown: ShownPart[]; picked: string[] };

function packDecision(packId: unknown, shown: unknown, picked: unknown): [string, ShownPart[], string[]] {
  const exact = (part: ShownPart | null) => typeof part?.id === "string" && (part.refused === null || typeof part.refused === "string") && /^[0-9a-f]{64}$/.test(String(part.hash));
  if (typeof packId !== "string" || !Array.isArray(shown) || !shown.every(exact) || !Array.isArray(picked) || !picked.every((id) => typeof id === "string")) {
    throw new PackdeckError("a decision on a pack's list needs the pack, the exact list shown with each SHA-256, and the picked ids");
  }
  return [packId, shown, picked];
}

function askInput({ conversation, text, library, attachment }: AskInput) {
  return { conversation: conversation ?? null, text, library: library === true, attachment };
}

function planInput({ conversation, text }: { conversation?: string | null; text: string }) {
  return { conversation: conversation ?? null, text };
}

async function checkAskPreview<T>(operation: () => Promise<T>): Promise<T | { status: "stale-preview"; message: string }> {
  try { return await operation(); }
  catch (error) {
    if (error instanceof AskRequestChanged) return { status: "stale-preview", message: error.message };
    throw error;
  }
}

function needSnapshot(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new PackdeckError("the request needs the snapshot it was shown with");
  return value;
}

function failure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function replyText(reply: unknown): string {
  if (typeof reply === "string") return reply;
  try { return JSON.stringify(reply) ?? ""; } catch { return ""; }
}

// What a draft's thread keeps of a request: the text exactly as shown, with its digest and what it shares, what it
// was made with and the agents a Send may take it to.
function requestMessage(request: unknown, ask: RequestAsk, draft: string | undefined, copied = false, revision?: string, notes?: { sendNote?: { version: number; text: string }; sendAgentNote?: { version: number; text: string } }) {
  const shown = request as { kind?: string; prompt?: { id: string; version: number; text: string }; sendSystem?: { version: number; text: string }; sendAgent?: { version: number; text: string }; sha256?: string; shared?: { path: string; bytes: number }[]; omitted?: { path: string; reason: string }[] };
  if (!shown?.prompt || typeof shown.sha256 !== "string") return null;
  return {
    role: "request" as const,
    kind: shown.kind ?? shown.prompt.id,
    prompt: { id: shown.prompt.id, version: shown.prompt.version },
    sha256: shown.sha256,
    ...(revision === undefined ? {} : { revision }),
    bytes: Buffer.byteLength(shown.prompt.text, "utf8"),
    text: shown.prompt.text,
    ...(shown.sendSystem ? { sendSystem: { version: shown.sendSystem.version, text: shown.sendSystem.text } } : {}),
    ...(shown.sendAgent ? { sendAgent: { version: shown.sendAgent.version, text: shown.sendAgent.text } } : {}),
    ...(notes?.sendNote ? { sendNote: notes.sendNote } : {}),
    ...(notes?.sendAgentNote ? { sendAgentNote: notes.sendAgentNote } : {}),
    shared: shown.shared ?? [],
    omitted: shown.omitted ?? [],
    ask,
    sendable: draft ? sendableAgents({ prompt: shown.prompt.id, draft, copied }) : [],
  };
}

// The panel asks in single requests, so staging an import is a session too: start answers with the draft id as soon
// as the folder exists, wait answers with the staged draft. A quit cancels each import still running and waits for
// it to stop, so a wait never holds the quit for the length of a download.
function importSessions(engine: Engine, counted: Counted) {
  const running = new Map<string, Promise<unknown>>();
  // An import through a source parser runs the parser before it has a draft id, so a quit stops it here.
  const choosing = new Map<AbortController, Promise<unknown>>();
  return {
    start(source: string, entry?: string, parser?: { parser: string; destination: string }): Promise<unknown> {
      return new Promise((resolve, reject) => {
        const controller = new AbortController();
        const code = parser ? { ...parser, signal: controller.signal } : undefined;
        let id: string | null = null;
        let settled: Promise<unknown> | undefined;
        // The engine names the draft before its first wait, so this can run before stageImport has returned.
        const done = counted(() => engine.stageImport(source, (started) => {
          id = started;
          if (settled) running.set(started, settled);
          resolve({ id: started });
          engine.threads.create(started, "import", entry ? `${source} (${entry})` : source);
          engine.threads.add(started, { role: "event", text: parser ? `Staging started with ${parser.parser}` : "Staging started" });
        }, entry, code));
        const recorded = done.then((draft) => {
          // A marketplace link lists its entries instead of staging; nothing was started.
          if (id === null) return resolve(draft);
          const packId = draft && typeof draft === "object" && "packId" in draft && typeof (draft as { packId?: unknown }).packId === "string"
            ? (draft as { packId: string }).packId
            : null;
          engine.threads.rename(id, packShortName(packId, entry || source));
          engine.threads.add(id, { role: "event", text: "Staged; ready to review" });
        }, (error) => {
          if (id === null) return reject(error);
          engine.threads.close(id, /cancelled/.test(failure(error)) ? "cancelled" : "failed", failure(error));
        }).finally(() => { if (id !== null) running.delete(id); });
        settled = recorded.catch(() => undefined);
        if (parser) choosing.set(controller, settled);
        void settled.finally(() => choosing.delete(controller));
        if (id !== null) running.set(id, settled);
      });
    },
    async wait(id: string): Promise<unknown> {
      await running.get(id);
      return engine.inspectDraft(id);
    },
    running: () => running.size > 0 || choosing.size > 0,
    stopAll(): Promise<unknown> {
      for (const id of running.keys()) try { engine.cancelDraft(id); } catch { /* already gone */ }
      for (const controller of choosing.keys()) controller.abort();
      return Promise.allSettled([...running.values(), ...choosing.values()]);
    },
  };
}

// What one rebuild of the library leaves for the next. A process that replaces its requests hands the same one on, so
// the panel's next answer still carries only what changed.
export function createSnapshotMemory() {
  return { reads: createSharedReads(), snapshots: createSnapshotSource<object>(randomUUID()) };
}

export type SendScope = "draft" | "ask" | "plan" | "organizer";

export interface ActiveSendSummary {
  send: string;
  target: string;
  scope: SendScope;
  title: string;
  request: string;
  kind: string;
  label: string;
  model: string | null;
  startedAt: number;
  cancelling: boolean;
  permission: { number: number; title: string } | null;
}

export interface ActiveSend extends Omit<ActiveSendSummary, "permission"> {
  stage: SendStage | null;
  permission: (PermissionAsk & { number: number }) | null;
  reply: string;
  thinking: string;
  end: { reply: number; thinking: number };
  conversation?: string | null;
  organizer?: { snapshot: string; page: number };
}

export type SendOutcome =
  | { status: "checked"; label?: string; value?: unknown }
  | { status: "stale-preview"; message: string }
  | { status: "cancelled" }
  | { status: "failed"; message: string; stale?: boolean };

const FINISHED_SEND_KEEP_MS = 5 * 60_000;
const FINISHED_SEND_MAX = 32;

function defaultRouteModel(agent: string | undefined): string | null {
  if (agent === "claude") return CLAUDE_DEFAULT_MODEL;
  if (agent === "codex" || agent === "grok") return DEFAULT_MODELS[agent];
  return null;
}

// programs hears whether a program AI work started may still run, as programCount says, before any such program
// starts. sends hears each time the list of running named Sends or their waiting permission questions changes.
export function createPanelRequests(engine = engineFromEnv(), options: { programs?: (running: boolean) => void; sends?: (active: ActiveSendSummary[]) => void; memory?: ReturnType<typeof createSnapshotMemory> } = {}) {
  // Kept for the quit whenever it comes, even after its Send has already answered: a program may still run.
  let unconfirmed: StopNotConfirmed | null = null;
  const programs = programCount(() => unconfirmed !== null, options.programs ?? (() => undefined));
  const signIns = signInSessions(engine);
  const imports = importSessions(engine, programs.counted);
  const sends = new Map<AbortController, Promise<unknown>>();
  // A Send the panel named, so its Cancel stops that Send alone and leaves the draft for another try.
  const named = new Map<string, AbortController>();
  // Active hook test runs, keyed by runId so packdeck.hook.cancel can stop one run cleanly.
  const hookRuns = new Map<string, AbortController>();
  // The stage each named Send has reached, for packdeck.send.status.
  const stages = new Map<string, SendStage>();
  // What each named Send has written so far, for packdeck.send.status.
  const lives = new Map<string, ReturnType<typeof liveText>>();
  // The permission question each named Send waits on.
  const permissions = new Map<string, { number: number; ask: PermissionAsk; answer: (option: string | null) => void }>();
  type ActiveEntry = {
    target: string;
    scope: SendScope;
    title: string;
    request: string;
    kind: string;
    label: string;
    model: string | null;
    startedAt: number;
    cancelling: boolean;
    conversation?: string | null;
    organizer?: { snapshot: string; page: number };
  };
  const activeSends = new Map<string, ActiveEntry>();
  // Outcomes of recently finished named Sends so a window that reopened mid-Send learns how it ended on its next poll.
  const finishedSends = new Map<string, { outcome: SendOutcome; timer: NodeJS.Timeout }>();
  const reportSends = () => {
    if (!options.sends) return;
    const summary: ActiveSendSummary[] = [...activeSends.entries()].map(([send, entry]) => {
      const asked = permissions.get(send);
      return {
        send,
        target: entry.target,
        scope: entry.scope,
        title: entry.title,
        request: entry.request,
        kind: entry.kind,
        label: entry.label,
        model: entry.model,
        startedAt: entry.startedAt,
        cancelling: entry.cancelling,
        permission: asked ? { number: asked.number, title: asked.ask.title } : null,
      };
    });
    options.sends(summary);
  };
  const recordFinished = (send: string, outcome: SendOutcome) => {
    const previous = finishedSends.get(send);
    if (previous) clearTimeout(previous.timer);
    const timer = setTimeout(() => finishedSends.delete(send), FINISHED_SEND_KEEP_MS);
    timer.unref();
    finishedSends.set(send, { outcome, timer });
    if (finishedSends.size > FINISHED_SEND_MAX) {
      const oldest = finishedSends.keys().next().value;
      if (oldest !== undefined) {
        clearTimeout(finishedSends.get(oldest)?.timer);
        finishedSends.delete(oldest);
      }
    }
  };
  const beginNamedSend = (send: string | undefined, entry: Omit<ActiveEntry, "startedAt" | "cancelling">): ActiveEntry | null => {
    if (send === undefined) return null;
    const active: ActiveEntry = { ...entry, startedAt: Date.now(), cancelling: false };
    const previous = finishedSends.get(send);
    if (previous) {
      clearTimeout(previous.timer);
      finishedSends.delete(send);
    }
    activeSends.set(send, active);
    reportSends();
    return active;
  };
  const endNamedSend = (send: string | undefined, outcome: SendOutcome) => {
    if (send === undefined) return;
    activeSends.delete(send);
    recordFinished(send, outcome);
    reportSends();
  };
  const cancelledOutcome = (active: ActiveEntry | null, error: unknown): SendOutcome => {
    const message = failure(error);
    if (active?.cancelling && /^Send cancelled\b/.test(message)) return { status: "cancelled" };
    return { status: "failed", message };
  };
  let questions = 0;
  function askThroughPanel(send: string, id: string, ask: PermissionAsk, over: AbortSignal): Promise<string | null> {
    return new Promise((resolve) => {
      const close = (option: string | null) => {
        over.removeEventListener("abort", end);
        const removed = permissions.delete(send);
        if (removed) reportSends();
        const chosen = ask.options.find((item) => item.id === option);
        if (chosen) engine.threads.add(id, { role: "event", text: `You chose “${chosen.name}” when Antigravity asked: ${ask.title}` });
        resolve(chosen?.id ?? null);
      };
      const end = () => close(null);
      over.addEventListener("abort", end, { once: true });
      permissions.set(send, { number: ++questions, ask, answer: close });
      reportSends();
    });
  }
  async function tracked<T>(
    name: string,
    input: unknown,
    work: (signal: AbortSignal) => Promise<T>,
    send?: string,
    registry: Map<string, AbortController> = named,
  ): Promise<T> {
    const controller = new AbortController();
    if (send !== undefined) registry.set(send, controller);
    const finished = startsProgram(name, input) ? programs.begin() : () => undefined;
    try {
      const running = work(controller.signal);
      // Attached before the await below, so a stop that could not be confirmed is kept before finished reports.
      sends.set(controller, running.catch((error) => {
        if (error instanceof StopNotConfirmed) unconfirmed ??= error;
      }));
      return await running;
    } finally {
      sends.delete(controller);
      if (send !== undefined && registry.get(send) === controller) registry.delete(send);
      finished();
    }
  }
  // Each pasted or sent reply is kept on its thread whether the engine takes it or refuses it, with the reason.
  const keepReply = <T,>(id: string, kind: ReplyKind, reply: unknown, step: () => T): T => {
    engine.threads.ensure(id);
    try {
      const result = step();
      engine.threads.add(id, { role: "reply", kind, text: replyText(reply), accepted: true });
      return result;
    } catch (error) {
      engine.threads.add(id, { role: "reply", kind, text: replyText(reply), accepted: false, error: failure(error) });
      throw error;
    }
  };
  const { reads, snapshots } = options.memory ?? createSnapshotMemory();
  // The fixed five-line note added at sending, using the person's own copy when edited in Plugins.
  const sendNotes = (promptId: string, draft: string, copied = false) => {
    const sendPrompt = engine.prompts("send") as { version: number; text: string };
    const allowed = sendableAgents({ prompt: promptId, draft, copied });
    const sendAgentPrompt = allowed.includes("antigravity") ? (engine.prompts("send-agent") as { version: number; text: string }) : undefined;
    return {
      sendNote: { version: sendPrompt.version, text: sendPrompt.text },
      ...(sendAgentPrompt ? { sendAgentNote: { version: sendAgentPrompt.version, text: sendAgentPrompt.text } } : {}),
    };
  };
  const readSnapshot = () => {
    const emptied = engine.emptiedAgentFolders();
    const closed = [...engine.closedAgentFolders(), ...emptied];
    // Two skill roots can hold the same folder, which is named once.
    const unopened = new Map<string, UnopenedFolder>(closed.map(({ path, error, emptied }) => [path, { path, code: error.code ?? "error", agentFolder: true, ...(emptied ? { emptied } : {}) }]));
    const named = (holds: Omit<UnopenedFolder, "path" | "code">) => (folder: string, { code }: NodeJS.ErrnoException) => {
      if (!insideClosed(closed, folder)) unopened.set(folder, { path: folder, code: code ?? "error", ...holds });
    };
    // Outside the shared reads, because taking the write lock can first finish an interrupted write.
    const library = { errors: new Map<string, string>(), closed };
    const installed = engine.installed(undefined, named({}), library);
    const snapshot = whileShowing(() => reads.during(() => collectingSettingsErrors(library, () => {
      const finishSubagents = engine.readPanelAgents(named({ subagentFolder: true }));
      let rejectedAntigravityHookFile: AntigravityHookFileRejection | undefined;
      // Hook policy failures must be known before the tool server audit caches the shared scan. Only the
      // Inspector action needs the later duplicate report, so finish the same hook scan once it is available.
      const finishHooks = engine.readPanelHooks(named({ hookFolder: true }), (issue) => { rejectedAntigravityHookFile = issue; });
      const commands = engine.commands(undefined, named({ commandFolder: true }));
      // A damaged plugins.json must not blank the whole app, so the panel then shows nothing hidden or off.
      let pluginsOff: string[] = [];
      try { pluginsOff = engine.plugins.off(); } catch { /* shown in the Plugins view */ }
      const packs = engine.list().packs;
      const { mcpServers, partSummaries, unreadPackFiles, stashError } = engine.mcpSnapshot();
      let bindings: ReturnType<typeof engine.bindings> = [];
      let bindingsError = "";
      try { bindings = engine.bindings(); } catch (error) { bindingsError = failure(error); }
      // Each agent's own choice of copies is more than half of a large library's answer, and the screens show only the
      // names of the skills it leaves an agent with.
      const { harnesses, ...dedupe } = engine.dedupe({
        unopened: named({ pluginFolder: true }),
        unopenedPlugin: (folder, error, above) => named(above ? { pluginFolder: true, switchesGoOn: true } : { profilePlugin: true })(folder, error),
        forecastFix: true,
      });
      // One refusal stops the whole rebuild, including a fix for a different agent.
      const hooks = finishHooks(dedupe.fixRefused ? undefined : harnesses);
      const markedSubagents = markAgentPluginDuplicates(finishSubagents(dedupe.fixRefused ? undefined : dedupe.warnings), dedupe.activeDuplicates);
      // Grok Build's own settings go by a skill's name and Antigravity's by its folder's name, so they hold off a
      // profile's copy too, although the plugin written for the agent has it. That copy's folder has the skill's name.
      const grokSkillsOff = engine.grokSkillsOff();
      const grokOff = new Set(grokSkillsOff.map(({ name }) => name));
      const antigravityOff = engine.antigravityExcludes();
      const heldOff = (harness: string, name: string) =>
        harness === "grok" ? grokOff.has(name) : harness === "antigravity" && antigravityOff.some((entry) => isExactExcludeMatch(entry, skillLinkName(name)));
      const agents = engine.harnesses();
      const present = new Set(agents.filter((agent) => agent.folderFound && agent.profile !== "none" && !pluginsOff.includes(`agent:${agent.id}`)).map((agent) => agent.id));
      const status = engine.status();
      const profiles = status.profiles.map((profile) => {
        const leftOut = engine.profileOmissions(profile, present);
        return leftOut.length ? { ...profile, leftOut } : profile;
      });
      const keptByPlugin = engine.skillsKeptByPlugins();
      const unknown = new Set(agents.filter((agent) => agent.settingsFile && library.errors.has(agent.settingsFile)).map((agent) => agent.id));
      // The duplicate scan can quote malformed JSON. The named read notice already covers the file.
      if (library.errors.size) dedupe.warnings = dedupe.warnings.filter((warning) =>
        warning.code !== "unreadable-path" || !warning.path || !library.errors.has(warning.path));
      const skillsLoaded: Record<string, string[]> = Object.fromEntries(harnesses.filter(({ harness }) => !unknown.has(harness)).map(({ harness, activeItems, emittedProfileItems, publishedSkills = [] }) =>
        [harness, [...new Set([
          ...activeItems.flatMap((item) => item.kind === "skill" ? [item.name] : []),
          ...emittedProfileItems.flatMap((item) => item.kind === "skill" ? [item.name] : []).filter((name) => !heldOff(harness, name)),
          // Antigravity published skills are already filtered by actual folder name in dedupe.ts.
          ...(harness === "antigravity" ? publishedSkills : publishedSkills.filter((name) => !heldOff(harness, name))),
          ...keptByPlugin.flatMap((item) => item.harness === harness ? [item.name] : []),
        ])].sort()]));
      const savedCopies = engine.savedCopies(status.profiles);
      // The desktop app has its profiles' skills from Claude Code's saved copies, which no folder or plugin it is written shows.
      if (savedCopies.length && !unknown.has("cursor")) {
        const names = [...packs.flatMap((pack) => pack.skills), ...installed].map((skill) => skill.name);
        const loaded = savedCopies.flatMap((copy) => savedCopySkillNames(copy, copy.skills, names));
        skillsLoaded.cursor = [...new Set([...skillsLoaded.cursor ?? [], ...loaded])].sort();
      }
      const allClashes = status.profiles.every((profile) => profile.on)
        ? status.clashes
        : engine.allClashes(status.profiles, status.switches);
      return {
        packs,
        installed,
        unopenedFolders: [...unopened.values()],
        unreadPackFiles,
        hooks,
        ...(rejectedAntigravityHookFile ? { rejectedAntigravityHookFile } : {}),
        subagents: markedSubagents,
        mcpServers: mcpServers.map((server) => ({ ...server, reach: mcpReach(server) })),
        partSummaries,
        ...(stashError ? { mcpStashError: stashError } : {}),
        commands,
        dedupe,
        // Without the profiles, what they wrote for each agent is not known, and a list short of it reads as skills that are off.
        ...(status.profilesError ? {} : { skillsLoaded }),
        // Read from Claude Code's own files, so it holds without the profiles: leaving it out would show a held skill as off.
        savedCopies,
        keptByPlugin,
        drift: engine.snapshotDrift(installed),
        crew: engine.crewPanel(installed, packs),
        agents,
        ...(library.errors.size ? { settingsError: [...library.errors.values()].join("\n") } : {}),
        pluginsOff,
        bindings,
        ...(bindingsError ? { bindingsError } : {}),
        ...status,
        profiles,
        allClashes,
        grokSkillsOff,
      };
    })), emptied);
    // A first read of older hook tags may need the write lock. Use fresh reads under it, not the snapshot cache.
    snapshot.tags = engine.bindSettingsHookTags(snapshot.hooks, snapshot.tags);
    return snapshot;
  };
  return {
    // With since, the version the caller holds or null, the answer is stamped and may carry only what changed after it.
    "packdeck.snapshot": (input?: { since?: SnapshotStamp | null }) =>
      input?.since === undefined ? readSnapshot() : snapshots.answer(readSnapshot(), input.since),
    // Plugins: one list, and sets of operations checked as a whole before they apply in one step.
    "packdeck.plugins.list": () => engine.plugins.list(),
    // The worker drains plugin recovery notes and lock-release warnings once, outside the request data.
    "packdeck.recoveryNotes": () => engine.recoveryNotices(),
    // With profile, the answer carries the scope that profile's preview was shown with, for packdeck.profile.previewed.
    "packdeck.plugins.check": async ({ set, profile }: { set: unknown; profile?: string }) => {
      // Read before the check, so a file changed in between leaves a scope that no longer matches, never one unseen.
      let scope: string | undefined;
      try { if (profile !== undefined) scope = engine.profileScope(profile); } catch { /* without a scope nothing is remembered, and the check names whatever stops the switch */ }
      try {
        const prepared = await engine.plugins.prepare(set);
        const checked = engine.plugins.check(prepared);
        return {
          ...(profile === undefined ? withClashNote(checked) : checked),
          prepared,
          ...(scope === undefined ? {} : { scope }),
        };
      } catch (error) { return { ok: false, steps: [], refusals: [{ n: 0, text: failure(error) }], dependents: [], touchesSettings: false, digest: "" }; }
    },
    "packdeck.plugins.apply": ({ set, digest }: { set: unknown; digest?: string }) => engine.plugins.apply(set, digest),
    "packdeck.plugins.history": () => engine.plugins.history(),
    "packdeck.switch.receipts": () => engine.switchReceipts(),
    "packdeck.plugins.undo": ({ id }: { id?: string } = {}) => engine.plugins.undo(id),
    "packdeck.plugins.prompt": ({ id }: { id: string }) => engine.prompts(id),
    // Sets a coding agent staged with packdeck plugins stage. Only this Apply, the person's in the app, applies one.
    "packdeck.plugins.staged": () => engine.stagedSets.list(),
    "packdeck.plugins.staged.check": ({ id }: { id: string }) => {
      try { return withClashNote(engine.stagedSets.check({ id })); }
      catch (error) { return { ok: false, steps: [], refusals: [{ n: 0, text: failure(error) }], dependents: [], touchesSettings: false, digest: "" }; }
    },
    "packdeck.plugins.staged.decide": ({ id, decision, digest }: { id: string; decision: "apply" | "discard"; digest?: string }) => engine.stagedSets.decide({ id, decision, digest, person: true }),
    "packdeck.plugins.staged.undo": ({ id }: { id: string }) => engine.stagedSets.undo({ id }),
    "packdeck.plugins.staged.close": ({ id }: { id: string }) => engine.stagedSets.close({ id }),
    "packdeck.add": ({ source, folders }: { source: string; folders: string[] }) => engine.add(source, folders),
    // Refresh and Scan read every skill file again, whatever its times say.
    "packdeck.scan": () => {
      reads.forget();
      return engine.scan();
    },
    "packdeck.installed.toggle": ({ pack, path, harness, enabled, anyway }: { pack: string; path: string; harness?: HarnessId | "all"; enabled: boolean; anyway?: boolean }) =>
      engine.toggleInstalledSkill({ packId: pack, relativePath: path, harness, enabled, anyway }),
    "packdeck.installed.toggleMany": ({ items, enabled }: { items: Array<{ expect?: string; packId: string; relativePath: string; harness?: HarnessId | "all" }>; enabled: boolean }) =>
      engine.toggleInstalledMany({ items, enabled }, true),
    "packdeck.customRoot.add": ({ path }: { path: string }) => engine.addCustomSkillRoot(path),
    "packdeck.customRoot.remove": ({ id }: { id: string }) => engine.removeCustomSkillRoot(id),
    "packdeck.profile.create": ({ name }: { name: string }) => engine.createProfile(name),
    "packdeck.profile.rename": ({ name, nextName }: { name: string; nextName: string }) => engine.renameProfile(name, nextName),
    "packdeck.profile.duplicate": ({ name, nextName }: { name: string; nextName: string }) => engine.duplicateProfile(name, nextName),
    "packdeck.profile.delete": ({ name }: { name: string }) => engine.deleteProfile(name),
    "packdeck.profile.capture.preview": () => engine.previewCurrentStateProfile(),
    "packdeck.profile.capture.save": ({ name, digest }: { name: string; digest?: string }) => engine.saveCurrentStateProfile(name, digest as string),
    "packdeck.profile.export": ({ profiles }: { profiles?: string[] } = {}) => engine.exportProfiles({ ...(profiles ? { profiles } : {}) }),
    "packdeck.profile.import.preview": ({ json, mode }: { json: string; mode?: "merge" | "replace" }) => {
      if (typeof json !== "string") throw new PackdeckError("packdeck.profile.import.preview needs JSON text");
      return engine.previewProfileImport(json, { ...(mode ? { mode } : {}) });
    },
    "packdeck.profile.import.apply": ({ json, mode, digest, picks }: { json: string; mode?: "merge" | "replace"; digest?: string; picks?: Record<string, string> }) => {
      if (typeof json !== "string") throw new PackdeckError("packdeck.profile.import.apply needs JSON text");
      if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) {
        throw new PackdeckError("packdeck.profile.import.apply requires the exact 64-character digest returned by packdeck.profile.import.preview");
      }
      if (picks !== undefined && (typeof picks !== "object" || picks === null || Array.isArray(picks) || Object.values(picks).some((pack) => typeof pack !== "string"))) {
        throw new PackdeckError("packdeck.profile.import.apply picks must map each pack choice to a pack id");
      }
      return engine.importProfiles(json, { ...(mode ? { mode } : {}), digest, ...(picks ? { picks } : {}) });
    },
    "packdeck.profile.add": ({ name, pack, skill, relativePath, kind, memberId, memberName }: { name: string; pack: string; skill?: string; relativePath?: string; kind?: ProfileMemberKind; memberId?: string; memberName?: string }) =>
      engine.addToProfile(name, pack, skill, relativePath, kind ? { kind, memberId, memberName } : undefined),
    "packdeck.profile.addMany": ({ name, items }: { name: string; items: Array<{ packId: string; skillName?: string; relativePath?: string; kind?: ProfileMemberKind; memberId?: string; memberName?: string }> }) =>
      engine.addManyToProfile(name, items),
    "packdeck.tags.set": ({ key, tags }: { key: string; tags: string[] }) => engine.setTags(key, tags),
    "packdeck.tags.batch": ({ keys, add, remove, set }: { keys: string[]; add?: string[]; remove?: string[]; set?: string[] }) =>
      engine.batchTags(keys, { add, remove, set }),
    "packdeck.profile.remove": ({ name, pack, skill, kind, memberId, memberName }: { name: string; pack: string; skill?: string; kind?: ProfileMemberKind; memberId?: string; memberName?: string }) =>
      engine.removeFromProfile(name, pack, skill, kind ? { kind, memberId, memberName } : undefined),
    "packdeck.hooks.list": ({ harness, sourceKind, event }: { harness?: HarnessId; sourceKind?: "installed" | "library" | "policy"; event?: string } = {}) =>
      engine.hooks({ ...(harness ? { harness } : {}), ...(sourceKind ? { sourceKind } : {}), ...(event ? { event } : {}) }),
    "packdeck.hooks.toggle": ({ id, enabled, harness, approvalHash, singleAgent, confirmedReaders }: { id: string; enabled: boolean; harness?: HarnessId; approvalHash?: string; singleAgent?: boolean; confirmedReaders?: HarnessId[] }) =>
      engine.toggleHook(
        id,
        enabled,
        harness,
        approvalHash,
        singleAgent === true ? { askShared: true, ...(confirmedReaders !== undefined ? { confirmedReaders } : {}) } : undefined,
      ),
    "packdeck.hooks.toggleMany": ({ items, singleAgent }: { items: Array<{ expect?: string; id: string; enabled: boolean; harness?: HarnessId; approvalHash?: string; confirmedReaders?: HarnessId[]; confirmedInitialReaders?: HarnessId[] }>; singleAgent?: boolean }) =>
      engine.toggleHooksMany(items, singleAgent === true ? { askShared: true } : undefined),
    // Opening an item only shows it, so like the snapshot that listed it, this goes on without a folder Packdeck cannot
    // open; the snapshot names that folder. The previews before a run or a save refuse.
    "packdeck.hooks.read": ({ id }: { id: string }) => {
      const read = whileShowing(() => engine.readHook(id), engine.emptiedAgentFolders());
      const code = read.hook.storage === "standalone-file" || read.hook.storage === "extension"
        ? { file: read.hook.relativePath, text: read.content }
        : read.scriptPath !== undefined && read.scriptContent !== undefined ? { file: read.scriptPath, text: read.scriptContent } : undefined;
      return { ...read, reach: hookReach(read.hook, code) };
    },
    "packdeck.hook.guardrails": ({ id }: { id: string }) => whileShowing(() => engine.hookGuardrails(id)),
    "packdeck.hook.guardrail.save": ({ id, input }: { id: string; input: HookGuardrailInput }) => engine.saveHookGuardrail(id, input),
    "packdeck.hook.guardrail.remove": ({ id, caseId }: { id: string; caseId: string }) => engine.removeHookGuardrail(id, caseId),
    "packdeck.hook.guardrail.preview": ({ id }: { id: string }) => engine.previewHookGuardrails(id),
    "packdeck.hook.guardrail.verify": ({ id, previewHash, runId }: { id: string; previewHash: string; runId: string }) => {
      if (typeof runId !== "string" || !runId || hookRuns.has(runId)) throw new PackdeckError("Guardrail verification needs a unique run ID.");
      return tracked("packdeck.hook.guardrail.verify", { id }, (signal) => engine.verifyHookGuardrails(id, previewHash, signal), runId, hookRuns);
    },
    "packdeck.hook.preview": ({
      id,
      dialect,
      event,
      preset,
      stdinJson,
      envOptIn,
      extraEnv,
      cwd,
      timeoutSec,
      timeoutMs,
      allowHttp,
    }: {
      id: string;
      dialect?: HookDialect;
      event?: string;
      preset?: string;
      stdinJson?: string;
      envOptIn?: string[];
      extraEnv?: Record<string, string>;
      cwd?: string;
      timeoutSec?: number;
      timeoutMs?: number;
      allowHttp?: boolean;
    }) => engine.previewHookTest(id, {
      ...(dialect !== undefined ? { dialect } : {}),
      ...(event !== undefined ? { event } : {}),
      ...(preset !== undefined ? { preset } : {}),
      ...(stdinJson !== undefined ? { stdinJson } : {}),
      ...(envOptIn !== undefined ? { envOptIn } : {}),
      ...(extraEnv !== undefined ? { extraEnv } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(timeoutSec !== undefined ? { timeoutSec } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(allowHttp !== undefined ? { allowHttp } : {}),
    }),
    "packdeck.hook.test": async ({
      id,
      runId,
      previewHash,
      dialect,
      event,
      preset,
      stdinJson,
      envOptIn,
      extraEnv,
      cwd,
      timeoutSec,
      timeoutMs,
      allowHttp,
    }: {
      id: string;
      runId?: string;
      previewHash: string;
      dialect?: HookDialect;
      event?: string;
      preset?: string;
      stdinJson?: string;
      envOptIn?: string[];
      extraEnv?: Record<string, string>;
      cwd?: string;
      timeoutSec?: number;
      timeoutMs?: number;
      allowHttp?: boolean;
    }) => {
      if (typeof previewHash !== "string" || !/^[0-9a-f]{64}$/.test(previewHash)) {
        throw new PackdeckError("packdeck.hook.test requires the exact 64-character previewHash returned by packdeck.hook.preview");
      }
      if (runId !== undefined && hookRuns.has(runId)) {
        throw new PackdeckError(`a hook test with runId "${runId}" is already running`);
      }
      const key = runId ?? crypto.randomUUID();
      return tracked(
        "packdeck.hook.test",
        { id },
        (signal) =>
          engine.runHookTest(id, {
            confirmed: true,
            previewHash,
            signal,
            ...(dialect !== undefined ? { dialect } : {}),
            ...(event !== undefined ? { event } : {}),
            ...(preset !== undefined ? { preset } : {}),
            ...(stdinJson !== undefined ? { stdinJson } : {}),
            ...(envOptIn !== undefined ? { envOptIn } : {}),
            ...(extraEnv !== undefined ? { extraEnv } : {}),
            ...(cwd !== undefined ? { cwd } : {}),
            ...(timeoutSec !== undefined ? { timeoutSec } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            ...(allowHttp !== undefined ? { allowHttp } : {}),
          }),
        key,
        hookRuns,
      );
    },
    "packdeck.hook.cancel": ({ runId }: { runId?: string } = {}) => {
      if (runId !== undefined) {
        const controller = hookRuns.get(runId);
        controller?.abort(new PackdeckError("Hook test cancelled"));
        return { cancelled: controller !== undefined, runId };
      }
      let count = 0;
      for (const controller of hookRuns.values()) {
        controller.abort(new PackdeckError("Hook test cancelled"));
        count += 1;
      }
      return { cancelled: count > 0, count };
    },
    "packdeck.agents.list": ({ harness, sourceKind, agentKind }: { harness?: HarnessId; sourceKind?: "installed" | "library"; agentKind?: "agent" | "persona" } = {}) =>
      engine.agents({ ...(harness ? { harness } : {}), ...(sourceKind ? { sourceKind } : {}), ...(agentKind ? { agentKind } : {}) }),
    // A press that names an agent is for that agent alone until the person was told which others the switch reaches. Undo
    // asks nothing again: its expect already refuses once those readers have changed.
    "packdeck.agents.toggle": ({ id, enabled, harness, told = harness ? [harness] : undefined }: AgentSwitch) =>
      engine.toggleAgent(id, enabled, harness, undefined, told),
    "packdeck.agents.toggleMany": ({ items }: { items: Array<AgentSwitch & { expect?: string }> }) =>
      engine.toggleAgentsMany(items.map(({ told, ...item }) => ({ ...item, told: told ?? (item.harness && item.expect === undefined ? [item.harness] : undefined) }))),
    "packdeck.agents.read": ({ id }: { id: string }) => whileShowing(() => engine.readAgent(id), engine.emptiedAgentFolders()),
    "packdeck.nativePlugins.list": () => engine.nativePlugins(),
    // Mods are read from every pack and plugin on the disk, so they are a request of their own and no part of a snapshot.
    "packdeck.mods.list": () => {
      const { mods, unseen } = whileShowing(() => engine.mods(), engine.emptiedAgentFolders());
      return { mods: mods.map(shownMod), unseen: unseen.map(({ warning }) => warning) };
    },
    "packdeck.instructions.list": () => engine.instructions(),
    "packdeck.mcp.list": ({ harness, sourceKind, transport }: { harness?: HarnessId; sourceKind?: "installed" | "library"; transport?: "stdio" | "http" | "sse" | "unknown" } = {}) =>
      engine.mcpServers({ ...(harness ? { harness } : {}), ...(sourceKind ? { sourceKind } : {}), ...(transport ? { transport } : {}) }),
    "packdeck.mcp.read": ({ id }: { id: string }) => {
      const read = engine.readMcpServer(id);
      return { ...read, mcp: { ...read.mcp, reach: mcpReach(read.mcp) } };
    },
    "packdeck.mcp.toggle": ({ id, enabled, harness, approvalHash }: { id: string; enabled: boolean; harness?: HarnessId; approvalHash?: string }) =>
      engine.toggleMcpServer(id, enabled, harness, approvalHash),
    "packdeck.mcp.toggleMany": ({ items }: { items: Array<{ expect?: string; id: string; enabled: boolean; harness?: HarnessId; approvalHash?: string }> }) =>
      engine.toggleMcpServersMany(items),
    "packdeck.commands.list": ({ harness, sourceKind }: { harness?: HarnessId; sourceKind?: "installed" | "library" } = {}) =>
      engine.commands({ ...(harness ? { harness } : {}), ...(sourceKind ? { sourceKind } : {}) }),
    "packdeck.commands.read": ({ id }: { id: string }) => engine.readCommand(id),
    "packdeck.commands.toggle": ({ id, enabled }: { id: string; enabled: boolean }) =>
      engine.toggleCommand(id, enabled),
    "packdeck.commands.toggleMany": ({ items }: { items: Array<{ expect?: string; id: string; enabled: boolean }> }) =>
      engine.toggleCommandsMany(items),
    "packdeck.terminal.preview": (input: TerminalLaunchPreviewInput) => engine.previewTerminalLaunch(input),
    // Before a profile command is copied, the files it reads have to be there.
    "packdeck.terminal.prepare": ({ name, harness, cwd }: { name: string; harness: string; cwd: string }) => {
      if (typeof name !== "string" || typeof harness !== "string" || typeof cwd !== "string") throw new PackdeckError("packdeck.terminal.prepare needs a profile name, an agent and a folder");
      return engine.prepareProfileTerminal(name, harness, cwd);
    },
    "packdeck.terminal.launch": (input: TerminalLaunchRunInput) => {
      if (typeof input?.previewHash !== "string" || !PREVIEW_HASH_RE.test(input.previewHash)) {
        throw new PackdeckError("packdeck.terminal.launch requires the exact 64-character previewHash returned by packdeck.terminal.preview");
      }
      return engine.launchTerminalTest({ ...input, confirmed: true });
    },
    // Always return redacted summaries over IPC so raw command, launch, and writes stay strictly in the interactive CLI.
    "packdeck.parts": ({ profile }: { profile?: string } = {}) => whileShowing(() => engine.parts(profile, { summary: true })),
    "packdeck.part.allow": ({ id, hash }: { id: string; hash: string }) => {
      if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) {
        throw new PackdeckError("packdeck.part.allow requires the exact 64-character SHA-256 hash shown to the user");
      }
      return engine.allowPart(id, hash);
    },
    "packdeck.part.deny": ({ id }: { id: string }) => engine.denyPart(id),
    "packdeck.pack.review": ({ packId }: { packId: string }) => engine.packReview(packId),
    "packdeck.pack.allow": ({ packId, shown, picked }: PackDecision) => engine.allowPack(...packDecision(packId, shown, picked)),
    "packdeck.pack.refuse": ({ packId, shown, picked }: PackDecision) => engine.refusePack(...packDecision(packId, shown, picked)),
    "packdeck.pack.remove": ({ pack }: { pack: string }) => { const effects = engine.removePack(pack); return { removed: true, effects }; },
    "packdeck.fingerprint": () => engine.fingerprint(),
    "packdeck.profile.switch": ({ name, enabled }: { name: string; enabled: boolean }) => enabled ? engine.on(name) : engine.off(name),
    "packdeck.profile.allOff": () => engine.allProfilesOff(),
    "packdeck.profile.use": ({ name, exclusive }: { name: string; exclusive?: boolean }) =>
      engine.useProfile(name, { exclusive: exclusive !== false }),
    "packdeck.profile.previewed": ({ name, scope }: { name: string; scope: string }) => { engine.markProfilePreviewed(name, scope); return { remembered: true }; },
    "packdeck.profile.switchPreviewed": ({ name, enabled, exclusive }: { name: string; enabled?: boolean; exclusive?: boolean }) =>
      engine.switchPreviewed({ name, enabled: enabled === true, exclusive: exclusive === true }),
    // The part of the snapshot the tray menu draws, without the scan of every agent folder.
    "packdeck.tray.state": () => {
      const { profiles, profilesError, clashes } = engine.status();
      let bindings: ReturnType<typeof engine.bindings> = [];
      try { bindings = engine.bindings(); } catch { /* the window's Profiles screen names a damaged bindings file */ }
      return { profiles, clashes, bindings, ...(profilesError ? { profilesError } : {}) };
    },
    // Whether stopping this process now would cut off nothing: no Send, sign-in, import or test runs, and no program
    // whose stop went unconfirmed waits to be told at the quit.
    "packdeck.idle": () => sends.size === 0 && !signIns.running() && !imports.running() && unconfirmed === null,
    "packdeck.bindings.list": () => engine.bindings(),
    "packdeck.bindings.set": ({ profile, directory }: { profile: string; directory: string }) =>
      engine.bindFolder(directory, profile),
    "packdeck.bindings.remove": ({ directory }: { directory: string }) =>
      engine.unbindFolder(directory),
    "packdeck.bindings.resolve": ({ directory }: { directory: string }) =>
      engine.resolveBinding(directory),
    "packdeck.pack.switch": ({ pack, enabled }: { pack: string; enabled: boolean }) => engine.packSwitch(pack, enabled),
    "packdeck.pack.allOff": () => engine.allPacksOff(),
    "packdeck.skill.switch": ({ name, enabled, pack }: { name: string; enabled: boolean; pack: string }) => engine.skillSwitch(name, enabled, pack),
    "packdeck.skill.switchMany": ({ items }: { items: Array<{ expect?: string; name: string; enabled: boolean; packId: string; harness?: HarnessId }> }) =>
      engine.skillSwitchMany(items, true),
    "packdeck.setting": ({ enabled }: { enabled: boolean }) => engine.setSingleSkillSwitch(enabled),
    "packdeck.setting.packUpdates": ({ enabled }: { enabled: boolean }) => engine.setPackUpdates(enabled),
    "packdeck.update": ({ id }: { id: string }) => engine.update(id),
    "packdeck.setting.batchLibrary": ({ enabled }: { enabled: boolean }) => engine.setBatchLibrarySwitch(enabled),
    "packdeck.setting.withdrawBeforeRemoval": ({ enabled }: { enabled: boolean }) => engine.setWithdrawBeforeRemoval(enabled),
    "packdeck.setting.packageRunners": ({ enabled }: { enabled: boolean }) => engine.setPackageRunners(enabled === true),
    "packdeck.setting.liveReply": ({ place }: { place: "thread" | "tab" }) => engine.setLiveReply(place),
    "packdeck.setting.loadoutView": ({ enabled }: { enabled: boolean }) => engine.setLoadoutView(Boolean(enabled)),
    "packdeck.setting.agentDraftSave": ({ mode }: { mode: "app" | "typed-name" }) => engine.setAgentDraftSave(mode),
    "packdeck.setting.askPanel": ({ place }: { place: "dock" | "studio" }) => engine.setAskPanel(place),
    "packdeck.setting.grokDedupe": ({ mode }: { mode: "smart-omission" | "disable-compat" }) => engine.setGrokDedupeMode(mode),
    "packdeck.dedupe": ({ fix, verifyGrok }: { fix?: boolean; verifyGrok?: boolean } = {}) => engine.dedupe({ fix, verifyGrok }),
    "packdeck.loadout": ({ workspaceDir, pendingReloads }: { workspaceDir?: string; pendingReloads?: string[] } = {}) =>
      reads.during(() => engine.loadout({
        ...(typeof workspaceDir === "string" && workspaceDir.trim() ? { workspaceDir } : {}),
        ...(Array.isArray(pendingReloads) ? { pendingReloads: pendingReloads.filter((item): item is string => typeof item === "string") } : {}),
      }), { partial: true }),
    // The one read of the doctor's report and the blind spots, for every screen that shows either. folders: false leaves
    // out what the doctor finds in the agents' folders, for a screen that shows none of it.
    "packdeck.doctor": ({ folders }: { folders?: boolean } = {}) =>
      reads.during(() => engine.health({ folders: folders !== false }), { partial: true }),
    "packdeck.read": ({ pack, skill, file, relativePath, studioKey }: { pack: string; skill: string; studioKey?: string; file?: string; relativePath?: string }) =>
      withSkillDetails(engine.read(pack, skill, file, relativePath, studioKey), file),
    "packdeck.restore.plan": ({ scope }: { scope?: RestoreScope } = {}) => engine.restorePlan(scope),
    // expect is the list the window showed: Restore puts nothing back once it would do anything else.
    "packdeck.restore": ({ expect, scope }: { expect?: string; scope?: RestoreScope } = {}) => {
      let leftovers: RestoreLeftoverDetail | undefined;
      const effects = engine.restore(true, {
        ...(expect === undefined ? {} : { expect }),
        ...(scope === undefined ? {} : { scope }),
        leftovers: (detail) => { leftovers = detail; },
      });
      return { restored: true, effects, ...(leftovers ? { leftovers } : {}) };
    },
    // Drafts: build with AI, review a link or folder, mix profiles, and save. A reply is the pasted text, parsed
    // strictly by the engine. Each draft staged here gets a thread that keeps its requests and replies.
    "packdeck.draft.build": ({ text, agents, kind }: { text: string; agents: string[]; kind: string }) => {
      const draft = engine.stageBuild(text, agents ?? [], kind);
      engine.threads.create(draft.id, "build", text.trim().split(/\r?\n/)[0] ?? "");
      return draft;
    },
    // Improve and Fork start a thread on a copy of an existing skill, so the original is never written.
    "packdeck.draft.improve": ({ pack, skill, relativePath, studioKey, mode, name }: { pack: string; skill: string; relativePath?: string; studioKey?: string; mode: "improve" | "fork"; name?: string }) => {
      const draft = engine.stageImprove({ pack, skill, relativePath, studioKey, mode, name });
      engine.threads.create(draft.id, "build", `${mode === "fork" ? "Fork" : "Improve"} ${skill}`);
      engine.threads.add(draft.id, { role: "event", text: `Copied ${skill} to ${draft.preview?.name ?? "a new skill"}; the original is untouched` });
      return draft;
    },
    "packdeck.draft.diff": ({ id, hash }: { id: string; hash?: string }) => engine.improveDiff(id, hash),
    // Read-only request preview for Create (build or mix), so opening the request writes no draft to disk.
    "packdeck.create.preview": ({ text, agents, kind, name, profiles }: { text: string; agents?: string[]; kind: "skill" | "plugin" | "mix"; name?: string; profiles?: string[] }) => {
      if (kind === "mix") {
        const request = engine.previewMixRequest(name ?? "", profiles ?? [], text);
        return {
          ...request,
          sendable: sendableAgents({ prompt: request.prompt.id, draft: "mix", copied: false }),
          ...sendNotes(request.prompt.id, "mix", false),
        };
      }
      const request = engine.previewBuildRequest(text, agents ?? [], kind);
      return {
        ...request,
        sendable: sendableAgents({ prompt: request.prompt.id, draft: "build", copied: false }),
        ...sendNotes(request.prompt.id, "build", false),
      };
    },
    // The Library Organizer: one request of names, short descriptions, tags and fingerprints, shown whole before it
    // is copied or sent. Nothing changes until the person applies the tags they pick.
    "packdeck.organize.request": async ({ page }: { page?: number } = {}) => { const request = await engine.organizerRequest(page ?? 0); return { ...request, sendable: request.skills === 0 ? [] : sendableAgents({ prompt: "organize", draft: "organize" }), ...sendNotes("organize", "organize") }; },
    "packdeck.organize.check": ({ reply, request, page, snapshot }: { reply: unknown; request: string; page?: number; snapshot: string }) => engine.organizerCheck(reply, request, page ?? 0, needSnapshot(snapshot)),
    "packdeck.organize.send": async ({ agent, request, page, snapshot, model, send }: { agent: string; request: string; page?: number; snapshot: string; model?: string; send?: string }) => {
      const checkedSnapshot = needSnapshot(snapshot);
      const label = AGENT_LABELS[agent as AgentId] ?? agent;
      const active = beginNamedSend(send, { target: "organizer", scope: "organizer", title: "Library organizer", request, kind: "", label, model: model ?? defaultRouteModel(agent), organizer: { snapshot: checkedSnapshot, page: page ?? 0 } });
      let outcome: SendOutcome = { status: "failed", message: "Send stopped" };
      try {
        const result = await tracked("packdeck.organize.send", { agent }, (signal) => engine.organizerSend({ agent, sha256: request, snapshot: checkedSnapshot, page, model, signal, onStage: (stage) => { if (send !== undefined) stages.set(send, stage); } }), send);
        outcome = { status: "checked", label, value: { reply: result.reply, ...(result.warning ? { warning: result.warning } : {}) } };
        return result;
      } catch (error) {
        const base = cancelledOutcome(active, error);
        outcome = base.status === "failed" && /library changed/.test(base.message) ? { ...base, stale: true } : base;
        throw error;
      } finally {
        if (send !== undefined) stages.delete(send);
        endNamedSend(send, outcome);
      }
    },
    // Ask: a private conversation that remembers. Each question is a request shown whole before it is copied or sent.
    "packdeck.routes.recent": async () => {
      const [ask, organizer] = await Promise.allSettled([engine.conversations.routeUses(), Promise.resolve().then(engine.organizerRouteUses)]);
      return [...(ask.status === "fulfilled" ? ask.value : []), ...(organizer.status === "fulfilled" ? organizer.value : [])];
    },
    "packdeck.ask.list": () => engine.conversations.list(),
    "packdeck.ask.get": ({ id }: { id: string }) => engine.conversations.get(id),
    "packdeck.ask.forget": ({ id }: { id: string }) => engine.conversations.forget(id),
    "packdeck.ask.delete": ({ id }: { id: string }) => engine.conversations.remove(id),
    "packdeck.ask.request": async (input: AskInput) => {
      const { targets: _, ...shown } = await engine.converseRequest(askInput(input));
      return { ...shown, sendable: sendableAgents({ prompt: "converse", draft: "converse" }), ...sendNotes("converse", "converse") };
    },
    "packdeck.ask.suggestion": (input: Parameters<typeof engine.converseSuggestion>[0]) => engine.converseSuggestion(input),
    "packdeck.ask.reply": ({ request, reply, ...input }: AskInput & { request: string; reply: unknown }) =>
      checkAskPreview(() => engine.converseReply({ ...askInput(input), sha256: request, reply })),
    "packdeck.ask.send": async ({ agent, request, model, send, ...input }: AskInput & { agent: string; request: string; model?: string; send?: string }) => {
      const label = AGENT_LABELS[agent as AgentId] ?? agent;
      const active = beginNamedSend(send, { target: "ask", scope: "ask", title: "Ask", request, kind: "", label, model: model ?? defaultRouteModel(agent), conversation: input.conversation ?? null });
      let outcome: SendOutcome = { status: "failed", message: "Send stopped" };
      try {
        const result = await checkAskPreview(() => tracked("packdeck.ask.send", { agent }, (signal) => engine.converseSend({ ...askInput(input), agent, sha256: request, model, signal, onStage: (stage) => { if (send !== undefined) stages.set(send, stage); } }), send));
        outcome = "status" in result
          ? { status: "stale-preview", message: result.message }
          : { status: "checked", label, value: result.conversation };
        return result;
      } catch (error) {
        outcome = cancelledOutcome(active, error);
        throw error;
      } finally {
        if (send !== undefined) stages.delete(send);
        endNamedSend(send, outcome);
      }
    },
    // Ask Packdeck: each message is a change-plan request shown whole before it is copied or sent. A reply's change set
    // changes nothing until the person presses Apply on the check they were shown.
    "packdeck.plan.request": async (input: { conversation?: string | null; text: string }) => {
      const shown = await engine.changePlanRequest(planInput(input));
      return { ...shown, sendable: sendableAgents({ prompt: "change-plan", draft: "change-plan" }), ...sendNotes("change-plan", "change-plan") };
    },
    "packdeck.plan.reply": ({ request, reply, ...input }: { conversation?: string | null; text: string; request: string; reply: unknown }) =>
      checkAskPreview(() => engine.changePlanReply({ ...planInput(input), sha256: request, reply })),
    "packdeck.plan.send": async ({ agent, request, model, send, ...input }: { conversation?: string | null; text: string; agent: string; request: string; model?: string; send?: string }) => {
      const label = AGENT_LABELS[agent as AgentId] ?? agent;
      const active = beginNamedSend(send, { target: "plan", scope: "plan", title: "Ask Packdeck", request, kind: "", label, model: model ?? defaultRouteModel(agent), conversation: input.conversation ?? null });
      let outcome: SendOutcome = { status: "failed", message: "Send stopped" };
      try {
        const result = await checkAskPreview(() => tracked("packdeck.plan.send", { agent }, (signal) => engine.changePlanSend({ ...planInput(input), agent, sha256: request, model, signal, onStage: (stage) => { if (send !== undefined) stages.set(send, stage); } }), send));
        outcome = "status" in result
          ? { status: "stale-preview", message: result.message }
          : { status: "checked", label, value: result.conversation };
        return result;
      } catch (error) {
        outcome = cancelledOutcome(active, error);
        throw error;
      } finally {
        if (send !== undefined) stages.delete(send);
        endNamedSend(send, outcome);
      }
    },
    "packdeck.plan.check": async (input: { conversation: string; message: number }) => withClashNote(await engine.changePlanCheck(input)),
    "packdeck.plan.decide": (input: { conversation: string; message: number; decision: "apply" | "discard"; digest?: string }) => engine.changePlanDecide(input),
    "packdeck.plan.undo": (input: { conversation: string; message: number }) => engine.changePlanUndo(input),
    "packdeck.organize.apply": ({ picks, request, page, snapshot }: { picks: Array<{ key: string; add: string[] }>; request: string; page?: number; snapshot: string }) => engine.organizerApply(picks, request, page ?? 0, needSnapshot(snapshot)),
    "packdeck.draft.import": ({ source, entry, parser, destination }: { source: string; entry?: string; parser?: string; destination?: string }) => {
      if (parser === undefined && destination !== undefined) throw new PackdeckError("a destination goes with the parser that named it");
      return imports.start(source, entry, parser === undefined ? undefined : { parser, destination: destination ?? "" });
    },
    // Approved code plugins, and what a route or source parser among them chooses, shown before anything is sent.
    "packdeck.code.list": () => engine.codePlugins(),
    "packdeck.source.choose": ({ source, parser }: { source: string; parser: string }) => tracked("packdeck.source.choose", {}, (signal) => engine.sourceChoice(source, parser, signal)),
    "packdeck.route.choose": ({ id, route, text, fix, review }: { id: string; route: string; text?: string; fix?: boolean; review?: "security" | "compatibility" }) =>
      tracked("packdeck.route.choose", {}, (signal) => engine.routeChoice(id, { route, text, fix, review, signal })),
    "packdeck.draft.wait": ({ id }: { id: string }) => imports.wait(id),
    "packdeck.draft.folder": ({ path }: { path: string }) => {
      // A path typed into the app reaches no shell, so ~ is expanded here as a shell would.
      const draft = engine.stageFolder(/^~[\\/]/.test(path) ? os.homedir() + path.slice(1) : path);
      engine.threads.create(draft.id, "import", packShortName(draft.packId, path));
      return draft;
    },
    "packdeck.draft.mix": ({ name, profiles }: { name: string; profiles: string[] }) => {
      const draft = engine.stageMix(name, profiles ?? []);
      engine.threads.create(draft.id, "mix", `Mix: ${name}`);
      return draft;
    },
    "packdeck.draft.list": () => engine.threads.list(),
    "packdeck.draft.inspect": ({ id }: { id: string }) => engine.inspectDraft(id),
    "packdeck.draft.read": ({ id, file }: { id: string; file?: string }) => withSkillDetails(engine.readDraft(id, file), file),
    "packdeck.draft.request": ({ id, text, fix, revise, review }: { id: string; text?: string; fix?: boolean; revise?: boolean; review?: "security" | "compatibility" }) => {
      engine.threads.ensure(id);
      const request = engine.draftRequest(id, text, { fix, revise, review });
      const ask: RequestAsk = { ...(text === undefined ? {} : { text }), ...(fix ? { fix } : {}), ...(revise ? { revise } : {}), ...(review ? { review } : {}) };
      const kind = engine.threads.get(id)?.kind;
      const copied = kind === "build" && (engine.inspectDraft(id) as { improvedFrom?: unknown }).improvedFrom !== undefined;
      const promptId = (request as { prompt?: { id?: string } })?.prompt?.id;
      const notes = promptId && kind ? sendNotes(promptId, kind, copied) : undefined;
      const message = requestMessage(request, ask, kind, copied, (request as { revision?: string }).revision, notes);
      if (message) engine.threads.add(id, message);
      return notes && request && typeof request === "object" ? { ...request, ...notes } : request;
    },
    "packdeck.draft.validate": ({ id, reply, revise, request, revision, text }: { id: string; reply: unknown; revise?: boolean; request?: string; revision?: string; text?: string }) => keepReply(id, "reply", reply, () => {
      return revise === true ? engine.validateDraft(id, reply, { marked: true }, { request, revision, ...(text === undefined ? {} : { text }) }) : engine.validateDraft(id, reply, {});
    }),
    "packdeck.draft.check": ({ id, review }: { id: string; review?: { kind: "security" | "compatibility"; reply: unknown } }) => {
      if (review) return keepReply(id, review.kind, review.reply, () => engine.check(id, review));
      engine.threads.ensure(id);
      return engine.check(id);
    },
    // The app's Save is a person's click, so it confirms an agent-made build draft as the person.
    "packdeck.draft.confirm": ({ id, hash }: { id: string; hash?: string }) => {
      // Started before the step, as a saved draft is gone and no longer names its kind and title.
      engine.threads.ensure(id);
      const saved = engine.confirmDraft(id, { person: true, via: "app", ...(hash === undefined ? {} : { hash }) }) as { id?: string; name?: string };
      engine.threads.close(id, "saved", saved.id ? `Saved to the library as ${saved.id}` : `Saved as profile ${saved.name ?? ""}`);
      return saved;
    },
    "packdeck.draft.cancel": ({ id }: { id: string }) => {
      const cancelled = engine.cancelDraft(id);
      engine.threads.close(id, "cancelled", "Cancelled");
      return cancelled;
    },
    "packdeck.thread.get": ({ id }: { id: string }) => engine.threads.get(id),
    // Deleting a thread also cancels its draft, so nothing of it stays behind.
    "packdeck.thread.delete": ({ id }: { id: string }) => {
      try { engine.cancelDraft(id); } catch { /* the draft is already gone */ }
      engine.threads.remove(id);
      return { deleted: true };
    },
    "packdeck.prompts": ({ id }: { id?: string } = {}) => engine.prompts(id),
    // Asks the installed Claude Code, so a quit stops it as it stops a Send.
    "packdeck.routes": () => tracked("packdeck.routes", {}, (signal) => engine.routes(signal)),
    "packdeck.account.list": () => engine.accounts(),
    "packdeck.account.disconnect": ({ id }: { id: string }) => engine.disconnect(id),
    // Starts a sign-in and answers with its first event: the ChatGPT link or the Grok device code.
    "packdeck.account.connect": ({ route }: { route: string }) => signIns.start(route),
    "packdeck.account.connect.paste": ({ session, address }: { session: string; address: string }) => signIns.paste(session, address),
    "packdeck.account.connect.wait": ({ session }: { session: string }) => signIns.wait(session),
    "packdeck.account.connect.cancel": ({ session }: { session: string }) => signIns.cancel(session),
    // The same text, fix or review as packdeck.draft.request, which render the request again for its sha256. send
    // names the Send for packdeck.send.cancel and packdeck.send.status. The reply is kept on the thread as a pasted
    // one is, taken or refused, and an event notes the Send and how it ended; a checked Send's event names its route,
    // which the draft list reads as the route used last.
    "packdeck.send": async ({ id, agent, route, destination, request, revision, text, fix, revise, review, model, send }: { id: string; agent?: string; route?: string; destination?: string; request: string; revision?: string; text?: string; fix?: boolean; revise?: boolean; review?: "security" | "compatibility"; model?: string; send?: string }) => {
      engine.threads.ensure(id);
      const thread = engine.threads.get(id);
      const matchedRequest = thread?.messages.find((item) => item.role === "request" && item.sha256 === request);
      let label = route ?? AGENT_LABELS[agent as AgentId] ?? agent ?? "AI";
      const kind: ReplyKind = review ?? "reply";
      const requestKind = matchedRequest?.role === "request" ? matchedRequest.kind : (review ?? (fix ? "fix" : revise ? "revise" : thread?.kind ?? ""));
      const title = thread?.title || (thread?.kind === "build" ? "Build" : thread?.kind === "import" ? "Review" : thread?.kind === "mix" ? "Mix" : "");
      let reply: string | null = null;
      const live = liveText(SEND_OUTPUT_BYTES);
      if (send !== undefined) lives.set(send, live);
      const active = beginNamedSend(send, { target: id, scope: "draft", title, request, kind: requestKind, label, model: model ?? defaultRouteModel(agent) });
      let outcome: SendOutcome = { status: "failed", message: "Send stopped" };
      try {
        const result = await tracked("packdeck.send", { agent, route }, (signal) => engine.send(id, {
          agent, route, destination, sha256: request, revision, text, fix, revise, review, model, signal,
          onStage: (stage) => { if (send !== undefined) stages.set(send, stage); },
          onReply: (text) => { reply = text; },
          onText: live.push,
          onCap: live.capReply,
          // Without a name for the Send there is nowhere to show a question, so the Send stops at the first one.
          onPermission: send === undefined ? undefined : (ask, over) => askThroughPanel(send, id, ask, over),
        }), send);
        engine.threads.add(id, { role: "reply", kind, text: reply ?? "", accepted: true, ...(live.thinking() ? { thinking: live.thinking() } : {}) });
        if (route !== undefined) label = result.send.route === "claude-code" ? AGENT_LABELS.claude : AGENT_LABELS.codex;
        engine.threads.add(id, { role: "event", text: `Sent to ${label} (${result.send.model})${route === undefined ? "" : `, chosen by ${route}`}; the reply was checked`, route: result.send.route });
        outcome = { status: "checked", label };
        return result;
      } catch (error) {
        // A Send that stopped after the route had written some of its reply keeps that text, marked never checked.
        // A code route withholds onReply when the wrong model answered or plugin approval was withdrawn, so its
        // partial live text is never written to thread history either.
        if (reply !== null) engine.threads.add(id, { role: "reply", kind, text: reply, accepted: false, error: failure(error), ...(live.thinking() ? { thinking: live.thinking() } : {}) });
        else if (route === undefined && (live.reply() || live.thinking())) engine.threads.add(id, { role: "reply", kind, text: live.reply(), accepted: false, partial: true, error: failure(error), ...(live.thinking() ? { thinking: live.thinking() } : {}) });
        engine.threads.add(id, { role: "event", text: `Send to ${label} stopped: ${failure(error)}` });
        outcome = cancelledOutcome(active, error);
        throw error;
      } finally {
        if (send !== undefined) { stages.delete(send); lives.delete(send); }
        endNamedSend(send, outcome);
      }
    },
    "packdeck.send.list": (): ActiveSend[] => [...activeSends.entries()].map(([send, entry]) => {
      const read = lives.get(send)?.read({ reply: 0, thinking: 0 });
      const asked = permissions.get(send);
      return {
        send,
        target: entry.target,
        scope: entry.scope,
        title: entry.title,
        request: entry.request,
        kind: entry.kind,
        label: entry.label,
        model: entry.model,
        startedAt: entry.startedAt,
        cancelling: entry.cancelling,
        stage: stages.get(send) ?? null,
        permission: asked ? { number: asked.number, ...asked.ask } : null,
        reply: read?.reply ?? "",
        thinking: read?.thinking ?? "",
        end: read?.end ?? { reply: 0, thinking: 0 },
        ...(entry.conversation !== undefined ? { conversation: entry.conversation } : {}),
        ...(entry.organizer !== undefined ? { organizer: entry.organizer } : {}),
      };
    }),
    "packdeck.send.cancel": ({ send }: { send: string }) => {
      const active = activeSends.get(send);
      if (active && !active.cancelling) {
        active.cancelling = true;
        reportSends();
      }
      const controller = named.get(send);
      controller?.abort();
      return { cancelled: controller !== undefined };
    },
    // since names how much of the reply and of the thinking an earlier answer already carried, so each answer holds
    // only what is new; end is what to pass next.
    "packdeck.send.status": ({ send, since }: { send: string; since?: { reply?: number; thinking?: number } }) => {
      const running = activeSends.has(send);
      const read = lives.get(send)?.read(since);
      const asked = permissions.get(send);
      const finished = !running ? finishedSends.get(send)?.outcome : undefined;
      return {
        running,
        cancelling: activeSends.get(send)?.cancelling ?? false,
        stage: stages.get(send) ?? null,
        permission: asked ? { number: asked.number, ...asked.ask } : null,
        reply: read?.reply ?? "",
        thinking: read?.thinking ?? "",
        end: read?.end ?? { reply: since?.reply ?? 0, thinking: since?.thinking ?? 0 },
        replyBytes: read?.replyBytes ?? 0,
        thinkingBytes: read?.thinkingBytes ?? 0,
        ...(finished ? { outcome: finished } : {}),
      };
    },
    // The person's answer to the question the status shows. number names that question, so a click that arrives
    // after it was replaced answers nothing.
    "packdeck.send.permission": ({ send, number, option }: { send: string; number: number; option: string | null }) => {
      const asked = permissions.get(send);
      if (asked?.number !== number) return { answered: false };
      asked.answer(option);
      return { answered: true };
    },
    // Asked when the app quits: a Send, sign-in or import stops at once and applies nothing. The answer comes only
    // after each has finished stopping, so the quit never ends one halfway through writing an account or
    // draft; settings changes, which must not be cut off, keep the quit waiting on their own. When Packdeck
    // could not confirm that a program one of them started has stopped, now or earlier, the answer is that error.
    "packdeck.stop-ai": async () => {
      for (const controller of sends.keys()) controller.abort();
      await Promise.allSettled([...sends.values(), signIns.stopAll(), imports.stopAll()]);
      if (unconfirmed) throw unconfirmed;
      return { stopped: true };
    },
  };
}
