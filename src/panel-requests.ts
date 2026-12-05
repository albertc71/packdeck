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
    start(route: string): Promise<{ session: string; event: SignInEvent }> {
      const session = crypto.randomUUID();
      const controller = new AbortController();
      let paste: (address: string) => void = () => undefined;
      return new Promise((resolve, reject) => {
        let first = true;
        const done = engine.connect(route, {
          signal: controller.signal,
          emit: (event) => {
            if (first && (event.event === "link" || event.event === "device-code")) {
              first = false;
              resolve({ session, event });
            }
          },
          pasted: () => new Promise<string>((give) => { paste = give; }),
        }).then((account) => ({ connected: account.route, account: account.label ?? null }));
        done.catch(reject).finally(() => setTimeout(() => sessions.delete(session), 60_000));
        sessions.set(session, { controller, done, paste: (address) => paste(address) });
      });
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
    "packdeck.send": ({ id, agent, request, text, model }: { id: string; agent: string; request: string; text: string; model?: string }) => engine.send(id, { agent, sha256: request, text, model }),
  };
}
