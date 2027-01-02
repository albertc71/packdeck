import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import { JSDOM } from 'jsdom';
import { openEngine, type EngineOptions } from '../src/engine.ts';
import { createPanelRequests } from '../src/panel-requests.ts';
import { CHECK_TIMEOUT_MS, STOP_CONFIRM_MS } from '../src/claude-code.ts';

export const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const fixtures = path.join(root, 'test', 'fixtures');
// The tests drive the panel the app ships, built once for this file by the build step that writes dist/panel, into a
// scratch folder so a desktop build or end-to-end run going on at the same time keeps its own dist.
export const panel = fs.mkdtempSync(path.join(os.tmpdir(), 'packdeck-panel-build-'));
process.on('exit', () => fs.rmSync(panel, { recursive: true, force: true }));
execFileSync(process.execPath, [path.join(root, 'desktop', 'build.mjs'), '--panel', panel], { stdio: ['ignore', 'ignore', 'inherit'] });
// Share the compiled bundle, not the window or its React state, across panel launches.
const panelScript = new Script(fs.readFileSync(path.join(panel, 'panel.js'), 'utf8'), { filename: 'panel.js' });
const panelHtml = fs.readFileSync(path.join(panel, 'panel.html'), 'utf8');
export const tick = () => new Promise(resolve => setImmediate(resolve));
// A check that an element is gone compares presence, assert.ok(!element), never the element itself: a failing
// assert.equal inspects its actual value in depth, and a rendered element reaches the whole React tree through its
// fiber, so the process grows until memory runs out instead of reporting the failure.

// Node's test runner keeps every finished test, with its hooks, until the file ends. A hook that still reached its
// window would keep all of them, several MB each, so this one drops its work as it runs.
function afterTest(t: import('node:test').TestContext, work: () => Promise<void>) {
  let left: typeof work | undefined = work;
  t.after(() => { const run = left!; left = undefined; return run(); });
}

// The highlighter leaves the rest of a text plain once 200 ms have passed, which on a busy computer can happen to any
// text. A test of the colors calls this before they are drawn: its window's clock then counts its readings instead of
// the time. Every other window keeps the real time, and code-text.test.ts checks the limit itself.
export function holdColorClock(doc: Document) {
  const clock = doc.defaultView!.performance;
  let read = clock.now();
  clock.now = () => (read += 0.01);
}

export function panelWindow(t: import('node:test').TestContext) {
  const dom = new JSDOM(panelHtml, { runScripts: 'outside-only', url: 'https://packdeck.invalid/' });
  if (!dom.window.requestAnimationFrame) {
    dom.window.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number;
    dom.window.cancelAnimationFrame = (id: number) => clearTimeout(id);
  }
  // jsdom calls every page hidden, and a hidden panel waits with its refreshes.
  Object.defineProperty(dom.window.document, 'hidden', { configurable: true, value: false });
  // Packdeck refuses to write through a linked folder, and macOS reaches its own temporary folder through the /var link.
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'packdeck-panel-dom-')));
  const pending = new Set<Promise<unknown>>();
  const errors: unknown[] = [];
  // React reports uncaught render failures to the window instead of rejecting the bridge call.
  dom.window.reportError = (error: unknown) => { errors.push(error); };
  dom.window.addEventListener('error', event => errors.push(event.error ?? event.message));
  afterTest(t, async () => {
    try {
      // Route discovery can outlive the last assertion. Closing JSDOM first removes document,
      // making Base UI skip its client-only ref hooks during the final render.
      while (pending.size) {
        await Promise.allSettled(pending);
        await tick();
      }
    } finally {
      dom.window.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    if (errors.length) throw new AggregateError(errors, 'Uncaught panel errors');
  });
  const mount = (dispatch: (name: keyof ReturnType<typeof createPanelRequests>, input: never) => Promise<unknown>) => {
    const track = <T>(call: Promise<T>): Promise<T> => {
      pending.add(call);
      return call.finally(() => pending.delete(call));
    };
    dom.window.packdeckRequest = (name: Parameters<typeof dispatch>[0], input: never) => track(dispatch(name, input));
    // Mirrors Electron's preload bridge: plain structured-cloneable outcome instead of custom Error properties.
    dom.window.packdeckRequestOutcome = (name: Parameters<typeof dispatch>[0], input: never) =>
      track(dispatch(name, input).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          const raw = error && typeof error === "object" && "detail" in error ? (error as { detail?: unknown }).detail : undefined;
          return raw === undefined ? { ok: false as const, message } : { ok: false as const, message, detail: JSON.parse(JSON.stringify(raw)) };
        },
      ));
    panelScript.runInContext(dom.getInternalVMContext());
  };
  return { dir, dom, mount };
}

