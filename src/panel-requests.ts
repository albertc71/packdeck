import { engineFromEnv } from "./engine.ts";
import { EFFECTS } from "./apply.ts";
import { PackdeckError } from "./store.ts";
import type { SignInEvent } from "./sign-in.ts";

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
    cancelAll() {
      for (const session of sessions.values()) session.controller.abort();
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
  const sends = new Set<AbortController>();
  return {
    "packdeck.snapshot": () => ({ packs: engine.list().packs, ...engine.status() }),
    "packdeck.add": ({ source, folders }: { source: string; folders: string[] }) => engine.add(source, folders),
    "packdeck.scan": () => engine.scan(),
    "packdeck.profile.create": ({ name }: { name: string }) => engine.createProfile(name),
    "packdeck.profile.add": ({ name, pack, skill }: { name: string; pack: string; skill?: string }) => engine.addToProfile(name, pack, skill),
    "packdeck.profile.remove": ({ name, pack, skill }: { name: string; pack: string; skill?: string }) => engine.removeFromProfile(name, pack, skill),
    "packdeck.pack.remove": ({ pack }: { pack: string }) => { engine.removePack(pack); return { removed: true }; },
    "packdeck.fingerprint": () => engine.fingerprint(),
    "packdeck.profile.switch": ({ name, enabled }: { name: string; enabled: boolean }) => enabled ? engine.on(name) : engine.off(name),
    "packdeck.skill.switch": ({ name, enabled, pack }: { name: string; enabled: boolean; pack: string }) => engine.skillSwitch(name, enabled, pack),
    "packdeck.setting": ({ enabled }: { enabled: boolean }) => engine.setSingleSkillSwitch(enabled),
    "packdeck.read": ({ pack, skill, file }: { pack: string; skill: string; file?: string }) => engine.read(pack, skill, file),
    "packdeck.restore": () => { engine.restore(); return { restored: true, effects: EFFECTS }; },
    "packdeck.routes": () => engine.routes(),
    "packdeck.account.list": () => engine.accounts(),
    "packdeck.account.disconnect": ({ id }: { id: string }) => engine.disconnect(id),
    // Starts a sign-in and answers with its first event: the ChatGPT link or the Grok device code.
    "packdeck.account.connect": ({ route }: { route: string }) => signIns.start(route),
    "packdeck.account.connect.paste": ({ session, address }: { session: string; address: string }) => signIns.paste(session, address),
    "packdeck.account.connect.wait": ({ session }: { session: string }) => signIns.wait(session),
    "packdeck.account.connect.cancel": ({ session }: { session: string }) => signIns.cancel(session),
    "packdeck.send": async ({ id, agent, request, text, model }: { id: string; agent: string; request: string; text: string; model?: string }) => {
      const controller = new AbortController();
      sends.add(controller);
      try {
        return await engine.send(id, { agent, sha256: request, text, model, signal: controller.signal });
      } finally {
        sends.delete(controller);
      }
    },
    // Asked when the app quits: a Send or sign-in stops at once and applies nothing, so only settings
    // changes, which must not be cut off, keep the quit waiting.
    "packdeck.stop-ai": () => {
      for (const controller of sends) controller.abort();
      signIns.cancelAll();
      return { stopped: true };
    },
  };
}
