import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getPrompt, listPrompts } from "../src/prompts.ts";

export const DEFAULT_PROMPTS_DOC_PATH = path.resolve(import.meta.dirname, "../docs/prompts.md");

// Follow GitHub's heading-anchor rule: keep letters, digits, underscores, spaces and hyphens, then turn spaces into hyphens.
export function promptSlug(title) {
  return title
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_ -]/gu, "")
    .replace(/ /g, "-");
}

// A fence must exceed the longest backtick run inside text so template blocks cannot close early.
export function fenceFor(text) {
  let maxRun = 0;
  for (const match of text.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  return "`".repeat(Math.max(3, maxRun + 1));
}

function escapeCell(text) {
  return text.replaceAll("|", "\\|").replace(/\r?\n/g, " ");
}

function formatValues(inputs) {
  return inputs.length === 0 ? "None" : inputs.map((name) => `\`{{${name}}}\``).join(", ");
}

export function renderPromptsDoc() {
  const prompts = listPrompts().map((item) => getPrompt(item.id));
  const seenSlugs = new Set();
  const entries = prompts.map((prompt) => {
    const slug = promptSlug(prompt.title);
    if (!slug || seenSlugs.has(slug)) {
      throw new Error(`prompt title "${prompt.title}" produces duplicate or empty anchor "${slug}"`);
    }
    seenSlugs.add(slug);
    return { prompt, slug };
  });

  const lines = [
    "<!-- Generated from src/prompts.ts by scripts/prompts-doc.mjs. Do not edit by hand. -->",
    "",
    "# The prompts Packdeck sends",
    "",
    `All ${entries.length} built-in prompt templates, word for word, generated from [\`src/prompts.ts\`](../src/prompts.ts).`,
    "",
    "Do not edit this page by hand. After changing a prompt in `src/prompts.ts`, regenerate this page with `node scripts/prompts-doc.mjs`; `npm test` fails when the two differ.",
    "",
    "You can keep your own copy of any prompt in [Plugins](plugins.md). `packdeck prompts` lists every prompt with its version in force, and `packdeck prompts <prompt-id>` prints the one in force (your kept copy when replaced in Plugins, otherwise the built-in template below). See [Built-in checks in full](built-in-checks.md#prompts) for which versions drafts record and what each request holds.",
    "",
    "| Prompt | Id | Version | When it is used | Values |",
    "| --- | --- | --- | --- | --- |",
    ...entries.map(
      ({ prompt, slug }) =>
        `| [${escapeCell(prompt.title)}](#${slug}) | \`${escapeCell(prompt.id)}\` | ${prompt.version} | ${escapeCell(prompt.purpose)} | ${escapeCell(formatValues(prompt.inputs))} |`,
    ),
  ];

  for (const { prompt } of entries) {
    const fence = fenceFor(prompt.text);
    lines.push(
      "",
      `## ${prompt.title}`,
      "",
      `- **Id:** \`${prompt.id}\``,
      `- **Version:** ${prompt.version}`,
      `- **When it is used:** ${prompt.purpose}`,
      `- **Values:** ${formatValues(prompt.inputs)}`,
      "",
      `${fence}text`,
      prompt.text,
      fence,
    );
  }

  lines.push("");
  return lines.join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  fs.mkdirSync(path.dirname(DEFAULT_PROMPTS_DOC_PATH), { recursive: true });
  fs.writeFileSync(DEFAULT_PROMPTS_DOC_PATH, renderPromptsDoc(), "utf8");
}
