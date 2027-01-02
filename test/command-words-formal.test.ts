// Intent: a report that packdeck commands passed over a flag they did not know, or a word they would not use, exited 0
// and did something else than was asked: remove --dry-run removed the pack, a mistyped --skill took the whole pack out of a
// profile, and on with two profiles turned on the first. Any command given such a flag or word, or a flag it knows but
// would not use on that line, must stop, name it and change nothing, and the flags README.md gives a command must still
// be read.
// Intent: a report that packdeck dropped --json from any line, so launch-cmd --prompt --json took the next flag as the
// prompt and printed JSON. --json right after a flag that takes a value must be that value, which --text, --prompt and
// --stdin keep and every other flag refuses. Anywhere else it must only choose JSON output.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { commandHome } from "./command-home.ts";

const MANY = Infinity;
const LIST = "--harness= --source=";
const MEMBER = "--pack= --skill= --hook= --agent= --mcp= --command=";
// What README.md gives each command, and --preset, another name for --event: how many words it reads, then its flags, with
// = after one that takes a value.
const FORMS: Record<string, [number, string?]> = {
  add: [1, "--skills="], update: [1, "--check --apply="], remove: [1], list: [0], scan: [0], status: [0], fingerprint: [0], routes: [0], harnesses: [0], restore: [0, "--dry-run --hash= --agent= --switched-off"],
  "native-plugins": [0], instructions: [0], on: [1], off: [1], "pack on": [1], "pack off": [1],
  "profile create": [1], "profile add": [1, MEMBER], "profile remove": [1, MEMBER], "profile export": [0, "--profile= --out="], "profile import": [1, "--preview --apply --mode= --digest= --use="],
  bind: [2], "bind list": [0], "bind add": [2], "bind resolve": [1], "bind remove": [1],
  read: [1, "--pack= --skill= --file="], installed: [0, "--harness= --status="], loadout: [0, "--workspace= --agent="], dedupe: [0, "--check --fix --verify-grok"],
  "skill on": [MANY, "--pack= --harness= --path="], "skill off": [MANY, "--pack= --harness= --path= --anyway"],
  hooks: [0, `${LIST} --event=`], "hooks list": [0, `${LIST} --event=`], "hooks on": [MANY, "--harness="], "hooks off": [MANY, "--harness="], "hooks read": [1],
  "hooks test": [1, "--run --preview-hash= --dialect= --event= --stdin= --stdin-file= --env-opt-in= --env= --cwd= --timeout= --allow-http --preset= --save-case= --expect= --list-cases --remove-case= --verify"],
  agents: [0, `${LIST} --kind=`], "agents list": [0, `${LIST} --kind=`], "agents on": [MANY, "--harness="], "agents off": [MANY, "--harness="], "agents read": [1],
  mcp: [0, `${LIST} --transport=`], "mcp list": [0, `${LIST} --transport=`], "mcp on": [1, "--harness="], "mcp off": [1, "--harness="], "mcp read": [1], "mcp translate": [1, "--apply --hash="],
  commands: [0, LIST], "commands list": [0, LIST], "commands on": [1], "commands off": [1], "commands read": [1],
  plugins: [0, "--kind="], "plugins list": [0, "--kind="], "plugins on": [1], "plugins off": [1], "plugins inspect": [1], "plugins deny": [1],
  "plugins check": [1], "plugins apply": [1], "plugins stage": [1], "plugins history": [0], "plugins undo": [0],
  parts: [1], "parts allow": [1], "parts deny": [1],
  "setting single-skill-switch": [1], "setting withdraw-before-removal": [1], "setting package-runners": [1], "setting grok-dedupe": [1], "setting pack-updates": [1],
  "launch-cmd": [1, "--list-harnesses --skill= --agent= --profile= --pack= --path= --harness= --cwd= --prompt= --command= --terminal= --launch --preview-hash="],
  "stage import": [1, "--entry= --source= --destination="], "stage folder": [1], "stage mix": [0, "--name= --profile="], "stage build": [0, "--text= --for= --kind="],
  drafts: [0, "--status= --kind="], "drafts list": [0, "--status= --kind="], "drafts read": [1, "--file="],
  tags: [0, "--key= --tag="], "tags list": [0, "--key= --tag="], "tags set": [MANY, "--clear"], "tags add": [MANY], "tags remove": [MANY], "tags clear": [1],
  "tags batch": [0, "--key= --add= --remove= --set="],
  organize: [0, "--page="], "organize audit": [0, "--page="], "organize request": [0, "--page="],
  "organize check": [0, "--page= --request= --snapshot= --reply="],
  "organize send": [0, "--page= --agent= --request= --snapshot= --model="],
  "organize apply": [0, "--page= --request= --snapshot= --picks= --from-reply"],
  schema: [2], help: [2], version: [0],
  inspect: [1], check: [1, "--review= --reply= --format="], prompts: [1], confirm: [1], cancel: [1], validate: [1, "--draft= --folder="],
  request: [1, "--text= --fix --review= --route="], send: [1, "--agent= --route= --request= --destination= --text= --fix --review= --model="],
  "account connect": [1], "account list": [0], "account disconnect": [1],
};
// These read their words in order and stop at the first wrong one, a flag given twice included, with messages of their own.
const IN_ORDER: Record<string, [number, string]> = {
  use: [1, "--dir= --stack --dry-run"], doctor: [0, "--check --threshold= --format="], "blind-spots": [0, "--workspace= --context-window="], "trigger test": [1, "--expect= --agent="],
};
const VALUES: Record<string, string> = { "--threshold=": "0.5", "--context-window=": "200000", "--format=": "sarif" };
// Any text may follow these, so what comes next is never a flag.
const FREE = ["--text=", "--prompt=", "--stdin="];
const UNKNOWN = ["--bogus", "-x", "--bogus=1"];
// Global semantic exit codes: usage errors exit 64, not-found exits 3, and --json error responses print a structured
// JSON envelope on stderr.
const EX_USAGE = 64;
const EX_NOT_FOUND = 3;
const WORDS = ["first-word", "second-word", "third-word"];

