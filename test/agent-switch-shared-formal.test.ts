// Intent: a fixed bug - packdeck agents off <id> --harness claude moved ~/.claude/agents/reviewer.md to quarantine when
// Grok Build was installed, so Grok Build lost the subagent although only Claude Code was named; the same happened for any
// subagent whose file or folder several agents read. Given --harness, agents on and off must switch the subagent for that
// agent only, or stop, say why and change nothing.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { commandHome } from "./command-home.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const md = (name: string) => `---\nname: ${name}\ndescription: Subagent ${name}.\n---\nDo ${name}.\n`;
const toml = (name: string) => `name = "${name}"\ndescription = "Subagent ${name}."\n`;

// One subagent in every folder Packdeck can switch one in, covering flat markdown, TOML, persona and nested agent.md.
const FILES: Record<string, string> = {
  ".claude/agents/reviewer.md": md("reviewer"),
  ".grok/agents/helper.md": md("helper"),
  ".grok/personas/critic.toml": toml("critic"),
  ".codex/agents/coder.md": md("coder"),
  ".codex/agents/tuner.toml": toml("tuner"),
  ".gemini/config/agents/planner/agent.md": md("planner"),
  ".gemini/config/agents/flat.md": md("flat"),
  ".pi/agent/agents/pi-bot.md": md("pi-bot"),
  ".copilot/agents/triage.agent.md": md("triage"),
  ".kimi/agents/kimi-bot.md": md("kimi-bot"),
  ".kimi-code/agents/kimi-alt.md": md("kimi-alt"),
  ".config/opencode/agents/oc-new.md": md("oc-new"),
  ".config/opencode/agent/oc-old.md": md("oc-old"),
  ".cursor/agents/desk.md": md("desk"),
};

interface WatchFolder {
  path: string;
  acceptToml?: true;
  allowNestedAgentMd?: true;
}

// Where each agent looks for its own subagents, independently of Packdeck's scanner.
const OWN_FOLDERS: Record<string, WatchFolder[]> = {
  claude: [{ path: ".claude/agents" }],
  codex: [{ path: ".codex/agents", acceptToml: true }],
  grok: [{ path: ".grok/agents" }, { path: ".grok/personas", acceptToml: true }],
  antigravity: [{ path: ".gemini/config/agents", allowNestedAgentMd: true }],
  pi: [{ path: ".pi/agent/agents" }],
  copilot: [{ path: ".copilot/agents" }],
  kimi: [{ path: ".kimi/agents" }, { path: ".kimi-code/agents" }],
  opencode: [{ path: ".config/opencode/agents" }, { path: ".config/opencode/agent" }],
  cursor: [{ path: ".cursor/agents" }],
};
const SHARED_FOLDER: WatchFolder = { path: ".agents/agents", allowNestedAgentMd: true };
const ALL_AGENTS = Object.keys(OWN_FOLDERS);

interface Layout {
  files?: Record<string, string>;
  // Each link and what it leads to, made in place of anything there.
  links?: Record<string, string>;
  grokAbsent?: true;
  cursorCompatOff?: true;
  // An empty ~/.grok with writes on record may be a missing drive, so switches must leave it alone.
  grokEmptied?: true;
  // What comes only once every subagent is off, so no saved record knows of it: Grok Build and the links, or its settings.
  later?: "Grok Build" | "its settings";
  // Runs under macOS's rules for file names, which Windows shares.
  ignoresCase?: true;
  // Who reads each subagent that several agents read (or that only another agent reads after compat changed) when moved.
  readers: Record<string, string>;
  cases: { refused: number; switched: number; notListed: number };
}

const EVERY = "claude, codex, antigravity, grok, cursor, copilot, kimi and opencode";
const GROK_SHARED = { "claude reviewer.md": "claude and grok", "cursor desk.md": "cursor and grok" };
const FOLDER_LINKS = {
  ".copilot": ".codex",
  ".pi/agent/agents": ".config/opencode/agents",
  ".kimi/agents": ".gemini/config/agents",
};

