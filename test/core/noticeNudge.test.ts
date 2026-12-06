import { expect, it } from 'vitest';
import { buildNudge } from '../../src/core/mailbox.js';
import type { ParentNoticeMetadata } from '../../src/core/mailbox.js';

function notice(id: string, name: string, kind: ParentNoticeMetadata['kind'], phase: ParentNoticeMetadata['phase'] = 'first') {
  return { id, from: { id: 's3', name }, notice: { kind, phase, episode: 1, parentRevision: 0 } };
}

const permission = notice('m328', 'c3_launcher3', 'permission');
const stalled = notice('m331', 'c4_x', 'stalled');
const message = { id: 'm330', from: { id: 's2', name: 'X' } };

it.each([
  ['permission', 'first', 'is waiting on a permission prompt'],
  ['permission', 'reminder', 'is still waiting on a permission prompt'],
  ['prompt', 'first', 'is waiting on a question'],
  ['prompt', 'reminder', 'is still waiting on a question'],
  ['stalled', 'first', 'has stalled'],
  ['stalled', 'reminder', 'is still stalled'],
] as const)('describes one %s notice in the %s phase', (kind, phase, wording) => {
  const entry = { ...notice('m328', 'c3_launcher3', kind, phase), text: 'private notice body' };
  expect(buildNudge([entry])).toBe(
    `[ShellPuppet] Notice m328: c3_launcher3 ${wording}. Read it with the session_inbox tool.`,
  );
});

it('lists each notice by id, sender and kind', () => {
  expect(buildNudge([permission, stalled])).toBe(
    '[ShellPuppet] 2 notices are waiting: m328 (c3_launcher3, permission), m331 (c4_x, stalled). ' +
    'Read them with the session_inbox tool.',
  );
});

it('groups mixed mail and preserves the order within each group', () => {
  expect(buildNudge([permission, message, stalled])).toBe(
    '[ShellPuppet] 1 message and 2 notices are waiting: message m330 from X; ' +
    'notices m328 (c3_launcher3, permission), m331 (c4_x, stalled). Read them with the session_inbox tool.',
  );
});

it('counts the whole batch and lists only the first three entries', () => {
  const question = notice('m332', 'helper', 'prompt');
  const other = { id: 'm333', from: { id: 's4', name: 'Y' } };
  expect(buildNudge([permission, stalled, question, notice('m333', 'other', 'prompt')])).toBe(
    '[ShellPuppet] 4 notices are waiting: m328 (c3_launcher3, permission), m331 (c4_x, stalled), ' +
    'm332 (helper, prompt), and 1 more. Read them with the session_inbox tool.',
  );
  expect(buildNudge([permission, message, other, stalled, question])).toBe(
    '[ShellPuppet] 2 messages and 3 notices are waiting: messages m330 from X, m333 from Y; ' +
    'notice m328 (c3_launcher3, permission), and 2 more. Read them with the session_inbox tool.',
  );
  expect(buildNudge([permission, stalled, question, message])).toBe(
    '[ShellPuppet] 1 message and 3 notices are waiting: notices m328 (c3_launcher3, permission), ' +
    'm331 (c4_x, stalled), m332 (helper, prompt), and 1 more. Read them with the session_inbox tool.',
  );
});

it('uses the participant id for an unsafe name in single and mixed notice lines', () => {
  const unsafe = notice('m328', 'child\nname', 'prompt');
  expect(buildNudge([unsafe])).toBe('[ShellPuppet] Notice m328: s3 is waiting on a question. Read it with the session_inbox tool.');
  expect(buildNudge([unsafe, message])).toBe(
    '[ShellPuppet] 1 message and 1 notice are waiting: message m330 from X; notice m328 (s3, prompt). ' +
    'Read them with the session_inbox tool.',
  );
});
