import { expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decisionForReport } from '../../src/core/promptText.js';
import { api, eventually, makeTempHome, startTestDaemon } from './helpers.js';
import { nudgeExitArgs, stopNudgeFixtures } from './nudge-fixture.js';
import { batch, recordedSession } from './recorded-nudge.js';

// The issue's guttered heading and the plain heading and effort indicator
// captured from Claude Code 2.1.346 with the input box focused.
const question = 'Which option should I take?';
const options = ['1. First option (Recommended)', '2. Second option', '3. Type something else'];
const footer = 'Send or clear your message to answer · ctrl+s to stash';
const longDraft = 'Please discuss these questions before starting. '.repeat(6).trimEnd();

function composer(cols: number, draft: string) {
  const rule = '─'.repeat(cols);
  return [rule, '❯\u00a0' + draft.replace(new RegExp('(.{' + (cols - 4) + '})(?=.)', 'gu'), '$1\r\n  '),
    rule, '  ? for shortcuts'];
}

function panel(cols: number, draft: string, wrap: boolean, gutter = false) {
  const wrappedFooter = cols === 80 ? footer.replace('answer', 'ans\r\n  wer') : footer.replace('message to', 'message\r\n  to');
  return ['─'.repeat(cols), '  Ask · Example', '', (gutter ? '  │ ' : '  ') + question,
    '    ' + options[0], '       Explanation of the first option.',
    '    ' + options[1], '       Explanation of the second option.', '    ' + options[2], '', '',
    '  ' + (wrap ? wrappedFooter : footer),
    ...(gutter ? [] : ['◐ medium · /effort'.padStart(cols - 2)]),
    ...composer(cols, draft)].join('\r\n');
}

for (const cols of [80, 120]) {
  for (const wrap of [false, true]) {
    it.each([['single character', '1'], ['wrapped draft', longDraft]] as const)(
      'recognises a question above a %s at ' + cols + ' columns, footer wrap ' + wrap, async (_name, draft) => {
        const f = recordedSession('claude', { cols, rows: 30 });
        f.bytes(panel(cols, draft, wrap, draft === '1'));
        const { screen } = await f.session.snapshot();
        const prompt = f.session.answerablePrompt(screen);
        expect(prompt?.question).toBe(question);
        expect(prompt?.options).toEqual(options);
        expect(prompt?.selectedOption).toBeUndefined();
        expect(await f.deliver()).toMatchObject({ outcome: 'wait', reason: 'prompt' });
        expect(f.writes).toEqual([]);
        expect(f.session.getScreen()).toBe(screen);
      });
  }
}

it('recognises the truncated keyboard hint captured at 46 columns', async () => {
  const f = recordedSession('claude', { cols: 46, rows: 44 });
  f.bytes(panel(46, longDraft, false).replace(footer, 'Send or clear your message to answer · ctrl…'));
  expect(f.session.answerablePrompt((await f.session.snapshot()).screen)?.question).toBe(question);
});

it('keeps the draft question episode when only its keyboard hint or editor repaints', async () => {
  const f = recordedSession('claude', { cols: 80, rows: 30 });
  const identity = async (frame: string) => {
    f.bytes('\x1b[2J\x1b[H' + frame);
    const prompt = f.session.answerablePrompt((await f.session.snapshot()).screen);
    expect(prompt?.question).toBe(question);
    expect(prompt?.selectedOption).toBeUndefined();
    const decision = decisionForReport(prompt!.options);
    expect(decision).toBeDefined();
    return decision;
  };
  const original = panel(80, '1', false);
  const decision = await identity(original);
  expect(await identity(panel(80, longDraft, true))).toBe(decision);
  expect(await identity(original.replace('  ' + footer, '\r\n  Send or clear your message to answer · ctrl…'))).toBe(decision);
  expect(await identity(original.replace('Explanation of the first option.', 'Explanation of  the first option.'))).not.toBe(decision);
});

it('keeps a plain multiline draft ready under a question from an earlier turn (#224)', async () => {
  const f = recordedSession('claude', { cols: 80, rows: 24 });
  f.bytes(['● Anything else?', '', ...composer(80, longDraft)].join('\r\n'));
  const { screen } = await f.session.snapshot();
  expect(f.session.summary().ready).toBe(true);
  expect(f.session.answerablePrompt(screen)).toBeNull();
  expect(f.writes).toEqual([]);
});

it('ignores an old question panel above the current input box', async () => {
  const f = recordedSession('claude');
  f.bytes([panel(120, '1', false), '● Finished', ...composer(120, longDraft)].join('\r\n'));
  expect(f.session.answerablePrompt((await f.session.snapshot()).screen)).toBeNull();
});

