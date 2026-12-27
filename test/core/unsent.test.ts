import { expect, it, vi } from 'vitest';
import { submitOutcome } from '../../src/core/session.js';
import { frame, modules, type Module } from '../integration/nudge-frame.js';
import { recordedSession } from '../integration/recorded-nudge.js';

const body = 'Count the blue pebbles';

async function editor(agent: Module = 'grok', command: string = agent) {
  let now = 100;
  const f = recordedSession(agent, { cols: 100, rows: 24, command, shell: true }, { monotonicNow: () => now });
  const paint = async (text: string) => {
    f.bytes(frame(agent, 100, 'word', text));
    await f.session.snapshot();
  };
  const advance = (ms = 30_000) => {
    now += ms;
    return f.session.checkTypedDraft();
  };
  await paint('');
  return { ...f, paint, advance };
}

it.each(modules)('requires 30 seconds with the same idle %s draft and clears on an edit', async agent => {
  const f = await editor(agent);
  if (agent === 'mimo') {
    f.bytes('\x1b7\x1b[38;2;128;128;128mCheck the report  (Tab to accept)\x1b[0m\x1b8');
    await f.session.snapshot();
  }
  await f.session.writeWithResult(body, { submitMode: 'off' });
  await f.paint(body);
  expect(f.advance(29_999)).toBeUndefined();
  expect(f.advance(1)).toBe(100);
  await f.paint(body + ' again');
  expect(f.session.watchingTypedDraft).toBe(false);
  await f.paint(body);
  expect(f.advance()).toBeUndefined();
  expect(f.writes).toEqual([body]);
});

it.each([
  { when: 'on launch', hint: 'Try "check the report"', answered: false },
  { when: 'after an answer', hint: 'Check the report', answered: true },
])('distinguishes a Claude suggestion from the same words in a personal draft $when', async ({ hint, answered }) => {
  for (const dim of [false, true]) {
    let now = 100;
    const f = recordedSession('claude', undefined, { monotonicNow: () => now });
    if (answered) f.paint('reasoning/claude-answered');
    else f.bytes(frame('claude', 120, 'word', ''));
    const showHint = () => f.bytes('\x1b7\x1b[K' + (dim ? '\x1b[2m' : '') + hint + '\x1b[0m\x1b8');
    showHint();
    await f.session.snapshot();
    await f.session.writeWithResult(body, { submitMode: 'off' });
    expect(f.session.watchingTypedDraft).toBe(dim);
    // Even an exact later echo cannot establish ownership over a person's draft.
    f.bytes('\x1b7\x1b[K' + body);
    await f.session.snapshot();
    now += 30_000;
    expect(f.session.checkTypedDraft()).toBe(dim ? 100 : undefined);
    f.bytes('\x1b8');
    showHint();
    await f.session.snapshot();
    expect(f.session.watchingTypedDraft).toBe(false);
    expect(f.session.checkTypedDraft()).toBeUndefined();
  }
});

it('recognises a fresh counted Muse paste through a launcher after a separate Enter has no effect', async () => {
  const f = await editor('muse', 'pwsh');
  const paste = 'a'.repeat(1950);
  await f.session.writeWithResult(paste, { submitMode: 'off' });
  await f.paint('[Pasted Content 1500 chars]');
  await f.paint('[Pasted Content 1950 chars]');
  expect(f.advance(2000)).toBeUndefined();
  await f.session.writeEnter();
  expect(f.advance(28_000)).toBe(100);
  await f.paint('');
  expect(f.session.watchingTypedDraft).toBe(false);
  expect(f.writes.join('')).toBe(paste + '\r');
});