export type Answer = (name: string, result: any, input: any) => any;
export async function setup(t: import('node:test').TestContext, answer: Answer = (_name, result) => result, engine: (dir: string) => Partial<EngineOptions> = () => ({})) {
  // Node runs after hooks in registration order. Release test holds before panelWindow drains
  // the bridge, even when an assertion prevented the normal release or Cancel click.
  let releaseSnapshot: (() => void) | undefined;
  let stop: (() => Promise<unknown>) | undefined;
  afterTest(t, async () => {
    releaseSnapshot?.();
    if (!t.passed) await stop?.();
  });
  const { dir, dom, mount } = panelWindow(t);
  const homes = { packdeck: path.join(dir, 'packdeck'), claude: path.join(dir, 'claude'), codex: path.join(dir, 'codex'), gemini: path.join(dir, 'gemini'), grok: path.join(dir, 'grok'), skillRoots: [] };
  for (const [home, file, fixture] of [[homes.claude, 'settings.json', 'claude-settings.json'], [homes.codex, 'config.toml', 'codex-config.toml'], [homes.gemini, 'config.json', 'gemini-config.json'], [homes.gemini, 'skills.json', 'gemini-skills.json'], [homes.grok, 'config.toml', 'grok-config.toml']]) {
    fs.mkdirSync(home, { recursive: true }); fs.copyFileSync(path.join(fixtures, 'settings', fixture), path.join(home, file));
  }
  const pack = path.join(dir, 'matt'); fs.cpSync(path.join(fixtures, 'matt'), pack, { recursive: true });
  fs.copyFileSync(path.join(fixtures, 'settings', 'claude-settings.json'), path.join(pack, 'skills', 'tdd', 'settings.json'));
  const service = openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false, ...engine(dir) });
  const requests = createPanelRequests(service);
  requests['packdeck.add']({ source: pack, folders: [] });
  requests['packdeck.add']({ source: path.join(fixtures, 'pstack'), folders: [] });
  stop = requests['packdeck.stop-ai'];
  let snapshotGate: Promise<void> | undefined;
  const dispatch = async (name: keyof typeof requests, input: never) => {
    const result = answer(name, requests[name](input), input);
    if (name === 'packdeck.snapshot' && snapshotGate) await snapshotGate;
    return result;
  };
  const holdSnapshot = () => {
    assert.equal(snapshotGate, undefined);
    snapshotGate = new Promise<void>(resolve => { releaseSnapshot = resolve; });
    return () => { snapshotGate = undefined; releaseSnapshot?.(); };
  };
  mount(dispatch);
  const doc = dom.window.document;
  // React draws the first screen on a timer, then asks for the first snapshot.
  for (let i = 0; !doc.querySelector('#app[aria-busy=false] #content button'); i++) {
    assert.ok(i < 500, 'The panel draws its first screen');
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  // Buttons are found by their visible text, or by their accessible name when they show only an icon.
  const button = (text: string) => { const found = [...doc.querySelectorAll('button')].find(node => node.textContent?.trim() === text || node.getAttribute('aria-label') === text); assert.ok(found, `Button ${text} exists`); return found; };
  // 'library' is the Library with its skills under the pack or agent they come from, and 'installed' is its plain list.
  // Only the Plugins screen and those two take more than one press, so only they are waited for.
  const nav = (view: string): void | Promise<void> => {
    if (view === 'plugins') return (async () => {
      button('Search or ask').click();
      await waitForDom(doc, 'the command palette opens', () => doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]'));
      type(doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!, 'Go to Plugins');
      const found = () => [...doc.querySelectorAll<HTMLButtonElement>('.command-palette button')].find(node => node.textContent?.startsWith('Go to PluginsSwitch parts of Packdeck'));
      await waitForDom(doc, 'the Plugins action appears', () => doc.querySelector('.command-palette [role="listbox"][aria-busy="false"]') && found());
      found()!.click();
      await tick();
    })();
    const target = view === 'library' || view === 'installed' ? 'skills' : view;
    const found = doc.querySelector<HTMLButtonElement>(`#nav [data-focus-key="nav:${target}"]`);
    assert.ok(found, `Section ${view} exists`);
    found.click();
    if (target !== view && Boolean(doc.querySelector('[data-pack-heading]')) !== (view === 'library')) return chooseMenu(doc, 'View', 'Group by agent or pack');
  };
  // Refresh stands in the Library's View menu. From another screen a test goes there and back.
  const refresh = async () => {
    const back = doc.querySelector('#library-view') ? null : doc.querySelector('#nav [aria-current=page]')?.getAttribute('data-focus-key');
    if (back) nav('skills');
    await chooseMenu(doc, 'View', 'Refresh');
    if (back) doc.querySelector<HTMLButtonElement>(`#nav [data-focus-key="${back}"]`)!.click();
  };
  // A thread's row in AI Studio, by its title.
  const row = (name: string) => { const found = [...doc.querySelectorAll<HTMLButtonElement>('.list .row-main')].find(node => node.querySelector('b')?.textContent === name); assert.ok(found, `Row ${name} exists`); return found; };
  // React wraps each input's value setter to track changes, so a test types through the prototype's setter, as the
  // browser does for a keypress; setting input.value directly would look like no change to React.
  const type = (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    const proto = input.tagName === 'TEXTAREA' ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(input, value);
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  };
  // AI Studio reads a thread and its draft after each answer, outside the busy request; this waits for what it draws.
  // The limit is wall time, not a count of timer turns: a turn lasts about 16 ms on Windows and 1 ms on Linux. It is the
  // longest the routes check may take to answer, which runs the Claude Code stand-in: its own limit, then the wait for
  // its stop to be confirmed, after which the launcher is ended.
  const until = async (what: string, ready: () => unknown, within = CHECK_TIMEOUT_MS + 2 * STOP_CONFIRM_MS) => {
    for (const end = Date.now() + within; !ready();) { assert.ok(Date.now() < end, what); await new Promise(resolve => setTimeout(resolve, 2)); }
  };
  // Add link or folder with a folder: the Review composer stages it, and its checks are ready once Save is drawn.
  const stage = async (source: string) => {
    button('Add link or folder').click();
    await until('Add pack dialog opens', () => doc.querySelector<HTMLInputElement>('[role="dialog"] #input-source'));
    type(doc.querySelector<HTMLInputElement>('[role="dialog"] #input-source')!, source);
    button('Stage for review').click();
    await until('the staged folder shows its review', () => [...doc.querySelectorAll('button')].some(node => node.textContent?.trim() === 'Save to library'));
  };
  return { dir, service, requests, doc, dom, button, nav, row, refresh, tick, holdSnapshot, type, until, stage };
}

