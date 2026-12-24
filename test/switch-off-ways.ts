import path from "node:path";
import type { openEngine } from "../src/engine.ts";

type Report = { effects: string[] };

// Every way Packdeck has to switch off skills in one agent's skills folder. Each is given by its path in that folder and
// named like its own folder. alone switches one skill, and with anyway says that the person saw what that does to a skill
// that links to another; together switches the given ones or, for a pack and for all, every one. packdeck skill off with
// several names is not among them: it stops when one of them cannot be switched (skill-switch-flags-formal.test.ts).
export function switchOffWays(engine: ReturnType<typeof openEngine>, packId: string, harness: "cursor") {
  const item = (at: string) => ({ packId, relativePath: at });
  const name = (at: string) => path.posix.basename(at);
  const alone: Record<string, (at: string, anyway?: boolean) => Report> = {
    "the skill's switch": (at, anyway) => engine.toggleInstalledSkill({ ...item(at), enabled: false, anyway }),
    "the switch for one agent": (at, anyway) => engine.toggleInstalledSkill({ ...item(at), harness, enabled: false, anyway }),
    "skill off": (at, anyway) => engine.skillSwitch(name(at), false, packId, { anyway }),
    "skill off --harness": (at, anyway) => engine.skillSwitch(name(at), false, packId, { harness, anyway }),
    "skill off --harness all": (at, anyway) => engine.toggleInstalledMany({ names: [name(at)], pack: packId, harness: "all", enabled: false, anyway }),
    "a switch by path": (at, anyway) => engine.skillSwitchMany([{ ...item(at), name: name(at), enabled: false, anyway }]),
  };
  const together: Record<string, (all: string[]) => Report> = {
    "Disable for the selected skills": (all) => engine.toggleInstalledMany({ items: all.map(item), enabled: false }),
    "Disable for one agent": (all) => engine.toggleInstalledMany({ items: all.map((at) => ({ ...item(at), harness })), enabled: false }),
    "pack off": () => engine.packSwitch(packId, false),
    "Turn off all skills": () => engine.allPacksOff(),
  };
  return { alone, together };
}
