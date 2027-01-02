// Single source of truth for Packdeck CLI commands, flags, argument validation, --help output, and `packdeck schema`.
import discovery from "./cli-discovery.json" with { type: "json" };
import { CLI_EXIT_CODE_TABLE } from "./cli-errors.ts";
import { PackdeckError } from "./store.ts";

export const DISCOVERY_COMMANDS: readonly string[] = discovery.discoveryCommands;
export const HELP_FLAGS: readonly string[] = discovery.helpFlags;
export const VERSION_FLAGS: readonly string[] = discovery.versionFlags;

export type CliCategory =
  | "Discovery"
  | "Packs & Library"
  | "Profiles & Bindings"
  | "Switching"
  | "Diagnostics & Testing"
  | "Plugins & Change Sets"
  | "Drafts & AI"
  | "Tags & Organize"
  | "Settings & Restore";

export interface CliPositionalSchema {
  name: string;
  required: boolean;
  variadic: boolean;
}

export interface CliFlagSchema {
  name: string;
  takesValue: boolean;
  repeatable: boolean;
  freeText: boolean;
}

export interface CliFormSchema {
  name: string;
  command: string;
  subcommand: string | null;
  category: CliCategory;
  summary: string;
  usage: string;
  readOnly: boolean;
  positionals: CliPositionalSchema[];
  flags: CliFlagSchema[];
  mutuallyExclusive: string[][];
  requires: Array<{ flag: string; with: string }>;
}

export interface CliCommandGroupSchema {
  command: string;
  category: CliCategory;
  summary: string;
  subcommands: string[];
  forms: CliFormSchema[];
}

export interface CliRootSchema {
  schemaVersion: 1;
  name: "packdeck";
  version: string;
  globalFlags: Array<{ name: string; aliases?: string[]; type: "boolean"; description: string }>;
  exitCodes: typeof CLI_EXIT_CODE_TABLE;
  errorEnvelope: {
    stream: "stderr";
    stdout: "";
    shape: {
      ok: false;
      error: {
        code: string;
        exitCode: "number";
        message: "string";
        notices: string;
      };
    };
    note: string;
  };
  commands: CliCommandGroupSchema[];
}

export interface CliFormValidation {
  words: string[];
  flags: string[];
  valued: string[];
  repeated: string[];
}

interface RawFormSpec {
  names: string;
  takes: string;
  category: CliCategory;
  summary: string;
  readOnly?: boolean;
  ownParser?: boolean;
  repeated?: string[];
}

// The value of these is the person's own text or JSON, so it may look like a flag or be empty.
export const FREE: readonly string[] = discovery.freeTextFlags;
const DEFAULT_REPEATED = ["--skills", "--profile", "--use", "--env", "--env-opt-in"];

// Two of these at once name two things, and the command would read only one of them.
export const ONE_OF: Record<string, string[][]> = {
  "update": [["--check", "[pack]"], ["--check", "--apply"]],
  "profile add": [["--skill", "--hook", "--agent", "--mcp", "--command", "--member"]],
  "profile remove": [["--skill", "--hook", "--agent", "--mcp", "--command", "--member"]],
  "profile import": [["--file", "<file>"]],
  "launch-cmd": [["--skill", "--agent", "--profile", "[name]"], ["--agent", "--path"], ["--profile", "--pack"], ["--profile", "--path"]],
  "read": [["--pack", "[pack:skill]"]],
  "stage import": [["--source", "--entry"]],
  "hooks test": [["--event", "--preset"]],
  "restore": [["--dry-run", "--hash"], ["--agent", "--switched-off"]],
  "tags batch": [["--set", "--add"], ["--set", "--remove"]],
  "organize apply": [["--picks", "--from-reply"]],
};

// The first of each two is read only beside the second.
export const GOES_WITH: Record<string, [string, string][]> = {
  "profile import": [["--digest", "--apply"], ["--use", "--apply"]],
  "hooks test": [["--preview-hash", "--run"]],
  "launch-cmd": [["--preview-hash", "--launch"]],
  "mcp translate": [["--hash", "--apply"]],
  "stage import": [["--destination", "--source"]],
  "send": [["--destination", "--route"]],
};