// A profile's own switch, on its deck or its page. Its name says what a press does, so it is found by its key.
export function profileSwitch(doc: Document, name: string) {
  const found = [...doc.querySelectorAll<HTMLButtonElement>('button[role="switch"]')].find(node => node.dataset.focusKey === `profile-switch:${name}`);
  assert.ok(found, `The switch of ${name} exists`);
  return found;
}

// The preview's last button, named after the direction of its switch.
export const confirmButton = (doc: Document) => doc.querySelector<HTMLButtonElement>('[role="dialog"] [data-focus-key="confirm-switch"]');

export async function confirmProfileImpact(doc: Document, until: (what: string, ready: () => unknown) => Promise<void>) {
  await until('profile impact preview is ready', () => confirmButton(doc)?.disabled === false);
  confirmButton(doc)!.click();
  await until('profile switch finishes', () => doc.querySelector('#app[aria-busy=false]') && !doc.querySelector('[role="dialog"]'));
}

// The Restore window offers its button once it has read what Restore would do.
export const restoreButton = (doc: Document) => doc.querySelector<HTMLButtonElement>('[role="dialog"] [data-focus-key="confirm-restore"]');

export async function confirmRestore(doc: Document) {
  await waitForDom(doc, "Restore lists what it will do", () => restoreButton(doc)?.disabled === false);
  restoreButton(doc)!.click();
  await waitForDom(doc, "the restore ends", () => doc.querySelector("#app[aria-busy=false]") && !doc.querySelector('[role="dialog"]'));
}

