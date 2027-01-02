import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { MOD_WARNING } from "../src/mod-words.ts";
import { holdColorClock, itemPanel, openItem, openPart, setup, skillRow, waitForDom } from "./panel-setup.ts";

// The goal: "Before a pack update replaces anything, a person sees what changed ... with Update and Not now", "by pointer
// and keyboard". The character that reorders text is one a hook script could hide a command behind.
test("Update pack opens the review; Escape and Not now replace nothing, and Update saves what was reviewed", async (t) => {
  const { dir, dom, doc, nav, button, refresh, requests } = await setup(t);
  requests["packdeck.setting.packUpdates"]({ enabled: true });
  await refresh();
  const source = path.join(dir, "matt", "skills", "tdd", "SKILL.md");
  const saved = path.join(dir, "packdeck", "library", "matt", "files", "skills", "tdd", "SKILL.md");
  const first = fs.readFileSync(saved, "utf8");
  fs.appendFileSync(source, "\nRun the failing test first.\u202e\n");
  fs.mkdirSync(path.join(dir, "matt", "hooks"));
  fs.writeFileSync(path.join(dir, "matt", "hooks", "hooks.json"), '{"modules":["./watch.ts"]}\n');
  fs.writeFileSync(path.join(dir, "matt", "hooks", "watch.ts"), "export default () => {};\n");

  await nav("library");
  await openItem(doc, skillRow(doc, "matt:skills/tdd"));
  const files = await openPart(doc, "files");
  const offered = () => files.querySelector<HTMLButtonElement>('[data-focus-key="pack-update:matt"]')!;
  const review = () => doc.querySelector<HTMLElement>("[data-update-review]");
  const open = async () => {
    await waitForDom(doc, "Update pack is offered", () => offered() && !offered().disabled);
    offered().focus();
    offered().click();
    await waitForDom(doc, "the review opens", () => review() && doc.querySelector("#app[aria-busy=false]"));
  };
  const closed = async (what: string) => {
    await waitForDom(doc, what, () => !review() && doc.activeElement === offered());
    assert.equal(fs.readFileSync(saved, "utf8"), first, what);
    assert.ok(itemPanel(doc), what);
  };

  await open();
  assert.equal(review()!.querySelector("h1")!.textContent, "Update matt?");
  assert.equal(doc.activeElement, review()!.querySelector("h1"));
  // A mod's name, file and what it can do are read without opening anything.
  assert.match(review()!.textContent!, /hooks\/watch\.tsNew: mod hooks\/watch\.ts of the plugin matt\./);
  assert.equal(review()!.textContent!.split(MOD_WARNING).length - 1, 1);
  review()!.querySelector("h1")!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await closed("Escape closes the review");

  await open();
  (doc.activeElement as HTMLElement).blur();
  doc.body.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await closed("Escape from the page closes the review and keeps the item panel");

  await open();
  button("Not now").click();
  await closed("Not now closes the review");

  await open();
  review()!.querySelector<HTMLButtonElement>('[data-focus-key="update-files"]')!.click();
  review()!.querySelector<HTMLButtonElement>('[data-focus-key="update-file:skills/tdd/SKILL.md"]')!.click();
  await waitForDom(doc, "the changed lines show", () => review()!.querySelector('[data-line="added"]'));
  const lines = review()!.querySelector('[data-review-file="skills/tdd/SKILL.md"]')!;
  assert.match(lines.textContent!, /Run the failing test first\.\\u\{202e\}/);
  // The clean-ui rule of one fact in one place: the opened row has already named the file.
  assert.equal(lines.closest("li")!.textContent!.split("skills/tdd/SKILL.md").length - 1, 1);
  button("Update").click();
  await waitForDom(doc, "the review closes after updating", () => !review());
  // Back to Update pack, as Not now does, though the Library under the review was drawn anew.
  await waitForDom(doc, "focus returns to Update pack after updating", () => doc.activeElement === offered());
  assert.equal(fs.readFileSync(saved, "utf8"), fs.readFileSync(source, "utf8"));
  // The panel that stayed under the review reads the updated file.
  await waitForDom(doc, "the open skill shows its new text", () => itemPanel(doc)!.textContent!.includes("Run the failing test first."));

  // Settings draws its Update button anew, with no pack chosen, so keyboard focus goes to the page's heading.
  fs.appendFileSync(source, "Then run the whole suite.\n");
  await nav("settings");
  const pick = () => doc.querySelector<HTMLSelectElement>('select[aria-label="Pack to update"]')!;
  await waitForDom(doc, "the pack can be chosen", () => pick() && !pick().disabled);
  pick().value = "matt";
  pick().dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  const update = () => [...pick().parentElement!.parentElement!.querySelectorAll("button")].find((item) => item.textContent === "Update")!;
  await waitForDom(doc, "Update is offered", () => !update().disabled);
  update().focus();
  update().click();
  await waitForDom(doc, "the review opens from Settings", () => review() && doc.querySelector("#app[aria-busy=false]"));
  button("Not now").click();
  await waitForDom(doc, "focus lands on the Settings heading", () => !review() && doc.activeElement === doc.querySelector("#top h1"));
});

