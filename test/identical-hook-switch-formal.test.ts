// Rule: When two or more hooks in one agent settings file have the same event, matcher, and command (or URL or prompt),
// switching any of them off and on again in any order, or after the settings file was edited, leaves each hook with its
// own ID, tag slot and tags, saved guardrails, and switch state.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { parse as parseToml } from "smol-toml";
import { hookTagKey } from "../desktop/src/panel/hub-shared.ts";
import { openEngine } from "../src/engine.ts";
import { loadStashedHooks } from "../src/hooks.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { loadTags, saveTags } from "../src/store.ts";
import type { HarnessId, HookRecord } from "../src/types.ts";
import { plainFolder } from "./scratch-folder.ts";

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

function openEnv(t: TestContext, prefix = "packdeck-identical-hooks-") {
  const root = plainFolder(prefix);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const homes = { ...defaultHomes(home), grokSystem: path.join(root, "etc-grok") };
  for (const dir of [
    homes.packdeck,
    homes.claude,
    homes.codex,
    homes.gemini,
    homes.grok,
    homes.copilot!,
    homes.cursor!,
    homes.kimi!,
    homes.opencode!,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const engine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: entityAllowRoots(homes),
    registerWithCli: false,
  });
  const panel = createPanelRequests(engine);
  return { root, home, homes, engine, panel };
}

function legacyV1Key(hook: HookRecord, grokName?: string): string {
  return sha256(JSON.stringify([
    hook.rootId, hook.sourceFile, hook.groupName, hook.partId, hook.rawEvent ?? hook.event, hook.matcher,
    hook.groupIndex, hook.hookIndex, grokName, hook.kind, hook.command, hook.argv,
  ]));
}

function legacyGrokNameFor(hook: HookRecord): string | undefined {
  if (hook.rootId !== "grok") return undefined;
  const rawEvent = hook.rawEvent ?? hook.event;
  const gi = hook.groupIndex ?? 0;
  const hi = hook.hookIndex ?? 0;
  if (hook.storage === "inline-json") {
    const stem = path.basename(hook.sourceFile, path.extname(hook.sourceFile));
    return `global/${stem}:${rawEvent}[${gi}].hooks[${hi}]`;
  }
  return `config.toml:${rawEvent}[${gi}].hooks[${hi}]`;
}

function dialectFor(harness: HarnessId): "claude" | "codex" | "cursor" | "grok" | "copilot" | "antigravity" {
  if (harness === "grok" || harness === "codex" || harness === "cursor" || harness === "copilot" || harness === "antigravity") {
    return harness;
  }
  return "claude";
}

function validateFileSyntax(format: "json" | "toml", text: string, context: string): void {
  if (!text.trim()) return;
  if (format === "json") {
    assert.doesNotThrow(() => JSON.parse(text), `${context}: invalid JSON`);
  } else {
    assert.doesNotThrow(() => parseToml(text), `${context}: invalid TOML`);
  }
}

interface EditOp {
  name: string;
  apply: (text: string, otherCmd: string) => string;
  verify: (text: string) => boolean;
}

interface IdenticalLayout {
  name: string;
  harness: HarnessId;
  format: "json" | "toml";
  timeouts: number[];
  setup: (env: ReturnType<typeof openEnv>, cmd: string, otherCmd: string) => { file: string; text: string };
  edits: EditOp[];
}

function jsonEditAddOtherEvent(eventName: string): EditOp {
  return {
    name: `add-event(${eventName})`,
    apply: (text, otherCmd) => {
      const doc = JSON.parse(text || "{}") as { hooks?: Record<string, unknown[]> };
      const hooks = (doc.hooks ?? {}) as Record<string, unknown[]>;
      hooks[eventName] = [{ matcher: "Read", hooks: [{ type: "command", command: otherCmd, timeout: 99 }] }];
      doc.hooks = hooks;
      return `${JSON.stringify(doc, null, 2)}\n`;
    },
    verify: (text) => Boolean((JSON.parse(text) as { hooks?: Record<string, unknown> }).hooks?.[eventName]),
  };
}

function jsonEditAddTopKey(key: string): EditOp {
  return {
    name: `top-key(${key})`,
    apply: (text) => {
      const doc = JSON.parse(text || "{}") as Record<string, unknown>;
      doc[key] = "kept";
      return `${JSON.stringify(doc, null, 2)}\n`;
    },
    verify: (text) => (JSON.parse(text) as Record<string, unknown>)[key] === "kept",
  };
}

function jsonEditPrependGroup(rawEvent: string, flat = false): EditOp {
  return {
    name: `prepend-group(${rawEvent})`,
    apply: (text, otherCmd) => {
      const doc = JSON.parse(text || "{}") as Record<string, unknown>;
      const hooks = (doc.hooks ?? {}) as Record<string, unknown[]>;
      const list = Array.isArray(hooks[rawEvent]) ? hooks[rawEvent] : [];
      const extra = flat
        ? { type: "command", command: otherCmd, timeout: 99 }
        : { matcher: "Read", hooks: [{ type: "command", command: otherCmd, timeout: 99 }] };
      hooks[rawEvent] = [extra, ...list];
      doc.hooks = hooks;
      return `${JSON.stringify(doc, null, 2)}\n`;
    },
    verify: (text) => text.includes("other.mjs"),
  };
}

function jsonEditDropFirstGroup(rawEvent: string): EditOp {
  return {
    name: `drop-first-group(${rawEvent})`,
    apply: (text) => {
      const doc = JSON.parse(text) as { hooks: Record<string, unknown[]> };
      doc.hooks[rawEvent].shift();
      return `${JSON.stringify(doc, null, 2)}\n`;
    },
    verify: (text) => !text.includes("lead.mjs"),
  };
}

function jsonEditPrependInGroup(rawEvent: string): EditOp {
  return {
    name: `prepend-in-group(${rawEvent})`,
    apply: (text, otherCmd) => {
      const doc = JSON.parse(text) as { hooks: Record<string, Array<{ hooks?: unknown[] }>> };
      doc.hooks[rawEvent][0].hooks!.unshift({ type: "command", command: otherCmd, timeout: 99 });
      return `${JSON.stringify(doc, null, 2)}\n`;
    },
    verify: (text) => text.includes("other.mjs"),
  };
}

function tomlEditTopKey(key: string): EditOp {
  return {
    name: `top-key(${key})`,
    apply: (text) => `${key} = "kept"\n\n${text}`,
    verify: (text) => (parseToml(text) as Record<string, unknown>)[key] === "kept",
  };
}

function tomlEditPrependGrokGroup(event: string): EditOp {
  return {
    name: `prepend-group(${event})`,
    apply: (text, otherCmd) => [
      `[[hooks.${event}]]`,
      'matcher = "Read"',
      `[[hooks.${event}.hooks]]`,
      'type = "command"',
      `command = ${JSON.stringify(otherCmd)}`,
      "timeout = 99",
      "",
      text,
    ].join("\n"),
    verify: (text) => text.includes("other.mjs"),
  };
}

function tomlEditPrependKimiBlock(): EditOp {
  return {
    name: "prepend-kimi-block",
    apply: (text, otherCmd) => [
      "[[hooks]]",
      'event = "PreToolUse"',
      'matcher = "Read"',
      `command = ${JSON.stringify(otherCmd)}`,
      "timeout = 99",
      "",
      text,
    ].join("\n"),
    verify: (text) => text.includes("other.mjs"),
  };
}