type Part = { words: string[]; unknown?: string };

// Bounded check of one rule: whatever else stands on the line, a flag the command does not know, or else a word past those
// it reads, stops it and is the one named, before Packdeck makes a folder of its own. A line is up to three parts, each a
// word, a flag of the command with its value, a flag it does not know, or such a flag where a value belongs. Every line
// with a wrong part is run.
test("every command stops at a flag it does not know or a word it would not use, and names it", async (t) => {
  const { packdeck, files } = commandHome(t, "packdeck-command-words-");
  const before = files();
  for (const [form, [reads, takes]] of [...Object.entries(FORMS), ...Object.entries(IN_ORDER)]) {
    const flags = takes?.split(" ") ?? [];
    const valued = flags.filter((flag) => flag.endsWith("="));
    const parts: Part[] = [
      { words: ["word"] },
      ...UNKNOWN.map((word) => ({ words: [word], unknown: word })),
      ...flags.map((flag) => ({ words: valued.includes(flag) ? [flag.slice(0, -1), VALUES[flag] ?? "codex"] : [flag] })),
      ...valued.filter((flag) => !FREE.includes(flag)).map((flag) => ({ words: [flag.slice(0, -1), "--bogus"], unknown: "--bogus" })),
    ];
    let lines: Part[][] = [[]];
    let refused = 0;
    for (let length = 1; length <= 3; length += 1) {
      lines = lines.flatMap((line) => parts.map((part) => [...line, part]));
      for (const line of lines) {
        let loose = 0;
        const said = line.map((part) => part.words[0] === "word" ? [WORDS[loose++]] : part.words);
        const extra = loose > reads ? WORDS[reads] : undefined;
        const unknown = line.find((part) => part.unknown)?.unknown;
        if (!unknown && !extra) continue;
        const words = [...form.split(" "), ...said.flat()];
        const { status, stdout, stderr } = await packdeck(...words);
        const run = `packdeck ${words.join(" ")}: ${stderr}`;
        assert.equal(status, EX_USAGE, run);
        assert.equal(stdout, "", run);
        if (form in IN_ORDER) {
          const repeats = said.map(([word], index) => valued.includes(`${word}=`) && said.slice(0, index).some(([other]) => other === word));
          const wrong = line.findIndex((part, index) => part.unknown || said[index][0] === extra || repeats[index]);
          const first = repeats[wrong] ? said[wrong][0] : line[wrong].unknown ?? extra;
          assert.ok(stderr.split(/[\s;,"()]+/).includes(first!), run);
        } else assert.ok(stderr.startsWith(`${form} does not take ${unknown ?? extra};`), run);
        refused += 1;
      }
    }
    assert.ok(refused > 0, form);
    assert.deepEqual(files(), before, form);
  }
});

test("a line that names two things where the command reads one stops before it switches, adds or removes either", async (t) => {
  const { home, write, skill, packdeck, files } = commandHome(t, "packdeck-command-pairs-");
  write(".claude/settings.json", JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] } }));
  write(".claude/agents/reviewer.md", "---\nname: reviewer\ndescription: Reviews code.\n---\nReview the change.\n");
  skill("team-pack/skills/alpha");
  skill("team-pack/skills/beta");
  skill("other-pack/skills/gamma");
  const run = async (...words: string[]) => {
    const { status, stdout, stderr } = await packdeck(...words);
    assert.equal(status, 0, `${words.join(" ")}: ${stderr}`);
    return stdout;
  };
  for (const words of [["scan"], ["add", path.join(home, "team-pack")], ["add", path.join(home, "other-pack")], ["profile", "create", "work"], ["profile", "create", "drafts"]]) await run(...words);
  await run("profile", "add", "work", "--pack", "team-pack");
  const [hook] = JSON.parse(await run("hooks", "--json"));
  const [agent] = JSON.parse(await run("agents", "--json"));
  const before = files();
  const lines: Array<[string, string]> = [
    ["remove team-pack other-pack", "remove does not take other-pack; it takes only <pack>"],
    ["remove team-pack --dry-run", "remove does not take --dry-run; its only flag is --json"],
    ["--dry-run remove team-pack", "packdeck does not take --dry-run before a command; commands: help, version, schema,"],
    ["on work drafts", "on does not take drafts; it takes only <profile>"],
    ["restore now", "restore does not take now; use --dry-run, --hash, --agent or --switched-off"],
    ["profile creat plans", "profile does not take creat; use profile create, profile add, profile remove, profile export or profile import"],
    ["profile remove work --pack team-pack --skil alpha", "profile remove does not take --skil; use --pack, --skill,"],
    ["profile add drafts --pack team-pack --pack other-pack", "--pack is given more than once"],
    ["profile add drafts --skill alpha --agent reviewer", "profile add does not take --agent with --skill"],
    ["profile remove work --pack team-pack --member alpha", "--member goes with --kind hook, agent, mcp or command; name a skill with --skill"],
    ["profile remove work --pack team-pack --kind skill --member alpha", "--member goes with --kind hook, agent, mcp or command; name a skill with --skill"],
    ["profile add drafts --kind agent --skill alpha", "profile add does not take --kind agent with --skill"],
    ["profile export --out --dry-run", "profile export does not take --dry-run; use --out or --profile"],
    ["profile import one.json --file two.json --apply", "profile import does not take one.json with --file"],
    ["read team-pack:alpha --skill beta", "read does not take team-pack:alpha with --skill"],
    ["read team-pack:alpha --pack other-pack --skill gamma", "read does not take team-pack:alpha with --pack"],
    ["launch-cmd --skill alpha beta", "launch-cmd does not take beta with --skill"],
    ["launch-cmd --agent reviewer --path skills/alpha", "launch-cmd does not take --path with --agent"],
    // A profile is named once, by --profile alone.
    ["launch-cmd --profile writing alpha", "launch-cmd does not take alpha with --profile"],
    ["launch-cmd --profile writing --profile work", "launch-cmd does not take --profile with --profile"],
    [`hooks off ${hook.id} other`, "no hook found with id other"],
    [`agents off ${agent.id} other`, "no agent found with id other"],
  ];
  for (const [line, message] of lines) {
    const { status, stdout, stderr } = await packdeck(...line.split(" "));
    const expected = message.startsWith("no hook found") || message.startsWith("no agent found") ? EX_NOT_FOUND : EX_USAGE;
    assert.ok(stderr.startsWith(message), `${line}: ${stderr}`);
    assert.deepEqual({ status, stdout }, { status: expected, stdout: "" }, line);
    assert.deepEqual(files(), before, line);
  }
  // A pack beside the start of a skill's key, and text that is the name of a flag, are both read.
  assert.match(await run("read", "team-pack", "--skill", "beta"), /SKILL\.md/);
  assert.equal(JSON.parse(await run("launch-cmd", "--skill", "alpha", "--prompt", "--list-harnesses", "--harness", "claude", "--json")).prompt, "--list-harnesses");
  for (const text of ["--for", "--kind", "--json"]) {
    const { request, agents } = JSON.parse(await run("stage", "build", "--text", text, "--for", "claude", "--json"));
    assert.deepEqual({ request, agents }, { request: text, agents: ["claude"] });
  }
});

