import { expect, it, onTestFinished, vi } from 'vitest';
import { submitOutcome } from '../../src/core/session.js';
import { claudeLivePanel } from '../fixtures/claudePlanPanel.js';
import { barFrame, colours, completed, ink } from '../fixtures/opencodeMimoFrames.js';
import { frame, modules } from '../integration/nudge-frame.js';
import { batch, recordedSession } from '../integration/recorded-nudge.js';

const draft = 'Check the seedlings';

it.each([
  { gutter: true, x: 3, submitMode: 'auto' },
  { gutter: true, x: 4, submitMode: 'auto' },
  { gutter: true, x: 5, submitMode: 'off' },
  { gutter: false, x: 5, submitMode: 'off' },
  { gutter: false, x: 4, submitMode: 'auto' },
] as const)('types over a grey MiMo suggestion beside cramped controls (%#)', async ({ gutter, x, submitMode }) => {
  const f = recordedSession('mimo', { cols: 96, rows: 30 });
  Reflect.set(f.session, 'command', 'mimo');
  const footer = '   37.6K/944K (4%) · $0.01  tab switch modectrl+p          @ attach file $ subagent / commands';
  const prior = [...Array<string>(21).fill(''), completed('mimo'), ''];
  const draw = (body: string, column: number, bodyInk = colours.typed) =>
    barFrame('mimo', { cols: 96, body, bodyInk, x: column, prior, footer,
      after: ['                   e              s         settings                        s'] }).bytes;
  const hint = draw('List all bugs  (Tab to accept)', x, colours.grey);
  const screen = gutter ? hint : hint.replaceAll(ink(colours.gutter, '┃'), '┃');
  const split = screen.indexOf('(Tab to accept)');
  f.bytes(screen.slice(0, split));
  await f.session.snapshot();
  f.bytes(screen.slice(split));
  await f.session.snapshot();
  f.observed.write = data => f.bytes(data === '\r' ? hint : draw(data, 5 + data.length));
  await f.session.writeWithResult(draft, { submitMode });
  expect(f.writes).toEqual(submitMode === 'auto' ? [draft, '\r'] : [draft]);
});

it.each(['List all bugs', 'L' + ink(colours.grey, 'ist all bugs')])(
  'protects typed ink beside a grey MiMo shortcut (%#)', async body => {
    const f = recordedSession('mimo', { cols: 96, rows: 30 });
    f.bytes(barFrame('mimo', { cols: 96, body: body + ink(colours.grey, '  (Tab to accept)'), x: 5 }).bytes);
    await f.session.snapshot();
    expect((await f.session.writeWithResult(draft, { submitMode: 'off' })).writeWithheld).toBe('draft');
    expect(f.writes).toEqual([]);
  });

it.each(modules)('keeps typed text out of an occupied %s editor', async agent => {
  const f = recordedSession(agent, { cols: 128, rows: 24 });
  await f.session.write(draft, { humanInput: true });
  f.bytes(frame(agent, 128, 'word', draft));
  await f.session.snapshot();
  const result = await f.session.writeWithResult('New reply', { submitMode: 'off' });
  expect(f.writes).toEqual([draft]);
  expect(result.inputBytes).toBe(0);
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'draft' });
});

it.each([
  ['auto', 'Review\nagain'], ['on', 'Review\nagain'], ['auto', ''], [undefined, 'Review\nagain\r'],
] as const)('protects a draft revealed as a plan closes (%s, %#)', async (submitMode, body) => {
  const f = recordedSession('claude');
  Reflect.set(f.session, 'command', 'claude');
  f.bytes('\x1b[?2004h' + claudeLivePanel(120).ansi);
  await f.session.snapshot();
  expect(f.session.planPanelOpen()).toBe(true);
  f.bytes(frame('claude', 120, 'word', draft));
  const result = await f.session.writeWithResult(body, { submitMode });
  expect(f.writes).toEqual([]);
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'draft' });
}, 10_000);

it('leaves the draft under an open plan alone before typing a single line', async () => {
  const f = recordedSession('claude');
  Reflect.set(f.session, 'command', 'claude');
  f.bytes(claudeLivePanel(120, 'draft', draft).ansi);
  await f.session.snapshot();
  const result = await f.session.writeWithResult('New reply', { submitMode: 'auto' });
  expect(f.writes).toEqual([]);
  expect(result.writeWithheld).toBe('draft');
}, 10_000);

it('allows successive additions to our own unsent line until the viewer takes over', async () => {
  const f = recordedSession('claude');
  const paint = async (text: string) => {
    f.bytes(frame('claude', 120, 'word', text));
    await f.session.snapshot();
  };
  await paint('');
  const type = (text: string) => f.session.writeWithResult(text, { submitMode: 'off' });
  await type('One');
  await paint('One');
  await type(' two');
  await paint('One two');
  await type(' three');
  await paint('One two three');
  await f.session.writeBinary(Buffer.from('!'));
  await paint('One two three!');
  expect((await type(' more')).writeWithheld).toBe('draft');
  expect(f.writes).toEqual(['One', ' two', ' three', '!']);
});

