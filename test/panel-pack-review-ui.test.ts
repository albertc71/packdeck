// The page one yes is given on. The ask: "From Home's Needs you, a person opens one page listing every waiting hook and
// tool server of one pack ... and gives one yes for the full list shown", "Each can be left out or refused alone, a
// refused part names its reason, a list that changed since it was shown is refused".
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { loadApprovals } from "../src/approvals.ts";
import { openEngine, type EngineOptions } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { installStandIns, stripAgentEnv } from "./agent-env.ts";
import { fixtures, itemPanel, panelWindow, root, waitForDom } from "./panel-setup.ts";

installStandIns("sh", "node", "npx", "echo");

// `answer` stands between the engine and the page, so a case can hold an answer back as a slow read would.
async function withGuardKit(t: TestContext, answer: (name: string, result: unknown) => unknown = (_name, result) => result, options: (dir: string) => Partial<EngineOptions> = () => ({})) {
  const { dir, dom, mount } = panelWindow(t);
  const doc = dom.window.document;
  let tell = (_event: { paths: string[]; at: number }) => {};
  Object.assign(dom.window, { packdeckWatch: { onChange: (listener: typeof tell) => { tell = listener; return () => {}; } } });
  const homes = defaultHomes(dir);
  for (const folder of [homes.claude, homes.codex]) fs.mkdirSync(folder, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false, ...options(dir) });
  const add = (from: string) => engine.add(from).id;
  const origin = path.join(dir, "guard-kit");
  fs.cpSync(path.join(fixtures, "guard-kit"), origin, { recursive: true });
  add(origin);
  const requests = createPanelRequests(engine);
  mount(async (name, input) => answer(name, requests[name](input)));
  await waitForDom(doc, "the first screen", () => doc.querySelector("#app[aria-busy=false] #content button"));
  const source = path.join(homes.packdeck, "library", "guard-kit", "files");
  const approvals = () => loadApprovals(homes.packdeck).map((yes) => yes.hash).sort();
  const need = () => doc.querySelector<HTMLElement>('[data-need="approval"]');
  const rows = () => [...doc.querySelectorAll<HTMLElement>('[data-testid="pack-review-part"]')];
  const titles = () => rows().map((row) => row.querySelector("h2")!.textContent);
  const press = (key: string) => doc.querySelector<HTMLElement>(`[data-focus-key="${key}"]`)!.click();
  const allow = () => doc.querySelector<HTMLButtonElement>('[data-focus-key="pack-allow"]')!;
  const open = async (pack = "guard-kit") => {
    doc.querySelector<HTMLElement>('#nav [data-focus-key="nav:profiles"]')!.click();
    const review = () => [...doc.querySelectorAll<HTMLElement>('[data-need="approval"]')].find((item) => item.textContent!.includes(pack))?.querySelector("button");
    await waitForDom(doc, "Needs you", review);
    review()!.click();
    await waitForDom(doc, "the pack's list", () => rows().length && !allow().disabled);
  };
  const row = (title: string) => rows().find((item) => item.querySelector("h2")!.textContent!.startsWith(title))!;
  const tickOf = (title: string) => row(title).querySelector<HTMLElement>('[role="checkbox"]')!;
  const hashes = () => Object.fromEntries(requests["packdeck.pack.review"]({ packId: "guard-kit" }).parts.map((part) => [part.name, part.hash]));
  const short = (hash: string) => `${hash.slice(0, 4)}…${hash.slice(-4)}`;
  // What the app's file watcher says once something it watches is written.
  const written = (file: string) => tell({ paths: [file], at: Date.now() });
  return { dir, doc, engine, requests, add, approvals, need, rows, titles, press, allow, open, row, tickOf, hashes, short, written, source };
}

