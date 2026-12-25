import { afterEach, expect, it, vi } from 'vitest';
import { recordedMailbox, recordedSession } from '../integration/recorded-nudge.js';

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

type Screen = 'question' | 'busy' | 'shell' | 'unrecognised' | 'occupied' | 'blank';
const fail = (): never => { throw new TypeError('reader failed'); };

async function afterViewerKey(screen: Screen, failure: 'once' | 'always' = 'once') {
  const grok = screen === 'question' || screen === 'busy';
  const f = recordedSession(grok ? 'grok' : screen === 'unrecognised' ? 'hermes' : 'claude');
  if (screen === 'unrecognised') f.bytes('Starting...');
  else f.paint(grok ? 'reasoning/grok-answered' : 'reasoning/claude-answered');
  await f.session.snapshot();
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const reader = f.session['agentModule']!.nudge!;
  if (failure === 'once') vi.spyOn(reader, 'inputProof').mockImplementationOnce(fail);
  if (failure === 'always') vi.spyOn(reader, 'inputProof').mockImplementation(fail);
  const key = screen === 'shell' ? '\r' : 'x';
  await f.session.write(key, { humanInput: true });
  expect(f.writes).toEqual([key]);
  switch (screen) {
    case 'question': f.paint('reasoning/grok-permission-box'); break;
    case 'busy': f.bytes('\x1b[2J\x1b[H   / Working on the sample… 3.1s'); break;
    case 'shell': f.bytes('\x1b[2J\x1b[Huser@host:~/work$ \x1b[1;19H'); break;
    case 'unrecognised': f.bytes('\x1b[2J\x1b[HWaiting for instructions'); break;
    case 'occupied': f.line('mine'); break;
    case 'blank': f.bytes('\x1b[2J\x1b[H'); break;
  }
  await vi.advanceTimersByTimeAsync(12_000);
  return f;
}

// Measured on 0.5.28 with these same frames and a working reader.
it.each([
  ['question', 'prompt', 'wait'],
  ['busy', 'busy', 'wait'],
  ['shell', 'input-box-not-found', 'unknown'],
  ['unrecognised', 'input-box-not-found', 'unknown'],
  ['occupied', 'draft', 'wait'],
  ['blank', 'input-box-not-found', 'unknown'],
] as const)('returns to normal delivery after one failed read on %s', async (screen, reason, outcome) => {
  const f = await afterViewerKey(screen);
  expect(await f.deliver()).toEqual({ outcome, reason });
  expect(await recordedMailbox(f.session).due()).toEqual({
    outcome: 'skipped', reason, route: 'typed', sessionId: f.session.id,
  });
  const text = screen === 'question' ? '2' : 'text';
  const result = await f.session.writeWithResult(text, { submitMode: 'off' });
  expect(result.inputBytes).toBe(screen === 'occupied' ? 0 : text.length);
  expect(result.writeWithheld).toBe(screen === 'occupied' ? 'draft' : undefined);
  expect(f.writes.slice(1)).toEqual(screen === 'occupied' ? [] : [text]);
});

it.each(['2', '\x1b[B', '\r'])('answers the permission question directly with %j after recovery', async key => {
  const f = await afterViewerKey('question');
  if (key === '\r') await f.session.writeEnter();
  else if (key === '2') await f.session.writeWithResult(key, { submitMode: 'off' });
  else await f.session.write(key);
  expect(f.writes).toEqual(['x', key]);
});

it('reports a held answer and keeps mail and schedules back while reads fail', async () => {
  const f = await afterViewerKey('question', 'always');
  const answer = await f.session.writeWithResult('2', { submitMode: 'off' });
  expect(answer).toMatchObject({ inputBytes: 0, writeWithheld: 'draft' });
  expect(await f.deliver()).toMatchObject({ reason: 'draft' });
  expect(await recordedMailbox(f.session).due()).toMatchObject({ outcome: 'skipped', reason: 'prompt' });
  expect(f.writes).toEqual(['x']);
});

it.each(['text', 'binary', 'queued'])('preserves a %s viewer key when the renderer snapshot throws', async kind => {
  const f = recordedSession();
  await f.prepare();
  vi.spyOn(f.session['renderer'], 'snapshot').mockImplementation(fail);
  if (kind === 'queued') f.session['submissionsQueued']++;
  if (kind === 'binary') await f.session.writeBinary(Buffer.from('x'));
  else await f.session.write('x', { humanInput: true });
  expect(f.writes).toEqual(['x']);
});