function buildTwoHookLayouts(): IdenticalLayout[] {
  return [
    {
      name: "grok config.toml: 2 identical nested-table groups",
      harness: "grok",
      format: "toml",
      timeouts: [11, 22],
      setup: (env, cmd) => {
        const file = path.join(env.homes.grok, "config.toml");
        const text = [
          `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 11\n`,
          `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 22\n`,
        ].join("\n");
        write(file, text);
        return { file, text };
      },
      edits: [tomlEditTopKey("note"), tomlEditPrependGrokGroup("PreToolUse")],
    },
    {
      name: "grok config.toml: 2 identical hooks inside 1 nested-table group with env subtables",
      harness: "grok",
      format: "toml",
      timeouts: [11, 22],
      setup: (env, cmd) => {
        const file = path.join(env.homes.grok, "config.toml");
        const text = [
          '[[hooks.PreToolUse]]\nmatcher = "Bash"\n',
          `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 11\n[hooks.PreToolUse.hooks.env]\nSLOT = "first"\n`,
          `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 22\n[hooks.PreToolUse.hooks.env]\nSLOT = "second"\n`,
        ].join("\n");
        write(file, text);
        return { file, text };
      },
      edits: [tomlEditTopKey("note")],
    },
    {
      name: "grok config.toml: 2 identical inline-array groups",
      harness: "grok",
      format: "toml",
      timeouts: [11, 22],
      setup: (env, cmd) => {
        const file = path.join(env.homes.grok, "config.toml");
        const text = [
          `[[hooks.PreToolUse]]\nmatcher = "Bash"\nhooks = [{ type = "command", command = ${JSON.stringify(cmd)}, timeout = 11 }]\n`,
          `[[hooks.PreToolUse]]\nmatcher = "Bash"\nhooks = [{ type = "command", command = ${JSON.stringify(cmd)}, timeout = 22 }]\n`,
        ].join("\n");
        write(file, text);
        return { file, text };
      },
      edits: [tomlEditTopKey("note"), tomlEditPrependGrokGroup("PreToolUse")],
    },
    {
      name: "grok config.toml: 2 identical hooks inside 1 inline-array group",
      harness: "grok",
      format: "toml",
      timeouts: [11, 22],
      setup: (env, cmd) => {
        const file = path.join(env.homes.grok, "config.toml");
        const text = [
          '[[hooks.PreToolUse]]',
          'matcher = "Bash"',
          `hooks = [{ type = "command", command = ${JSON.stringify(cmd)}, timeout = 11 }, { type = "command", command = ${JSON.stringify(cmd)}, timeout = 22 }]`,
          "",
        ].join("\n");
        write(file, text);
        return { file, text };
      },
      edits: [tomlEditTopKey("note")],
    },
    {
      name: "grok config.toml: 2 identical table-array groups under [hooks]",
      harness: "grok",
      format: "toml",
      timeouts: [11, 22],
      setup: (env, cmd) => {
        const file = path.join(env.homes.grok, "config.toml");
        const text = [
          "[hooks]",
          `PreToolUse = [{ matcher = "Bash", hooks = [{ type = "command", command = ${JSON.stringify(cmd)}, timeout = 11 }] }, { matcher = "Bash", hooks = [{ type = "command", command = ${JSON.stringify(cmd)}, timeout = 22 }] }]`,
          "",
        ].join("\n");
        write(file, text);
        return { file, text };
      },
      edits: [tomlEditTopKey("note")],
    },
    {
      name: "grok config.toml: 2 identical hooks inside 1 top-level dotted table-array group",
      harness: "grok",
      format: "toml",
      timeouts: [11, 22],
      setup: (env, cmd) => {
        const file = path.join(env.homes.grok, "config.toml");
        const text = [
          'model = "grok-4.6"',
          `hooks.PreToolUse = [{ matcher = "Bash", hooks = [{ type = "command", command = ${JSON.stringify(cmd)}, timeout = 11 }, { type = "command", command = ${JSON.stringify(cmd)}, timeout = 22 }] }]`,
          "",
        ].join("\n");
        write(file, text);
        return { file, text };
      },
      edits: [tomlEditTopKey("note")],
    },
    {
      name: "grok config.toml: 2 identical direct [[hooks.PreToolUse]] blocks",
      harness: "grok",
      format: "toml",
      timeouts: [11, 22],
      setup: (env, cmd) => {
        const file = path.join(env.homes.grok, "config.toml");
        const text = [
          `[[hooks.PreToolUse]]\nmatcher = "Bash"\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 11\n`,
          `[[hooks.PreToolUse]]\nmatcher = "Bash"\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 22\n`,
        ].join("\n");
        write(file, text);
        return { file, text };
      },
      edits: [tomlEditTopKey("note"), tomlEditPrependGrokGroup("PreToolUse")],
    },
    {
      name: "grok config.toml: 2 identical hooks in mixed inline-array + nested-table groups",
      harness: "grok",
      format: "toml",
      timeouts: [11, 22],
      setup: (env, cmd) => {
        const file = path.join(env.homes.grok, "config.toml");
        const text = [
          `[[hooks.PreToolUse]]\nmatcher = "Bash"\nhooks = [{ type = "command", command = ${JSON.stringify(cmd)}, timeout = 11 }]\n`,
          `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 22\n`,
        ].join("\n");
        write(file, text);
        return { file, text };
      },
      edits: [tomlEditTopKey("note")],
    },
    {
      name: "kimi config.toml: 2 identical [[hooks]] blocks",
      harness: "kimi",
      format: "toml",
      timeouts: [11, 22],
      setup: (env, cmd) => {
        const file = path.join(env.homes.kimi!, "config.toml");
        const text = [
          'model = "kimi-k2"\n',
          `[[hooks]]\nevent = "PreToolUse"\nmatcher = "Bash"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 11\n`,
          `[[hooks]]\nevent = "PreToolUse"\nmatcher = "Bash"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 22\n`,
        ].join("\n");
        write(file, text);
        return { file, text };
      },
      edits: [tomlEditTopKey("note"), tomlEditPrependKimiBlock()],
    },
    {
      name: "codex hooks.json: 2 identical hooks in separate groups",
      harness: "codex",
      format: "json",
      timeouts: [11, 22],
      setup: (env, cmd) => {
        const file = path.join(env.homes.codex, "hooks.json");
        const text = JSON.stringify({
          hooks: {
            PreToolUse: [
              { matcher: "Bash", hooks: [{ type: "command", command: cmd, timeout: 11 }] },
              { matcher: "Bash", hooks: [{ type: "command", command: cmd, timeout: 22 }] },
            ],
          },
        }, null, 2) + "\n";
        write(file, text);
        return { file, text };
      },
      edits: [jsonEditAddTopKey("note"), jsonEditPrependGroup("PreToolUse")],
    },
    {
      name: "codex hooks.json: 2 identical hooks inside 1 group",
      harness: "codex",
      format: "json",
      timeouts: [11, 22],
      setup: (env, cmd) => {
        const file = path.join(env.homes.codex, "hooks.json");
        const text = JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [
                  { type: "command", command: cmd, timeout: 11 },
                  { type: "command", command: cmd, timeout: 22 },
                ],
              },
            ],
          },
        }, null, 2) + "\n";
        write(file, text);
        return { file, text };
      },
      edits: [jsonEditAddTopKey("note"), jsonEditPrependInGroup("PreToolUse")],
    },
    {
      name: "claude settings.json: 2 identical hooks after a lead group (drop-lead edit)",
      harness: "claude",
      format: "json",
      timeouts: [11, 22],
      setup: (env, cmd) => {
        const leadScript = path.join(env.root, "scripts", "lead.mjs");
        write(leadScript, "process.exit(0); // lead\n");
        const leadCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(leadScript)}`;
        const file = path.join(env.homes.claude, "settings.json");
        const text = JSON.stringify({
          hooks: {
            PreToolUse: [
              { matcher: "Read", hooks: [{ type: "command", command: leadCmd, timeout: 5 }] },
              { matcher: "Bash", hooks: [{ type: "command", command: cmd, timeout: 11 }] },
              { matcher: "Bash", hooks: [{ type: "command", command: cmd, timeout: 22 }] },
            ],
          },
        }, null, 2) + "\n";
        write(file, text);
        return { file, text };
      },
      edits: [jsonEditAddTopKey("note"), jsonEditDropFirstGroup("PreToolUse"), jsonEditPrependGroup("PreToolUse")],
    },
    {
      name: "claude settings.json: 2 identical hooks in separate multi-hook groups",
      harness: "claude",
      format: "json",
      timeouts: [11, 22],
      setup: (env, cmd, otherCmd) => {
        const file = path.join(env.homes.claude, "settings.json");
        const text = JSON.stringify({
          hooks: {
            PreToolUse: [
              { matcher: "Bash", hooks: [{ type: "command", command: cmd, timeout: 11 }, { type: "command", command: otherCmd, timeout: 88 }] },
              { matcher: "Bash", hooks: [{ type: "command", command: cmd, timeout: 22 }, { type: "command", command: otherCmd, timeout: 99 }] },
            ],
          },
        }, null, 2) + "\n";
        write(file, text);
        return { file, text };
      },
      edits: [
        jsonEditPrependGroup("PreToolUse"),
        {
          name: "drop-second-group-sibling",
          apply: (text) => {
            const doc = JSON.parse(text) as { hooks: { PreToolUse: Array<{ hooks: Array<{ timeout?: number }> }> } };
            doc.hooks.PreToolUse = doc.hooks.PreToolUse
              .map((g) => ({ ...g, hooks: g.hooks.filter((h) => h.timeout !== 99) }))
              .filter((g) => g.hooks.length > 0);
            return `${JSON.stringify(doc, null, 2)}\n`;
          },
          verify: (text) => !text.includes("99"),
        },
      ],
    },
    {
      name: "claude settings.json: mixed flat + grouped identical hooks",
      harness: "claude",
      format: "json",
      timeouts: [11, 22],
      setup: (env, cmd) => {
        const file = path.join(env.homes.claude, "settings.json");
        const text = JSON.stringify({
          hooks: {
            PreToolUse: [
              { type: "command", command: cmd, timeout: 11 },
              { hooks: [{ type: "command", command: cmd, timeout: 22 }] },
            ],
          },
        }, null, 2) + "\n";
        write(file, text);
        return { file, text };
      },
      edits: [jsonEditAddTopKey("note"), jsonEditPrependGroup("PreToolUse", true)],
    },
    {
      name: "cursor hooks.json: 2 identical flat entries",
      harness: "cursor",
      format: "json",
      timeouts: [11, 22],
      setup: (env, cmd) => {
        const file = path.join(env.homes.cursor!, "hooks.json");
        const text = JSON.stringify({
          hooks: {
            beforeShellExecution: [
              { type: "command", command: cmd, timeout: 11 },
              { type: "command", command: cmd, timeout: 22 },
            ],
          },
        }, null, 2) + "\n";
        write(file, text);
        return { file, text };
      },
      edits: [jsonEditAddTopKey("note"), jsonEditPrependGroup("beforeShellExecution", true)],
    },
    {
      name: "copilot hooks.json: 2 identical flat entries (timeoutSec)",
      harness: "copilot",
      format: "json",
      timeouts: [11, 22],
      setup: (env, cmd) => {
        const file = path.join(env.homes.copilot!, "hooks.json");
        const text = JSON.stringify({
          hooks: {
            preToolUse: [
              { type: "command", command: cmd, timeoutSec: 11 },
              { type: "command", command: cmd, timeoutSec: 22 },
            ],
          },
        }, null, 2) + "\n";
        write(file, text);
        return { file, text };
      },
      edits: [jsonEditAddTopKey("note"), jsonEditPrependGroup("preToolUse", true)],
    },
    {
      name: "opencode opencode.json: 2 identical grouped hooks",
      harness: "opencode",
      format: "json",
      timeouts: [11, 22],
      setup: (env, cmd) => {
        const file = path.join(env.homes.opencode!, "opencode.json");
        const text = JSON.stringify({
          hooks: {
            PreToolUse: [
              { matcher: "Bash", hooks: [{ type: "command", command: cmd, timeout: 11 }] },
              { matcher: "Bash", hooks: [{ type: "command", command: cmd, timeout: 22 }] },
            ],
          },
        }, null, 2) + "\n";
        write(file, text);
        return { file, text };
      },
      edits: [jsonEditAddTopKey("note"), jsonEditPrependGroup("PreToolUse")],
    },
    {
      name: "grok hooks/guard.json: 2 identical grouped hooks",
      harness: "grok",
      format: "json",
      timeouts: [11, 22],
      setup: (env, cmd) => {
        const file = path.join(env.homes.grok, "hooks", "guard.json");
        const text = JSON.stringify({
          hooks: {
            PreToolUse: [
              { matcher: "Bash", hooks: [{ type: "command", command: cmd, timeout: 11 }] },
              { matcher: "Bash", hooks: [{ type: "command", command: cmd, timeout: 22 }] },
            ],
          },
        }, null, 2) + "\n";
        write(file, text);
        return { file, text };
      },
      edits: [jsonEditAddTopKey("note"), jsonEditPrependGroup("PreToolUse")],
    },
    {
      name: "antigravity standard hooks.json: 2 identical grouped hooks",
      harness: "antigravity",
      format: "json",
      timeouts: [11, 22],
      setup: (env, cmd) => {
        const file = path.join(env.homes.gemini, "hooks.json");
        const text = JSON.stringify({
          hooks: {
            BeforeTool: [
              { matcher: "run_shell_command", hooks: [{ type: "command", command: cmd, timeout: 11 }] },
              { matcher: "run_shell_command", hooks: [{ type: "command", command: cmd, timeout: 22 }] },
            ],
          },
        }, null, 2) + "\n";
        write(file, text);
        return { file, text };
      },
      edits: [jsonEditAddOtherEvent("AfterTool"), jsonEditPrependGroup("BeforeTool")],
    },
  ];
}

function buildThreeHookLayouts(): IdenticalLayout[] {
  return [
    {
      name: "grok config.toml: 3 identical nested-table groups",
      harness: "grok",
      format: "toml",
      timeouts: [11, 22, 33],
      setup: (env, cmd) => {
        const file = path.join(env.homes.grok, "config.toml");
        const text = [11, 22, 33]
          .map((t) => `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = ${t}\n`)
          .join("\n");
        write(file, text);
        return { file, text };
      },
      edits: [tomlEditTopKey("note")],
    },
    {
      name: "grok config.toml: 3 identical hooks inside 1 nested-table group",
      harness: "grok",
      format: "toml",
      timeouts: [11, 22, 33],
      setup: (env, cmd) => {
        const file = path.join(env.homes.grok, "config.toml");
        const text = [
          '[[hooks.PreToolUse]]\nmatcher = "Bash"\n',
          ...[11, 22, 33].map((t) => `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = ${t}\n`),
        ].join("\n");
        write(file, text);
        return { file, text };
      },
      edits: [tomlEditTopKey("note")],
    },
    {
      name: "grok config.toml: 3 identical hooks inside 1 inline-array group",
      harness: "grok",
      format: "toml",
      timeouts: [11, 22, 33],
      setup: (env, cmd) => {
        const file = path.join(env.homes.grok, "config.toml");
        const items = [11, 22, 33].map((t) => `{ type = "command", command = ${JSON.stringify(cmd)}, timeout = ${t} }`).join(", ");
        const text = `[[hooks.PreToolUse]]\nmatcher = "Bash"\nhooks = [${items}]\n`;
        write(file, text);
        return { file, text };
      },
      edits: [tomlEditTopKey("note")],
    },
    {
      name: "grok config.toml: 3 identical hooks inside 1 table-array group",
      harness: "grok",
      format: "toml",
      timeouts: [11, 22, 33],
      setup: (env, cmd) => {
        const file = path.join(env.homes.grok, "config.toml");
        const items = [11, 22, 33].map((t) => `{ type = "command", command = ${JSON.stringify(cmd)}, timeout = ${t} }`).join(", ");
        const text = `[hooks]\nPreToolUse = [{ matcher = "Bash", hooks = [${items}] }]\n`;
        write(file, text);
        return { file, text };
      },
      edits: [tomlEditTopKey("note")],
    },
    {
      name: "kimi config.toml: 3 identical [[hooks]] blocks",
      harness: "kimi",
      format: "toml",
      timeouts: [11, 22, 33],
      setup: (env, cmd) => {
        const file = path.join(env.homes.kimi!, "config.toml");
        const text = [11, 22, 33]
          .map((t) => `[[hooks]]\nevent = "PreToolUse"\nmatcher = "Bash"\ncommand = ${JSON.stringify(cmd)}\ntimeout = ${t}\n`)
          .join("\n");
        write(file, text);
        return { file, text };
      },
      edits: [tomlEditTopKey("note")],
    },
    {
      name: "claude settings.json: 3 identical hooks inside 1 group",
      harness: "claude",
      format: "json",
      timeouts: [11, 22, 33],
      setup: (env, cmd) => {
        const file = path.join(env.homes.claude, "settings.json");
        const text = JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [11, 22, 33].map((timeout) => ({ type: "command", command: cmd, timeout })),
              },
            ],
          },
        }, null, 2) + "\n";
        write(file, text);
        return { file, text };
      },
      edits: [jsonEditAddTopKey("note")],
    },
    {
      name: "claude settings.json: 3 identical hooks in separate groups",
      harness: "claude",
      format: "json",
      timeouts: [11, 22, 33],
      setup: (env, cmd) => {
        const file = path.join(env.homes.claude, "settings.json");
        const text = JSON.stringify({
          hooks: {
            PreToolUse: [11, 22, 33].map((timeout) => ({
              matcher: "Bash",
              hooks: [{ type: "command", command: cmd, timeout }],
            })),
          },
        }, null, 2) + "\n";
        write(file, text);
        return { file, text };
      },
      edits: [jsonEditAddTopKey("note")],
    },
  ];
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += 1) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const tail of permutations(rest)) out.push([items[i], ...tail]);
  }
  return out;
}

test("bounded check: switching identical hooks off and on in any order or around settings edits keeps each hook's ID, tags, saved guardrails, and switch state across all 19 two-hook layouts", (t) => {
  const layouts = buildTwoHookLayouts();
  let checkedSteps = 0;
  const failures: string[] = [];

  for (const layout of layouts) {
    const env = openEnv(t, "packdeck-ident2-");
    const script = path.join(env.root, "scripts", "dup.mjs");
    const otherScript = path.join(env.root, "scripts", "other.mjs");
    write(script, "process.exit(0); // dup\n");
    write(otherScript, "process.exit(0); // other\n");
    const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
    const otherCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(otherScript)}`;
    const { file, text } = layout.setup(env, cmd, otherCmd);
    const stashFile = path.join(env.homes.packdeck, "disabled-hooks.json");
    const guardrailsFile = path.join(env.homes.packdeck, "hook-guardrails.json");
    const tagsFile = path.join(env.homes.packdeck, "tags.json");

    const initialAll = env.engine.hooks({ harness: layout.harness });
    const initial = layout.timeouts.map((timeout) => {
      const found = initialAll.find((h) => h.timeout === timeout);
      assert.ok(found, `${layout.name}: missing initial timeout=${timeout}`);
      return found;
    });
    assert.equal(new Set(initial.map((h) => h.id)).size, 2, `${layout.name}: distinct IDs`);
    assert.equal(new Set(initial.map((h) => hookTagKey(h))).size, 2, `${layout.name}: distinct tagKeys`);

    const v1CasesJson = JSON.stringify({
      version: 1,
      cases: initial.map((h, idx) => ({
        id: `90000000-0000-4000-8000-${String(idx).padStart(12, "0")}`,
        hookId: h.id,
        hookKey: legacyV1Key(h, legacyGrokNameFor(h)),
        name: `case-${h.timeout}`,
        expect: idx === 0 ? "allow" : "deny",
        dialect: dialectFor(layout.harness),
        event: h.event,
        stdinJson: "{}",
      })),
    }, null, 2);

    for (const h of initial) {
      env.engine.saveHookGuardrail(h.id, { name: `case-${h.timeout}`, expect: h.timeout === 11 ? "allow" : "deny" });
    }
    const v2CasesJson = fs.readFileSync(guardrailsFile, "utf8");
    const v2TagsMap = Object.fromEntries(initial.map((h) => [hookTagKey(h), [`tag-${h.timeout}`]]));
    const v1TagsMap = Object.fromEntries(initial.map((h) => [`hook:${h.id}`, [`tag-${h.timeout}`]]));

    const reset = (storeMode: "v2" | "v1") => {
      write(file, text);
      fs.rmSync(stashFile, { force: true });
      fs.rmSync(tagsFile, { force: true });
      if (storeMode === "v2") {
        write(guardrailsFile, v2CasesJson);
        saveTags(env.homes.packdeck, v2TagsMap);
      } else {
        write(guardrailsFile, v1CasesJson);
        // Legacy hook:${id} tags must bind to the right hook without trading across switches.
        saveTags(env.homes.packdeck, v1TagsMap);
      }
    };

    const assertState = (label: string, offSet: ReadonlySet<number>, editVerify?: (content: string) => boolean, fullSnapshot = false) => {
      checkedSteps += 1;
      const diskText = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
      validateFileSyntax(layout.format, diskText, `${layout.name} [${label}]`);
      if (editVerify && !editVerify(diskText)) {
        failures.push(`${layout.name} [${label}]: hand edit was lost`);
      }
      let hooksNow: HookRecord[];
      let tagsNow: Record<string, string[]>;
      if (fullSnapshot) {
        const snapshot = env.panel["packdeck.snapshot"]();
        hooksNow = snapshot.hooks.filter((h) => h.harnesses.includes(layout.harness));
        tagsNow = snapshot.tags;
      } else {
        hooksNow = env.engine.hooks({ harness: layout.harness });
        tagsNow = env.engine.bindSettingsHookTags(hooksNow, loadTags(env.homes.packdeck));
      }
      for (let i = 0; i < initial.length; i += 1) {
        const want = initial[i];
        const found = hooksNow.find((h) => h.timeout === want.timeout);
        if (!found) {
          failures.push(`${layout.name} [${label}]: timeout=${want.timeout} vanished`);
          continue;
        }
        if (found.id !== want.id) {
          failures.push(`${layout.name} [${label}]: timeout=${want.timeout} ID ${found.id} != ${want.id}`);
        }
        if (hookTagKey(found) !== hookTagKey(want)) {
          failures.push(`${layout.name} [${label}]: timeout=${want.timeout} tagKey ${hookTagKey(found)} != ${hookTagKey(want)}`);
        }
        const tagList = tagsNow[hookTagKey(found)];
        if (JSON.stringify(tagList) !== JSON.stringify([`tag-${want.timeout}`])) {
          failures.push(`${layout.name} [${label}]: timeout=${want.timeout} tags ${JSON.stringify(tagList)}`);
        }
        const wantStatus = offSet.has(i) ? "stashed" : "on";
        const actualStatus = found.states.find((s) => s.harness === layout.harness)?.status;
        if (actualStatus !== wantStatus) {
          failures.push(`${layout.name} [${label}]: timeout=${want.timeout} status ${actualStatus} != ${wantStatus}`);
        }
        try {
          const cases = env.engine.hookGuardrails(found.id).map((c) => c.name);
          if (JSON.stringify(cases) !== JSON.stringify([`case-${want.timeout}`])) {
            failures.push(`${layout.name} [${label}]: timeout=${want.timeout} guardrails ${JSON.stringify(cases)}`);
          }
        } catch (error) {
          failures.push(`${layout.name} [${label}]: timeout=${want.timeout} guardrails threw ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    };

    for (const storeMode of ["v2", "v1"] as const) {
      // 1. Single hook off -> hand edit -> on -> follow-up switch check (both hooks, every edit op).
      for (const idx of [0, 1]) {
        for (const edit of layout.edits) {
          reset(storeMode);
          const off = new Set<number>([idx]);
          env.engine.toggleHook(initial[idx].id, false);
          assertState(`${storeMode} single-${idx} off`, off);
          write(file, edit.apply(fs.readFileSync(file, "utf8"), otherCmd));
          assertState(`${storeMode} single-${idx} edited(${edit.name})`, off, edit.verify);
          env.engine.toggleHook(initial[idx].id, true);
          off.delete(idx);
          assertState(`${storeMode} single-${idx} restored(${edit.name})`, off, edit.verify, storeMode === "v2" && idx === 1 && edit === layout.edits[0]);

          // Follow-up switch on the OTHER hook's original ID must switch ONLY that other hook.
          const other = 1 - idx;
          env.engine.toggleHook(initial[other].id, false);
          off.add(other);
          assertState(`${storeMode} single-${idx} followup-off-${other}(${edit.name})`, off, edit.verify);
          env.engine.toggleHook(initial[other].id, true);
          off.delete(other);
          assertState(`${storeMode} single-${idx} followup-on-${other}(${edit.name})`, off, edit.verify);
        }
      }

      // 2. Both hooks off in both orders -> restore in both orders (without edit and with first edit).
      for (const offOrder of [[0, 1], [1, 0]] as const) {
        for (const onOrder of [[0, 1], [1, 0]] as const) {
          for (const withEdit of [false, true] as const) {
            reset(storeMode);
            const edit = withEdit ? layout.edits[0] : undefined;
            const off = new Set<number>();
            const tag = `${storeMode} off=${offOrder.join("")},on=${onOrder.join("")},edit=${withEdit}`;
            for (const i of offOrder) {
              env.engine.toggleHook(initial[i].id, false);
              off.add(i);
              assertState(`${tag} after-off-${i}`, off);
            }
            if (edit) {
              const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
              write(file, edit.apply(current, otherCmd));
            }
            for (let stepIdx = 0; stepIdx < onOrder.length; stepIdx += 1) {
              const i = onOrder[stepIdx];
              env.engine.toggleHook(initial[i].id, true);
              off.delete(i);
              assertState(`${tag} after-on-${i}`, off, edit?.verify, false);
            }
          }
        }
      }

      // 3. Batch toggleHooksMany, switchNamedHooks, and engine.restore in forward and reverse orders (including around edit).
      for (const batchOrder of [[0, 1], [1, 0]] as const) {
        reset(storeMode);
        env.engine.toggleHooksMany(batchOrder.map((i) => ({ id: initial[i].id, enabled: false })));
        assertState(`${storeMode} toggleMany-off-${batchOrder.join("")}`, new Set([0, 1]));
        env.engine.toggleHooksMany(batchOrder.map((i) => ({ id: initial[i].id, enabled: true })));
        assertState(`${storeMode} toggleMany-on-${batchOrder.join("")}`, new Set());

        reset(storeMode);
        env.engine.switchNamedHooks(batchOrder.map((i) => initial[i].id), false);
        assertState(`${storeMode} switchNamed-off-${batchOrder.join("")}`, new Set([0, 1]));
        const edit = layout.edits[0];
        write(file, edit.apply(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "", otherCmd));
        env.engine.switchNamedHooks(batchOrder.map((i) => initial[i].id), true);
        assertState(`${storeMode} switchNamed-on-edited-${batchOrder.join("")}`, new Set(), edit.verify);

        reset(storeMode);
        for (const i of batchOrder) env.engine.toggleHook(initial[i].id, false);
        write(file, edit.apply(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "", otherCmd));
        env.engine.restore(true);
        assertState(`${storeMode} restore-edited-${batchOrder.join("")}`, new Set(), edit.verify);
      }
    }
  }

  assert.ok(checkedSteps > 1500, `expected thorough bounded coverage, checked ${checkedSteps} steps`);
  assert.deepEqual(failures, []);
});

test("bounded check: all 6 restore permutations of 3 identical hooks keep every hook's ID, tags, guardrails, and switch state across 7 TOML/JSON layouts", (t) => {
  const layouts = buildThreeHookLayouts();
  const restorePerms = permutations([0, 1, 2]);
  let checkedSteps = 0;
  const failures: string[] = [];

  for (const layout of layouts) {
    const env = openEnv(t, "packdeck-ident3-");
    const script = path.join(env.root, "scripts", "dup3.mjs");
    write(script, "process.exit(0);\n");
    const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
    const { file, text } = layout.setup(env, cmd, cmd);
    const stashFile = path.join(env.homes.packdeck, "disabled-hooks.json");
    const guardrailsFile = path.join(env.homes.packdeck, "hook-guardrails.json");
    const tagsFile = path.join(env.homes.packdeck, "tags.json");

    const initial = layout.timeouts.map((timeout) => env.engine.hooks({ harness: layout.harness }).find((h) => h.timeout === timeout)!);
    assert.equal(new Set(initial.map((h) => h.id)).size, 3, layout.name);

    for (const h of initial) {
      env.engine.saveHookGuardrail(h.id, { name: `case-${h.timeout}`, expect: "allow" });
    }
    const v2CasesJson = fs.readFileSync(guardrailsFile, "utf8");
    const v2TagsMap = Object.fromEntries(initial.map((h) => [hookTagKey(h), [`tag-${h.timeout}`]]));

    const reset = () => {
      write(file, text);
      fs.rmSync(stashFile, { force: true });
      fs.rmSync(tagsFile, { force: true });
      write(guardrailsFile, v2CasesJson);
      saveTags(env.homes.packdeck, v2TagsMap);
    };

    // Cover both sequential off [0, 1, 2] and middle-last off [0, 2, 1] (where hook 1 removes the group and later restores between 0 and 2).
    for (const offOrder of [[0, 1, 2], [0, 2, 1]] as const) {
      for (const onOrder of restorePerms) {
        reset();
        const off = new Set<number>();
        const label = `off=${offOrder.join("")},on=${onOrder.join("")}`;
        for (const i of offOrder) {
          env.engine.toggleHook(initial[i].id, false);
          off.add(i);
        }
        // Apply an unrelated hand edit before restoring so the structural merger runs on every permutation.
        const edit = layout.edits[0];
        write(file, edit.apply(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "", cmd));

        for (let stepIdx = 0; stepIdx < onOrder.length; stepIdx += 1) {
          const i = onOrder[stepIdx];
          env.engine.toggleHook(initial[i].id, true);
          off.delete(i);
          checkedSteps += 1;
          validateFileSyntax(layout.format, fs.readFileSync(file, "utf8"), `${layout.name} [${label}]`);
          const hooksNow = offOrder[1] === 2 && onOrder[0] === 0 && onOrder[1] === 2 && stepIdx === 2
            ? env.panel["packdeck.snapshot"]().hooks.filter((h) => h.harnesses.includes(layout.harness))
            : env.engine.hooks({ harness: layout.harness });
          const tagsNow = loadTags(env.homes.packdeck);
          for (let k = 0; k < 3; k += 1) {
            const want = initial[k];
            const found = hooksNow.find((h) => h.timeout === want.timeout);
            if (!found) {
              failures.push(`${layout.name} [${label} after on ${i}]: timeout=${want.timeout} vanished`);
              continue;
            }
            const wantStatus = off.has(k) ? "stashed" : "on";
            const gotStatus = found.states.find((s) => s.harness === layout.harness)?.status;
            const gotTags = tagsNow[hookTagKey(found)];
            const gotCases = env.engine.hookGuardrails(found.id).map((c) => c.name);
            if (
              found.id !== want.id ||
              hookTagKey(found) !== hookTagKey(want) ||
              gotStatus !== wantStatus ||
              JSON.stringify(gotTags) !== JSON.stringify([`tag-${want.timeout}`]) ||
              JSON.stringify(gotCases) !== JSON.stringify([`case-${want.timeout}`])
            ) {
              failures.push(
                `${layout.name} [${label} after on ${i}]: timeout=${want.timeout} got id=${found.id} status=${gotStatus} tags=${JSON.stringify(gotTags)} cases=${JSON.stringify(gotCases)}`,
              );
            }
          }
        }
      }
    }
  }

  assert.ok(checkedSteps === layouts.length * 2 * 6 * 3, `expected ${layouts.length * 36} steps, got ${checkedSteps}`);
  assert.deepEqual(failures, []);
});

test("identical Grok hooks keep ~/.grok/disabled-hooks switch state on the first hook when the second is switched off, edited, and switched back on", (t) => {
  const cases = [
    {
      name: "grok config.toml nested-table separate groups",
      disabledLine: "user:pre_tool_use[0].hooks[0]\n",
      setup: (env: ReturnType<typeof openEnv>, cmd: string) => {
        const file = path.join(env.homes.grok, "config.toml");
        write(file, [
          `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 11\n`,
          `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 22\n`,
        ].join("\n"));
        return { file, edit: (text: string) => `note = "kept"\n\n${text}` };
      },
    },
    {
      name: "grok config.toml inline-array separate groups",
      disabledLine: "user:pre_tool_use[0].hooks[0]\n",
      setup: (env: ReturnType<typeof openEnv>, cmd: string) => {
        const file = path.join(env.homes.grok, "config.toml");
        write(file, [
          `[[hooks.PreToolUse]]\nmatcher = "Bash"\nhooks = [{ type = "command", command = ${JSON.stringify(cmd)}, timeout = 11 }]\n`,
          `[[hooks.PreToolUse]]\nmatcher = "Bash"\nhooks = [{ type = "command", command = ${JSON.stringify(cmd)}, timeout = 22 }]\n`,
        ].join("\n"));
        return { file, edit: (text: string) => `note = "kept"\n\n${text}` };
      },
    },
    {
      name: "grok hooks/guard.json separate groups",
      disabledLine: "global/guard:pre_tool_use[0].hooks[0]\n",
      setup: (env: ReturnType<typeof openEnv>, cmd: string) => {
        const file = path.join(env.homes.grok, "hooks", "guard.json");
        write(file, JSON.stringify({
          hooks: {
            PreToolUse: [
              { matcher: "Bash", hooks: [{ type: "command", command: cmd, timeout: 11 }] },
              { matcher: "Bash", hooks: [{ type: "command", command: cmd, timeout: 22 }] },
            ],
          },
        }, null, 2) + "\n");
        return {
          file,
          edit: (text: string) => {
            const doc = JSON.parse(text) as Record<string, unknown>;
            doc.note = "kept";
            return `${JSON.stringify(doc, null, 2)}\n`;
          },
        };
      },
    },
  ];

  for (const tc of cases) {
    const env = openEnv(t, "packdeck-grok-disabled-dup-");
    const script = path.join(env.root, "scripts", "check.mjs");
    write(script, "process.exit(0);\n");
    const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
    const { file, edit } = tc.setup(env, cmd);
    write(path.join(env.homes.grok, "disabled-hooks"), tc.disabledLine);

    const hooks0 = env.engine.hooks({ harness: "grok" });
    const first = hooks0.find((h) => h.timeout === 11)!;
    const second = hooks0.find((h) => h.timeout === 22)!;
    assert.equal(first.states[0].status, "off-external", tc.name);
    assert.equal(second.states[0].status, "on", tc.name);

    env.engine.saveHookGuardrail(first.id, { name: "guard-first", expect: "allow" });
    env.engine.saveHookGuardrail(second.id, { name: "guard-second", expect: "deny" });
    saveTags(env.homes.packdeck, { [hookTagKey(first)]: ["tag-first"], [hookTagKey(second)]: ["tag-second"] });

    env.engine.toggleHook(second.id, false, "grok");
    write(file, edit(fs.readFileSync(file, "utf8")));
    env.engine.toggleHook(second.id, true, "grok");

    const snap = env.panel["packdeck.snapshot"]();
    const afterFirst = snap.hooks.find((h) => h.timeout === 11)!;
    const afterSecond = snap.hooks.find((h) => h.timeout === 22)!;
    assert.equal(afterFirst.id, first.id, tc.name);
    assert.equal(afterSecond.id, second.id, tc.name);
    assert.equal(afterFirst.states.find((s) => s.harness === "grok")?.status, "off-external", tc.name);
    assert.equal(afterSecond.states.find((s) => s.harness === "grok")?.status, "on", tc.name);
    assert.deepEqual(snap.tags[hookTagKey(afterFirst)], ["tag-first"], tc.name);
    assert.deepEqual(snap.tags[hookTagKey(afterSecond)], ["tag-second"], tc.name);
    assert.deepEqual(env.engine.hookGuardrails(afterFirst.id).map((c) => c.name), ["guard-first"], tc.name);
    assert.deepEqual(env.engine.hookGuardrails(afterSecond.id).map((c) => c.name), ["guard-second"], tc.name);
  }

  // With identical hooks A and B and another hook X between them, switching A off, disabling X in
  // ~/.grok/disabled-hooks, editing config.toml, and switching A on places A directly before B without shifting X.
  const betweenForms = [
    {
      name: "nested-table [A, X, B]",
      build: (cmd: string, otherCmd: string) => [
        `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 11\n`,
        `[[hooks.PreToolUse]]\nmatcher = "Read"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(otherCmd)}\ntimeout = 99\n`,
        `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 22\n`,
      ].join("\n"),
    },
    {
      name: "inline-array [A, X, B]",
      build: (cmd: string, otherCmd: string) => [
        `[[hooks.PreToolUse]]\nmatcher = "Bash"\nhooks = [{ type = "command", command = ${JSON.stringify(cmd)}, timeout = 11 }]\n`,
        `[[hooks.PreToolUse]]\nmatcher = "Read"\nhooks = [{ type = "command", command = ${JSON.stringify(otherCmd)}, timeout = 99 }]\n`,
        `[[hooks.PreToolUse]]\nmatcher = "Bash"\nhooks = [{ type = "command", command = ${JSON.stringify(cmd)}, timeout = 22 }]\n`,
      ].join("\n"),
    },
    {
      name: "table-array [A, X, B]",
      build: (cmd: string, otherCmd: string) => [
        "[hooks]",
        `PreToolUse = [{ matcher = "Bash", hooks = [{ type = "command", command = ${JSON.stringify(cmd)}, timeout = 11 }] }, { matcher = "Read", hooks = [{ type = "command", command = ${JSON.stringify(otherCmd)}, timeout = 99 }] }, { matcher = "Bash", hooks = [{ type = "command", command = ${JSON.stringify(cmd)}, timeout = 22 }] }]`,
        "",
      ].join("\n"),
    },
    {
      name: "direct block [A, X, B]",
      build: (cmd: string, otherCmd: string) => [
        `[[hooks.PreToolUse]]\nmatcher = "Bash"\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 11\n`,
        `[[hooks.PreToolUse]]\nmatcher = "Read"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(otherCmd)}\ntimeout = 99\n`,
        `[[hooks.PreToolUse]]\nmatcher = "Bash"\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 22\n`,
      ].join("\n"),
    },
  ];
  for (const form of betweenForms) {
    const env = openEnv(t, "packdeck-grok-between-x-");
    const script = path.join(env.root, "scripts", "dup.mjs");
    const otherScript = path.join(env.root, "scripts", "other.mjs");
    write(script, "process.exit(0); // dup\n");
    write(otherScript, "process.exit(0); // other\n");
    const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
    const otherCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(otherScript)}`;
    const cfg = path.join(env.homes.grok, "config.toml");
    write(cfg, form.build(cmd, otherCmd));

    const hooks0 = env.engine.hooks({ harness: "grok" });
    const hookA = hooks0.find((h) => h.timeout === 11)!;
    const hookX = hooks0.find((h) => h.timeout === 99)!;
    const hookB = hooks0.find((h) => h.timeout === 22)!;
    env.engine.saveHookGuardrail(hookA.id, { name: "guard-a", expect: "allow" });
    env.engine.saveHookGuardrail(hookB.id, { name: "guard-b", expect: "deny" });
    saveTags(env.homes.packdeck, { [hookTagKey(hookA)]: ["tag-a"], [hookTagKey(hookB)]: ["tag-b"] });

    env.engine.toggleHook(hookA.id, false, "grok");
    write(path.join(env.homes.grok, "disabled-hooks"), "user:pre_tool_use[0].hooks[0]\n");
    write(cfg, `note = "kept"\n\n${fs.readFileSync(cfg, "utf8")}`);
    env.engine.toggleHook(hookA.id, true, "grok");

    const snap = env.panel["packdeck.snapshot"]();
    const afterX = snap.hooks.find((h) => h.timeout === 99)!;
    const afterA = snap.hooks.find((h) => h.timeout === 11)!;
    const afterB = snap.hooks.find((h) => h.timeout === 22)!;
    assert.equal(afterX.groupIndex, 0, `${form.name}: X stays at group 0`);
    assert.equal(afterX.id, hookX.id, `${form.name}: X keeps ID`);
    assert.equal(afterX.states[0].status, "off-external", `${form.name}: X stays off-external`);
    assert.equal(afterA.groupIndex, 1, `${form.name}: A restores directly before B`);
    assert.equal(afterB.groupIndex, 2, `${form.name}: B stays after A`);
    assert.equal(afterA.id, hookA.id, `${form.name}: A keeps ID`);
    assert.equal(afterB.id, hookB.id, `${form.name}: B keeps ID`);
    assert.deepEqual(snap.tags[hookTagKey(afterA)], ["tag-a"], `${form.name}: A keeps tags`);
    assert.deepEqual(snap.tags[hookTagKey(afterB)], ["tag-b"], `${form.name}: B keeps tags`);
    assert.deepEqual(env.engine.hookGuardrails(afterA.id).map((c) => c.name), ["guard-a"], `${form.name}: A keeps guardrails`);
    assert.deepEqual(env.engine.hookGuardrails(afterB.id).map((c) => c.name), ["guard-b"], `${form.name}: B keeps guardrails`);
  }
});

