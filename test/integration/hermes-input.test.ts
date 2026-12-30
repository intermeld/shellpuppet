import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { buildNudge } from '../../src/core/mailbox.js';
import { hideReasoning, latestResult, signatureFor } from '../../src/core/reasoning.js';
import { stringWidth } from '../../src/core/stringWidth.js';
import { batch, recordedSession, runRecordedInput } from './recorded-nudge.js';

const reset = '\x1b[0m';
const gold = '\x1b[38;2;255;191;0m';
const cream = '\x1b[38;2;255;248;220m';
const grey = '\x1b[38;2;139;134;130m';
const rule = gold + '─'.repeat(40);
const edge = grey + '─'.repeat(111);
const titled = grey + '─'.repeat(102) + ' \x1b[38;2;218;165;32mSample' + grey + ' ─';
const step = ['◆  Pick a sample route?', '│  ● North', '│  ○ South', '└'];
const reply = [rule, gold + '\x1b[1m☤ Hermes', ...step.map(row => cream + row), rule, '',
  '\x1b[2m─ 8.2s · studied 1 file · 09:10 AM'];
const failed = [rule, gold + '\x1b[1m❯ ' + reset + '\x1b[1m' + 'x'.repeat(110), rule, 'Unable to start this request.'];

function recording(name: string) {
  return readFileSync(new URL('../fixtures/hermes/' + name + '.ansi', import.meta.url), 'utf8');
}

const completed = recording('post-turn-review-112');
const usage = completed.split('\x1b[26;1H' + reset + grey)[1]!.split(reset)[0]!;

function screen(transcript: string[], body = '', width = 111) {
  const input = body ? reset + body.slice(0, width - 2) +
    (body.length > width - 2 ? (width === 112 ? '' : '\r\n') + body.slice(width - 2) : '') :
    '\x1b[3;38;2;136;136;136mAsk a question';
  const x = body.length + 2 > width ? body.length + 2 - width : body.length + 2;
  return '\x1b[2J\x1b[H' + [...transcript, transcript === failed ? edge : titled, cream + '❯ ' + input, edge, grey + ' ☤ example · ⏲ 1s']
    .join(reset + '\r\n') + reset + '\x1b[2A\r\x1b[' + x + 'C';
}

async function recipient(transcript: string[], width = 111) {
  const f = recordedSession('hermes', { cols: 112, rows: 26 });
  f.bytes(screen(transcript));
  const snapshot = await f.session.snapshot();
  f.observed.write = data => f.bytes(screen(transcript, data === '\r' ? '' : data, width));
  return { ...f, snapshot };
}

it.each(['setup', 'shell'] as const)('delivers mail at the new welcome after %s', async previous => {
  const f = recordedSession('hermes', { cols: 105, rows: 50 });
  const earlier = previous === 'setup' ? recording('confirmation') + reset + '2' : '❯ hermes';
  const row = previous === 'setup' ? 43 : 36;
  const atInput = '\x1b[' + row + ';3H';
  const start = earlier + reset + '\r\n' + recording('welcome') + atInput;
  f.bytes(start);
  expect((await f.session.snapshot()).cursor).toEqual({ x: 2, y: row - 1 });
  const lines = f.session.styledScreenNow().lines;
  const shown = hideReasoning(lines, signatureFor('hermes')!)!;
  expect(shown.lines).toContain(lines[row - 5]!.text);
  expect(shown.lines.slice(-4)).toEqual(lines.slice(-4).map(line => line.text));
  f.observed.write = data => f.bytes(atInput + reset + '\x1b[K' +
    (data === '\r' ? '\x1b[3;38;2;136;136;136mAsk a question' + reset + atInput : data));
  expect(await runRecordedInput(f.deliver)).toMatchObject({ outcome: 'sent' });
  expect(f.writes).toEqual([batch.line, '\r']);
});