const RAW_SPECS: readonly RawFormSpec[] = [
  // Discovery
  { names: "help", takes: "[command] [subcommand]", category: "Discovery", summary: "Show help for Packdeck or a specific command.", readOnly: true },
  { names: "version", takes: "", category: "Discovery", summary: "Print the Packdeck CLI version.", readOnly: true },
  { names: "schema", takes: "[command] [subcommand]", category: "Discovery", summary: "Print machine-readable JSON schema for all commands or one command.", readOnly: true },

  // Packs & Library
  { names: "add", takes: "<link-or-folder> --skills=", category: "Packs & Library", summary: "Add a pack from a GitHub link, local folder, or builtin:packdeck-tools." },
  { names: "update", takes: "[pack] --check --apply=", category: "Packs & Library", summary: "Preview what updating a library pack from its recorded source would change, or save it with --apply (requires pack-updates on). --check alone lists the library packs with a newer upstream revision." },
  { names: "remove", takes: "<pack>", category: "Packs & Library", summary: "Remove a pack from the Packdeck library." },
  { names: "list", takes: "", category: "Packs & Library", summary: "List skills in the Packdeck library.", readOnly: true },
  { names: "scan", takes: "", category: "Packs & Library", summary: "Scan agent skill folders and refresh installed records." },
  { names: "installed", takes: "--harness= --status=", category: "Packs & Library", summary: "List installed skills across detected agents.", readOnly: true },
  { names: "read", takes: "[pack:skill] --pack= --skill= --file=", category: "Packs & Library", summary: "List files in a skill or read one file's text.", readOnly: true },
  { names: "status", takes: "", category: "Packs & Library", summary: "Show library packs, profiles, switches, tags, and clashes.", readOnly: true },
  { names: "fingerprint", takes: "", category: "Packs & Library", summary: "Compare file hashes across agent skill folders.", readOnly: true },
  { names: "harnesses", takes: "", category: "Packs & Library", summary: "List detected coding agents and their skill roots.", readOnly: true },
  { names: "native-plugins", takes: "", category: "Packs & Library", summary: "List installed native agent plugins (read-only).", readOnly: true },
  { names: "instructions", takes: "", category: "Packs & Library", summary: "Inspect global instruction files, rules, and drift (read-only).", readOnly: true },

  // Profiles & Bindings
  { names: "profile create", takes: "<profile>", category: "Profiles & Bindings", summary: "Create an empty profile." },
  { names: "profile add", takes: "<profile> --pack= --skill= --hook= --agent= --mcp= --command= --kind= --member=", category: "Profiles & Bindings", summary: "Add a pack, skill, hook, agent, MCP server, or command to a profile." },
  { names: "profile remove", takes: "<profile> --pack= --skill= --hook= --agent= --mcp= --command= --kind= --member=", category: "Profiles & Bindings", summary: "Remove a pack or member from a profile." },
  { names: "profile export", takes: "--out= --profile=", category: "Profiles & Bindings", summary: "Export profiles, pack sources, and tags as portable JSON." },
  { names: "profile import", takes: "<file> --file= --preview --apply --mode= --digest= --use=", category: "Profiles & Bindings", summary: "Preview or apply an exported profile bundle without auto-fetching." },
  { names: "on", takes: "<profile>", category: "Profiles & Bindings", summary: "Switch a profile on across configured agents." },
  { names: "off", takes: "<profile>", category: "Profiles & Bindings", summary: "Switch a profile off." },
  { names: "use", takes: "[profile] --dir= --stack --dry-run", category: "Profiles & Bindings", summary: "Activate a profile (exclusively by default) or resolve the folder binding.", ownParser: true },
  { names: "bind", takes: "<profile> [dir]", category: "Profiles & Bindings", summary: "Bind a folder to a profile (shorthand for bind add)." },
  { names: "bind list", takes: "", category: "Profiles & Bindings", summary: "List saved folder-to-profile bindings.", readOnly: true },
  { names: "bind add", takes: "<profile> [dir]", category: "Profiles & Bindings", summary: "Bind a directory to a profile." },
  { names: "bind resolve", takes: "[dir]", category: "Profiles & Bindings", summary: "Show which binding matches a directory.", readOnly: true },
  { names: "bind remove", takes: "[dir]", category: "Profiles & Bindings", summary: "Remove a folder binding." },

  // Switching
  { names: "pack on", takes: "<pack>", category: "Switching", summary: "Switch all skills in a pack on." },
  { names: "pack off", takes: "<pack>", category: "Switching", summary: "Switch all skills in a pack off." },
  { names: "skill on", takes: "<skill>... --pack= --harness= --path=", category: "Switching", summary: "Switch one or more skills on." },
  { names: "skill off", takes: "<skill>... --pack= --harness= --path= --anyway", category: "Switching", summary: "Switch one or more skills off." },
  { names: "hooks, hooks list", takes: "--harness= --source= --event=", category: "Switching", summary: "List discovered hooks across agents and library packs.", readOnly: true },
  { names: "hooks on, hooks off", takes: "<hook-id>... --harness=", category: "Switching", summary: "Switch one or more hooks on or off." },
  { names: "hooks read", takes: "<hook-id>", category: "Switching", summary: "Read a hook's configuration and script source.", readOnly: true },
  { names: "hooks test", takes: "<hook-id> --run --preview --dry-run --verify --list-cases --save-case= --remove-case= --expect= --allow-http --dialect= --event= --preset= --stdin= --stdin-file= --cwd= --timeout= --preview-hash= --env-opt-in= --env=", category: "Switching", summary: "Preview, run, or verify guardrails for a hook in an isolated scratch folder." },
  { names: "agents, agents list", takes: "--harness= --source= --kind=", category: "Switching", summary: "List subagents and personas across agents and library packs.", readOnly: true },
  { names: "agents on, agents off", takes: "<agent-id>... --harness=", category: "Switching", summary: "Switch one or more subagents or personas on or off." },
  { names: "agents read", takes: "<agent-id>", category: "Switching", summary: "Read a subagent or persona definition.", readOnly: true },
  { names: "mcp, mcp list", takes: "--harness= --source= --transport=", category: "Switching", summary: "List MCP tool servers across agents and library packs.", readOnly: true },
  { names: "mcp on, mcp off", takes: "<mcp-id> --harness=", category: "Switching", summary: "Switch an installed MCP server on or off." },
  { names: "mcp read", takes: "<mcp-id>", category: "Switching", summary: "Read an MCP server configuration.", readOnly: true },
  { names: "mcp translate", takes: "<spec.json> --apply --hash=", category: "Switching", summary: "Preview or apply a credential-free MCP server translation across agents." },
  { names: "commands, commands list", takes: "--harness= --source=", category: "Switching", summary: "List slash commands across agents and library packs.", readOnly: true },
  { names: "commands on, commands off", takes: "<command-id>", category: "Switching", summary: "Switch an installed slash command on or off." },
  { names: "commands read", takes: "<command-id>", category: "Switching", summary: "Read a slash command file.", readOnly: true },
  { names: "parts", takes: "[profile]", category: "Switching", summary: "List executable pack parts (hooks, MCP servers, mods) and approval status.", readOnly: true },
  { names: "parts allow", takes: "<part-id>", category: "Switching", summary: "Interactively approve a library hook or MCP server by exact bytes." },
  { names: "parts deny", takes: "<part-id>", category: "Switching", summary: "Withdraw approval for a library hook or MCP server." },

  // Diagnostics & Testing
  { names: "doctor", takes: "--check --threshold= --format=", category: "Diagnostics & Testing", summary: "Audit credentials, broken links, drift, overlap, and compatibility (read-only).", readOnly: true, ownParser: true },
  { names: "blind-spots", takes: "--workspace= --context-window=", category: "Diagnostics & Testing", summary: "Find skills and MCP servers agents miss or truncate (read-only).", readOnly: true, ownParser: true },
  { names: "loadout", takes: "--workspace= --agent=", category: "Diagnostics & Testing", summary: "Inspect effective active items, overlap winners, and token cost.", readOnly: true },
  { names: "dedupe", takes: "--check --fix --verify-grok", category: "Diagnostics & Testing", summary: "Check for or fix duplicate loads across agents." },
  { names: "trigger test", takes: "<request> --expect= --agent=", category: "Diagnostics & Testing", summary: "Predict which skill each agent would pick for a prompt (read-only).", readOnly: true, ownParser: true },
  { names: "launch-cmd", takes: "[name] --list-harnesses --skill= --agent= --profile= --pack= --path= --harness= --cwd= --prompt= --command= --terminal= --launch --preview-hash=", category: "Diagnostics & Testing", summary: "Preview or open a native terminal command to test a skill, subagent, or profile." },

  // Plugins & Change Sets
  { names: "plugins, plugins list", takes: "--kind=", category: "Plugins & Change Sets", summary: "List Packdeck modules, views, routes, link sources, and local code plugins.", readOnly: true },
  { names: "plugins on, plugins off", takes: "<id>", category: "Plugins & Change Sets", summary: "Switch a Packdeck plugin record or approved code plugin on or off." },
  { names: "plugins inspect", takes: "<code:id>", category: "Plugins & Change Sets", summary: "Inspect an approved local code plugin.", readOnly: true },
  { names: "plugins deny", takes: "<code:id>", category: "Plugins & Change Sets", summary: "Revoke approval for a local code plugin." },
  { names: "plugins check", takes: "<file>", category: "Plugins & Change Sets", summary: "Check a change set file without applying it.", readOnly: true },
  { names: "plugins apply", takes: "<file> --digest=", category: "Plugins & Change Sets", summary: "Apply a checked change set file." },
  { names: "plugins stage", takes: "<file>", category: "Plugins & Change Sets", summary: "Stage a change set for review and Apply in the Packdeck desktop app." },
  { names: "plugins history", takes: "", category: "Plugins & Change Sets", summary: "Show applied change-set history.", readOnly: true },
  { names: "plugins undo", takes: "", category: "Plugins & Change Sets", summary: "Undo the most recent applied change set." },

  // Drafts & AI
  { names: "drafts, drafts list", takes: "--status= --kind=", category: "Drafts & AI", summary: "List open and closed drafts and their statuses.", readOnly: true },
  { names: "drafts read", takes: "<draft-id> --file=", category: "Drafts & AI", summary: "List staged files in a draft or read one file's text.", readOnly: true },
  { names: "stage import", takes: "<link> --entry= --source= --destination=", category: "Drafts & AI", summary: "Stage a public link or GitHub repository as a review draft." },
  { names: "stage folder", takes: "<folder>", category: "Drafts & AI", summary: "Stage a local folder as a review draft." },
  { names: "stage mix", takes: "--name= --profile=", category: "Drafts & AI", summary: "Stage a mix draft combining existing profiles." },
  { names: "stage build", takes: "--text= --for= --kind=", category: "Drafts & AI", summary: "Stage a new AI build draft for a skill or plugin." },
  { names: "inspect", takes: "<draft-id>", category: "Drafts & AI", summary: "Inspect a staged draft's state, checks, and preview.", readOnly: true },
  { names: "check", takes: "<draft-id> --review= --reply= --format=", category: "Drafts & AI", summary: "Run built-in checks on a draft or validate a review reply." },
  { names: "prompts", takes: "[prompt-id]", category: "Drafts & AI", summary: "List built-in prompts or print one prompt template.", readOnly: true },
  { names: "request", takes: "<draft-id> --text= --fix --review= --route=", category: "Drafts & AI", summary: "Render the exact prompt request and SHA-256 for a draft.", readOnly: true },
  { names: "send", takes: "<draft-id> --agent= --route= --request= --destination= --text= --fix --review= --model=", category: "Drafts & AI", summary: "Send a reviewed draft request through a connected AI route." },
  { names: "validate", takes: "<draft-id> --draft= --folder=", category: "Drafts & AI", summary: "Validate a JSON reply or skill folder into a staged draft." },
  { names: "confirm", takes: "<draft-id>", category: "Drafts & AI", summary: "Save a checked draft into the library or profiles." },
  { names: "cancel", takes: "<draft-id>", category: "Drafts & AI", summary: "Cancel and remove a staged draft." },
  { names: "routes", takes: "", category: "Drafts & AI", summary: "Check available connected AI routes.", readOnly: true },
  { names: "account list", takes: "", category: "Drafts & AI", summary: "List connected AI accounts.", readOnly: true },
  { names: "account connect", takes: "<codex|grok>", category: "Drafts & AI", summary: "Sign in to a Codex or Grok account for Send." },
  { names: "account disconnect", takes: "<codex|grok>", category: "Drafts & AI", summary: "Remove a saved Codex or Grok account." },

  // Tags & Organize
  { names: "tags, tags list", takes: "--key= --tag=", category: "Tags & Organize", summary: "List saved tags across skills, hooks, agents, MCP servers, and commands.", readOnly: true },
  { names: "tags set", takes: "<key> [tag]... --clear", category: "Tags & Organize", summary: "Replace all tags on one item key (or clear them with --clear)." },
  { names: "tags add", takes: "<key> <tag>...", category: "Tags & Organize", summary: "Add one or more tags to an item key." },
  { names: "tags remove", takes: "<key> <tag>...", category: "Tags & Organize", summary: "Remove one or more tags from an item key." },
  { names: "tags clear", takes: "<key>", category: "Tags & Organize", summary: "Clear all tags on an item key." },
  { names: "tags batch", takes: "--key= --add= --remove= --set=", category: "Tags & Organize", summary: "Add, remove, or replace tags across multiple item keys in one write.", repeated: ["--key", "--add", "--remove", "--set"] },
  { names: "organize, organize audit", takes: "--page=", category: "Tags & Organize", summary: "Run the offline Library Organizer duplicate and drift audit.", readOnly: true },
  { names: "organize request", takes: "--page=", category: "Tags & Organize", summary: "Build the bounded Organizer metadata prompt, SHA-256, and snapshot.", readOnly: true },
  { names: "organize check", takes: "--request= --snapshot= --reply= --page=", category: "Tags & Organize", summary: "Validate an Organizer JSON reply against a shown request and snapshot." },
  { names: "organize send", takes: "--agent= --request= --snapshot= --page= --model=", category: "Tags & Organize", summary: "Send a shown Organizer request to codex, grok, or claude (never Antigravity)." },
  { names: "organize apply", takes: "--request= --snapshot= --picks= --from-reply --page=", category: "Tags & Organize", summary: "Apply reviewed Organizer tag picks against the exact shown request and snapshot." },

  // Settings & Restore
  { names: "setting single-skill-switch", takes: "<on|off>", category: "Settings & Restore", summary: "Turn single-skill plugin takeover on or off." },
  { names: "setting withdraw-before-removal", takes: "<on|off>", category: "Settings & Restore", summary: "Require taking back approvals before removing a pack in Plugins." },
  { names: "setting package-runners", takes: "<on|off>", category: "Settings & Restore", summary: "Allow or refuse version-pinned package runners in pack parts." },
  { names: "setting pack-updates", takes: "<on|off>", category: "Settings & Restore", summary: "Allow or refuse on-demand pack updates." },
  { names: "setting grok-dedupe", takes: "<smart-omission|disable-compat>", category: "Settings & Restore", summary: "Choose Grok Build terminal deduplication mode." },
  { names: "restore", takes: "--dry-run --hash= --agent= --switched-off", category: "Settings & Restore", summary: "Preview or revert all or scoped (--agent, --switched-off) agent settings changes made by Packdeck." },
];