test("identical HTTP and prompt hooks keep their own IDs, tags, and switch state across non-reverse and post-edit restores", (t) => {
  const env = openEnv(t, "packdeck-ident-http-prompt-");
  const claudeFile = path.join(env.homes.claude, "settings.json");
  write(claudeFile, JSON.stringify({
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "http", url: "https://example.com/hook", timeout: 11 }] },
        { matcher: "Bash", hooks: [{ type: "http", url: "https://example.com/hook", timeout: 22 }] },
      ],
      PostToolUse: [
        { matcher: "Write", hooks: [{ type: "prompt", prompt: "Verify patch", timeout: 31 }] },
        { matcher: "Write", hooks: [{ type: "prompt", prompt: "Verify patch", timeout: 32 }] },
      ],
    },
  }, null, 2) + "\n");

  const grokFile = path.join(env.homes.grok, "config.toml");
  write(grokFile, [
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "http"\nurl = "https://example.com/hook"\ntimeout = 41\n',
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "http"\nurl = "https://example.com/hook"\ntimeout = 42\n',
  ].join("\n"));

  const initial = env.engine.hooks();
  const pairs = [
    [initial.find((h) => h.timeout === 11)!, initial.find((h) => h.timeout === 22)!],
    [initial.find((h) => h.timeout === 31)!, initial.find((h) => h.timeout === 32)!],
    [initial.find((h) => h.timeout === 41)!, initial.find((h) => h.timeout === 42)!],
  ];
  saveTags(env.homes.packdeck, Object.fromEntries(pairs.flat().map((h) => [hookTagKey(h), [`tag-${h.timeout}`]])));

  for (const [first, second] of pairs) {
    env.engine.toggleHook(first.id, false);
    env.engine.toggleHook(second.id, false);
    env.engine.toggleHook(first.id, true);
    env.engine.toggleHook(second.id, true);
  }

  // Also test second-off -> file edit -> second-on on Grok HTTP and Claude HTTP/prompt.
  env.engine.toggleHook(pairs[2][1].id, false);
  write(grokFile, `note = "kept"\n\n${fs.readFileSync(grokFile, "utf8")}`);
  env.engine.toggleHook(pairs[2][1].id, true);

  env.engine.toggleHook(pairs[0][1].id, false);
  const editedClaude = JSON.parse(fs.readFileSync(claudeFile, "utf8")) as Record<string, unknown>;
  editedClaude.note = "kept";
  write(claudeFile, JSON.stringify(editedClaude, null, 2) + "\n");
  env.engine.toggleHook(pairs[0][1].id, true);

  const snap = env.panel["packdeck.snapshot"]();
  for (const want of pairs.flat()) {
    const found = snap.hooks.find((h) => h.timeout === want.timeout)!;
    assert.equal(found.id, want.id);
    assert.equal(hookTagKey(found), hookTagKey(want));
    assert.deepEqual(snap.tags[hookTagKey(found)], [`tag-${want.timeout}`]);
    assert.equal(found.states[0].status, "on");
  }
});

