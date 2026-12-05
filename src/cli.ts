#!/usr/bin/env node
import { PackdeckError } from "./store.ts";
import { engineFromEnv } from "./engine.ts";
import { pathLabel, visible } from "./draft-requests.ts";
import { FILES_REPLY_LIMITS, readReplyFile, REVIEW_REPLY_LIMITS } from "./replies.ts";

const args = process.argv.slice(2).filter((arg) => arg !== "--json");
const asJson = process.argv.includes("--json");

async function main(): Promise<void> {
  const engine = engineFromEnv();
  const [command, ...rest] = args;
  if (command === "stage" && rest[0] === "import") {
    const imported = await engine.stageImport(required(rest[1], "import needs a GitHub link"), (id) => console.error(`draft ${id} is running`));
    emit(imported);
    return;
  }
  if (command === "stage" && rest[0] === "folder") {
    emit(engine.stageFolder(required(rest[1], "folder import needs a folder"), (id) => console.error(`draft ${id} is running`)));
    return;
  }
  if (command === "stage" && rest[0] === "build") {
    const agents = (flag(rest, "--for") ?? "").split(",").map((agent) => agent.trim()).filter(Boolean);
    emit(engine.stageBuild(required(flag(rest, "--text"), "build needs --text"), agents, flag(rest, "--kind") ?? "skill"));
    return;
  }
  if (command === "stage" && rest[0] === "mix") {
    emit(engine.stageMix(required(flag(rest, "--name"), "mix needs --name"), flags(rest, "--profile")));
    return;
  }
  if (command === "inspect") {
    emit(engine.inspectDraft(required(rest[0], "inspect needs a draft id")));
    return;
  }
  if (command === "request") {
    const id = required(rest[0], "request needs a draft id");
    const review = flag(rest, "--review");
    if (rest.includes("--review") && review !== "security" && review !== "compatibility") throw new PackdeckError("--review needs security or compatibility");
    const request = engine.draftRequest(id, flag(rest, "--text"), { fix: rest.includes("--fix"), review: review as "security" | "compatibility" | undefined });
    // Build, fix and review requests print the prompt itself, whole, so it can be read before it is copied.
    if (!asJson && request && typeof request === "object" && "prompt" in request && "shared" in request) {
      const { prompt, omitted, reply, cleanupWarning } = request as { prompt: { text: string }; omitted: { path: string; reason: string }[]; reply: string; cleanupWarning?: string };
      process.stdout.write(prompt.text + "\n");
      for (const item of omitted) console.error(`left out ${pathLabel(item.path)}: ${item.reason}`);
      console.error(reply);
      if (cleanupWarning) console.error(cleanupWarning);
      return;
    }
    emit(request);
    return;
  }
  if (command === "validate") {
    const id = required(rest[0], "validate needs a draft id");
    const draft = required(flag(rest, "--draft"), "validate needs --draft");
    emit(engine.validateDraft(id, readReplyFile(draft, FILES_REPLY_LIMITS.replyBytes)));
    return;
  }
  if (command === "confirm") {
    emit(engine.confirmDraft(required(rest[0], "confirm needs a draft id")));
    return;
  }
  if (command === "check") {
    const id = required(rest[0], "check needs a draft id");
    const kind = flag(rest, "--review");
    const reply = flag(rest, "--reply");
    if (kind !== undefined && kind !== "security" && kind !== "compatibility") throw new PackdeckError("--review needs security or compatibility");
    if (Boolean(kind) !== Boolean(reply)) throw new PackdeckError("--review and --reply go together");
    let review: { kind: "security" | "compatibility"; reply: unknown } | undefined;
    if (kind && reply) review = { kind, reply: readReplyFile(reply, REVIEW_REPLY_LIMITS.replyBytes) };
    emit(engine.check(id, review));
    return;
  }
  if (command === "prompts") {
    const prompt = engine.prompts(rest[0]);
    if (rest[0] && !asJson && "text" in prompt) {
      process.stdout.write(prompt.text + "\n");
      return;
    }
    emit(prompt);
    return;
  }
  if (command === "cancel") {
    emit(engine.cancelDraft(required(rest[0], "cancel needs a draft id")));
    return;
  }
  if (command === "add") {
    const pack = engine.add(required(rest[0], "add needs a GitHub link or a folder"), flags(rest, "--skills"));
    emit({ id: pack.id, author: pack.author, skills: pack.skills.map(brief) });
    return;
  }
  if (command === "remove") {
    engine.removePack(required(rest[0], "remove needs a pack"));
    emit({ removed: rest[0] });
    return;
  }
  if (command === "list") {
    emit(engine.list().skills.map(brief));
    return;
  }
  if (command === "scan") {
    emit(engine.scan().map(brief));
    return;
  }
  if (command === "profile" && rest[0] === "create") {
    emit(engine.createProfile(required(rest[1], "profile create needs a name")));
    return;
  }
  if (command === "profile" && rest[0] === "add") {
    const name = required(rest[1], "profile add needs a profile name");
    const pack = flag(rest, "--pack");
    const skill = flag(rest, "--skill");
    if (!pack) throw new PackdeckError("profile add needs --pack");
    const added = engine.addToProfile(name, pack, skill);
    emit(added.profile);
    if (added.report) printReport(added.report);
    return;
  }
  if (command === "profile" && rest[0] === "remove") {
    const name = required(rest[1], "profile remove needs a profile name");
    const pack = flag(rest, "--pack");
    if (!pack) throw new PackdeckError("profile remove needs --pack");
    const removed = engine.removeFromProfile(name, pack, flag(rest, "--skill"));
    emit(removed.profile);
    if (removed.report) printReport(removed.report);
    return;
  }
  if (command === "on" || command === "off") {
    const report = command === "on"
      ? engine.on(required(rest[0], "on needs a profile name"))
      : engine.off(required(rest[0], "off needs a profile name"));
    emit(report);
    printReport(report);
    return;
  }
  if (command === "skill") {
    const which = rest[0];
    if (which !== "on" && which !== "off") throw new PackdeckError("skill needs on or off");
    const report = engine.skillSwitch(required(rest[1], "skill needs a name"), which === "on", flag(rest, "--pack"));
    emit(report);
    printReport(report);
    return;
  }
  if (command === "read") {
    const pack = flag(rest, "--pack") ?? rest[0]?.split(":")[0];
    const skill = flag(rest, "--skill") ?? rest[0]?.split(":")[1];
    const file = flag(rest, "--file");
    if (!pack || !skill) throw new PackdeckError("read needs a pack and a skill");
    const result = engine.read(pack, skill, file);
    if (file && result.text !== undefined) {
      process.stdout.write(result.text);
      return;
    }
    emit(result.files);
    return;
  }
  if (command === "status") {
    emit(engine.status());
    return;
  }
  if (command === "setting" && rest[0] === "single-skill-switch") {
    const value = rest[1];
    if (value !== "on" && value !== "off") throw new PackdeckError("single-skill-switch needs on or off");
    const report = engine.setSingleSkillSwitch(value === "on");
    emit({ singleSkillSwitch: value });
    printReport(report);
    return;
  }
  if (command === "fingerprint") {
    emit(engine.fingerprint());
    return;
  }
  if (command === "restore") {
    engine.restore();
    emit({ restored: true });
    return;
  }
  throw new PackdeckError("commands: add, remove, stage import, stage folder, stage build, stage mix, inspect, check, prompts, request, validate, confirm, cancel, list, scan, profile create, profile add, profile remove, on, off, skill on, skill off, read, status, setting single-skill-switch, fingerprint, restore. skill on and skill off take --pack when the name is shared");
}