function parsePositional(token: string): CliPositionalSchema {
  const variadic = token.endsWith("...");
  const base = variadic ? token.slice(0, -3) : token;
  const required = base.startsWith("<") && base.endsWith(">");
  const name = base.replace(/^[<[]|[>\]]$/g, "");
  return { name, required, variadic };
}

function buildForms(): {
  forms: Map<string, CliFormValidation>;
  ownValued: Map<string, string[]>;
  schemas: CliFormSchema[];
  groups: CliCommandGroupSchema[];
  groupByName: Map<string, CliCommandGroupSchema>;
  formByName: Map<string, CliFormSchema>;
} {
  const forms = new Map<string, CliFormValidation>();
  const ownValued = new Map<string, string[]>();
  const schemas: CliFormSchema[] = [];
  const formByName = new Map<string, CliFormSchema>();

  for (const spec of RAW_SPECS) {
    const parts = spec.takes.split(" ").filter(Boolean);
    const wordTokens = parts.filter((part) => !part.startsWith("--"));
    const flagTokens = parts.filter((part) => part.startsWith("--"));
    const flagNames = flagTokens.map((part) => part.replace("=", ""));
    const valued = flagTokens.filter((part) => part.endsWith("=")).map((part) => part.slice(0, -1));
    const repeated = [...new Set([...DEFAULT_REPEATED.filter((f) => valued.includes(f)), ...(spec.repeated ?? [])])];

    for (const fullName of spec.names.split(", ")) {
      const [command, subcommand = null] = fullName.split(" ");
      const oneOfFlags = new Set((ONE_OF[fullName] ?? []).flat().filter((name) => name.startsWith("--")));
      if (spec.ownParser) {
        ownValued.set(command, valued);
      } else {
        forms.set(fullName, { words: wordTokens, flags: flagNames, valued, repeated });
      }
      const usageParts = [`packdeck ${fullName}`];
      for (const word of wordTokens) usageParts.push(word);
      for (const rawFlag of flagTokens) {
        const clean = rawFlag.replace("=", "");
        const valueSuffix = rawFlag.endsWith("=") ? ` <${clean.slice(2)}>` : "";
        const repeatable = repeated.includes(clean) && !oneOfFlags.has(clean);
        usageParts.push(`[${clean}${valueSuffix}${repeatable ? "..." : ""}]`);
      }
      const schema: CliFormSchema = {
        name: fullName,
        command,
        subcommand,
        category: spec.category,
        summary: spec.summary,
        usage: usageParts.join(" "),
        readOnly: spec.readOnly === true,
        positionals: wordTokens.map(parsePositional),
        flags: flagTokens.map((rawFlag) => {
          const name = rawFlag.replace("=", "");
          return {
            name,
            takesValue: rawFlag.endsWith("="),
            repeatable: repeated.includes(name) && !oneOfFlags.has(name),
            freeText: FREE.includes(name),
          };
        }),
        mutuallyExclusive: ONE_OF[fullName] ?? [],
        requires: (GOES_WITH[fullName] ?? []).map(([flag, other]) => ({ flag, with: other })),
      };
      schemas.push(schema);
      formByName.set(fullName, schema);
    }
  }

  const groupOrder: string[] = [];
  const grouped = new Map<string, CliFormSchema[]>();
  for (const schema of schemas) {
    if (!grouped.has(schema.command)) {
      groupOrder.push(schema.command);
      grouped.set(schema.command, []);
    }
    grouped.get(schema.command)!.push(schema);
  }

  const groups: CliCommandGroupSchema[] = groupOrder.map((command) => {
    const commandForms = grouped.get(command)!;
    const subcommands = commandForms
      .map((form) => form.subcommand)
      .filter((sub): sub is string => sub !== null);
    const primary = commandForms.find((form) => form.subcommand === null) ?? commandForms[0];
    return {
      command,
      category: primary.category,
      summary: commandForms.length > 1 && primary.subcommand !== null
        ? `Manage ${command} (${subcommands.join(", ")}).`
        : primary.summary,
      subcommands,
      forms: commandForms,
    };
  });

  const groupByName = new Map(groups.map((group) => [group.command, group]));
  return { forms, ownValued, schemas, groups, groupByName, formByName };
}