it('accepts mail from the clipped usage row and checks the echoed draft at its end', async () => {
  const f = recordedSession('hermes', { cols: 112, rows: 26 });
  const clipped = usage.replace('○ cold', '🗜️ 1').replace('15m 19s...', '...');
  const footer = clipped.replace('example', 'example' + 'x'.repeat(111 - stringWidth(clipped)));
  const idle = '\x1b[2J\x1b[H' + completed.replace(usage, footer) + '\x1b[26;111H';
  f.bytes(idle);
  expect((await f.session.snapshot()).cursor).toEqual({ x: 110, y: 25 });
  const lines = f.session.styledScreenNow().lines;
  const sig = signatureFor('hermes')!;
  expect(stringWidth(lines[25]!.text)).toBe(111);
  const shown = hideReasoning(lines, sig)!;
  expect(shown.hiddenLines).toBe(6);
  expect(shown.lines.slice(-4)).toEqual(lines.slice(-4).map(line => line.text));
  expect(latestResult(lines, sig)).toMatchObject({ found: true, answer: ['Synthetic answer'] });
  f.observed.write = data => f.bytes(data === '\r' ? idle : '\x1b[24;3H' + reset + '\x1b[K' + data);
  expect(await runRecordedInput(f.deliver)).toMatchObject({ outcome: 'sent' });
  expect(f.writes).toEqual([batch.line, '\r']);
});

it.each(['typing', 'mail'])('accepts %s after an unsuccessful turn without a summary', async mode => {
  const f = await recipient(failed);
  expect(f.snapshot.cursor).toEqual({ x: 2, y: 5 });
  expect(latestResult(f.session.styledScreenNow().lines, signatureFor('hermes')!).found).toBe(false);
  if (mode === 'typing') {
    expect(await runRecordedInput(() => f.session.writeWithResult('Try again', { submitMode: 'on' })))
      .toMatchObject({ submitted: true });
    expect(f.writes).toEqual(['Try again', '\r']);
  } else {
    expect(await runRecordedInput(f.deliver)).toMatchObject({ outcome: 'sent' });
    expect(f.writes).toEqual([batch.line, '\r']);
  }
});

it('does not reuse the previous answer or allow mail at an unfinished turn', async () => {
  const f = await recipient([...reply, ...failed.slice(0, -1)]);
  expect(latestResult(f.session.styledScreenNow().lines, signatureFor('hermes')!).found).toBe(false);
  expect(f.session.nudgeState(f.session.lastChangeAt() + 2000).ready).toBe(false);
  expect(f.writes).toEqual([]);
});

it('ignores a framed step in a completed reply during mail delivery', async () => {
  const f = await recipient(reply);
  expect.soft(f.session.answerablePrompt(f.snapshot.screen)).toBeNull();
  expect(await runRecordedInput(f.deliver)).toMatchObject({ outcome: 'sent' });
  expect(f.writes).toEqual([batch.line, '\r']);
});

it.each([0, 40, 111])('keeps a pasted step with a %i-cell divider inside the draft', async width => {
  const f = recordedSession('hermes', { cols: 112, rows: 26 });
  const transcript = ['\x1b[2mSynthetic reasoning', rule, gold + '\x1b[1m☤ Hermes', cream + 'Done.', rule, '',
    '\x1b[2m─ 8.2s · called 1 tool · 09:10 AM'];
  const draft = ['Example', ...(width ? ['─'.repeat(width)] : []), ...step];
  f.bytes([...transcript, titled, cream + '❯ ' + reset + draft.join('\r\n'), edge, grey + usage]
    .join(reset + '\r\n') + reset + '\x1b[2A\r\x1b[1C');
  const shot = await f.session.snapshot();
  expect(shot.cursor).toEqual({ x: 1, y: width ? 13 : 12 });
  expect.soft(f.session.answerablePrompt(shot.screen)).toBeNull();
  expect.soft(latestResult(f.session.styledScreenNow().lines, signatureFor('hermes')!))
    .toMatchObject({ found: false, reason: 'prompt-typed', status: [usage] });
  expect(await f.deliver()).toMatchObject({ outcome: 'wait', reason: 'draft' });
  expect(f.writes).toEqual([]);
});

it.each([[111, 28], [112, 29]] as const)('submits the exact one-cell continuation after a %i-cell row', async (width, senderLength) => {
  const f = await recipient([], width);
  const line = buildNudge([{ id: 'm1234', from: { id: 'sender', name: 'x'.repeat(senderLength) } }]);
  expect(line).toHaveLength(width - 1);
  const sent = await runRecordedInput(() =>
    f.session.deliverMailNudge({ ids: ['m1234'], line }, () => f.session.lastChangeAt() + 2000));
  expect.soft(f.writes, JSON.stringify(sent)).toEqual([line, '\r']);
  expect(sent).toMatchObject({ outcome: 'sent' });
});