// Each flag here is one the command knows, so only the rest of the line shows that it would be passed over.
test("a flag that is read only beside another, or never beside one that is given, stops the line before Packdeck makes a folder", async (t) => {
  const { packdeck, files } = commandHome(t, "packdeck-command-alone-");
  const before = files();
  const withList = ["reviewer", ...FORMS["launch-cmd"][1]!.split(" ")].filter((other) => other !== "--list-harnesses").flatMap((other): Array<[string, string]> => {
    const words = other.endsWith("=") ? `${other.slice(0, -1)} codex` : other;
    const message = `launch-cmd --list-harnesses does not take ${words.split(" ")[0]}; its only flag is --json`;
    return [[`launch-cmd --list-harnesses ${words}`, message], [`launch-cmd ${words} --list-harnesses`, message]];
  });
  const lines: Array<[string, string]> = [
    ...withList,
    ["update --check demo/pack", "update does not take demo/pack with --check"],
    ["update demo/pack --check", "update does not take demo/pack with --check"],
    ["update --check --apply digest", "update does not take --apply with --check"],
    ["update --apply digest --check", "update does not take --apply with --check"],
    ["launch-cmd reviewer --preview-hash 0a11b801", "--preview-hash goes with --launch"],
    ["launch-cmd reviewer --prompt --launch --preview-hash 0a11b801", "--preview-hash goes with --launch"],
    ["hooks test stop-hook --preview-hash 0a11b801", "--preview-hash goes with --run"],
    ["hooks test stop-hook --verify --preview-hash 0a11b801", "--preview-hash goes with --run"],
    ["hooks test stop-hook --stdin --run --preview-hash 0a11b801", "--preview-hash goes with --run"],
    ["hooks test stop-hook --event Stop --preset PreToolUse", "hooks test does not take --preset with --event"],
    ["profile import team.json --digest 0a11b801", "--digest goes with --apply"],
    ["profile import team.json --preview --use writing=acme/writing", "--use goes with --apply"],
    ["mcp translate linear.json --hash 0a11b801", "--hash goes with --apply"],
    ["stage import acme/writing --destination 0a11b801", "--destination goes with --source"],
    ["stage import acme/writing --source code:by-host --entry notes", "stage import does not take --entry with --source"],
    ["send 907d8c75 --agent codex --destination 0a11b801", "--destination goes with --route"],
    ["profile add work --pack team-pack --kind skill", "--kind skill goes with --skill"],
    ["profile remove work --pack team-pack --kind skill", "--kind skill goes with --skill"],
  ];
  for (const [line, message] of lines) {
    const { status, stdout, stderr } = await packdeck(...line.split(" "));
    assert.deepEqual({ status, stdout, stderr }, { status: EX_USAGE, stdout: "", stderr: message }, line);
    assert.deepEqual(files(), before, line);
  }
});