const BUILT = buildForms();

export const FORMS = BUILT.forms;
export const OWN_VALUED = BUILT.ownValued;

const COMMAND_NAMES = BUILT.groups.flatMap((group) =>
  BUILT.formByName.has(group.command)
    ? [group.command]
    : group.subcommands.map((sub) => `${group.command} ${sub}`),
);

export const COMMANDS = `commands: ${COMMAND_NAMES.join(", ")}. Run packdeck --help or packdeck schema for usage.`;

export const GLOBAL_FLAGS = [
  { name: "--json", type: "boolean" as const, description: "Print machine-readable JSON output and structured JSON errors on stderr." },
  { name: discovery.helpFlags[0], aliases: discovery.helpFlags.slice(1), type: "boolean" as const, description: "Show help for Packdeck or a command and exit 0." },
  { name: discovery.versionFlags[0], aliases: discovery.versionFlags.slice(1), type: "boolean" as const, description: "Show the Packdeck version and exit 0." },
];

export function isKnownCommand(command: string): boolean {
  return BUILT.groupByName.has(command);
}

export function isKnownSubcommand(command: string, subcommand: string): boolean {
  return BUILT.formByName.has(`${command} ${subcommand}`);
}

export function cliSchema(
  version: string,
  command?: string,
  subcommand?: string,
):
  | CliRootSchema
  | (CliCommandGroupSchema & { schemaVersion: 1; version: string })
  | (CliFormSchema & { schemaVersion: 1; version: string }) {
  if (!command) {
    return {
      schemaVersion: 1,
      name: "packdeck",
      version,
      globalFlags: GLOBAL_FLAGS,
      exitCodes: CLI_EXIT_CODE_TABLE,
      errorEnvelope: {
        stream: "stderr",
        stdout: "",
        shape: {
          ok: false,
          error: {
            code: "INVALID_USAGE | NOT_FOUND | REFUSED | CONFLICT | RUNTIME_ERROR",
            exitCode: "number",
            message: "string",
            notices: "string[] (optional diagnostic notices, e.g. unreadable agent folders)",
          },
        },
        note: "Check commands that exit 1 or 2 with findings (doctor --check, trigger test --expect, dedupe --check, plugins check, hooks test --verify) print their report on stdout instead of an error envelope.",
      },
      commands: BUILT.groups,
    };
  }
  const group = BUILT.groupByName.get(command);
  if (!group) {
    throw new PackdeckError(`unknown command ${command}; run packdeck --help or packdeck schema to list commands`, "INVALID_USAGE");
  }
  if (!subcommand) {
    return {
      schemaVersion: 1,
      version,
      ...group,
    };
  }
  const form = BUILT.formByName.get(`${command} ${subcommand}`);
  if (!form) {
    const valid = group.subcommands.length
      ? `subcommands: ${group.subcommands.join(", ")}`
      : `${command} has no subcommands`;
    throw new PackdeckError(`unknown subcommand ${command} ${subcommand}; ${valid}`, "INVALID_USAGE");
  }
  return {
    schemaVersion: 1,
    version,
    ...form,
  };
}