function brief(skill: { name: string; author: string; packId: string }): { name: string; author: string; packId: string } {
  return { name: skill.name, author: skill.author, packId: skill.packId };
}

function required(value: string | undefined, message: string): string {
  if (!value) throw new PackdeckError(message);
  return value;
}

function printReport(report: { effects: string[]; clashes: { name: string; profiles: string[] }[]; commands: { code: number; command: string; stderr: string; stdout: string }[] }): void {
  for (const line of report.effects) console.error(line);
  for (const clash of report.clashes) console.error(`same name ${clash.name} is in ${clash.profiles.join(" and ")}`);
  for (const command of report.commands.filter((item) => item.code !== 0)) {
    console.error(`${command.command} failed: ${command.stderr || command.stdout}`);
  }
}

function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

function flags(argv: string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === name && argv[index + 1]) values.push(argv[index + 1]);
  }
  return values;
}

function emit(value: unknown): void {
  if (asJson) console.log(visible(JSON.stringify(value, null, 2)));
  else console.log(visible(typeof value === "string" ? value : JSON.stringify(value, null, 2)));
}

main().catch((error) => {
  const message = error instanceof PackdeckError ? error.message : error instanceof Error ? error.message : String(error);
  console.error(visible(message));
  process.exitCode = 1;
});