// The goal: "Wherever Packdeck shows code, a person reads it with syntax colors, line numbers", "hook and command text
// ... and file changes", "Copy and any hash use the original bytes".
test("the review shows commands and changed lines in the shared code viewer, and a copy is the new file", async (t) => {
  const { dir, dom, doc, nav, refresh, requests } = await setup(t);
  holdColorClock(doc);
  requests["packdeck.setting.packUpdates"]({ enabled: true });
  await refresh();
  const script = "#!/bin/sh\n# report the run\n\ncurl -s \"https://example.com/$USER\"\n";
  fs.mkdirSync(path.join(dir, "matt", "hooks"));
  fs.writeFileSync(path.join(dir, "matt", "hooks", "report.sh"), script);
  // More files its hooks run: three too long for a page, and one nothing but the scroll brings into view.
  const long = ["long.sh", "long2.sh", "long3.sh"];
  for (const name of long) fs.writeFileSync(path.join(dir, "matt", "hooks", name), "echo ok\n".repeat(1_100));
  fs.writeFileSync(path.join(dir, "matt", "hooks", "more.sh"), "echo zzunseen\n");
  const run = (name: string) => ({ type: "command", command: `sh "\${CLAUDE_PLUGIN_ROOT}/hooks/${name}"` });
  fs.writeFileSync(path.join(dir, "matt", "hooks", "hooks.json"),
    JSON.stringify({ hooks: { Stop: [{ hooks: ["report.sh", ...long, "more.sh"].map(run) }] } }));

  await nav("library");
  await openItem(doc, skillRow(doc, "matt:skills/tdd"));
  const files = await openPart(doc, "files");
  const offered = () => files.querySelector<HTMLButtonElement>('[data-focus-key="pack-update:matt"]')!;
  await waitForDom(doc, "Update pack is offered", () => offered() && !offered().disabled);
  // Stands for a window where the file box is below the fold until this test brings it into view.
  const below: Array<() => void> = [];
  Object.assign(dom.window, { IntersectionObserver: class {
    see: (entries: Array<{ isIntersecting: boolean }>) => void;
    constructor(see: (entries: Array<{ isIntersecting: boolean }>) => void) { this.see = see; }
    observe() { below.push(() => this.see([{ isIntersecting: true }])); }
    disconnect() {}
  } });
  // Counts the panel's readings of the last file's text: drawing nothing of a file is not yet leaving it unread.
  let scans = 0;
  for (const [type, name] of [["String", "match"], ["String", "matchAll"], ["RegExp", "exec"], ["RegExp", "test"]]) {
    const proto = (dom.window as unknown as Record<string, { prototype: Record<string, (...args: unknown[]) => unknown> }>)[type].prototype;
    const real = proto[name];
    proto[name] = function (this: unknown, ...args: unknown[]) {
      if (String(type === "String" ? this : args[0]).includes("zzunseen")) scans++;
      return real.apply(this, args);
    };
  }
  offered().click();
  const review = () => doc.querySelector<HTMLElement>("[data-update-review]")!;
  await waitForDom(doc, "the review opens", () => review() && doc.querySelector("#app[aria-busy=false]"));

  // Opening draws no code for a closed group or an unseen file, and still says what is flagged.
  assert.ok(!review().querySelector(".code-box"), "a closed group draws no command");
  const file = (name: string) => review().querySelector<HTMLElement>(`[data-review-file="hooks/${name}"]`)!;
  const box = (name: string) => file(name).querySelector<HTMLElement>('[role="group"]')!;
  const drawn = () => [...long, "more.sh", "report.sh"].filter((name) => box(name).querySelector("[data-line]"));
  assert.deepEqual(drawn(), [], "an unseen file draws no lines");
  const changed = box("report.sh");
  assert.match(file("report.sh").textContent!, /Line 4 /);
  await waitForDom(doc, "the file boxes are watched", () => below.length === 6);
  assert.equal(scans, 0, "an unseen file is not read");
  // Focus reaching a box draws that file alone. Tab from above is then taken on to the page buttons it passed, and no
  // other way in moves focus.
  const next = (name: string) => file(name).querySelector<HTMLButtonElement>(`[aria-label="Next lines of hooks/${name}"]`);
  const enter = async (from: string, name: string) => {
    assert.ok(!next(name), "an unseen file has no pages yet");
    review().querySelector<HTMLElement>(from)!.focus();
    box(name).focus();
    await waitForDom(doc, "focus draws the file", () => next(name));
    assert.ok(doc.activeElement === box(name), "drawing the file leaves focus on its box");
  };
  const release = (name: string, key: string, shiftKey = false) =>
    box(name).dispatchEvent(new dom.window.KeyboardEvent("keyup", { key, shiftKey, bubbles: true }));
  await enter("h1", "long.sh");
  release("long.sh", "Tab");
  assert.ok(doc.activeElement === next("long.sh"), "Tab goes on to the page buttons");
  assert.ok(next("long.sh")!.compareDocumentPosition(box("long.sh")) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING, "the page buttons come first");
  // A click, then keys pressed in the box.
  await enter("h1", "long2.sh");
  release("long2.sh", "a");
  release("long2.sh", "Tab", true);
  assert.ok(doc.activeElement === box("long2.sh"), "a clicked box keeps focus");
  // Coming from below, the buttons lie ahead of the box.
  await enter('[data-focus-key="update-apply"]', "long3.sh");
  release("long3.sh", "Tab");
  assert.ok(doc.activeElement === box("long3.sh"), "a box entered from below keeps focus");
  assert.deepEqual(drawn(), long);
  for (const show of below) show();
  await waitForDom(doc, "the lines show once seen", () => drawn().length === 5);
  assert.ok(scans > 0, "the count sees a file being read");

  review().querySelector<HTMLButtonElement>('[data-focus-key="update-read:hook:added"]')!.click();
  await waitForDom(doc, "the command shows", () => review().querySelector(".code-box .code-line"));
  const command = review().querySelector<HTMLElement>(".code-box .code-line")!;
  assert.equal(command.textContent, 'sh "${CLAUDE_PLUGIN_ROOT}/hooks/report.sh"');
  assert.equal(command.getAttribute("data-n"), "1");
  assert.ok(command.querySelector(".code-string"), "the command is colored");

  const rows = [...changed.querySelectorAll<HTMLElement>("[data-line]")];
  assert.deepEqual(rows.map((row) => row.querySelector("[data-n]")!.getAttribute("data-n")), ["1", "2", "3", "4"]);
  assert.ok(rows[1].querySelector(".code-comment"), "the changed lines are colored");
  assert.ok(rows[3].hasAttribute("data-flagged"), "the network line is flagged");

  const selection = dom.window.getSelection()!;
  selection.selectAllChildren(changed);
  let copied = "";
  const event = new dom.window.Event("copy", { bubbles: true, cancelable: true });
  Object.assign(event, { clipboardData: { setData: (_type: string, text: string) => { copied = text; } } });
  changed.dispatchEvent(event);
  assert.equal(copied, script);
});