test("byte-for-byte identical hooks survive post-edit restore without shifting ~/.grok/disabled-hooks or losing tags, guardrails, or copies", (t) => {
  const env = openEnv(t, "packdeck-byte-ident-");
  const script = path.join(env.root, "scripts", "same.mjs");
  write(script, "process.exit(0);\n");
  const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
  const cfg = path.join(env.homes.grok, "config.toml");
  write(cfg, [
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\n`,
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\n`,
  ].join("\n"));
  write(path.join(env.homes.grok, "disabled-hooks"), "user:pre_tool_use[0].hooks[0]\n");

  const [first, second] = env.engine.hooks({ harness: "grok" });
  assert.notEqual(first.id, second.id);
  assert.equal(first.states[0].status, "off-external");
  assert.equal(second.states[0].status, "on");
  env.engine.saveHookGuardrail(first.id, { name: "g-0", expect: "allow" });
  env.engine.saveHookGuardrail(second.id, { name: "g-1", expect: "deny" });
  saveTags(env.homes.packdeck, { [hookTagKey(first)]: ["t-0"], [hookTagKey(second)]: ["t-1"] });

  env.engine.toggleHook(second.id, false);
  write(cfg, `note = "kept"\n\n${fs.readFileSync(cfg, "utf8")}`);
  assert.deepEqual(env.engine.hookGuardrails(first.id).map((c) => c.name), ["g-0"]);
  assert.deepEqual(env.engine.hookGuardrails(second.id).map((c) => c.name), ["g-1"]);
  env.engine.toggleHook(second.id, true);

  const after = env.engine.hooks({ harness: "grok" });
  assert.equal(after.length, 2);
  assert.deepEqual(after.map((h) => h.id), [first.id, second.id]);
  assert.deepEqual(after.map((h) => h.states[0].status), ["off-external", "on"]);
  assert.deepEqual(env.engine.hookGuardrails(first.id).map((c) => c.name), ["g-0"]);
  assert.deepEqual(env.engine.hookGuardrails(second.id).map((c) => c.name), ["g-1"]);
  const tags = loadTags(env.homes.packdeck);
  assert.deepEqual(tags[hookTagKey(first)], ["t-0"]);
  assert.deepEqual(tags[hookTagKey(second)], ["t-1"]);
});