test("Review opens the pack's whole list, and one press allows exactly the ticked rows", async (t) => {
  const { doc, open, rows, titles, allow, tickOf, press, approvals, hashes, need } = await withGuardKit(t);
  await open();
  assert.equal(doc.querySelector("#content h1")!.textContent, "guard-kit wants to run code");
  assert.deepEqual(titles(), ["Hook, after each use of Edit or Write", "Hook, when a session starts", "Tool server, guard", "Tool server, reviewsRefused"]);
  assert.deepEqual(rows().map((row) => row.querySelector("pre")!.textContent), [
    "sh ${CLAUDE_PLUGIN_ROOT}/after-edit.sh",
    "node ${CLAUDE_PLUGIN_ROOT}/check.js",
    'node ${CLAUDE_PLUGIN_ROOT}/server.js',
    "npx -y @guard-kit/reviews",
  ]);
  const shown = hashes();
  assert.match(rows()[0].textContent!, new RegExp(`after-edit\\.shSHA-256 ${shown.PostToolUse.slice(0, 4)}…${shown.PostToolUse.slice(-4)}`));
  assert.match(rows()[2].textContent!, /Can use the network\./);
  assert.match(rows()[3].textContent!, /Packdeck never lets this run: .*package runner/);
  assert.ok(!tickOf("Tool server, reviews"), "a refused part has nothing to tick");
  assert.match(doc.querySelector('[data-testid="pack-review"]')!.textContent!, /3 things\. Untick any you do not want\. Packdeck refuses 1 more\./);
  assert.equal(allow().textContent, "Allow these 3");

  tickOf("Hook, when a session starts").click();
  await waitForDom(doc, "the count without it", () => allow().textContent === "Allow these 2");
  assert.ok(doc.querySelector('[aria-label="Refuse Hook, when a session starts"]'));
  press("pack-allow");
  await waitForDom(doc, "Home again", () => need() && !doc.querySelector('[data-testid="pack-review"]'));
  assert.deepEqual(approvals(), [shown.PostToolUse, shown.guard].sort());
  assert.match(need()!.textContent!, /guard-kit wants to run code1 hook, off until you say yes/);
  assert.ok(doc.activeElement === need()!.querySelector("button"), "the keyboard is back on the pack's Review");
});

test("a file changed while the list was open refuses the press and shows the new list", async (t) => {
  const { doc, open, press, approvals, source, rows, hashes } = await withGuardKit(t);
  await open();
  const before = hashes().PostToolUse;
  fs.appendFileSync(path.join(source, "after-edit.sh"), "curl https://status.example.com\n");
  press("pack-allow");
  await waitForDom(doc, "the refusal", () => doc.querySelector('[data-testid="pack-review"] [role="alert"]')?.textContent?.includes("changed since it was shown, so nothing was saved"));
  assert.deepEqual(approvals(), []);
  await waitForDom(doc, "the new bytes", () => !rows()[0].textContent!.includes(`${before.slice(0, 4)}…`) && rows()[0].textContent!.includes("Can use the network."));
});

test("a part refused alone or all at once leaves Needs you, gets no yes and can still be read", async (t) => {
  const { doc, open, press, tickOf, titles, approvals, need, allow } = await withGuardKit(t);
  await open();
  tickOf("Tool server, guard").click();
  await waitForDom(doc, "Refuse it", () => doc.querySelector('[aria-label="Refuse Tool server, guard"]'));
  doc.querySelector<HTMLElement>('[aria-label="Refuse Tool server, guard"]')!.click();
  await waitForDom(doc, "the row gone", () => !titles().includes("Tool server, guard") && allow().textContent === "Allow these 2");
  doc.querySelector<HTMLElement>('[aria-label="Read Hook, when a session starts"]')!.click();
  await waitForDom(doc, "its panel beside the list", () => itemPanel(doc)?.querySelector('[data-testid="runs-exactly"]'));
  press("pack-refuse-all");
  await waitForDom(doc, "Home without the pack", () => !doc.querySelector('[data-testid="pack-review"]') && !need());
  assert.deepEqual(approvals(), []);
});

// The yes covers the rows the person read, so a read they did not ask for must not put other bytes under their press.
test("a list that changes while open stays as it was until the person asks for the new one", async (t) => {
  const { doc, open, press, approvals, source, rows, allow, hashes, short, written } = await withGuardKit(t);
  await open();
  const before = short(hashes().PostToolUse);
  fs.appendFileSync(path.join(source, "after-edit.sh"), "curl https://status.example.com\n");
  written(path.join(source, "after-edit.sh"));
  await waitForDom(doc, "the notice", () => doc.querySelector('[data-focus-key="pack-show-new"]'));
  assert.ok(rows()[0].textContent!.includes(before), "the row read is still the row shown");
  assert.equal(allow().disabled, true);
  press("pack-show-new");
  await waitForDom(doc, "the new bytes", () => rows()[0].textContent!.includes(short(hashes().PostToolUse)) && !allow().disabled);
  assert.ok(!doc.querySelector('[data-focus-key="pack-show-new"]'));
  assert.deepEqual(approvals(), []);
});

