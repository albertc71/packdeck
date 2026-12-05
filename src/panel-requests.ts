import { engineFromEnv } from "./engine.ts";
import { EFFECTS } from "./apply.ts";
import { PackdeckError, StopNotConfirmed } from "./store.ts";
import type { SignInEvent } from "./sign-in.ts";
import type { HarnessId } from "./types.ts";

type Engine = ReturnType<typeof engineFromEnv>;

// The panel asks in single requests, so a sign-in is a session: start answers with the link or device code,
// paste hands over an address from the browser, wait answers once the account is saved, cancel stops it.
function signInSessions(engine: Engine) {
  const sessions = new Map<string, { controller: AbortController; done: Promise<unknown>; paste: (address: string) => void }>();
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
        done.catch(reject).finally(() => setTimeout(() => sessions.delete(session), 60_000).unref());
        sessions.set(session, { controller, done, paste: (address) => paste(address) });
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
    cancel(id: string) {
      find(id).controller.abort();
      return { cancelled: true };
    },
  };
}

export function createPanelRequests(engine = engineFromEnv()) {
  const signIns = signInSessions(engine);
  const sends = new Map<AbortController, Promise<unknown>>();
  async function tracked<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const running = work(controller.signal);
    // Kept for the quit: an error saying a program may still run, and nothing else.
    sends.set(controller, running.then(() => undefined, (error) => (error instanceof StopNotConfirmed ? error : undefined)));
    try {
      return await running;
    } finally {
      sends.delete(controller);
    }
  }
  return {
    "packdeck.snapshot": () => {
      const installed = engine.installed();
      return { packs: engine.list().packs, installed, ...engine.status() };
    },
    "packdeck.add": ({ source, folders }: { source: string; folders: string[] }) => engine.add(source, folders),
    "packdeck.scan": () => engine.scan(),
    "packdeck.installed.toggle": ({ pack, path, harness, enabled }: { pack: string; path: string; harness?: HarnessId | "all"; enabled: boolean }) =>
      engine.toggleInstalledSkill({ packId: pack, relativePath: path, harness, enabled }),
    "packdeck.installed.toggleMany": ({ items, enabled }: { items: Array<{ packId: string; relativePath: string; harness?: HarnessId | "all" }>; enabled: boolean }) =>
      engine.toggleInstalledMany({ items, enabled }),
    "packdeck.customRoot.add": ({ path }: { path: string }) => engine.addCustomSkillRoot(path),
    "packdeck.customRoot.remove": ({ id }: { id: string }) => engine.removeCustomSkillRoot(id),
    "packdeck.profile.create": ({ name }: { name: string }) => engine.createProfile(name),
    "packdeck.profile.add": ({ name, pack, skill, relativePath }: { name: string; pack: string; skill?: string; relativePath?: string }) =>
      engine.addToProfile(name, pack, skill, relativePath),
    "packdeck.profile.addMany": ({ name, items }: { name: string; items: Array<{ packId: string; skillName?: string; relativePath?: string }> }) =>
      engine.addManyToProfile(name, items),
    "packdeck.tags.set": ({ key, tags }: { key: string; tags: string[] }) => engine.setTags(key, tags),
    "packdeck.tags.batch": ({ keys, add, remove, set }: { keys: string[]; add?: string[]; remove?: string[]; set?: string[] }) =>
      engine.batchTags(keys, { add, remove, set }),
    "packdeck.profile.remove": ({ name, pack, skill }: { name: string; pack: string; skill?: string }) => engine.removeFromProfile(name, pack, skill),
    "packdeck.pack.remove": ({ pack }: { pack: string }) => { engine.removePack(pack); return { removed: true }; },
    "packdeck.fingerprint": () => engine.fingerprint(),
    "packdeck.profile.switch": ({ name, enabled }: { name: string; enabled: boolean }) => enabled ? engine.on(name) : engine.off(name),
    "packdeck.profile.allOff": () => engine.allProfilesOff(),
    "packdeck.pack.switch": ({ pack, enabled }: { pack: string; enabled: boolean }) => engine.packSwitch(pack, enabled),
    "packdeck.pack.allOff": () => engine.allPacksOff(),
    "packdeck.skill.switch": ({ name, enabled, pack }: { name: string; enabled: boolean; pack: string }) => engine.skillSwitch(name, enabled, pack),
    "packdeck.skill.switchMany": ({ items }: { items: Array<{ name: string; enabled: boolean; packId: string; harness?: HarnessId }> }) =>
      engine.skillSwitchMany(items),
    "packdeck.setting": ({ enabled }: { enabled: boolean }) => engine.setSingleSkillSwitch(enabled),
    "packdeck.setting.batchLibrary": ({ enabled }: { enabled: boolean }) => engine.setBatchLibrarySwitch(enabled),
    "packdeck.setting.agentDraftSave": ({ mode }: { mode: "app" | "typed-name" }) => engine.setAgentDraftSave(mode),
    "packdeck.read": ({ pack, skill, file, relativePath }: { pack: string; skill: string; file?: string; relativePath?: string }) =>
      engine.read(pack, skill, file, relativePath),
    "packdeck.restore": () => { engine.restore(); return { restored: true, effects: EFFECTS }; },
    // Drafts: build with AI, review and save. A build or fix reply is the pasted text, parsed strictly by the engine.
    "packdeck.draft.build": ({ text, agents, kind }: { text: string; agents: string[]; kind: string }) => engine.stageBuild(text, agents ?? [], kind),
    "packdeck.draft.inspect": ({ id }: { id: string }) => engine.inspectDraft(id),
    "packdeck.draft.request": ({ id, text, fix, review }: { id: string; text?: string; fix?: boolean; review?: "security" | "compatibility" }) => engine.draftRequest(id, text, { fix, review }),
    "packdeck.draft.validate": ({ id, reply }: { id: string; reply: unknown }) => engine.validateDraft(id, reply),
    "packdeck.draft.check": ({ id, review }: { id: string; review?: { kind: "security" | "compatibility"; reply: unknown } }) => engine.check(id, review),
    // The app's Save is a person's click, so it confirms an agent-made build draft as the person.
    "packdeck.draft.confirm": ({ id, hash }: { id: string; hash?: string }) => engine.confirmDraft(id, { person: true, via: "app", ...(hash === undefined ? {} : { hash }) }),
    "packdeck.draft.cancel": ({ id }: { id: string }) => engine.cancelDraft(id),
    "packdeck.prompts": ({ id }: { id?: string } = {}) => engine.prompts(id),
    // Asks the installed Claude Code, so a quit stops it as it stops a Send.
    "packdeck.routes": () => tracked((signal) => engine.routes(signal)),
    "packdeck.account.list": () => engine.accounts(),
    "packdeck.account.disconnect": ({ id }: { id: string }) => engine.disconnect(id),
    // Starts a sign-in and answers with its first event: the ChatGPT link or the Grok device code.
    "packdeck.account.connect": ({ route }: { route: string }) => signIns.start(route),
    "packdeck.account.connect.paste": ({ session, address }: { session: string; address: string }) => signIns.paste(session, address),
    "packdeck.account.connect.wait": ({ session }: { session: string }) => signIns.wait(session),
    "packdeck.account.connect.cancel": ({ session }: { session: string }) => signIns.cancel(session),
    // The same text, fix or review as packdeck.draft.request, which render the request again for its sha256.
    "packdeck.send": ({ id, agent, request, text, fix, review, model }: { id: string; agent: string; request: string; text?: string; fix?: boolean; review?: "security" | "compatibility"; model?: string }) =>
      tracked((signal) => engine.send(id, { agent, sha256: request, text, fix, review, model, signal })),
    // Asked when the app quits: a Send or sign-in stops at once and applies nothing. The answer comes only
    // after each has finished stopping, so the quit never ends one halfway through writing an account or
    // draft; settings changes, which must not be cut off, keep the quit waiting on their own. When Packdeck
    // could not confirm a program it started has stopped, the answer is that error instead.
    "packdeck.stop-ai": async () => {
      for (const controller of sends.keys()) controller.abort();
      const [outcomes] = await Promise.all([Promise.all([...sends.values()]), Promise.allSettled([signIns.stopAll()])]);
      const unconfirmed = outcomes.find((outcome) => outcome !== undefined);
      if (unconfirmed) throw unconfirmed;
      return { stopped: true };
    },
  };
}
