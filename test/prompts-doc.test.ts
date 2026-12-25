// Intent: PACK-1103 asks for docs/prompts.md generated solely from src/prompts.ts, with every built-in prompt's title,
// id, version, purpose, values and exact text, noting Plugins copies and `packdeck prompts <prompt-id>`, and failing the
// existing test gate whenever the page differs from src/prompts.ts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_PROMPTS_DOC_PATH, fenceFor, promptSlug, renderPromptsDoc } from "../scripts/prompts-doc.mjs";
import { getPrompt, listPrompts, promptPlaceholders } from "../src/prompts.ts";

const scriptPath = path.resolve(import.meta.dirname, "../scripts/prompts-doc.mjs");

function extractFencedText(section: string): string {
  const lines = section.split("\n");
  const openIndex = lines.findIndex((line) => /^`{3,}text$/.test(line));
  assert.notEqual(openIndex, -1, "expected a fenced text block");
  const fence = lines[openIndex].slice(0, -4);
  const closeIndex = lines.indexOf(fence, openIndex + 1);
  assert.notEqual(closeIndex, -1, `expected closing fence ${fence}`);
  return lines.slice(openIndex + 1, closeIndex).join("\n");
}

function splitPromptSections(doc: string): Map<string, string> {
  const sections = new Map<string, string>();
  let heading: string | null = null;
  let body: string[] = [];
  let fence: string | null = null;
  for (const line of doc.split("\n")) {
    if (fence !== null) {
      if (line === fence) fence = null;
      body.push(line);
      continue;
    }
    const open = line.match(/^(`{3,})text$/);
    if (open) {
      fence = open[1];
      body.push(line);
      continue;
    }
    if (line.startsWith("## ")) {
      if (heading !== null) sections.set(heading, body.join("\n"));
      heading = line.slice(3);
      assert.equal(sections.has(heading), false, `duplicate section heading: ${heading}`);
      body = [line];
      continue;
    }
    if (heading !== null) body.push(line);
  }
  if (heading !== null) sections.set(heading, body.join("\n"));
  return sections;
}

test("docs/prompts.md matches the output generated from src/prompts.ts byte for byte", () => {
  const actual = fs.readFileSync(DEFAULT_PROMPTS_DOC_PATH, "utf8");
  assert.equal(actual, renderPromptsDoc(), "docs/prompts.md differs from src/prompts.ts; run: node scripts/prompts-doc.mjs");
});

// Rule: every built-in prompt returned by listPrompts() appears in docs/prompts.md with its exact title, id, version,
// purpose, input values and template text. Bound: all built-in prompts returned by listPrompts() (12 today).
test("every built-in prompt appears in docs/prompts.md with exact metadata and template text", () => {
  const doc = fs.readFileSync(DEFAULT_PROMPTS_DOC_PATH, "utf8");
  const prompts = listPrompts().map((item) => getPrompt(item.id));
  assert.ok(prompts.length >= 1);
  assert.match(doc, /\[Plugins\]\(plugins\.md\)/);
  assert.match(doc, /`packdeck prompts <prompt-id>`/);
  const sections = splitPromptSections(doc);
  assert.equal(sections.size, prompts.length);

  for (const prompt of prompts) {
    const slug = promptSlug(prompt.title);
    assert.ok(doc.includes(`[${prompt.title}](#${slug})`), `missing summary link for ${prompt.id}`);
    assert.deepEqual([...prompt.inputs].sort(), promptPlaceholders(prompt.text), `inputs mismatch for ${prompt.id}`);

    const section = sections.get(prompt.title);
    assert.ok(section !== undefined, `missing section for ${prompt.id}`);
    assert.ok(section.includes(`- **Id:** \`${prompt.id}\`\n`), `missing id line for ${prompt.id}`);
    assert.ok(section.includes(`- **Version:** ${prompt.version}\n`), `missing version line for ${prompt.id}`);
    assert.ok(section.includes(`- **When it is used:** ${prompt.purpose}\n`), `missing purpose line for ${prompt.id}`);
    const values = prompt.inputs.length === 0 ? "None" : prompt.inputs.map((name) => `\`{{${name}}}\``).join(", ");
    assert.ok(section.includes(`- **Values:** ${values}\n`), `missing values line for ${prompt.id}`);
    assert.equal(extractFencedText(section), prompt.text, `template text mismatch for ${prompt.id}`);
  }
});

// Rule: fenceFor selects a backtick fence that encloses arbitrary backtick runs without breaking out.
// Bound: backtick run lengths 0 through 6, plus empty text, trailing newline and nested text fences.
test("fenceFor keeps backtick runs 0 through 6 and tricky templates enclosed verbatim", () => {
  const samples = [
    "",
    "line\n",
    ...Array.from({ length: 7 }, (_, len) => `before ${"`".repeat(len)} after`),
    "```text\ninner\n```\n````\ntail",
  ];
  for (const sample of samples) {
    const fence = fenceFor(sample);
    assert.match(fence, /^`{3,}$/);
    const block = `${fence}text\n${sample}\n${fence}`;
    assert.equal(extractFencedText(block), sample);
  }
});

test("scripts/prompts-doc.mjs writes output, passes --check when current, and fails when missing or stale", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-prompts-doc-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, "nested", "prompts.md");
  const env = { HOME: dir, USERPROFILE: dir, PATH: process.env.PATH ?? "" };
  const run = (args: string[]) => spawnSync(process.execPath, [scriptPath, ...args], { env, encoding: "utf8" });

  const missing = run(["--check", "--out", target]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /node scripts\/prompts-doc\.mjs/);

  const wrote = run(["--out", target]);
  assert.equal(wrote.status, 0, wrote.stderr);
  const generated = fs.readFileSync(target, "utf8");
  assert.equal(generated, renderPromptsDoc());

  const clean = run(["--check", "--out", target]);
  assert.equal(clean.status, 0, clean.stderr);

  fs.writeFileSync(target, `${generated}hand edit\n`, "utf8");
  const stale = run(["--check", "--out", target]);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /node scripts\/prompts-doc\.mjs/);

  const restored = run(["--out", target]);
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(run(["--check", "--out", target]).status, 0);

  assert.equal(run(["--bogus"]).status, 1);
  assert.equal(run(["--out"]).status, 1);
});