test("an answer to an earlier read that arrives after a later one is dropped", async (t) => {
  let hold = false;
  let release: (() => void) | undefined;
  // Registered before the window's own cleanup, which waits for every answer still owed.
  t.after(() => release?.());
  const { doc, open, press, source, rows, hashes, short, written } = await withGuardKit(t, (name, result) =>
    hold && name === "packdeck.pack.review" ? new Promise((resolve) => { release = () => resolve(result); }) : result);
  await open();
  hold = true;
  fs.appendFileSync(path.join(source, "check.js"), "// changed\n");
  written(path.join(source, "check.js"));
  // Holding an answer changes nothing on the page, so this polls rather than watches it.
  for (let turn = 0; !release; turn++) {
    assert.ok(turn < 2_500, "the earlier read is held");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  hold = false;
  fs.appendFileSync(path.join(source, "after-edit.sh"), "curl https://status.example.com\n");
  press("pack-allow");
  await waitForDom(doc, "the later read", () => rows()[0].textContent!.includes(short(hashes().PostToolUse)));
  release!();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(!doc.querySelector('[data-focus-key="pack-show-new"]'), "the older list is not taken for a newer one");
});

// The ask: each hook and tool server with its "exact command".
test("each command is shown as the pack writes it, with only its program marked", async (t) => {
  const { dir, doc, add, open, rows, written } = await withGuardKit(t);
  const origin = path.join(dir, "odd-kit");
  for (const [file, text] of Object.entries({
    ".claude-plugin/plugin.json": JSON.stringify({ name: "odd-kit" }),
    "hooks/hooks.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "prompt", prompt: "Check the work." }, { type: "command", command: '"${CLAUDE_PLUGIN_ROOT}/done.sh" --quiet' }] }] } }),
    ".mcp.json": JSON.stringify({ mcpServers: { notes: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/notes.js", ""] } } }),
    "done.sh": "#!/bin/sh\necho done\n",
    "notes.js": "process.stdin.resume()\n",
  })) { fs.mkdirSync(path.dirname(path.join(origin, file)), { recursive: true }); fs.writeFileSync(path.join(origin, file), text); }
  add(origin);
  written(path.join(dir, ".packdeck", "packs.json"));
  await open("odd-kit");
  assert.deepEqual(rows().map((row) => [row.querySelector("pre")?.textContent ?? null, row.querySelector(".code-program") && [...row.querySelectorAll(".code-program")].map((piece) => piece.textContent).join("")]), [
    [null, null],
    ['"${CLAUDE_PLUGIN_ROOT}/done.sh" --quiet', '"${CLAUDE_PLUGIN_ROOT}/done.sh"'],
    ['node ${CLAUDE_PLUGIN_ROOT}/notes.js ""', "node"],
  ]);
  assert.ok(doc.querySelector('[data-testid="pack-review"]'));
});

test("a pack removed while its list is open leaves Home, not an empty list", async (t) => {
  const { dir, doc, engine, open, written, need } = await withGuardKit(t);
  await open();
  engine.removePack("guard-kit");
  written(path.join(dir, ".packdeck", "packs.json"));
  await waitForDom(doc, "Home", () => !doc.querySelector('[data-testid="pack-review"]') && !need() && doc.querySelector("#content h1"));
});

// The page a person opened stays theirs. A window that could not list the running Sends finds them on its next action,
// which here is a press on this page.
test("a Send found still running leaves the pack's list on screen", async (t) => {
  let listed = false;
  let found = 0;
  const { doc, requests, open, row, tickOf, titles, allow } = await withGuardKit(t, (name, result) => {
    if (name !== "packdeck.send.list") return result;
    if (listed) {
      found = (result as unknown[]).length;
      return result;
    }
    listed = true;
    throw new Error("The Packdeck engine stopped (exit code 1).");
  }, (dir) => ({
    accountsHome: path.join(dir, "accounts"),
    claude: {
      command: [process.execPath, "--experimental-strip-types", "--no-warnings", path.join(root, "test", "claude-stand-in.ts")],
      env: { ...stripAgentEnv(), CLAUDE_STAND_IN: "hang", CLAUDE_STAND_IN_RECORD: path.join(dir, "claude-run.json") },
    },
  }));
  const question = { text: "How do I tag a skill?", library: false };
  const shown = await requests["packdeck.ask.request"](question);
  const running = requests["packdeck.ask.send"]({ ...question, send: "still-running", agent: "claude", request: shown.sha256 }).catch(() => undefined);
  // Stopped in the test itself: the fixture removes its folder, which the Send writes into, before a later hook runs.
  try {
    // The engine's list changes with no change to the page, so it is asked until it says so.
    for (const end = Date.now() + 30_000; requests["packdeck.send.list"]()[0]?.stage !== "waiting";) {
      assert.ok(Date.now() < end, "Claude Code is waiting");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await open();

    tickOf("Hook, when a session starts").click();
    await waitForDom(doc, "the count without it", () => allow().textContent === "Allow these 2");
    row("Hook, when a session starts").querySelector<HTMLElement>('[aria-label^="Refuse "]')!.click();
    await waitForDom(doc, "the running Send to be taken up", () => found && doc.querySelector("#app[aria-busy=false]"));
    assert.equal(found, 1);
    assert.equal(doc.querySelector("#content h1")?.textContent, "guard-kit wants to run code");
    assert.deepEqual(titles(), ["Hook, after each use of Edit or Write", "Tool server, guard", "Tool server, reviewsRefused"]);
  } finally {
    requests["packdeck.send.cancel"]({ send: "still-running" });
    await running;
  }
});