it('reports a late Grok echo after Enter was withheld, without retrying', async () => {
  const f = await editor();
  const written = await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(submitOutcome(written, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
  await f.paint(body);
  expect(f.advance()).toBe(100);
  expect(f.writes).toEqual([body]);
}, 15_000);

it('starts the clock only when the first repaint has restored the caret', async () => {
  const f = await editor('opencode');
  await f.session.writeWithResult(body);
  f.bytes('\x1b[?25l');
  await f.paint(body);
  expect(f.advance(5000)).toBeUndefined();
  f.bytes('\x1b[?25h');
  await f.session.snapshot();
  expect(f.advance(25_000)).toBeUndefined();
  expect(f.advance(5000)).toBe(5100);
});

it('keeps an exact client append across focus reports but drops a draft taken over by a key', async () => {
  const f = await editor();
  await f.session.writeWithResult(body);
  await f.paint(body);
  f.advance(15_000);
  await f.session.writeWithResult(' please');
  await f.paint(body + ' please');
  await f.session.write('\x1b[I', { terminalReport: true });
  expect(f.advance(15_000)).toBeUndefined();
  expect(f.advance(15_000)).toBe(15_100);
  await f.session.write('\x15');
  expect(f.advance()).toBeUndefined();
});

it('leaves scheduled text and mail to their own reports', async () => {
  const f = await editor();
  f.observed.write = text => { if (text === body) f.bytes(frame('grok', 100, 'word', text)); };
  await f.session.writeNudgeWithReason(body + '\r', () => true, undefined, 'daily');
  expect(f.writes).toContain(body);
  expect(f.advance()).toBeUndefined();
  const mail = await editor();
  mail.observed.write = text => { if (text === body) mail.bytes(frame('grok', 100, 'word', text)); };
  await mail.session.deliverMailNudge({ ids: ['m1'], line: body }, () => mail.session.lastChangeAt() + 2000);
  expect(mail.writes).toContain(body);
  expect(mail.advance()).toBeUndefined();
});

it('forgets a draft sent after two seconds even if a later repaint shows the same text', async () => {
  const f = await editor();
  await f.session.writeWithResult(body);
  await f.paint(body);
  expect(f.advance(2000)).toBeUndefined();
  await f.session.writeEnter();
  await f.paint('');
  await f.paint(body);
  expect(f.advance()).toBeUndefined();
  expect(f.session.watchingTypedDraft).toBe(false);
});

it.each(['before', 'undrawn', 'during', 'after', 'binary'] as const)('discards ownership on viewer input %s typing', async when => {
  const f = await editor();
  const person = () => f.session.write('x', { humanInput: true });
  if (when === 'before' || when === 'undrawn') {
    await person();
    if (when === 'before') await f.paint('x');
  }
  let viewer: Promise<string> | undefined;
  if (when === 'during') f.observed.write = data => { if (data === body) viewer = person(); };
  await f.session.writeWithResult(body, { submitMode: 'off' });
  await viewer;
  await f.paint(body);
  if (when === 'after' || when === 'binary') {
    expect(f.advance()).toBe(100);
    const pending = when === 'binary' ? f.session.writeBinary(Buffer.from('x')) : person();
    expect(f.session.watchingTypedDraft).toBe(false);
    await pending;
  }
  // A stale echo, or undoing the edit, cannot restore ownership.
  await f.paint(body);
  expect(f.advance()).toBeUndefined();
  expect(f.session.watchingTypedDraft).toBe(false);
});

it.each(['busy', 'unreadable', 'question', 'exit', 'exception'])('ends an occurrence on %s', async reason => {
  const f = await editor();
  await f.session.writeWithResult(body);
  await f.paint(body);
  expect(f.advance()).toBe(100);
  if (reason === 'exit') f.exit();
  else if (reason === 'exception') {
    const reader = vi.spyOn(f.session['agentModule']!.nudge!, 'inputProof').mockImplementation(() => { throw new Error(body); });
    try { expect(f.advance()).toBeUndefined(); }
    finally { reader.mockRestore(); }
  } else {
    f.bytes(reason === 'busy' ? '\x1b7\x1b[6;1H  Enter:queue\x1b8' :
      reason === 'question' ? '\x1b[2J\x1b[HContinue? [y/n]' : '\x1b[2J\x1b[H' + body);
    await f.session.snapshot();
  }
  expect(f.session.watchingTypedDraft).toBe(false);
  expect(f.advance()).toBeUndefined();
});

it('ignores programmes without readers, occupied or missing boxes, and oversized input', async () => {
  const generic = recordedSession('generic');
  await generic.session.writeWithResult(body);
  expect(generic.session.watchingTypedDraft).toBe(false);
  for (const before of ['\x1b[2J\x1b[HStarting', frame('grok', 100, 'word', 'draft')]) {
    const f = await editor();
    f.bytes(before);
    await f.session.snapshot();
    await f.session.writeWithResult(body);
    await f.paint(body);
    expect(f.advance()).toBeUndefined();
  }
  const f = await editor('muse');
  f.bytes('\x1b[?2004h');
  await f.session.snapshot();
  await f.session.writeWithResult('x'.repeat(16_385));
  await f.paint('[Pasted Content 16385 chars]');
  expect(f.session.watchingTypedDraft).toBe(false);
});