test("parted Grok Build config.toml with identical non-parted siblings never splits the parted group or trades IDs", (t) => {
  const env = openEnv(t, "packdeck-parted-ident-");
  const script = path.join(env.root, "scripts", "check.mjs");
  write(script, "process.exit(0);\n");
  const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
  const cfg = path.join(env.homes.grok, "config.toml");
  write(cfg, [
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n',
    '[[hooks.PostToolUse]]\ntype = "command"\ncommand = "echo post"\n',
    '[ui]\ntheme = "dark"\n',
    `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 11\n`,
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 22\n`,
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 33\n`,
    `[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 44\n`,
    `[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 55\n`,
  ].join("\n"));

  const initial = env.engine.hooks({ harness: "grok" }).filter((h) => h.timeout !== undefined);
  const byTimeout = new Map(initial.map((h) => [h.timeout!, h]));
  for (const h of initial) {
    env.engine.saveHookGuardrail(h.id, { name: `case-${h.timeout}`, expect: "allow" });
  }
  saveTags(env.homes.packdeck, Object.fromEntries(initial.map((h) => [hookTagKey(h), [`tag-${h.timeout}`]])));

  const assertAllIntact = (label: string) => {
    const snap = env.panel["packdeck.snapshot"]();
    for (const [timeout, want] of byTimeout) {
      const found = snap.hooks.find((h) => h.timeout === timeout)!;
      assert.equal(found.id, want.id, `${label} timeout=${timeout} ID`);
      assert.equal(found.matcher, want.matcher, `${label} timeout=${timeout} matcher`);
      assert.equal(hookTagKey(found), hookTagKey(want), `${label} timeout=${timeout} tagKey`);
      assert.deepEqual(snap.tags[hookTagKey(found)], [`tag-${timeout}`], `${label} timeout=${timeout} tags`);
      assert.deepEqual(env.engine.hookGuardrails(found.id).map((c) => c.name), [`case-${timeout}`], `${label} timeout=${timeout} guardrails`);
    }
    assert.equal(snap.hooks.find((h) => h.timeout === 11)!.states[0].canToggle, false, `${label} parted hook stays read-only`);
  };

  // Switch off the first unfiltered sibling (44) while the parted Bash hook (legacy matcher "") and 55 stay live.
  env.engine.toggleHook(byTimeout.get(44)!.id, false);
  write(cfg, `note = "kept-1"\n\n${fs.readFileSync(cfg, "utf8")}`);
  env.engine.toggleHook(byTimeout.get(44)!.id, true);
  assertAllIntact("after restoring 44 between parted 11 and 55");

  // Switch off 22, 33, and 55, edit config.toml, and restore in non-reverse order (33 -> 55 -> 22).
  env.engine.toggleHook(byTimeout.get(22)!.id, false);
  env.engine.toggleHook(byTimeout.get(33)!.id, false);
  env.engine.toggleHook(byTimeout.get(55)!.id, false);
  write(cfg, `note2 = "kept-2"\n\n${fs.readFileSync(cfg, "utf8")}`);

  for (const timeout of [33, 55, 22]) {
    env.engine.toggleHook(byTimeout.get(timeout)!.id, true);
  }
  assertAllIntact("after non-reverse 33 -> 55 -> 22");
});

