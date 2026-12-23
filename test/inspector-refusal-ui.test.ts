// The defect: Packdeck refused a change made in the open inspector, such as a switch, an approval or an add to a profile,
// and wrote the reason only on the page, where a person looking at the inspector does not see it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { openPart, setup } from './panel-setup.ts';

function write(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

// One item of each kind the inspector opens, and a profile that skills can be added to.
async function open(t: import('node:test').TestContext, answer?: Parameters<typeof setup>[1]) {
  const panel = await setup(t, answer);
  const { dir, requests, doc, nav, until } = panel;
  const guard = path.join(dir, 'guard-pack');
  write(path.join(guard, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'guard-pack', description: 'Safety pack', version: '1.0.0' }));
  write(path.join(guard, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/check.mjs"' }] }] } }));
  write(path.join(guard, 'scripts', 'check.mjs'), 'process.stdout.write("{}\\n");\n');
  requests['packdeck.add']({ source: guard, folders: [] });
  const agent = path.join(dir, 'claude', 'agents', 'code-reviewer.md');
  write(agent, '---\nname: code-reviewer\ndescription: Reviews code diffs.\n---\n\nReview every diff.\n');
  const command = path.join(dir, 'claude', 'commands', 'review.md');
  write(command, '---\ndescription: Review command\n---\nRun review.\n');
  const config = path.join(dir, 'codex', 'config.toml');
  fs.appendFileSync(config, '\n[mcp_servers.docs]\ncommand = "echo"\nargs = ["docs"]\n');
  requests['packdeck.profile.create']({ name: 'Daily' });
  const idle = () => until('the panel is idle', () => doc.querySelector('#app[aria-busy=false]'));
  await panel.refresh();
  await idle();
  nav('skills');
  const drawer = () => doc.querySelector('[data-item-panel]');
  const inspect = async (tab: string, item: string) => {
    doc.querySelector<HTMLElement>(`[data-focus-key="hub-tab:${tab}"]`)!.click();
    await until(`${item} is listed`, () => doc.querySelector(item));
    doc.querySelector<HTMLElement>(item)!.click();
    await until(`${item} opens in the inspector`, drawer);
    await idle();
  };
  const control = (name: string) => [...drawer()!.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === name || b.getAttribute('aria-label') === name);
  // Opening a skill reads the library again and keeps its controls off until then, so what changes outside the panel
  // changes only once the control is ready: the press then acts on what the screen still shows.
  const press = async (name: string, outside = () => {}) => {
    await until(`${name} can be pressed`, () => control(name) && !control(name)!.disabled);
    outside();
    control(name)!.click();
    await idle();
  };
  const alerts = () => [...drawer()!.querySelectorAll('[role="alert"]')].map(alert => alert.textContent).join('\n');
  // Each copy waits here until the test ends it, as the clipboard may answer late or refuse.
  const writes: Array<{ finish: () => void; fail: () => void }> = [];
  Object.defineProperty(panel.dom.window.navigator, 'clipboard', { configurable: true, value: {
    writeText: () => new Promise<void>((resolve, reject) => { writes.push({ finish: resolve, fail: () => reject(new Error('Document is not focused.')) }); }),
  } });
  // This window has no setImmediate, so React draws a copy's result on a window timer of 0. Once the answer is taken in, a
  // timer set after React's ends after it, however busy the computer is.
  const end = async (copy: number, how: 'finish' | 'fail') => {
    writes[copy]![how]();
    await panel.tick();
    await new Promise(resolve => panel.dom.window.setTimeout(resolve, 0));
  };
  return { ...panel, files: { agent, command, config, script: path.join(dir, 'packdeck', 'library', 'guard-pack', 'files', 'scripts', 'check.mjs') }, inspect, press, control, alerts, end };
}

test('the inspector says why a change made in it was refused', async t => {
  const { requests, files, doc, button, inspect, press, alerts } = await open(t);

  await inspect('hooks', '[data-focus-key^="hook-review:"]');
  await press('Allow this file', () => fs.appendFileSync(files.script, '// changed\n'));
  assert.match(alerts(), /changed since it was shown; list it again/);
  button('Close panel').click();

  await inspect('agents', '[data-focus-key^="agent-inspect:"][title="code-reviewer"]');
  await press('Switch agent code-reviewer', () => fs.rmSync(files.agent));
  assert.match(alerts(), /no agent found with id/);
  button('Close panel').click();

  await inspect('commands', '[data-focus-key="command-inspect:claude:command:review.md"]');
  await press('Switch command /review', () => fs.rmSync(files.command));
  assert.match(alerts(), /no slash command found/);
  button('Close panel').click();

  await inspect('mcp', '[data-focus-key="mcp-inspect:codex:mcp:docs"]');
  await press('Switch tool server docs', () => fs.writeFileSync(files.config, ''));
  assert.match(alerts(), /no MCP server found/);
  button('Close panel').click();

  await inspect('skills', '[data-focus-key="skill-inspect:matt:skills/grill-with-docs"]');
  await openPart(doc, 'profiles');
  await press('Add to Daily', () => requests['packdeck.profile.delete']({ name: 'Daily' }));
  assert.match(alerts(), /no profile Daily/);
  await press('Switch grill-with-docs', () => requests['packdeck.pack.remove']({ pack: 'matt' }));
  assert.match(alerts(), /no skill grill-with-docs/);
});

test('a refused change keeps its reason to its own inspector and only until the next press', async t => {
  let held: Promise<void> | undefined;
  let release = () => {};
  t.after(() => release());
  const { requests, doc, button, tick, until, inspect, press, alerts } = await open(t, (name, result) => name === 'packdeck.profile.add' && held ? held.then(() => result) : result);
  const refuse = async () => {
    await openPart(doc, 'profiles');
    await press('Add to Daily', () => requests['packdeck.profile.delete']({ name: 'Daily' }));
    requests['packdeck.profile.create']({ name: 'Daily' });
    assert.match(alerts(), /no profile Daily/);
  };

  await inspect('skills', '[data-focus-key="skill-inspect:matt:skills/grill-with-docs"]');
  await refuse();
  button('Close panel').click();
  await inspect('skills', '[data-focus-key="skill-inspect:pstack:skills/blast-radius"]');
  assert.match(doc.querySelector('#messages .error')?.textContent ?? '', /no profile Daily/, 'the page still shows the earlier refusal');
  assert.equal(alerts(), '', 'another item opens without the earlier refusal');

  await refuse();
  held = new Promise(resolve => { release = resolve; });
  button('Add to Daily').click();
  await tick();
  assert.ok(doc.querySelector('#app[aria-busy=true]'), 'the next press is still running');
  assert.equal(alerts(), '', 'the next press clears the reason');
  release();
  await until('the next press ends', () => doc.querySelector('#app[aria-busy=false]'));
  assert.equal(alerts(), '');
  assert.deepEqual(requests['packdeck.snapshot']().profiles.find(p => p.name === 'Daily')?.members.map(m => m.skillName), ['blast-radius']);
});

// The defect: a copy that failed in the hook, subagent or MCP server inspector said so only on the page behind it, where
// the inspector's backdrop blurs it, so the button seemed to do nothing.
test('the hook, subagent and MCP server inspectors say when a copy from them failed', async t => {
  const { doc, button, inspect, press, alerts, end } = await open(t);
  const hook = '[data-focus-key^="hook-inspect:"]';

  await inspect('hooks', hook);
  await openPart(doc, 'says');
  await press('Copy');
  await end(0, 'fail');
  assert.match(alerts(), /Couldn’t copy to the clipboard/, 'the hook inspector');
  button('Close panel').click();

  await inspect('hooks', hook);
  await openPart(doc, 'try');
  await press('Run test');
  await press('Copy stdout');
  await end(1, 'fail');
  assert.match(alerts(), /Couldn’t copy to the clipboard/, 'the hook inspector, for the output of a test run');
  button('Close panel').click();

  await inspect('agents', '[data-focus-key^="agent-inspect:"][title="code-reviewer"]');
  await openPart(doc, 'says');
  await press('Copy prompt');
  await end(2, 'fail');
  assert.match(alerts(), /Couldn’t copy to the clipboard/, 'the subagent inspector');
  button('Close panel').click();

  await inspect('mcp', '[data-focus-key="mcp-inspect:codex:mcp:docs"]');
  await openPart(doc, 'says');
  await press('Copy');
  await end(3, 'fail');
  assert.match(alerts(), /Couldn’t copy to the clipboard/, 'the MCP server inspector');
});

test('a failed copy is named only for the latest copy in its own inspector, and leaves a refusal in view', async t => {
  const { files, doc, button, inspect, press, control, alerts, end } = await open(t);
  await inspect('hooks', '[data-focus-key^="hook-review:"]');
  await press('Allow this file', () => fs.appendFileSync(files.script, '// changed\n'));
  await openPart(doc, 'says');
  await press('Copy');
  const copy = control('Copy')!;
  await end(0, 'fail');
  assert.match(alerts(), /Couldn’t copy/);
  assert.match(alerts(), /changed since it was shown; list it again/, 'the refusal stays beside the failed copy');

  copy.click();
  await end(1, 'finish');
  assert.equal(copy.textContent, 'Copied');
  assert.doesNotMatch(alerts(), /Couldn’t copy/, 'a copy that works clears the failure');
  assert.match(alerts(), /changed since it was shown; list it again/, 'and leaves the refusal');

  copy.click();
  await end(2, 'fail');
  assert.match(alerts(), /Couldn’t copy/);
  assert.equal(copy.textContent, 'Copy', 'a failed copy takes back an earlier Copied');

  copy.click();
  copy.click();
  await end(4, 'finish');
  await end(3, 'fail');
  assert.equal(copy.textContent, 'Copied', 'an earlier copy that fails late leaves the later result');
  assert.doesNotMatch(alerts(), /Couldn’t copy/);

  copy.click();
  await end(5, 'fail');
  assert.match(alerts(), /Couldn’t copy/);
  button('Close panel').click();
  await inspect('agents', '[data-focus-key^="agent-inspect:"][title="code-reviewer"]');
  assert.equal(alerts(), '', 'another item opens without the earlier failure');
});

// The defect: the button beside a hook's approval hash held only an icon, so a screen reader announced just a button, and
// the one over an MCP server's config went on reading Copy after a copy that worked.
test('the hook inspector names its approval hash button, and the MCP server inspector says when its config was copied', async t => {
  const { doc, inspect, press, control, end } = await open(t);

  await inspect('hooks', '[data-focus-key^="hook-inspect:"]');
  await openPart(doc, 'files');
  const hash = doc.querySelector('[data-testid="hook-approval-hash"]')!;
  assert.equal(hash.parentElement!.querySelector('button')!.textContent, 'Copy fingerprint');
  control('Close panel')!.click();

  await inspect('mcp', '[data-focus-key="mcp-inspect:codex:mcp:docs"]');
  await openPart(doc, 'says');
  await press('Copy');
  const copy = control('Copy')!;
  await end(0, 'finish');
  assert.equal(copy.textContent, 'Copied');
});