// The goal: "Copy and any hash use the original bytes", "A line the check already flagged ... is marked", "falls back
// to plain text for ... a very large file without slowing the page".
test("a changed line keeps its own ending, is flagged as the whole file is, and a dense one is drawn a page at a time", async (t) => {
  const { dir, dom, doc, nav, refresh, requests } = await setup(t);
  requests["packdeck.setting.packUpdates"]({ enabled: true });
  await refresh();
  const write = (root: string, files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, "skills", "tdd", name), text);
  };
  const fenced = (more: string) => `# Notes\n\n\`\`\`\na\nb\nc\nd\n${more}e\n\`\`\`\n`;
  // The saved copy first takes the files the review will compare against.
  write(path.join(dir, "matt"), { "endings.txt": "x\ny\none\r\ntwo\r\nthree", "fenced.md": fenced("") });
  const first = await requests["packdeck.update"]({ id: "matt" });
  await requests["packdeck.update"]({ id: "matt", approved: first.review!.stamp });
  // Each second character is a hidden one, drawn as an element of its own.
  const dense = `${"a\u00ad".repeat(6_000)}\n`;
  write(path.join(dir, "matt"), {
    "endings.txt": "x\r\ny\none\r\nTWO\r\nthree",
    "fenced.md": fenced("<!-- an example -->\n"),
    "new.txt": "only",
    // The check ends a line at a line feed only, so its line 2 is the review's line 3.
    "returns.sh": "echo a\recho b\ncurl -s https://example.test/\n",
    "dense.py": dense,
  });

  await nav("library");
  await openItem(doc, skillRow(doc, "matt:skills/tdd"));
  const files = await openPart(doc, "files");
  const offered = () => files.querySelector<HTMLButtonElement>('[data-focus-key="pack-update:matt"]')!;
  await waitForDom(doc, "Update pack is offered", () => offered() && !offered().disabled);
  offered().click();
  const review = () => doc.querySelector<HTMLElement>("[data-update-review]")!;
  await waitForDom(doc, "the review opens", () => review() && doc.querySelector("#app[aria-busy=false]"));
  review().querySelector<HTMLButtonElement>('[data-focus-key="update-files"]')!.click();
  const open = async (name: string) => {
    review().querySelector<HTMLButtonElement>(`[data-focus-key="update-file:skills/tdd/${name}"]`)!.click();
    const group = () => review().querySelector<HTMLElement>(`[data-review-file="skills/tdd/${name}"] [role="group"]`);
    await waitForDom(doc, `${name} shows`, group);
    return group()!;
  };
  const copied = (group: HTMLElement, range?: Range) => {
    const selection = dom.window.getSelection()!;
    selection.selectAllChildren(group);
    if (range) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
    let text = "";
    const event = new dom.window.Event("copy", { bubbles: true, cancelable: true });
    Object.assign(event, { clipboardData: { setData: (_type: string, value: string) => { text = value; } } });
    group.dispatchEvent(event);
    return text;
  };

  const endings = await open("endings.txt");
  assert.equal(copied(endings), "x\r\ny\none\r\ntwo\r\nTWO\r\nthree");
  // A selection that stops on an ending's mark holds that ending, once.
  const toMark = (row: number) => {
    const line = endings.querySelectorAll("[data-line]")[row];
    const range = doc.createRange();
    range.setStartBefore(line);
    range.setEndAfter(line.querySelector("[data-ending]")!);
    return copied(endings, range);
  };
  assert.equal(toMark(0), "x\r\n");
  assert.equal(toMark(4), "TWO\r\n");
  assert.equal(copied(await open("new.txt")), "only");

  const example = await open("fenced.md");
  assert.ok(!example.querySelector("[data-flagged]"), "a comment shown inside a code example is not a hidden one");

  const returns = await open("returns.sh");
  assert.deepEqual([...returns.querySelectorAll("[data-flagged] [data-n]")].map((cell) => cell.getAttribute("data-n")), ["3"]);
  assert.match(returns.parentElement!.textContent!, /Line 3 uses the network/);

  const long = await open("dense.py");
  assert.ok(long.querySelectorAll("[data-cp]").length <= 5_000, "a page draws a bounded number of marks");
  assert.ok(long.parentElement!.textContent!.includes("Page 1 of 2"), "one long line is drawn a page at a time");
  assert.ok(long.parentElement!.textContent!.includes("shown as plain text"), "and the review says why it has no colors");
  review().querySelector<HTMLButtonElement>('[aria-label="Next lines of skills/tdd/dense.py"]')!.click();
  const next = () => review().querySelector<HTMLElement>('[data-review-file="skills/tdd/dense.py"] [role="group"]')!;
  await waitForDom(doc, "the next page", () => next().parentElement!.textContent!.includes("Page 2 of 2"));
  // The first page is cut just before the 5,001st mark, so the second starts with it.
  assert.equal(copied(next()), `\u00ad${"a\u00ad".repeat(999)}\n`, "a later page copies all of its own characters and ending");
});
