import { expect, it } from 'vitest';
import { AGENT_MODULES } from '../../src/agents/index.js';
import { submitOutcome } from '../../src/core/session.js';
import { frame, modules, type Module } from '../integration/nudge-frame.js';
import { recordedSession } from '../integration/recorded-nudge.js';

const body = 'Count the blue pebbles';
const shell = '\x1b[14;1HPS D:\\sample> ';
const draw = (agent: Module, draft = '') => frame(agent, 100, 'word', draft);

function launcher(agent: Module) {
  return recordedSession(agent, { cols: 100, rows: 24, command: 'pwsh', args: ['-File', 'start-agent.ps1'], shell: true });
}

it('covers every built-in input reader', () => {
  expect([...modules].sort()).toEqual(AGENT_MODULES.filter(m => typeof m.nudge?.inputProof === 'function').map(m => m.name).sort());
});

for (const agent of modules) {
  it('submits in a focused ' + agent + ' editor through a launcher after the draft appears', async () => {
    const f = launcher(agent);
    f.bytes(draw(agent));
    f.observed.write = text => f.bytes(draw(agent, text === '\r' ? '' : text));
    const result = await f.session.writeWithResult(body, { submitMode: 'auto' });
    expect(f.writes).toEqual([body, '\r']);
    expect(result.submitApplied).toBe(true);
  }, 10_000);

  it('types only before ' + agent + ' starts and below its old editor after exit', async () => {
    for (const screen of [shell, draw(agent) + shell, draw(agent) + '\x1b[14;1Hreview> ', 'Starting the sample']) {
      const f = launcher(agent);
      f.bytes(screen);
      f.observed.write = text => f.bytes(text);
      const result = await f.session.writeWithResult(body, { submitMode: 'auto' });
      expect(f.writes).toEqual([body]);
      expect(result).toMatchObject({ submitApplied: false, submitReason: 'agent-input-not-focused' });
      expect(result.warning).toBeUndefined();
    }
  });
}

it('warns only for omitted submit in a recognised editor behind a configured programme name', async () => {
  for (const submitMode of ['off', 'auto'] as const) {
    const f = recordedSession('opencode', { cols: 100, rows: 24, command: 'C:\\private\\launch.ps1', shell: true },
      { resolvedAgent: { agent: 'opencode', agentSource: 'program' } });
    f.bytes(draw('opencode'));
    const result = await f.session.writeWithResult(body, { submitMode });
    expect(f.writes).toEqual([body]);
    expect(result.submitApplied).toBe(false);
    if (submitMode === 'off') expect(result.warning).toBeUndefined();
    else {
      expect(result.warning).toMatch(/waiting in the input box.*through launch.*submit: true.*--enter/i);
      expect(result.warning).not.toContain('private');
    }
    f.bytes(draw('opencode') + shell);
    expect((await f.session.writeWithResult(body, { submitMode: 'auto' })).warning).toBeUndefined();
  }
});

it('lets a Hermes launcher start on its idle status row and finish at the draft', async () => {
  const f = launcher('hermes');
  f.bytes(draw('hermes') + '\x1b[4;3H');
  await f.session.snapshot();
  const view = f.session['nudgeView']();
  expect(view.rows[view.cursor.y]).toMatch(/^ ☤ /u);
  f.observed.write = text => f.bytes(draw('hermes', text === '\r' ? '' : text));
  expect(await f.session.writeWithResult(body, { submitMode: 'auto' })).toMatchObject({ submitApplied: true });
  expect(f.writes).toEqual([body, '\r']);
});

it.each(['\x1b[5;3H', '\x1b[5;1Hreview> ', '\x1b[4;1H❯ ', '\x1b[4;1H$ ', '\x1b[4;1Hreview> ',
  '\x1b[4;3H\x1b[?25l', '\x1b[5;1Hreview> \x1b[4;3H'])(
  'keeps Enter away from a former Hermes status row or shell %j', async suffix => {
    const f = launcher('hermes');
    f.bytes(draw('hermes') + suffix);
    f.observed.write = text => f.bytes(text);
    expect(await f.session.writeWithResult(body, { submitMode: 'auto' }))
      .toMatchObject({ submitApplied: false, submitReason: 'agent-input-not-focused' });
    expect(f.writes).toEqual([body]);
  });