const LAYOUTS: Record<string, Layout> = {
  "Grok Build reads Claude Code and Cursor subagents, and most agents the shared folder": {
    files: {
      ".agents/agents/shared.md": md("shared"),
      ".agents/agents/team-dir/agent.md": md("team-dir"),
    },
    readers: { ...GROK_SHARED, "agents shared.md": EVERY, "agents team-dir": EVERY },
    cases: { refused: 76, switched: 52, notListed: 32 },
  },
  "Grok Build is not installed": {
    grokAbsent: true,
    readers: {},
    cases: { refused: 0, switched: 48, notListed: 24 },
  },
  "Grok Build's folder is empty while Packdeck has it on record": {
    grokEmptied: true,
    readers: { ...GROK_SHARED },
    cases: { refused: 8, switched: 40, notListed: 28 },
  },
  "Grok Build turns Cursor subagent compatibility off": {
    files: { ".grok/config.toml": "[compat.claude]\nagents = false\n\n[compat.cursor]\nagents = false\n" },
    cursorCompatOff: true,
    readers: { "claude reviewer.md": "claude and grok" },
    cases: { refused: 6, switched: 54, notListed: 28 },
  },
  "an agent's folder is a link to another's": {
    links: FOLDER_LINKS,
    readers: {
      ...GROK_SHARED,
      "codex coder.md": "codex and copilot",
      "copilot coder.md": "codex and copilot",
      "opencode oc-new.md": "pi and opencode",
      "pi oc-new.md": "pi and opencode",
      "gemini flat.md": "antigravity and kimi",
      "kimi flat.md": "antigravity and kimi",
    },
    cases: { refused: 30, switched: 28, notListed: 25 },
  },
  "one file is a link to another agent's": {
    links: {
      ".copilot/agents/borrowed.md": ".codex/agents/coder.md",
      ".grok/agents/alias.md": ".codex/agents/tuner.toml",
      ".codex/agents/persona-link.toml": ".grok/personas/critic.toml",
      ".claude/agents/to-planner.md": ".gemini/config/agents/planner/agent.md",
      ".kimi/agents/ignored.toml": ".codex/agents/tuner.toml",
      ".kimi/agents/dir-as-md.md": ".gemini/config/agents/planner",
    },
    readers: {
      ...GROK_SHARED,
      "claude to-planner.md": "claude and grok",
      "codex coder.md": "codex and copilot",
      "codex tuner.toml": "grok and codex",
      "grok critic.toml": "grok and codex",
      "gemini planner": "claude, grok and antigravity",
    },
    cases: { refused: 30, switched: 44, notListed: 32 },
  },
  "a link further in leads to another agent's subagent": {
    files: {
      "src/far-dir/agent.md": md("far-dir"),
      "src/hop-dir/notes.txt": "notes\n",
      ".gemini/config/agents/wrapped/notes.txt": "notes\n",
    },
    links: {
      ".gemini/config/agents/wrapped/agent.md": ".codex/agents/coder.md",
      ".gemini/config/agents/far": "src/far-dir",
      ".copilot/agents/via-far.md": ".gemini/config/agents/far/agent.md",
      ".kimi/agents/chained.md": ".copilot/agents/via-far.md",
      "src/hop-dir/agent.md": ".pi/agent/agents/pi-bot.md",
      ".gemini/config/agents/hop": "src/hop-dir",
      ".agents/agents/dir-alias": ".gemini/config/agents/planner",
    },
    readers: {
      ...GROK_SHARED,
      "codex coder.md": "codex and antigravity",
      "gemini far": "antigravity, copilot and kimi",
      "copilot via-far.md": "copilot and kimi",
      "pi pi-bot.md": "antigravity and pi",
      "gemini planner": "antigravity, claude, codex, grok, cursor, copilot, kimi and opencode",
      "agents dir-alias": EVERY,
    },
    cases: { refused: 46, switched: 46, notListed: 35 },
  },
  "a link spells a switched-off subagent's name in other letters": {
    files: { ".agents/agents/team-dir/agent.md": md("team-dir") },
    links: {
      ".copilot/agents/borrowed.md": ".codex/agents/CODER.md",
      ".gemini/config/agents/dir-link": ".agents/agents/TEAM-DIR",
      ".gemini/config/agents/not-a-dir": ".codex/agents/TUNER.toml",
    },
    later: "Grok Build",
    ignoresCase: true,
    readers: {
      ...GROK_SHARED,
      "codex coder.md": "codex and copilot",
      "agents team-dir": "antigravity, claude, codex, grok, cursor, copilot, kimi and opencode",
    },
    cases: { refused: 22, switched: 18, notListed: 13 },
  },
  "Grok Build and the links came once every subagent was off": {
    files: { ".gemini/config/agents/wrapped/notes.txt": "notes\n" },
    links: {
      ...FOLDER_LINKS,
      ".gemini/config/agents/wrapped/agent.md": ".kimi-code/agents/kimi-alt.md",
      ".agents/agents/dir-link": ".gemini/config/agents/planner",
    },
    later: "Grok Build",
    readers: {
      ...GROK_SHARED,
      "codex coder.md": "codex and copilot",
      "copilot triage.agent.md": "codex and copilot",
      "opencode oc-new.md": "pi and opencode",
      "pi pi-bot.md": "pi and opencode",
      "gemini flat.md": "antigravity and kimi",
      "kimi kimi-bot.md": "antigravity and kimi",
      "kimi-code kimi-alt.md": "antigravity and kimi",
      "gemini planner": "antigravity, claude, codex, grok, cursor, copilot, kimi and opencode",
    },
    cases: { refused: 20, switched: 4, notListed: 12 },
  },
  "Grok Build stopped reading Cursor subagents once every subagent was off": {
    files: { ".grok/config.toml": "[compat.claude]\nagents = false\n\n[compat.cursor]\nagents = false\n" },
    cursorCompatOff: true,
    later: "its settings",
    readers: {
      "claude reviewer.md": "claude and grok",
      "cursor desk.md": "cursor",
    },
    cases: { refused: 6, switched: 22, notListed: 12 },
  },
};

