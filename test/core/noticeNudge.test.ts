import { expect, it } from 'vitest';
import { buildNudge, buildNudgeBatch } from '../../src/core/mailbox.js';
import type { NudgeMessage, ParentNoticeMetadata } from '../../src/core/mailbox.js';
import { stringWidth } from '../../src/core/stringWidth.js';

function notice(id: string, name: string, kind: ParentNoticeMetadata['kind'], phase: ParentNoticeMetadata['phase'] = 'first') {
  return { id, from: { id: 's3', name }, notice: { kind, phase, episode: 1, parentRevision: 0 } };
}

const permission = notice('m328', 'c3_launcher3', 'permission');
const stalled = notice('m331', 'c4_x', 'stalled');
const message = { id: 'm330', from: { id: 's2', name: 'X' } };

it.each([
  ['permission', 'first', 'Notice m328: c3_launcher3 needs approval'],
  ['permission', 'reminder', 'Notice m328 from c3_launcher3 is waiting'],
  ['prompt', 'first', 'Notice m328: c3_launcher3 asks a question'],
  ['prompt', 'reminder', 'Notice m328 from c3_launcher3 is waiting'],
  ['stalled', 'first', 'Notice m328: c3_launcher3 has stalled'],
  ['stalled', 'reminder', 'Notice m328: c3_launcher3 remains stalled'],
] as const)('describes one %s notice in the %s phase', (kind, phase, wording) => {
  const entry = { ...notice('m328', 'c3_launcher3', kind, phase), text: 'private notice body' };
  expect(buildNudge([entry])).toBe(
    `[ShellPuppet] ${wording}. Read it with the session_inbox tool.`,
  );
});

it('includes kinds when they fit, then tries the plain notice list', () => {
  expect(buildNudge([notice('m1', 'X', 'prompt'), notice('m2', 'Y', 'stalled')])).toBe(
    '[ShellPuppet] 2 notices: m1 (X, prompt), m2 (Y, stalled). Read them with the session_inbox tool.',
  );
  expect(buildNudge([permission, stalled])).toBe(
    '[ShellPuppet] 2 notices are waiting: m328 from c3_launcher3, m331 from c4_x. ' +
    'Read them with the session_inbox tool.',
  );
});

it('groups mixed mail and preserves the order within each group', () => {
  expect(buildNudge([permission, message, stalled])).toBe(
    '[ShellPuppet] 1 message m330 (X); 2 notices: m328 (c3_launcher3), m331 (c4_x). Read them with the session_inbox tool.',
  );
});

it('counts the whole batch and lists only the first three entries', () => {
  const question = notice('m332', 'helper', 'prompt');
  const other = { id: 'm333', from: { id: 's4', name: 'Y' } };
  expect(buildNudge([permission, stalled, question, notice('m333', 'other', 'prompt')])).toBe(
    '[ShellPuppet] 4 notices: m328 (c3_launcher3), m331 (c4_x), m332 (helper), and 1 more. Read them with the session_inbox tool.',
  );
  expect(buildNudge([permission, message, other, stalled, question])).toBe(
    '[ShellPuppet] 2 messages: m330, m333; 3 notices: m328, and 2 more. ' +
    'Read them with the session_inbox tool.',
  );
  expect(buildNudge([permission, stalled, question, message])).toBe(
    '[ShellPuppet] 1 message; 3 notices: m328, m331, m332, and 1 more. ' +
    'Read them with the session_inbox tool.',
  );
});

it('uses the participant id for an unsafe name in single and mixed notice lines', () => {
  const unsafe = notice('m328', 'child\nname', 'prompt');
  expect(buildNudge([unsafe])).toBe('[ShellPuppet] Notice m328: s3 asks a question. Read it with the session_inbox tool.');
  expect(buildNudge([unsafe, message])).toBe(
    '[ShellPuppet] 1 message m330 (X); 1 notice m328 (s3, prompt). ' +
    'Read them with the session_inbox tool.',
  );
});

const handover = { id: 'm1', from: { id: 's3', name: 'child' }, notice: { phase: 'handover' } } as const;

it.each([undefined, 'permission', 'prompt', 'stalled'] as const)('names the child in a handover with pause kind %s', kind => {
  const entry = kind ? { ...handover, notice: { ...handover.notice, kind } } : handover;
  expect(buildNudge([entry])).toBe('[ShellPuppet] Notice m1: handover of child. Read it with the session_inbox tool.');
});

it('groups handovers together across pause kinds', () => {
  expect(buildNudge([handover, notice('m2', 'helper', 'prompt', 'handover')])).toBe(
    '[ShellPuppet] 2 handover notices: m1 from child, m2 from helper. Read them with the session_inbox tool.',
  );
});

it('distinguishes a handover from a reminder with the same pause kind', () => {
  expect(buildNudge([notice('m1', 'child', 'prompt', 'handover'), notice('m2', 'helper', 'prompt', 'reminder')])).toBe(
    '[ShellPuppet] 2 notices: m1 (child, handover), m2 (helper, prompt). Read them with the session_inbox tool.',
  );
});

it('labels handovers in mixed mail when the kind fits', () => {
  expect(buildNudge([handover, message])).toBe(
    '[ShellPuppet] 1 message m330 (X); 1 notice m1 (child, handover). Read them with the session_inbox tool.',
  );
  expect(buildNudge([handover, message, stalled])).toBe(
    '[ShellPuppet] 1 message m330 (X); 2 notices: m1 (child), m331 (c4_x). Read them with the session_inbox tool.',
  );
});

it('never exceeds the message-form width across seeded random batches', () => {
  let seed = 0x4692adf;
  const next = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 0x100000000 * limit);
  };
  const kinds = ['permission', 'prompt', 'stalled'] as const;
  const phases = ['first', 'reminder', 'handover'] as const;
  const names = ['worker', 'X', '界', 'e\u0301', 'two words', 'x'.repeat(40), 'x'.repeat(41)];
  for (let sample = 0; sample < 512; sample++) {
    const length = sample % 8 === 0 ? next(201) : next(8);
    const entries: NudgeMessage[] = Array.from({ length }, () => {
      const phase = phases[next(phases.length)]!;
      const kind = phase === 'handover' && next(2) ? undefined : kinds[next(kinds.length)];
      const entry = notice('m' + next(10000000), names[next(names.length)]!, kind, phase);
      const isNotice = sample % 5 === 0 || (sample % 5 !== 1 && next(2) === 1);
      return isNotice ? entry : { id: entry.id, from: entry.from };
    });
    const asMessages = entries.map(({ id, from }) => ({ id, from }));
    expect(stringWidth(buildNudge(entries))).toBeLessThanOrEqual(stringWidth(buildNudge(asMessages)));
    const batch = buildNudgeBatch(entries);
    const selected = asMessages.slice(0, 3);
    expect(batch.ids).toEqual(selected.map(entry => entry.id));
    expect(batch.line).not.toContain('undefined');
    expect(batch.messageWidth).toBe(stringWidth(buildNudge(selected)));
    expect(stringWidth(batch.line)).toBeLessThanOrEqual(batch.messageWidth);
    if (entries.some(entry => entry.notice)) expect(buildNudge(entries)).toBe(batch.line);
  }
});
