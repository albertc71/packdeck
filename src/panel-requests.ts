import { createPanelApi } from "./panel-api.ts";

type PanelApi = ReturnType<typeof createPanelApi>;

export function createPanelRequests(api: PanelApi) {
  return {
    "packdeck.snapshot": () => api.snapshot(),
    "packdeck.add": ({ source, folders }: { source: string; folders: string[] }) => api.add(source, folders),
    "packdeck.scan": () => api.scan(),
    "packdeck.profile.create": ({ name }: { name: string }) => api.createProfile(name),
    "packdeck.profile.add": ({ name, pack, skill }: { name: string; pack: string; skill?: string }) => api.addToProfile(name, pack, skill),
    "packdeck.profile.remove": ({ name, pack, skill }: { name: string; pack: string; skill?: string }) => api.removeFromProfile(name, pack, skill),
    "packdeck.pack.remove": ({ pack }: { pack: string }) => api.removePack(pack),
    "packdeck.fingerprint": () => api.fingerprint(),
    "packdeck.profile.switch": ({ name, enabled }: { name: string; enabled: boolean }) => api.profileSwitch(name, enabled),
    "packdeck.skill.switch": ({ name, enabled, pack }: { name: string; enabled: boolean; pack: string }) => api.skillSwitch(name, enabled, pack),
    "packdeck.setting": ({ enabled }: { enabled: boolean }) => api.singleSkillSwitch(enabled),
    "packdeck.read": ({ pack, skill, file }: { pack: string; skill: string; file?: string }) => api.read(pack, skill, file),
    "packdeck.restore": () => api.restore(),
  };
}
