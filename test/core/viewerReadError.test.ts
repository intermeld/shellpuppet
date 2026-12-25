import { afterEach, describe, expect, it, vi } from 'vitest';
import { submitOutcome } from '../../src/core/session.js';
import { NULL_LOGGER } from '../../src/core/types.js';
import { frame } from '../integration/nudge-frame.js';
import { batch, recordedMailbox, recordedSession } from '../integration/recorded-nudge.js';

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

const fail = (): never => { throw new TypeError('private screen text'); };

async function fixture() {
  const f = recordedSession();
  const warn = vi.fn();
  Object.assign(f.session, { logger: { ...NULL_LOGGER, warn } });
  await f.prepare();
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  return { ...f, warn, reader: f.session['agentModule']!.nudge! };
}

describe.each(['once', 'always'])('input box read fails %s', mode => {
  it.each(['x', '\r', '\x03', '\x1b[200~one\ntwo\x1b[201~', '\x1b[M !!'])('delivers %j exactly once', async key => {
    const f = await fixture();
    const read = vi.spyOn(f.reader, 'inputProof');
    if (mode === 'once') read.mockImplementationOnce(fail);
    else read.mockImplementation(fail);
    const mouse = key.startsWith('\x1b[M');
    if (mouse) await f.session.writeBinary(Buffer.from(key), { terminalReport: true });
    else await f.session.write(key, { humanInput: true });
    expect(f.writes).toEqual([key]);
    expect(f.warn).toHaveBeenCalledTimes(mouse ? 0 : 1);
    expect(JSON.stringify(f.warn.mock.calls)).not.toMatch(/private screen text|one\\ntwo/);
    if (mouse) expect(read).not.toHaveBeenCalled();
  });

  it('preserves the order of two queued viewer keys', async () => {
    const f = await fixture();
    const read = vi.spyOn(f.reader, 'inputProof');
    if (mode === 'once') read.mockImplementationOnce(fail);
    else read.mockImplementation(fail);
    await Promise.all(['a', 'b'].map(key => f.session.write(key, { humanInput: true })));
    expect(f.writes).toEqual(['a', 'b']);
    expect(f.warn).toHaveBeenCalledOnce();
  });
});

it('writes Enter and clear even when only the submit key check throws', async () => {
  const f = await fixture();
  vi.spyOn(f.reader, 'readiness').mockImplementation(fail);
  for (const key of ['\r', '\x15', '\r']) await f.session.write(key, { humanInput: true });
  expect(f.writes).toEqual(['\r', '\x15', '\r']);
  expect(f.warn).toHaveBeenCalledOnce();
  expect(f.session['outputBeforeClear']).toBeUndefined();

  vi.spyOn(f.reader, 'inputProof').mockImplementation(() => { throw new RangeError('private screen text'); });
  for (const key of ['a', 'b']) await f.session.writeBinary(Buffer.from(key));
  expect(f.writes.slice(-2)).toEqual(['a', 'b']);
  expect(f.warn).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(f.warn.mock.calls)).not.toContain('private screen text');
});

it.each(['mail', 'schedule'])('holds %s while reads fail and then follows the current screen', async kind => {
  const f = await fixture();
  const mailbox = recordedMailbox(f.session);
  const line = kind === 'mail' ? batch.line : 'scheduled reminder';
  const deliver = () => kind === 'mail' ? f.deliver() : mailbox.due();
  const read = vi.spyOn(f.reader, 'inputProof').mockImplementation(fail);
  await f.session.write('x', { humanInput: true });
  await vi.advanceTimersByTimeAsync(12_000);
  expect(await deliver()).toMatchObject({ reason: 'draft' });
  expect(f.session['viewerEditUndrawn']()).toBe(true);
  expect(f.writes).toEqual(['x']);
  expect(f.warn).toHaveBeenCalledOnce();

  read.mockRestore();
  f.bytes('\x1b[2J\x1b[H');
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await deliver()).toMatchObject({ reason: 'input-box-not-found' });
  f.paint('reasoning/claude-answered');
  f.line('mine');
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await deliver()).toMatchObject({ reason: 'draft' });
  expect(f.writes).toEqual(['x']);
  f.paint('reasoning/claude-answered');
  await vi.advanceTimersByTimeAsync(2_000);
  f.observed.write = data => {
    if (data === line) f.line(line);
    if (data === '\r') f.accepted(line);
  };
  const result = deliver();
  await vi.advanceTimersByTimeAsync(5_000);
  await result;
  expect(f.writes).toEqual(['x', line, '\r']);
});

it.each(['on', 'off', 'auto'] as const)('withholds typed input before writing with submit %s', async submitMode => {
  const f = await fixture();
  vi.spyOn(f.reader, 'readiness').mockImplementation(fail);
  const result = await f.session.writeWithResult('typed text', { submitMode });
  expect(submitOutcome(result)).toEqual({ outcome: 'withheld', reason: 'draft' });
  expect(result.inputBytes).toBe(0);
  expect(f.writes).toEqual([]);
  expect(f.warn).toHaveBeenCalledOnce();
});

it('holds automatic input when the next read fails during the viewer redraw', async () => {
  const f = await fixture();
  await f.session.write('x', { humanInput: true });
  vi.spyOn(f.reader, 'inputProof').mockImplementation(fail);
  f.line('x');
  const [result] = await Promise.all([
    f.session.writeWithResult('typed text', { submitMode: 'off' }),
    vi.advanceTimersByTimeAsync(1_000),
  ]);
  expect(result).toMatchObject({ inputBytes: 0, writeWithheld: 'draft' });
  expect(f.writes).toEqual(['x']);
});

it('recovers when Codex shows an empty unruled editor', async () => {
  const f = recordedSession('codex', { cols: 128, rows: 24 });
  f.bytes(frame('codex', 128, 'word', ''));
  await f.settle();
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  vi.spyOn(f.session['agentModule']!.nudge!, 'inputProof').mockImplementationOnce(fail);
  await f.session.write('x', { humanInput: true });
  f.bytes(frame('codex', 128, 'word', 'x'));
  await vi.advanceTimersByTimeAsync(12_000);
  expect(f.session.nudgeState(f.session.lastChangeAt() + 2000).reason).toBe('draft');
  f.bytes(frame('codex', 128, 'word', ''));
  await vi.advanceTimersByTimeAsync(2_000);
  await f.settle();
  expect(f.writes).toEqual(['x']);
});