it.each(modules)('keeps consecutive parts together before the first %s repaint', async agent => {
  const f = recordedSession(agent, { cols: 128, rows: 24 });
  const paint = (text: string) => f.bytes(frame(agent, 128, 'word', text));
  paint('');
  await f.session.snapshot();
  await f.session.writeWithResult('One', { submitMode: 'off' });
  await f.session.writeWithResult(' two', { submitMode: 'off' });
  paint('One two');
  await f.session.snapshot();
  if (agent === 'claude') {
    f.observed.write = data => paint(data === '\r' ? '' : 'One two' + data);
    await f.session.writeWithResult(' three', { submitMode: 'on' });
    expect(f.writes).toEqual(['One', ' two', ' three', '\r']);
  } else {
    await f.session.writeWithResult(' three', { submitMode: 'off' });
    expect(f.writes).toEqual(['One', ' two', ' three']);
  }
});

it('extends a combined draft when the first repaint is still pending', async () => {
  const f = recordedSession('claude');
  const type = (text: string) => f.session.writeWithResult(text, { submitMode: 'off' });
  await type('One');
  f.bytes(frame('claude', 120, 'word', 'One'));
  await type(' two');
  f.bytes(frame('claude', 120, 'word', 'One two'));
  await f.session.snapshot();
  await type(' three');
  await f.session.writeEnter();
  expect(f.writes).toEqual(['One', ' two', ' three', '\r']);
});

it.each(['changed', 'moved', 'edited'])('refuses a %s combined Claude draft', async change => {
  const f = recordedSession('claude');
  const type = (text: string) => f.session.writeWithResult(text, { submitMode: 'off' });
  await type('One');
  await type(' two');
  if (change === 'edited') await f.session.write('\x1b[D', { humanInput: true });
  f.bytes(frame('claude', 120, 'word', change === 'changed' ? 'One too' : 'One two') +
    (change === 'moved' ? '\x1b[D' : ''));
  await f.session.snapshot();
  expect((await type(' three')).writeWithheld).toBe('draft');
  expect(f.writes).not.toContain(' three');
});

it.each(['First\nsecond', 'First\r\nsecond', 'Revise'])('extends a painted Claude draft of %j', async body => {
  const f = recordedSession('claude');
  const type = (text: string) => f.session.writeWithResult(text, { submitMode: 'off' });
  f.bytes('\x1b[?2004h' + frame('claude', 120, 'word', '', 'Revise'));
  await f.session.snapshot();
  await type(body);
  const lines = body.split(/\r?\n/u);
  f.bytes(frame('claude', 120, 'word', '', 'Revise')
    .replace('❯ \r\n', '❯\u00a0' + lines.join('\r\n  ') + '\r\n') +
    '\x1b[' + (3 + lines.length) + ';' + (3 + lines.at(-1)!.length) + 'H');
  await f.session.snapshot();
  await type(' three');
  expect(f.writes).toEqual([body.includes('\n') ? '\x1b[200~' + body + '\x1b[201~' : body, ' three']);
});

it.each(['edit', 'submit'] as const)('protects a pending mail fragment against a further %s', async mode => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const f = recordedSession('claude');
  Reflect.set(f.session, 'command', 'claude');
  const paint = (text: string) => f.bytes(frame('claude', 120, 'word', text));
  paint('');
  await Promise.all([f.settle(), vi.advanceTimersByTimeAsync(2000)]);
  f.observed.write = () => paint(batch.line.slice(0, 6) + (mode === 'edit' ? '!' : ''));
  const delivery = f.deliver();
  await vi.advanceTimersByTimeAsync(5000);
  expect(await delivery).toMatchObject({ outcome: 'wait' });
  const result = await f.session.writeWithResult(' ', { submitMode: mode === 'edit' ? 'off' : 'auto' });
  expect(result.writeWithheld).toBe('draft');
  expect(f.writes).toEqual([batch.line]);
});

it('does not reclaim an identical line after viewer input', async () => {
  const f = recordedSession('claude');
  await f.session.writeWithResult(draft, { submitMode: 'off' });
  await f.session.write('!', { humanInput: true });
  await f.session.writeBinary(Buffer.from('\x7f'));
  f.bytes(frame('claude', 120, 'word', draft));
  await f.session.snapshot();
  const result = await f.session.writeWithResult(' more', { submitMode: 'off' });
  expect(result.writeWithheld).toBe('draft');
  expect(f.writes).toEqual([draft, '!', '\x7f']);
});

it('checks the complete line after appending to our own unsent text', async () => {
  const f = recordedSession('claude');
  const paint = (text: string) => f.bytes(frame('claude', 120, 'word', text));
  paint('');
  await f.session.snapshot();
  await f.session.writeWithResult('One', { submitMode: 'off' });
  paint('One');
  f.observed.write = data => paint(data === '\r' ? '' : 'One' + data);
  await f.session.writeWithResult(' two', { submitMode: 'on' });
  expect(f.writes).toEqual(['One', ' two', '\r']);
});

it('protects the words of a Codex placeholder in typed ink', async () => {
  const f = recordedSession('codex');
  f.bytes('› Ask Codex to do anything\r\n\r\n  ? for shortcuts\x1b[1;3H');
  await f.session.snapshot();
  const result = await f.session.writeWithResult('Fresh', { submitMode: 'off' });
  expect(result.writeWithheld).toBe('draft');
  expect(f.writes).toEqual([]);
});

it('allows text over dim suggestions and on an unreadable screen', async () => {
  const f = recordedSession('claude');
  for (const screen of [claudeLivePanel(120, 'suggestion').ansi, '\x1b[2J\x1b[H❯ Partial output']) {
    f.bytes(screen);
    await f.session.snapshot();
    await f.session.writeWithResult('Fresh', { submitMode: 'off' });
  }
  expect(f.writes).toEqual(['Fresh', 'Fresh']);
});
