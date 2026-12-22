import { expect, it } from 'vitest';
import { submitOutcome } from '../../src/core/session.js';
import { recordedSession } from '../integration/recorded-nudge.js';

const permission = '\x1b[?25lDo you want to proceed?\r\n❯ 1. Yes\r\n  2. No';
const approval = ['Would you like to run the following command?', '  Stage 1/2',
  '  inspect example', '⟩ 1. Approve', '  2. Abort the entire command (esc)'].join('\r\n');

it.each([
  ['claude', '', permission], ['claude', 'Review\nagain', permission],
  ['muse', '', approval], ['muse', 'Review\nagain', approval],
] as const)('holds automatic Enter over a settled %s question (%#)', async (agent, text, question) => {
  const f = recordedSession(agent);
  Reflect.set(f.session, 'command', agent);
  f.bytes('\x1b[?2004h' + question);
  const { screen } = await f.session.snapshot();
  // The staged Muse menu has been visible for longer than its settling interval.
  f.session.answerablePrompt(screen, Date.now() - 2000);
  expect(f.session.answerablePrompt(screen)).not.toBeNull();
  const result = await f.session.writeWithResult(text, { submitMode: 'auto' });
  expect(f.writes).toEqual([]);
  expect(result.inputBytes).toBe(0);
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'prompt-showing' });
  await f.session.writeEnter();
  await f.session.write('\r', { humanInput: true });
  expect(f.writes).toEqual(['\r', '\r']);
});

it('checks for a question arriving between chunks before automatic Enter', async () => {
  const f = recordedSession('claude');
  Reflect.set(f.session, 'command', 'claude');
  f.observed.write = () => f.bytes(permission);
  const result = await f.session.writeWithResult('x'.repeat(1024) + '\nmore', { submitMode: 'auto' });
  expect(f.writes).toEqual(['x'.repeat(1024)]);
  expect(result.inputBytes).toBe(1024);
  expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'prompt-showing' });
});

it('allows an explicit Enter on a waiting permission question', async () => {
  const f = recordedSession('claude');
  f.bytes(permission);
  await f.session.snapshot();
  await f.session.writeWithResult('', { submitMode: 'on' });
  expect(f.writes).toEqual(['\r']);
}, 10_000);
