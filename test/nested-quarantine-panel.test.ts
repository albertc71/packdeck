// Intent: in the desktop panel, after switching off a skill inside a skill's folder, the outer skill can be switched
// off too (both on All Skills and via the folder's own switch in By agent / pack), and switching each on again in
// either order puts both folders back where they were with their original permissions.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setup } from "./panel-setup.ts";

function skill(folder: string, description: string, extras: Record<string, string> = {}) {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${path.basename(folder)}\ndescription: ${description}\n---\n\nFollow the project checks.\n`);
  for (const [rel, content] of Object.entries(extras)) {
    const full = path.join(folder, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function tree(root: string, at = ""): string[] {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(path.join(root, at), { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const rel = at ? `${at}/${entry.name}` : entry.name;
      const full = path.join(root, rel);
      if (entry.isDirectory()) {
        const mode = process.platform === "win32" ? "" : ` (${(fs.lstatSync(full).mode & 0o777).toString(8)})`;
        return [`${rel}/${mode}`, ...tree(root, rel)];
      }
      return [`${rel}: ${fs.readFileSync(full, "utf8")}`];
    });
}

test("All Skills switches inner off, outer off, then both on in either order without error", async (t) => {
  let skillsDir = "";
  let beforeTree: string[] = [];
  const { doc, nav, until } = await setup(t, undefined, (dir) => {
    const at = (...parts: string[]) => path.join(dir, ...parts);
    skillsDir = at("cursor", "skills");
    skill(path.join(skillsDir, "suite"), "Runs every check", { "notes.md": "Suite notes\n" });
    skill(path.join(skillsDir, "suite", "lint"), "Runs the linter", { "rules.md": "Lint rules\n" });
    if (process.platform !== "win32") fs.chmodSync(path.join(skillsDir, "suite"), 0o700);
    beforeTree = tree(skillsDir);
    fs.mkdirSync(at("cursor"), { recursive: true });
    return {
      homes: {
        userHome: dir,
        packdeck: at("packdeck"),
        claude: at("claude"),
        codex: at("codex"),
        gemini: at("gemini"),
        grok: at("grok"),
        cursor: at("cursor"),
        skillRoots: [{ id: "cursor", path: skillsDir, harnesses: ["cursor" as const], configHarnesses: [] }],
      },
    };
  });

  const idle = () => doc.querySelector("#app[aria-busy=false]");
  const card = (rel: string) => doc.querySelector(`.skill-card[data-skill-key="installed:cursor:${rel}"]`)!;
  const sw = (rel: string) => card(rel).querySelector<HTMLButtonElement>("button[role=switch]")!;

  nav("installed");
  await until("skills load", () => card("suite") && card("suite/lint") && idle());
  assert.equal(sw("suite").disabled, true, "suite starts locked");
  assert.equal(sw("suite").getAttribute("aria-checked"), "true");

  sw("suite/lint").click();
  await until("lint switched off and suite unlocked", () => idle() && sw("suite/lint").getAttribute("aria-checked") === "false" && !sw("suite").disabled);

  sw("suite").click();
  await until("suite switch finishes", () => idle());
  assert.doesNotMatch(doc.querySelector("#messages")?.textContent ?? "", /already exists/);
  assert.equal(sw("suite").getAttribute("aria-checked"), "false", "suite switched off");
  assert.deepEqual(tree(skillsDir), []);

  sw("suite/lint").click();
  await until("lint switched on", () => idle() && sw("suite/lint").getAttribute("aria-checked") === "true");
  assert.equal(sw("suite").getAttribute("aria-checked"), "false");

  sw("suite").click();
  await until("suite restore finishes", () => idle());
  assert.doesNotMatch(doc.querySelector("#messages")?.textContent ?? "", /already exists/);
  assert.equal(sw("suite").getAttribute("aria-checked"), "true", "suite restored");
  assert.equal(sw("suite").disabled, true, "suite locked again");
  assert.deepEqual(tree(skillsDir), beforeTree);

  sw("suite/lint").click();
  await until("lint off again", () => idle() && sw("suite/lint").getAttribute("aria-checked") === "false" && !sw("suite").disabled);
  sw("suite").click();
  await until("suite off again", () => idle() && sw("suite").getAttribute("aria-checked") === "false");
  assert.deepEqual(tree(skillsDir), []);

  sw("suite").click();
  await until("suite on first", () => idle() && sw("suite").getAttribute("aria-checked") === "true");
  assert.equal(sw("suite").disabled, false, "suite stays unlocked while lint is off");
  assert.equal(sw("suite/lint").getAttribute("aria-checked"), "false");

  sw("suite/lint").click();
  await until("lint on second", () => idle() && sw("suite/lint").getAttribute("aria-checked") === "true" && sw("suite").disabled);
  assert.doesNotMatch(doc.querySelector("#messages")?.textContent ?? "", /already exists/);
  assert.deepEqual(tree(skillsDir), beforeTree);
});

test("folder switch on Shared agents switches lint off, then suite off, then restores both folders and configs", async (t) => {
  let skillsDir = "";
  let codexDir = "";
  let grokDir = "";
  let beforeTree: string[] = [];
  const { doc, nav, row, tick, until } = await setup(t, undefined, (dir) => {
    const at = (...parts: string[]) => path.join(dir, ...parts);
    skillsDir = at("shared");
    codexDir = at("codex");
    grokDir = at("grok");
    skill(path.join(skillsDir, "suite"), "Runs every check", { "notes.md": "Suite notes\n" });
    skill(path.join(skillsDir, "suite", "lint"), "Runs the linter", { "rules.md": "Lint rules\n" });
    beforeTree = tree(skillsDir);
    for (const agent of ["codex", "grok", "kimi"]) fs.mkdirSync(at(agent), { recursive: true });
    return {
      homes: {
        userHome: dir,
        packdeck: at("packdeck"),
        claude: at("claude"),
        codex: codexDir,
        gemini: at("gemini"),
        grok: grokDir,
        kimi: at("kimi"),
        skillRoots: [{ id: "agents", path: skillsDir, harnesses: ["codex" as const, "grok" as const, "kimi" as const], configHarnesses: ["codex" as const, "grok" as const] }],
      },
    };
  });

  const idle = () => doc.querySelector("#app[aria-busy=false]");
  const detailHead = () => doc.querySelector(".detail-head")?.textContent ?? "";
  const packSwitch = () => doc.querySelector<HTMLButtonElement>('.detail-head button[role="switch"]')!;

  nav("library");
  await until("Shared agents appears", () => row("Shared agents") && idle());
  row("Shared agents").click();
  await tick();
  await until("pack detail loads", () => packSwitch() && detailHead().includes("2/2 on"));

  packSwitch().click();
  await until("after 1st press", () => idle() && detailHead().includes("1/2 on"));

  packSwitch().click();
  await until("2nd press finishes", () => idle());
  assert.doesNotMatch(doc.querySelector("#messages")?.textContent ?? "", /already exists/);
  assert.equal(packSwitch().getAttribute("aria-checked"), "false", "pack switch off after 2nd press");
  assert.ok([...doc.querySelectorAll(".detail-head span")].some((el) => el.textContent === "Off"), `expected Off badge in ${detailHead()}`);
  assert.deepEqual(tree(skillsDir), []);

  packSwitch().click();
  await until("after 3rd press", () => idle() && packSwitch().getAttribute("aria-checked") === "true" && detailHead().includes("2/2 on"));
  assert.deepEqual(tree(skillsDir), beforeTree);
  const codexCfg = fs.existsSync(path.join(codexDir, "config.toml")) ? fs.readFileSync(path.join(codexDir, "config.toml"), "utf8") : "";
  const grokCfg = fs.existsSync(path.join(grokDir, "config.toml")) ? fs.readFileSync(path.join(grokDir, "config.toml"), "utf8") : "";
  assert.doesNotMatch(codexCfg, /enabled = false/);
  assert.doesNotMatch(grokCfg, /suite|lint/);
});