// The line with --json put at each place where it is the output flag: anywhere but between a flag and its value.
const withJson = (parts: string[][]): string[][] => Array.from({ length: parts.length + 1 }, (_, at) => [...parts.slice(0, at), ["--json"], ...parts.slice(at)].flat());

// Bounded check of one rule, for every flag that takes a value in every command: --json right after it is its value. Each
// line is run with no other --json, and with one at every other place it can stand.
test("--json right after a flag that takes a value is that value, which only free text keeps", async (t) => {
  const { packdeck, files } = commandHome(t, "packdeck-json-value-");
  const before = files();
  for (const [form, [, takes]] of [...Object.entries(FORMS), ...Object.entries(IN_ORDER)]) {
    for (const flag of takes?.split(" ").filter((name) => name.endsWith("=")) ?? []) {
      const name = flag.slice(0, -1);
      const free = FREE.includes(flag);
      // An unknown flag after free text shows where that text ended: it is named only if the text was --json alone.
      const after = free ? [["--bogus"]] : [[], [VALUES[flag] ?? "codex"]];
      for (const rest of after) {
        const parts = [...form.split(" ").map((word) => [word]), [name, "--json"], ...rest.length ? [rest] : []];
        for (const words of [parts.flat(), ...withJson(parts)]) {
          const { status, stdout, stderr } = await packdeck(...words);
          const run = `packdeck ${words.join(" ")}: ${stderr}`;
          const isJsonMode = words.filter((w) => w === "--json").length > 1;
          assert.deepEqual({ status, stdout }, { status: EX_USAGE, stdout: "" }, run);
          const msg = isJsonMode ? (JSON.parse(stderr) as { error: { message: string } }).error.message : stderr;
          assert.ok(msg.startsWith(free ? `${form} does not take --bogus;` : `${name} needs a`), run);
        }
      }
    }
  }
  assert.deepEqual(files(), before);
});