test("TOML restoration before a later identical hook keeps leading comments attached and preserves UTF-8 BOM", (t) => {
  const env = openEnv(t, "packdeck-toml-bom-comment-");
  const script = path.join(env.root, "scripts", "check.mjs");
  write(script, "process.exit(0);\n");
  const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
  const cfg = path.join(env.homes.grok, "config.toml");
  write(cfg, [
    '\uFEFF# First hook\n[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ' + JSON.stringify(cmd) + "\ntimeout = 11\n",
    '# Second hook comment\n[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ' + JSON.stringify(cmd) + "\ntimeout = 22\n",
  ].join("\n"));

  const [first, second] = env.engine.hooks({ harness: "grok" });
  env.engine.toggleHook(first.id, false);
  write(cfg, `${fs.readFileSync(cfg, "utf8")}\n# Footer\n[ui]\ntheme = "dark"\n`);
  env.engine.toggleHook(first.id, true);

  const afterText = fs.readFileSync(cfg, "utf8");
  assert.equal(afterText.startsWith("\uFEFF"), true, "BOM kept at start");
  assert.equal(afterText.indexOf("\uFEFF", 1), -1, "no mid-file BOM");
  assert.ok(afterText.includes('# Second hook comment\n[[hooks.PreToolUse]]'), "leading comment stayed above second hook");
  assert.doesNotThrow(() => parseToml(afterText));
  const after = env.engine.hooks({ harness: "grok" });
  assert.equal(after.find((h) => h.timeout === 11)?.id, first.id);
  assert.equal(after.find((h) => h.timeout === 22)?.id, second.id);
});

