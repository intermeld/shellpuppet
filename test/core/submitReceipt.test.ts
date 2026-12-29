import { afterEach, expect, it, vi } from 'vitest';
import { submitOutcome } from '../../src/core/session.js';
import { recordedSession } from '../integration/recorded-nudge.js';

const body = 'example';
const rule = '\x1b[38;2;128;128;128m' + '─'.repeat(80) + '\x1b[0m';
const box = (text: string) => '\x1b[2J\x1b[H' + rule + '\x1b[1m›\x1b[0m ' + text + '\r\n' + rule +
  '\x1b[4;1H  GPT-6.2-Sol default · D:\\scratch\x1b[2;' + (text.length + 3) + 'H';

afterEach(() => { vi.useRealTimers(); });

async function submit(path: string, event: string) {
  const owner = vi.fn().mockResolvedValue(2760);
  const agent = path === 'agent box';
  const f = recordedSession('codex', { cols: 80, rows: 24, command: agent ? 'codex' : 'pwsh', shell: true },
    { platform: 'win32', powerShellInputOwner: owner });
  f.bytes(agent ? box('') : 'PS D:\\work> ');
  await f.session['renderer'].flush();
  vi.useFakeTimers();
  const request = new AbortController();
  let other: Promise<unknown> | undefined;
  f.observed.write = data => {
    if (data === body) {
      f.bytes(path === 'PowerShell' ? body : box(body));
      if (event === 'cancel before Enter') request.abort();
    }
    if (data !== '\r') return;
    if (event === 'abort during write') request.abort();
    if (event === 'input failure during write') f.session['inputFailure'] = new Error('Input pipe failed');
    if (event === 'error after write') {
      vi.spyOn(f.session['mailReminder'], 'noteInput').mockImplementationOnce(() => { throw new Error('After write'); });
    }
    if (event === 'error during write') throw new Error('No write acknowledgement');
    queueMicrotask(() => {
      if (event === 'cancellation') request.abort();
      if (event === 'viewer key' || event === 'another writer') {
        other = f.session.write('!', { humanInput: event === 'viewer key' });
      }
      if (event === 'exit') f.exit();
    });
  };
  const pending = f.session.writeWithResult(body, { submitMode: 'on', signal: request.signal })
    .catch((error: unknown) => error instanceof Error ? error : new Error('Unexpected rejection'));
  await vi.advanceTimersByTimeAsync(15_000);
  const result = await pending;
  await other;
  if (result instanceof Error) throw result;
  return { result, writes: f.writes, checks: owner.mock.calls.length };
}

for (const path of ['PowerShell', 'PowerShell handing over to an agent', 'agent box']) {
  it.each(['cancellation', 'viewer key', 'another writer', 'exit', 'abort during write',
    'input failure during write', 'error after write'])(
    path + ' reports an accepted Enter as unconfirmed on %s', async event => {
      const { result, writes, checks } = await submit(path, event);
      const extra = event === 'viewer key' || event === 'another writer' ? ['!'] : [];
      expect(writes).toEqual([body, '\r', ...extra]);
      expect(checks).toBe(path === 'PowerShell' ? 2 : path === 'agent box' ? 0 : 1);
      expect(result.inputBytes).toBe(body.length + 1);
      expect(result.submitRetried).toBe(false);
      expect(result.before).toContain(path === 'agent box' ? '›' : 'PS D:\\work>');
      expect(submitOutcome(result, true)).toEqual({ outcome: 'unconfirmed' });
      expect(submitOutcome(result)).toEqual({ outcome: 'unconfirmed' });
      expect(result.submitted).toBeUndefined();
      expect(result.message).toContain('Submit key sent');
    });

  it(path + ' keeps cancellation before Enter separate from a sent key', async () => {
    const { writes, result } = await submit(path, 'cancel before Enter');
    expect(writes).toEqual([body]);
    expect(result.inputBytes).toBe(body.length);
    expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'request-cancelled' });
  });

  it(path + ' reports uncertainty when the PTY throws during the Enter write', async () => {
    const { writes, result } = await submit(path, 'error during write');
    expect(writes).toEqual([body, '\r']);
    expect(submitOutcome(result, true)).toEqual({ outcome: 'unconfirmed' });
    expect(result.inputBytes).toBe(body.length);
    expect(result.message).toContain('may have been sent');
  });
}

it('counts the multiline body and Enter once when a plain terminal accepts them together', async () => {
  const f = recordedSession('generic');
  const multiline = 'one\ntwo';
  const request = new AbortController();
  f.observed.write = () => queueMicrotask(() => request.abort());
  const result = await f.session.writeWithResult(multiline, { submitMode: 'on', signal: request.signal });
  expect(f.writes).toEqual([multiline + '\r']);
  expect(result.inputBytes).toBe(multiline.length + 1);
  expect(submitOutcome(result, true)).toEqual({ outcome: 'unconfirmed' });
  expect(result.message).toContain('Submit key sent');
});