export function markProfileConfirmed(dom: JSDOM, requests: ReturnType<typeof createPanelRequests>, name: string) {
  const profile = requests['packdeck.snapshot']().profiles.find((p: { name: string }) => p.name === name);
  const key = JSON.stringify((profile?.members ?? []).map((m: { kind?: string; packId: string; skillName?: string; relativePath?: string; memberId?: string }) => [m.kind ?? 'skill', m.packId, m.skillName ?? '', m.relativePath ?? '', m.memberId ?? '']).sort());
  const raw = dom.window.localStorage.getItem('packdeck-profile-impact-scopes');
  const scopes = raw ? JSON.parse(raw) as Record<string, string> : {};
  scopes[name] = key;
  dom.window.localStorage.setItem('packdeck-profile-impact-seen', 'yes');
  dom.window.localStorage.setItem('packdeck-profile-impact-scopes', JSON.stringify(scopes));
}

// A skill's row or tile in the Library, by its pack and folder, such as 'matt:skills/tdd'.
export const skillRow = (doc: Document, key: string) => doc.querySelector<HTMLElement>(`[data-skill-key="${key}"]`);

export const itemPanel = (doc: Document) => doc.querySelector<HTMLElement>('[data-item-panel]');

// Opens one item from its row, or from anything else with a button that opens it, and waits until its panel is read.
export async function openItem(doc: Document, opener: Element | null) {
  assert.ok(opener, 'the item is in the list');
  (opener.querySelector<HTMLButtonElement>('[data-focus-key*="-inspect:"]') ?? opener as HTMLButtonElement).click();
  await waitForDom(doc, 'the panel opens', () => itemPanel(doc)?.querySelector('h2') && doc.querySelector('#app[aria-busy=false]'));
  return itemPanel(doc)!;
}

// Unfolds one part of the open panel, such as 'agents' or 'says', and returns it.
export async function openPart(doc: Document, id: string) {
  const part = () => itemPanel(doc)?.querySelector<HTMLElement>(`[data-part="${id}"]`);
  await waitForDom(doc, `the panel has the part ${id}`, part);
  const fold = part()!.querySelector<HTMLButtonElement>('h3 button')!;
  if (fold.getAttribute('aria-expanded') !== 'true') fold.click();
  await waitForDom(doc, `the part ${id} opens`, () => part()?.querySelector('h3 button')?.getAttribute('aria-expanded') === 'true');
  return part()!;
}

export async function closePanel(doc: Document) {
  itemPanel(doc)!.querySelector<HTMLButtonElement>('[aria-label="Close panel"]')!.click();
  await waitForDom(doc, 'the panel closes', () => !itemPanel(doc));
}

// The switches for each agent are in a skill's panel, under Agents.
export async function openAgentSwitches(doc: Document, skill: Element | null) {
  await openItem(doc, skill);
  await openPart(doc, 'agents');
  const switches = () => [...doc.querySelectorAll<HTMLButtonElement>('[data-item-panel] button[role="switch"][aria-label*=" for "]')];
  return { switches, find: (agent: string) => switches().find(node => node.getAttribute('aria-label')!.split('. ')[0]!.endsWith(` for ${agent}`)) };
}

// Settings has Show details, which puts tags, sources and what each agent does on every Library row.
export async function showDetails(doc: Document) {
  doc.querySelector<HTMLButtonElement>('#nav [data-focus-key="nav:settings"]')!.click();
  const details = () => doc.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Show details"]');
  await waitForDom(doc, 'Settings offers Show details', details);
  if (details()!.getAttribute('aria-checked') !== 'true') details()!.click();
  await tick();
}