test("refuses cleanly without changing files or IDs when a hand edit merges identical peers around a stashed direct TOML block", (t) => {
  const env = openEnv(t, "packdeck-toml-impossible-merge-");
  const script = path.join(env.root, "scripts", "check.mjs");
  write(script, "process.exit(0);\n");
  const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
  const cfg = path.join(env.homes.grok, "config.toml");
  write(cfg, [
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 11\n`,
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 22\n`,
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 33\n`,
  ].join("\n"));

  const middle = env.engine.hooks({ harness: "grok" }).find((h) => h.timeout === 22)!;
  env.engine.toggleHook(middle.id, false);
  // Hand-edit the two remaining direct blocks into a single inline-array group.
  const merged = `[[hooks.PreToolUse]]\nmatcher = "Bash"\nhooks = [{ type = "command", command = ${JSON.stringify(cmd)}, timeout = 11 }, { type = "command", command = ${JSON.stringify(cmd)}, timeout = 33 }]\n`;
  write(cfg, merged);

  assert.throws(() => env.engine.toggleHook(middle.id, true), /between two hooks in the same group without changing hook IDs/);
  assert.equal(fs.readFileSync(cfg, "utf8"), merged);
  assert.equal(loadStashedHooks(env.homes.packdeck).length, 1);
});

test("editing a shared script while identical hooks are off preserves order, occurrence slots, tags, and guardrails across JSON and TOML", (t) => {
  const specs = [
    {
      name: "claude settings.json",
      harness: "claude" as const,
      writeThree: (env: ReturnType<typeof openEnv>, cmd: string) => {
        const file = path.join(env.homes.claude, "settings.json");
        write(file, JSON.stringify({
          hooks: {
            PreToolUse: [11, 22, 33].map((timeout) => ({
              matcher: "Bash",
              hooks: [{ type: "command", command: cmd, timeout }],
            })),
          },
        }, null, 2) + "\n");
        return file;
      },
      writeTwo: (env: ReturnType<typeof openEnv>, cmd: string) => {
        const file = path.join(env.homes.claude, "settings.json");
        write(file, JSON.stringify({
          hooks: {
            PreToolUse: [11, 22].map((timeout) => ({
              matcher: "Bash",
              hooks: [{ type: "command", command: cmd, timeout }],
            })),
          },
        }, null, 2) + "\n");
        return file;
      },
    },
    {
      name: "grok config.toml",
      harness: "grok" as const,
      writeThree: (env: ReturnType<typeof openEnv>, cmd: string) => {
        const file = path.join(env.homes.grok, "config.toml");
        write(file, [11, 22, 33]
          .map((timeout) => `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = ${timeout}\n`)
          .join("\n"));
        return file;
      },
      writeTwo: (env: ReturnType<typeof openEnv>, cmd: string) => {
        const file = path.join(env.homes.grok, "config.toml");
        write(file, [11, 22]
          .map((timeout) => `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = ${timeout}\n`)
          .join("\n"));
        return file;
      },
    },
  ];

  const occOf = (id: string) => Number(/:[0-9a-f]{8}:(\d+)$/.exec(id)?.[1] ?? 0);

  for (const spec of specs) {
    // 3-hook form: A off -> B off -> edit shared script -> B on -> A on must restore [A, B, C] (never [A, C, B]).
    {
      const env = openEnv(t, "packdeck-script-edit-3-");
      const script = path.join(env.root, "scripts", "shared.mjs");
      write(script, "process.exit(0); // v1\n");
      const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
      spec.writeThree(env, cmd);

      const initial = [11, 22, 33].map((timeout) => env.engine.hooks({ harness: spec.harness }).find((h) => h.timeout === timeout)!);
      for (const h of initial) env.engine.saveHookGuardrail(h.id, { name: `g-${h.timeout}`, expect: "allow" });
      saveTags(env.homes.packdeck, Object.fromEntries(initial.map((h) => [hookTagKey(h), [`t-${h.timeout}`]])));

      env.engine.toggleHook(initial[0].id, false);
      env.engine.toggleHook(initial[1].id, false);
      write(script, "process.exit(0); // v2\n");

      const liveMid = env.engine.hooks({ harness: spec.harness }).find((h) => h.timeout === 33)!;
      assert.equal(occOf(liveMid.id), 2, `${spec.name} 3-hook C stays at slot 2 after script edit`);

      env.engine.toggleHook(initial[1].id, true);
      env.engine.toggleHook(initial[0].id, true);

      const snap = env.panel["packdeck.snapshot"]();
      const after = [11, 22, 33].map((timeout) => snap.hooks.find((h) => h.timeout === timeout)!);
      assert.deepEqual(after.map((h) => occOf(h.id)), [0, 1, 2], `${spec.name} 3-hook order [A, B, C]`);
      for (let i = 0; i < 3; i += 1) {
        assert.equal(hookTagKey(after[i]), hookTagKey(initial[i]), `${spec.name} 3-hook tagKey ${i}`);
        assert.deepEqual(snap.tags[hookTagKey(after[i])], [`t-${initial[i].timeout}`], `${spec.name} 3-hook tags ${i}`);
        assert.deepEqual(env.engine.hookGuardrails(after[i].id).map((c) => c.name), [`g-${initial[i].timeout}`], `${spec.name} 3-hook guardrails ${i}`);
        assert.equal(after[i].states[0].status, "on");
      }
    }

    // 2-hook form: A off -> edit shared script -> B off -> A on -> B on must restore [A, B] (never [B, A]).
    {
      const env = openEnv(t, "packdeck-script-edit-2-");
      const script = path.join(env.root, "scripts", "shared2.mjs");
      write(script, "process.exit(0); // v1\n");
      const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
      spec.writeTwo(env, cmd);

      const initial = [11, 22].map((timeout) => env.engine.hooks({ harness: spec.harness }).find((h) => h.timeout === timeout)!);
      for (const h of initial) env.engine.saveHookGuardrail(h.id, { name: `g-${h.timeout}`, expect: "allow" });
      saveTags(env.homes.packdeck, Object.fromEntries(initial.map((h) => [hookTagKey(h), [`t-${h.timeout}`]])));

      env.engine.toggleHook(initial[0].id, false);
      write(script, "process.exit(0); // v2\n");

      const liveB = env.engine.hooks({ harness: spec.harness }).find((h) => h.timeout === 22)!;
      assert.equal(occOf(liveB.id), 1, `${spec.name} 2-hook B keeps slot 1 after script edit`);
      env.engine.toggleHook(liveB.id, false);

      env.engine.toggleHook(initial[0].id, true);
      env.engine.toggleHook(liveB.id, true);

      const snap = env.panel["packdeck.snapshot"]();
      const after = [11, 22].map((timeout) => snap.hooks.find((h) => h.timeout === timeout)!);
      assert.deepEqual(after.map((h) => occOf(h.id)), [0, 1], `${spec.name} 2-hook order [A, B]`);
      for (let i = 0; i < 2; i += 1) {
        assert.equal(hookTagKey(after[i]), hookTagKey(initial[i]), `${spec.name} 2-hook tagKey ${i}`);
        assert.deepEqual(snap.tags[hookTagKey(after[i])], [`t-${initial[i].timeout}`], `${spec.name} 2-hook tags ${i}`);
        assert.deepEqual(env.engine.hookGuardrails(after[i].id).map((c) => c.name), [`g-${initial[i].timeout}`], `${spec.name} 2-hook guardrails ${i}`);
        assert.equal(after[i].states[0].status, "on");
      }
    }
  }
});

test("unrelated Grok TOML hooks still append after a file edit so a later hook disabled in ~/.grok/disabled-hooks is not shifted", (t) => {
  const forms = [
    {
      name: "nested-table",
      text: [
        '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "echo alpha"\n',
        '[[hooks.PreToolUse]]\nmatcher = "Read"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "echo beta"\n',
      ].join("\n"),
    },
    {
      name: "inline-array",
      text: [
        '[[hooks.PreToolUse]]\nmatcher = "Bash"\nhooks = [{ type = "command", command = "echo alpha" }]\n',
        '[[hooks.PreToolUse]]\nmatcher = "Read"\nhooks = [{ type = "command", command = "echo beta" }]\n',
      ].join("\n"),
    },
    {
      name: "direct block",
      text: [
        '[[hooks.PreToolUse]]\nmatcher = "Bash"\ntype = "command"\ncommand = "echo alpha"\n',
        '[[hooks.PreToolUse]]\nmatcher = "Read"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "echo beta"\n',
      ].join("\n"),
    },
  ];

  for (const form of forms) {
    const env = openEnv(t, "packdeck-unrelated-append-");
    const cfg = path.join(env.homes.grok, "config.toml");
    write(cfg, form.text);
    const alpha = env.engine.hooks({ harness: "grok" }).find((h) => h.command === "echo alpha")!;
    env.engine.toggleHook(alpha.id, false, "grok");
    // Now beta sits at pre_tool_use[0].hooks[0]; disable it externally and hand-edit config.toml.
    write(path.join(env.homes.grok, "disabled-hooks"), "user:pre_tool_use[0].hooks[0]\n");
    write(cfg, `note = "kept"\n\n${fs.readFileSync(cfg, "utf8")}`);

    env.engine.toggleHook(alpha.id, true, "grok");
    const hooksAfter = env.engine.hooks({ harness: "grok" });
    const betaAfter = hooksAfter.find((h) => h.command === "echo beta")!;
    const alphaAfter = hooksAfter.find((h) => h.command === "echo alpha")!;
    assert.equal(betaAfter.groupIndex, 0, `${form.name}: beta stayed at group 0`);
    assert.equal(betaAfter.states[0].status, "off-external", `${form.name}: beta stayed off-external`);
    assert.equal(alphaAfter.groupIndex, 1, `${form.name}: alpha appended at group 1`);
    assert.equal(alphaAfter.states[0].status, "on", `${form.name}: alpha is on`);
  }
});

test("restoring a removed TOML group keeps it separate so another hook disabled at [0].hooks[1] in ~/.grok/disabled-hooks is not shifted", (t) => {
  const forms = [
    {
      name: "nested-table",
      build: (cmd: string, otherCmd: string) => [
        '[[hooks.PreToolUse]]\nmatcher = "Bash"\n',
        `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 11\n`,
        `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(otherCmd)}\ntimeout = 99\n`,
        `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 22\n`,
      ].join("\n"),
    },
    {
      name: "inline-array",
      build: (cmd: string, otherCmd: string) => [
        `[[hooks.PreToolUse]]\nmatcher = "Bash"\nhooks = [{ type = "command", command = ${JSON.stringify(cmd)}, timeout = 11 }, { type = "command", command = ${JSON.stringify(otherCmd)}, timeout = 99 }]\n`,
        `[[hooks.PreToolUse]]\nmatcher = "Bash"\nhooks = [{ type = "command", command = ${JSON.stringify(cmd)}, timeout = 22 }]\n`,
      ].join("\n"),
    },
    {
      name: "table-array",
      build: (cmd: string, otherCmd: string) => [
        "[hooks]",
        `PreToolUse = [{ matcher = "Bash", hooks = [{ type = "command", command = ${JSON.stringify(cmd)}, timeout = 11 }, { type = "command", command = ${JSON.stringify(otherCmd)}, timeout = 99 }] }, { matcher = "Bash", hooks = [{ type = "command", command = ${JSON.stringify(cmd)}, timeout = 22 }] }]`,
        "",
      ].join("\n"),
    },
  ];

  for (const form of forms) {
    const env = openEnv(t, "packdeck-removed-group-guard-");
    const script = path.join(env.root, "scripts", "dup.mjs");
    const otherScript = path.join(env.root, "scripts", "other.mjs");
    write(script, "process.exit(0); // dup\n");
    write(otherScript, "process.exit(0); // other\n");
    const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
    const otherCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(otherScript)}`;
    const cfg = path.join(env.homes.grok, "config.toml");
    write(cfg, form.build(cmd, otherCmd));
    write(path.join(env.homes.grok, "disabled-hooks"), "user:pre_tool_use[0].hooks[1]\n");

    const hooks0 = env.engine.hooks({ harness: "grok" });
    const first = hooks0.find((h) => h.timeout === 11)!;
    const other = hooks0.find((h) => h.timeout === 99)!;
    const second = hooks0.find((h) => h.timeout === 22)!;
    assert.equal(other.states[0].status, "off-external", form.name);
    env.engine.saveHookGuardrail(first.id, { name: "g-11", expect: "allow" });
    env.engine.saveHookGuardrail(second.id, { name: "g-22", expect: "deny" });
    saveTags(env.homes.packdeck, { [hookTagKey(first)]: ["t-11"], [hookTagKey(second)]: ["t-22"] });

    env.engine.toggleHook(second.id, false, "grok");
    write(cfg, `note = "kept"\n\n${fs.readFileSync(cfg, "utf8")}`);
    env.engine.toggleHook(second.id, true, "grok");

    const parsed = parseToml(fs.readFileSync(cfg, "utf8")) as { hooks: { PreToolUse: unknown[] } };
    assert.equal(parsed.hooks.PreToolUse.length, 2, `${form.name}: restored second hook stays in its own group`);
    const snap = env.panel["packdeck.snapshot"]();
    assert.equal(snap.hooks.find((h) => h.timeout === 99)?.states[0].status, "off-external", form.name);
    assert.equal(snap.hooks.find((h) => h.timeout === 11)?.id, first.id, form.name);
    assert.equal(snap.hooks.find((h) => h.timeout === 22)?.id, second.id, form.name);
    assert.deepEqual(snap.tags[hookTagKey(first)], ["t-11"], form.name);
    assert.deepEqual(snap.tags[hookTagKey(second)], ["t-22"], form.name);
    assert.deepEqual(env.engine.hookGuardrails(first.id).map((c) => c.name), ["g-11"], form.name);
    assert.deepEqual(env.engine.hookGuardrails(second.id).map((c) => c.name), ["g-22"], form.name);
  }
});