// Bounded check of the same rule on lines that run: every order of three flags, with text that is --json, the name of
// another flag or plain words, and --json as the output flag nowhere or at each place it can stand.
test("free text that is exactly --json is read whole, and the output is JSON only when --json also stands as a flag", async (t) => {
  const { write, skill, packdeck } = commandHome(t, "packdeck-json-text-");
  write(".claude/settings.json", JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] } }));
  skill(".claude/skills/alpha");
  const [hook] = JSON.parse((await packdeck("hooks", "--json")).stdout);
  const orders = ([a, b, c]: string[][]) => [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]];
  for (const text of ["--json", "--harness", "--event", "Draft the release notes"]) {
    const commands = [
      { start: [["launch-cmd"]], flags: [["--skill", "alpha"], ["--harness", "claude"], ["--prompt", text]], key: "prompt" },
      { start: [["hooks"], ["test"], [hook.id]], flags: [["--event", "Stop"], ["--dialect", "claude"], ["--stdin", text]], key: "stdinJson" },
    ];
    for (const { start, flags, key } of commands) {
      for (const order of orders(flags)) {
        const parts = [...start, ...order];
        const plain = await packdeck(...parts.flat());
        assert.equal(plain.status, 0, `${parts.flat().join(" ")}: ${plain.stderr}`);
        assert.throws(() => JSON.parse(plain.stdout), parts.flat().join(" "));
        assert.ok(plain.stdout.includes(text), plain.stdout);
        for (const words of withJson(parts)) {
          const { status, stdout, stderr } = await packdeck(...words);
          assert.equal(status, 0, `${words.join(" ")}: ${stderr}`);
          assert.equal(JSON.parse(stdout)[key], text, words.join(" "));
        }
      }
    }
  }
});