interface Listed {
  id: string;
  sourceFile: string;
  quarantineTarget?: string;
  quarantined: boolean;
  states: Array<{ harness: string; status: string; mode: string }>;
}

const targetOf = (agent: Listed) => agent.quarantineTarget ?? agent.sourceFile;
const nameOf = (agent: Listed) => `${agent.id.split(":")[0]} ${path.basename(targetOf(agent))}`;

function setup(t: TestContext, { files = {}, links = {}, grokAbsent, cursorCompatOff, later, ignoresCase }: Layout) {
  if (ignoresCase && process.platform === "linux") {
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    t.after(() => { Object.defineProperty(process, "platform", real); });
    Object.defineProperty(process, "platform", { ...real, value: "darwin" });
  }
  const { home, write, packdeck } = commandHome(t, "packdeck-agent-shared-");
  const at = (file: string) => path.join(home, file);
  const all = Object.entries({ ...FILES, ...files });
  const isGrok = ([file]: [string, string]) => file.startsWith(".grok/");
  const link = () => {
    for (const [from, to] of Object.entries(links)) {
      fs.rmSync(at(from), { recursive: true, force: true });
      fs.mkdirSync(path.dirname(at(from)), { recursive: true });
      fs.symlinkSync(at(to), at(from), path.extname(to) ? "file" : "junction");
    }
  };
  for (const [file, text] of all.filter((entry) => (!grokAbsent && !later) || !isGrok(entry))) write(file, text);
  if (grokAbsent || later === "Grok Build") fs.rmSync(at(".grok"), { recursive: true, force: true });
  if (!later) link();
  let grokPresent = !grokAbsent && later !== "Grok Build";
  let cursorReadByGrok = grokPresent && !cursorCompatOff;
  const arrive = () => {
    for (const [file, text] of all.filter(isGrok)) write(file, text);
    link();
    grokPresent = !grokAbsent;
    cursorReadByGrok = grokPresent && !cursorCompatOff;
  };
  const emptyGrok = () => {
    for (const entry of fs.readdirSync(at(".grok"))) fs.rmSync(path.join(at(".grok"), entry), { recursive: true, force: true });
  };
  // Independent view of what each agent reads from disk: only files matching that agent's accepted extensions/structure.
  const lookFolder = ({ path: rel, acceptToml, allowNestedAgentMd }: WatchFolder): unknown => {
    const dir = at(rel);
    const info = fs.statSync(dir, { throwIfNoEntry: false });
    if (!info?.isDirectory()) return null;
    const out: Record<string, string> = {};
    for (const name of fs.readdirSync(dir).sort()) {
      if (name.startsWith(".") || name === "node_modules") continue;
      const full = path.join(dir, name);
      const stat = fs.statSync(full, { throwIfNoEntry: false });
      if (!stat) continue;
      if (stat.isDirectory()) {
        if (!allowNestedAgentMd) continue;
        const nested = path.join(full, "agent.md");
        if (fs.statSync(nested, { throwIfNoEntry: false })?.isFile()) {
          out[`${name}/agent.md`] = fs.readFileSync(nested, "utf8");
        }
        continue;
      }
      if (!stat.isFile()) continue;
      const lower = name.toLowerCase();
      if (lower.endsWith(".md") || (acceptToml && lower.endsWith(".toml"))) {
        out[name] = fs.readFileSync(full, "utf8");
      }
    }
    return out;
  };
  const lookConfig = (rel: string): string | null => {
    const file = at(rel);
    return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(file, "utf8").trim() || null : null;
  };
  const seen = () => Object.fromEntries(ALL_AGENTS.map((agent) => {
    const folders: WatchFolder[] = [
      ...OWN_FOLDERS[agent],
      ...(agent === "pi" ? [] : [SHARED_FOLDER]),
      ...(agent === "grok" && grokPresent ? OWN_FOLDERS.claude : []),
      ...(agent === "grok" && cursorReadByGrok ? OWN_FOLDERS.cursor : []),
    ];
    return [agent, {
      folders: folders.map(lookFolder),
      ...(agent === "grok" ? { config: lookConfig(".grok/config.toml") } : {}),
    }];
  }));
  const agents = async (): Promise<Listed[]> => JSON.parse((await packdeck("agents", "--json")).stdout);
  const ok = async (...words: string[]) => {
    const { status, stderr } = await packdeck("agents", ...words);
    assert.equal(status, 0, `${words.join(" ")}: ${stderr}`);
  };
  const plainParent = (target: string): boolean => {
    let cur = path.dirname(target);
    const root = path.resolve(home);
    while (cur !== root && cur !== path.dirname(cur)) {
      if (fs.lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
      cur = path.dirname(cur);
    }
    return true;
  };
  return { packdeck, agents, ok, arrive, emptyGrok, at, seen, plainParent };
}

// Bounded check of the rule: every subagent of each layout, for each agent it is listed for and one it is not, off and on,
// as the only id and in a list after a subagent that agent alone can switch.
for (const [title, layout] of Object.entries(LAYOUTS)) {
  const linksFiles = Object.entries(layout.links ?? {}).some(([from, to]) => Boolean(path.extname(from) || path.extname(to)));
  test(`--harness never switches a subagent for an agent it does not name: ${title}`, async (t) => {
    if (linksFiles && !canLinkFiles(t, scratchFolder(t, "packdeck-agent-link-probe-"))) return;
    const { packdeck, agents, ok, arrive, emptyGrok, at, seen, plainParent } = setup(t, layout);
    const counts = { refused: 0, switched: 0, notListed: 0 };
    if (layout.grokEmptied) {
      await ok("off", "grok:agent:agents/helper.md", "--harness", "grok");
      emptyGrok();
    }
    if (layout.later) {
      // Switch every subagent off without --harness before the new agent or settings arrive.
      for (;;) {
        const on = (await agents()).find((item) => !item.quarantined && item.states[0].status === "on");
        if (!on) break;
        await ok("off", on.id);
      }
      arrive();
    }
    for (const action of layout.later ? ["on"] : ["off", "on"]) {
      const listed = (await agents()).filter((item) => item.states.some((s) => (s.status === "on") === (action === "off")));
      const readersOf = (item: Listed) => layout.readers[nameOf(item)];
      const aloneFor = (harness: string) => listed.find((item) => {
        const state = item.states.find((s) => s.harness === harness);
        if (!state || (state.status === "on") !== (action === "off")) return false;
        return state.mode === "config" || !readersOf(item);
      })?.id;
      const start = seen();
      for (const item of listed) {
        const harnesses = item.states.map(({ harness }) => harness);
        const readers = readersOf(item);
        const target = targetOf(item);
        // Last to first, since a switch that goes through rewrites the quarantined record with the current harnesses.
        for (const harness of [ALL_AGENTS.find((other) => !harnesses.includes(other))!, ...harnesses.toReversed()]) {
          const state = item.states.find((s) => s.harness === harness);
          if (state && (state.status === "on") !== (action === "off")) continue;
          const first = aloneFor(harness) ?? item.id;
          for (const ids of harnesses.includes(harness) ? [[item.id], [first, item.id]] : [[item.id]]) {
            const words = [action, ...ids, "--harness", harness];
            const { status, stdout, stderr } = await packdeck("agents", ...words);
            const now = seen();
            const context = `${nameOf(item)}: ${words.join(" ")}: ${stderr}`;
            for (const other of ALL_AGENTS) if (other !== harness) assert.deepEqual(now[other], start[other], `${other} ${context}`);
            const nothing = ids.length > 1 ? "nothing was switched" : "nothing was changed";
            if (!harnesses.includes(harness)) {
              assert.equal(stderr, `agent ${item.id} does not apply to harness ${harness}`, context);
              counts.notListed += 1;
            } else if (layout.grokEmptied && harness === "grok") {
              const empty = `Packdeck found ${at(".grok")} empty`;
              const expected = ids.length > 1
                ? `${[...new Set(ids)].map((id) => `${id} cannot be switched for grok: ${empty}`).join("; ")}; nothing was switched`
                : `${empty}, so it cannot switch subagents for Grok Build terminal`;
              assert.equal(stderr, expected, context);
              counts.notListed += 1;
            } else if (state!.mode === "quarantine" && readers !== undefined && readers !== harness) {
              assert.equal(stderr, `agent ${item.id} comes from ${target}, which ${readers} ${readers.includes(" ") ? "read" : "reads"}, so it cannot be switched for ${harness} alone; ${nothing}`, context);
              counts.refused += 1;
              // Requesting the state it already has changes nothing and exits 0.
              if (harness === harnesses[0] && ids.length === 1) await ok(action === "off" ? "on" : "off", ...ids, "--harness", harness);
            } else {
              assert.equal(status, 0, context);
              assert.notDeepEqual(now[harness], start[harness], context);
              await ok(action === "off" ? "on" : "off", ...ids, "--harness", harness);
              assert.deepEqual(seen(), start, context);
              counts.switched += 1;
              continue;
            }
            assert.deepEqual([status, stdout, now], [1, "", start], context);
          }
        }
      }
      // Without --harness each subagent still goes off for every agent that reads it. Plain entries in plain folders go
      // off so links pointing to them remain dangling when testing "on"; "far" goes off too so "via-far.md" stays dangling.
      while (action === "off") {
        const on = (await agents()).find((item) => {
          if (item.quarantined || item.states[0].status !== "on") return false;
          const target = targetOf(item);
          if (!plainParent(target)) return false;
          if (path.basename(target) === "far") return true;
          return !fs.lstatSync(target).isSymbolicLink() && !fs.lstatSync(item.sourceFile).isSymbolicLink();
        });
        if (!on) break;
        await ok("off", on.id);
      }
    }
    if (layout.grokEmptied) assert.deepEqual(fs.readdirSync(at(".grok")), []);
    assert.deepEqual(counts, layout.cases);
  });
}