const CATEGORY_ORDER: readonly CliCategory[] = [
  "Discovery",
  "Packs & Library",
  "Profiles & Bindings",
  "Switching",
  "Diagnostics & Testing",
  "Plugins & Change Sets",
  "Drafts & AI",
  "Tags & Organize",
  "Settings & Restore",
];

function formatGlobalFlagLines(flagsList: typeof GLOBAL_FLAGS, width: number): string[] {
  return flagsList.map((entry) => {
    const label = entry.aliases?.length ? `${entry.aliases.join(", ")}, ${entry.name}` : entry.name;
    return `  ${label.padEnd(width)} ${entry.description}`;
  });
}

export function formatGlobalHelp(version: string): string {
  const lines: string[] = [
    `packdeck ${version} — Switch AI coding agent skills, hooks, MCP servers, and profiles reversibly.`,
    "",
    "Usage:",
    "  packdeck <command> [subcommand] [arguments] [flags]",
    "",
    "Global flags:",
    ...formatGlobalFlagLines(GLOBAL_FLAGS, 19),
  ];

  for (const category of CATEGORY_ORDER) {
    const groups = BUILT.groups.filter((group) => group.category === category);
    if (!groups.length) continue;
    lines.push("", `${category}:`);
    for (const group of groups) {
      const label = group.subcommands.length > 0
        ? `${group.command} (${group.subcommands.join("|")})`
        : group.command;
      const padded = label.length < 28 ? label.padEnd(28) : `${label}  `;
      lines.push(`  ${padded}  ${group.summary}`);
    }
  }

  lines.push(
    "",
    "Exit codes:",
    ...CLI_EXIT_CODE_TABLE.map((entry) => `  ${String(entry.code).padEnd(4)} ${entry.name.padEnd(15)} ${entry.description}`),
    "",
    "Run `packdeck help <command>` (or `packdeck <command> --help`) for command details.",
    "Run `packdeck schema [command]` for machine-readable JSON command schemas.",
  );
  return lines.join("\n");
}