test("hand-adding a third identical hook while the second is stashed restores the second between the first and third", (t) => {
  const env = openEnv(t, "packdeck-ident-third-added-");
  const script = path.join(env.root, "scripts", "check.mjs");
  write(script, "process.exit(0);\n");
  const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
  const cfg = path.join(env.homes.grok, "config.toml");
  write(cfg, [
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 11\n`,
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 22\n`,
  ].join("\n"));

  const [first, second] = env.engine.hooks({ harness: "grok" });
  env.engine.saveHookGuardrail(first.id, { name: "g-11", expect: "allow" });
  env.engine.saveHookGuardrail(second.id, { name: "g-22", expect: "deny" });
  saveTags(env.homes.packdeck, { [hookTagKey(first)]: ["t-11"], [hookTagKey(second)]: ["t-22"] });

  env.engine.toggleHook(second.id, false);
  write(cfg, [
    fs.readFileSync(cfg, "utf8").trimEnd(),
    "",
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 33\n`,
  ].join("\n"));

  const whileOff = env.engine.hooks({ harness: "grok" });
  const added = whileOff.find((h) => h.timeout === 33)!;
  assert.notEqual(added.id, first.id);
  assert.notEqual(added.id, second.id);
  env.engine.saveHookGuardrail(added.id, { name: "g-33", expect: "allow" });
  saveTags(env.homes.packdeck, { ...loadTags(env.homes.packdeck), [hookTagKey(added)]: ["t-33"] });

  env.engine.toggleHook(second.id, true);
  const snap = env.panel["packdeck.snapshot"]();
  for (const [want, tag, gname] of [[first, "t-11", "g-11"], [second, "t-22", "g-22"], [added, "t-33", "g-33"]] as const) {
    const found = snap.hooks.find((h) => h.timeout === want.timeout)!;
    assert.equal(found.id, want.id);
    assert.equal(hookTagKey(found), hookTagKey(want));
    assert.deepEqual(snap.tags[hookTagKey(found)], [tag]);
    assert.deepEqual(env.engine.hookGuardrails(found.id).map((c) => c.name), [gname]);
    assert.equal(found.states[0].status, "on");
  }
});

test("rejoining a shifted group with no identical sibling picks the first matching group in JSON and TOML", (t) => {
  const cases = [
    {
      name: "claude settings.json",
      harness: "claude" as const,
      setup: (env: ReturnType<typeof openEnv>) => {
        const file = path.join(env.homes.claude, "settings.json");
        write(file, JSON.stringify({
          hooks: {
            PreToolUse: [
              { matcher: "Read", hooks: [{ type: "command", command: "echo r1" }] },
              { matcher: "Read", hooks: [{ type: "command", command: "echo r2" }] },
              { matcher: "Bash", hooks: [{ type: "command", command: "echo a" }, { type: "command", command: "echo b" }] },
              { matcher: "Bash", hooks: [{ type: "command", command: "echo x" }] },
            ],
          },
        }, null, 2) + "\n");
        return {
          dropReadGroups: () => {
            const doc = JSON.parse(fs.readFileSync(file, "utf8")) as { hooks: { PreToolUse: Array<{ matcher?: string }> } };
            doc.hooks.PreToolUse = doc.hooks.PreToolUse.filter((g) => g.matcher !== "Read");
            write(file, JSON.stringify(doc, null, 2) + "\n");
          },
        };
      },
    },
    {
      name: "grok config.toml nested-table",
      harness: "grok" as const,
      setup: (env: ReturnType<typeof openEnv>) => {
        const file = path.join(env.homes.grok, "config.toml");
        write(file, [
          '[[hooks.PreToolUse]]\nmatcher = "Read"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "echo r1"\n',
          '[[hooks.PreToolUse]]\nmatcher = "Read"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "echo r2"\n',
          '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "echo a"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "echo b"\n',
          '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "echo x"\n',
        ].join("\n"));
        return {
          dropReadGroups: () => {
            write(file, [
              '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "echo b"\n',
              '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "echo x"\n',
            ].join("\n"));
          },
        };
      },
    },
    {
      name: "grok config.toml inline-array",
      harness: "grok" as const,
      setup: (env: ReturnType<typeof openEnv>) => {
        const file = path.join(env.homes.grok, "config.toml");
        write(file, [
          '[[hooks.PreToolUse]]\nmatcher = "Read"\nhooks = [{ type = "command", command = "echo r1" }]\n',
          '[[hooks.PreToolUse]]\nmatcher = "Read"\nhooks = [{ type = "command", command = "echo r2" }]\n',
          '[[hooks.PreToolUse]]\nmatcher = "Bash"\nhooks = [{ type = "command", command = "echo a" }, { type = "command", command = "echo b" }]\n',
          '[[hooks.PreToolUse]]\nmatcher = "Bash"\nhooks = [{ type = "command", command = "echo x" }]\n',
        ].join("\n"));
        return {
          dropReadGroups: () => {
            write(file, [
              '[[hooks.PreToolUse]]\nmatcher = "Bash"\nhooks = [{ type = "command", command = "echo b" }]\n',
              '[[hooks.PreToolUse]]\nmatcher = "Bash"\nhooks = [{ type = "command", command = "echo x" }]\n',
            ].join("\n"));
          },
        };
      },
    },
    {
      name: "grok config.toml table-array",
      harness: "grok" as const,
      setup: (env: ReturnType<typeof openEnv>) => {
        const file = path.join(env.homes.grok, "config.toml");
        write(file, [
          "[hooks]",
          'PreToolUse = [{ matcher = "Read", hooks = [{ type = "command", command = "echo r1" }] }, { matcher = "Read", hooks = [{ type = "command", command = "echo r2" }] }, { matcher = "Bash", hooks = [{ type = "command", command = "echo a" }, { type = "command", command = "echo b" }] }, { matcher = "Bash", hooks = [{ type = "command", command = "echo x" }] }]',
          "",
        ].join("\n"));
        return {
          dropReadGroups: () => {
            write(file, [
              "[hooks]",
              'PreToolUse = [{ matcher = "Bash", hooks = [{ type = "command", command = "echo b" }] }, { matcher = "Bash", hooks = [{ type = "command", command = "echo x" }] }]',
              "",
            ].join("\n"));
          },
        };
      },
    },
  ];

  for (const tc of cases) {
    const env = openEnv(t, "packdeck-first-match-group-");
    const { dropReadGroups } = tc.setup(env);
    const hookA = env.engine.hooks({ harness: tc.harness }).find((h) => h.command === "echo a")!;
    env.engine.toggleHook(hookA.id, false, tc.harness);
    dropReadGroups();
    env.engine.toggleHook(hookA.id, true, tc.harness);

    const hooksAfter = env.engine.hooks({ harness: tc.harness });
    const aAfter = hooksAfter.find((h) => h.command === "echo a")!;
    const bAfter = hooksAfter.find((h) => h.command === "echo b")!;
    const xAfter = hooksAfter.find((h) => h.command === "echo x")!;
    assert.equal(aAfter.groupIndex, bAfter.groupIndex, `${tc.name}: A returns beside B in the first Bash group`);
    assert.notEqual(aAfter.groupIndex, xAfter.groupIndex, `${tc.name}: A does not jump into X's group`);
  }
});