export async function chooseFilter(doc: Document, label: string, value: string) {
  const found = () => doc.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
  if (!found()) {
    await chooseMenu(doc, 'View', 'Filter by tag…');
    await waitForDom(doc, `${label} opens`, found);
  }
  const select = found();
  assert.ok(select && !select.disabled, `${label} is available`);
  select.focus();
  select.value = value;
  assert.equal(select.value, value, `${label} offers ${value}`);
  select.dispatchEvent(new doc.defaultView!.Event('change', { bubbles: true }));
  return select;
}

export async function waitForDom(doc: Document, what: string, ready: () => unknown): Promise<void> {
  if (ready()) return;
  return new Promise<void>((resolve, reject) => {
    const observer = new doc.defaultView!.MutationObserver(() => {
      try {
        if (!ready()) return;
        cleanup();
        resolve();
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${what}`));
    }, 10_000);
    function cleanup() {
      observer.disconnect();
      clearTimeout(timer);
    }
    observer.observe(doc, { subtree: true, childList: true, attributes: true, characterData: true });
  });
}

export async function waitForResults(doc: Document) {
  // Let the input's own update commit before checking for outstanding deferred work.
  await Promise.resolve();
  await waitForDom(doc, 'Skills and palette results to catch up', () =>
    !doc.querySelector('#skills-search[aria-busy=true], .command-palette [role=listbox][aria-busy=true]'));
}

// Opens a profile's own page from Home.
export async function openProfile(doc: Document, name: string) {
  doc.querySelector<HTMLButtonElement>('#nav [data-focus-key="nav:profiles"]')!.click();
  const deck = () => [...doc.querySelectorAll<HTMLButtonElement>('button')].find(node => node.dataset.focusKey === `profile:${name}`);
  await waitForDom(doc, `the deck of ${name}`, deck);
  deck()!.click();
  await waitForDom(doc, `the page of ${name}`, () => profileTitle(doc) === name);
}
export const profileTitle = (doc: Document) => doc.querySelector('[data-testid="profile-page"] h1')?.textContent;

// Opens a menu by the words or the label of its button and presses one item. A menu stays open after an item with a
// tick, so it is closed here by its button.
export async function chooseMenu(doc: Document, trigger: string, item: string) {
  const found = [...doc.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent?.trim() === trigger || node.getAttribute('aria-label') === trigger);
  assert.ok(found, `Menu ${trigger} exists`);
  found.click();
  const choice = () => [...doc.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find(node => node.textContent?.trim() === item);
  await waitForDom(doc, `${item} in the menu ${trigger}`, choice);
  choice()!.click();
  await tick();
  if (!found.isConnected || found.getAttribute('aria-expanded') !== 'true') return;
  found.click();
  await tick();
}

// Goes Home and reads the reload steps in Needs you, each as its agent and what to do.
export async function reloadSteps(doc: Document) {
  doc.querySelector<HTMLButtonElement>('#nav [data-focus-key="nav:profiles"]')!.click();
  await tick();
  const need = doc.querySelector('[data-need="reload"]');
  if (!need) return [];
  if (!need.querySelector('ul')) need.querySelector<HTMLButtonElement>('button')!.click();
  await waitForDom(doc, 'the reload steps', () => doc.querySelector('[data-need="reload"] ul'));
  return [...doc.querySelectorAll('[data-need="reload"] li span')].filter(node => node.querySelector('span')).map(node => `${node.firstChild!.textContent}: ${node.querySelector('span')!.textContent}`);
}

// Names a new profile in its dialog and presses Create there; the sidebar has a Create of its own.
export async function nameProfile(doc: Document, name: string) {
  await waitForDom(doc, 'the new profile dialog', () => doc.querySelector('#input-name'));
  const input = doc.querySelector<HTMLInputElement>('#input-name')!;
  Object.getOwnPropertyDescriptor(doc.defaultView!.HTMLInputElement.prototype, 'value')!.set!.call(input, name);
  input.dispatchEvent(new doc.defaultView!.Event('input', { bubbles: true }));
  doc.querySelector<HTMLButtonElement>('form[aria-label="Create profile"] button[type="submit"]')!.click();
  await tick();
}