it('ignores a numbered list in the transcript when the draft quotes the question footer', async () => {
  const f = recordedSession('claude');
  f.bytes(['● Which option should I take?', ...options, ...composer(120, footer)].join('\r\n'));
  expect(f.session.answerablePrompt((await f.session.snapshot()).screen)).toBeNull();
});

for (const hint of [footer, 'Send or clear your message to answer · ctrl…']) {
  it.each(['claude', 'codex', 'grok', 'generic'] as const)(
    'ignores a finished answer quoting the panel in %s with footer ' + hint, async agent => {
      const f = recordedSession(agent, { cols: 80, rows: 24 });
      const rule = '─'.repeat(80);
      f.bytes(['● Here is the format I found:', '  Ask · Example', '', '  ' + question,
        '    ' + options[0], '       Explanation of first.', '    ' + options[1], '       Explanation of second.',
        '', '  ' + hint, '◐ medium · /effort'.padStart(78), rule, '❯ draft', rule, '  ? for shortcuts'].join('\r\n'));
      const { screen } = await f.session.snapshot();
      expect(f.session.answerablePrompt(screen)).toBeNull();
      if (agent === 'claude') {
        expect(await f.deliver()).toMatchObject({ outcome: 'wait', reason: 'draft' });
        expect(f.writes).toEqual([]);
      }
    });
}

it.each(['  ' + '─'.repeat(78), '─'.repeat(40), '─'.repeat(80) + '\r\n'])(
  'requires the panel rule to span the editor width directly above its heading (%j)', async quotedRule => {
    const f = recordedSession('claude', { cols: 80, rows: 24 });
    f.bytes(panel(80, '1', false).replace('─'.repeat(80), quotedRule));
    expect(f.session.answerablePrompt((await f.session.snapshot()).screen)).toBeNull();
  });

it('recognises the normal numbered chooser with its pointer and keyboard controls', async () => {
  const f = recordedSession('claude');
  f.bytes(['  Ask · Example', '', '  │ ' + question, '\x1b[7m  ❯ ' + options[0] + '\x1b[0m', '    ' + options[1],
    '    ' + options[2], '', '  Enter to select · Esc to cancel'].join('\r\n'));
  const prompt = f.session.answerablePrompt((await f.session.snapshot()).screen);
  expect(prompt?.question).toContain(question);
  expect(prompt?.options).toEqual(options);
  expect(prompt?.selectedOption).toBe(0);
});

it('withholds Enter when the question appears after the mailbox nudge has been typed', async () => {
  const f = recordedSession('claude');
  await f.prepare();
  f.observed.write = () => f.bytes('\x1b[2J\x1b[H' + panel(120, batch.line, false));
  await f.deliver();
  expect(f.session.answerablePrompt((await f.session.snapshot()).screen)?.question).toBe(question);
  await f.deliver();
  expect(f.writes).toEqual([batch.line]);
});

it('lists the waiting child and sends its parent a question notice', async () => {
  const home = makeTempHome();
  const frame = join(home, 'question.txt');
  writeFileSync(frame, panel(80, '1', true));
  const td = await startTestDaemon({ home, messaging: { enabled: true, allow: ['parent-child'] } });
  try {
    const claim = await api(td.port, td.token, '/messages/claims', { body: { name: 'question-parent' } });
    const parent = String(claim.body.claimId);
    const headers = { 'x-shellpuppet-claim': parent, 'x-shellpuppet-claim-secret': String(claim.body.secret) };
    const start = await api(td.port, td.token, '/sessions', { headers, body: {
      command: process.execPath, shell: false, cwd: home, cols: 80, rows: 24, agent: 'claude', openViewer: false,
      args: [...nudgeExitArgs, '-e', "process.stdout.write(require('node:fs').readFileSync(process.argv[1]));process.stdin.resume()", frame],
    } });
    expect(start.status).toBe(200);
    const child = td.daemon['manager'].get(String(start.body.id))!;
    await eventually(() => child.getScreen().includes('ctrl+s to stash'));
    await td.daemon['scanForPromptStalls']();
    const listing = (await api(td.port, td.token, '/sessions')).body.sessions;
    expect(listing).toMatchObject([{ id: child.id, waitingOnPrompt: { question, options } }]);
    expect(listing).not.toHaveProperty([0, 'waitingOnPrompt', 'selectedOption']);
    expect(td.daemon['mailbox'].inbox(parent)).toMatchObject([{ from: { id: child.id }, notice: { kind: 'prompt', phase: 'first' } }]);
  } finally { await stopNudgeFixtures(td); }
});