export function formatCommandHelp(version: string, command: string, subcommand?: string): string {
  const group = BUILT.groupByName.get(command);
  if (!group) {
    throw new PackdeckError(`unknown command ${command}; run packdeck --help or packdeck schema to list commands`, "INVALID_USAGE");
  }
  const targetForms = subcommand
    ? (() => {
        const form = BUILT.formByName.get(`${command} ${subcommand}`);
        if (!form) {
          const valid = group.subcommands.length
            ? `subcommands: ${group.subcommands.join(", ")}`
            : `${command} has no subcommands`;
          throw new PackdeckError(`unknown subcommand ${command} ${subcommand}; ${valid}`, "INVALID_USAGE");
        }
        return [form];
      })()
    : group.forms;

  const title = subcommand ? `packdeck ${command} ${subcommand}` : `packdeck ${command}`;
  const lines: string[] = [
    `${title} (packdeck ${version})`,
    subcommand ? targetForms[0].summary : group.summary,
    "",
    "Usage:",
    ...targetForms.map((form) => `  ${form.usage}`),
  ];

  if (!subcommand && group.subcommands.length > 0) {
    lines.push("", "Subcommands:");
    for (const form of group.forms) {
      if (!form.subcommand) continue;
      lines.push(`  ${form.subcommand.padEnd(24)} ${form.summary}`);
    }
  }

  const allFlags = new Map<string, CliFlagSchema>();
  for (const form of targetForms) {
    for (const f of form.flags) {
      if (!allFlags.has(f.name)) allFlags.set(f.name, f);
    }
  }

  lines.push("", "Flags:");
  for (const f of allFlags.values()) {
    const label = `${f.name}${f.takesValue ? " <value>" : ""}`;
    const notes = [
      f.repeatable ? "repeatable" : null,
      f.freeText ? "free text" : null,
    ].filter(Boolean);
    lines.push(`  ${label.padEnd(24)} ${notes.length ? `(${notes.join(", ")})` : ""}`.trimEnd());
  }
  lines.push(...formatGlobalFlagLines(GLOBAL_FLAGS.filter((entry) => entry.name !== "--version"), 24));

  const excl = targetForms.flatMap((form) => form.mutuallyExclusive.map((pair) => `${form.name}: ${pair.join(" vs ")}`));
  if (excl.length > 0) {
    lines.push("", "Mutually exclusive:", ...excl.map((item) => `  ${item}`));
  }
  const reqs = targetForms.flatMap((form) => form.requires.map((item) => `${form.name}: ${item.flag} requires ${item.with}`));
  if (reqs.length > 0) {
    lines.push("", "Flag dependencies:", ...reqs.map((item) => `  ${item}`));
  }

  return lines.join("\n");
}