it.each(['\x1b[4;3H', '\x1b[4;1Hreview> ', '\x1b[5;1H$ '])(
  'requires the real cursor at the echoed Hermes draft after typing %j', async suffix => {
    const f = launcher('hermes');
    f.bytes(draw('hermes') + '\x1b[4;3H');
    f.observed.write = text => f.bytes(draw('hermes', text) + suffix);
    const result = await f.session.writeWithResult(body, { submitMode: 'auto' });
    expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
    expect(f.writes).toEqual([body]);
  }, 10_000);

it('uses the latest queued output when a shell replaces an OpenCode editor', async () => {
  const f = launcher('opencode');
  f.bytes(draw('opencode'));
  await f.session.snapshot();
  const previous = f.session.write(' ', { humanInput: true });
  f.observed.write = () => f.bytes(shell);
  const next = f.session.writeWithResult(body, { submitMode: 'auto' });
  await previous;
  expect(await next).toMatchObject({ submitApplied: false, submitReason: 'agent-input-not-focused' });
  expect(f.writes).toEqual([' ', body]);
});

it('never uses a shell echo to finish a launcher submit after typing', async () => {
  const f = launcher('opencode');
  f.bytes(draw('opencode'));
  f.observed.write = text => f.bytes(draw('opencode', text) + shell + text);
  const result = await f.session.writeWithResult(body, { submitMode: 'auto' });
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
  expect(f.writes).toEqual([body]);
}, 10_000);

it('does not retry Enter after a return to a shell with a painted Qoder draft', async () => {
  const f = launcher('qoder');
  f.bytes(draw('qoder'));
  f.observed.write = text => f.bytes(draw('qoder', body) + (text === '\r' ? '\x1b[?25l' + shell : ''));
  await f.session.writeWithResult(body, { submitMode: 'auto' });
  expect(f.writes).toEqual([body, '\r']);
}, 10_000);

it('refuses a stale painted caret above a shell with its cursor hidden', async () => {
  const f = launcher('qoder');
  f.bytes(draw('qoder') + '\x1b[?25l' + shell);
  expect(await f.session.writeWithResult(body, { submitMode: 'auto' })).toMatchObject({ submitApplied: false });
  expect(f.writes).toEqual([body]);
});

it('leaves explicit off alone in a focused editor and protects a viewer draft', async () => {
  const f = launcher('opencode');
  f.bytes(draw('opencode'));
  const result = await f.session.writeWithResult(body, { submitMode: 'off' });
  expect(result).toMatchObject({ submitApplied: false });
  expect(result.submitReason).toBeUndefined();
  expect(f.writes).toEqual([body]);
  f.bytes(draw('opencode', 'My own draft'));
  const held = await f.session.writeWithResult('more', { submitMode: 'auto' });
  expect(held.writeWithheld).toBe('draft');
  expect(f.writes).toEqual([body]);
});

it('does not treat the glyph of an unruled Codex prompt as an editor', async () => {
  const f = launcher('codex');
  f.bytes(draw('codex') + '\x1b[14;1H› ');
  expect(await f.session.writeWithResult(body, { submitMode: 'auto' })).toMatchObject({ submitApplied: false });
  expect(f.writes).toEqual([body]);
});

it('withholds the first Enter when only a painted caret remains over the shell echo', async () => {
  const f = launcher('qoder');
  f.bytes(draw('qoder'));
  f.observed.write = text => f.bytes(draw('qoder', text) + '\x1b[?25l' + shell + text);
  const result = await f.session.writeWithResult(body, { submitMode: 'auto' });
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
  expect(f.writes).toEqual([body]);
}, 10_000);

it('does not send a multiline body together with Enter through a launcher', async () => {
  const f = launcher('claude');
  const lines = 'Blue pebbles\nGreen stones';
  f.bytes('\x1b[?2004h' + draw('claude'));
  f.observed.write = text => f.bytes(text === '\r' ? draw('claude') :
    draw('claude', 'Blue pebbles').replace('Blue pebbles', 'Blue pebbles\r\n  Green stones').replace('[2;15H', '[3;15H'));
  await f.session.writeWithResult(lines, { submitMode: 'auto' });
  expect(f.writes).toEqual(['\x1b[200~' + lines + '\x1b[201~', '\r']);
}, 10_000);

it('keeps a question from authorising automatic Enter at a launcher', async () => {
  const f = launcher('opencode');
  f.bytes('Open this sample? [y/n]');
  const result = await f.session.writeWithResult('y', { submitMode: 'auto' });
  expect(result).toMatchObject({ submitApplied: false, submitReason: 'agent-input-not-focused' });
  expect(f.writes).toEqual(['y']);
});
