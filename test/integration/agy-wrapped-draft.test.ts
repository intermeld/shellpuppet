import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { api, eventually, repoRoot, startTestDaemon } from './helpers.js';
import { batch, recordedMailbox, recordedSession } from './recorded-nudge.js';

const message = 'apricot '.repeat(39) + 'harvest';

it('keeps mail waiting when a scheduled turn starts after Enter with the nudge still in the composer', async () => {
  const terminal = recordedSession('agy');
  const rule = '─'.repeat(120);
  const task = '  ● [12:05:00] cron (every minute) running';
  const paint = (draft: string, busy: boolean) => {
    const hint = busy ? 'esc to cancel' : draft ? '' : '? for shortcuts';
    const footer = hint.padEnd(40) + 'auto · Example · high' + (busy ? ' · 1 task(s) · /tasks' : '');
    const rows = [rule, '> ' + draft, rule, ...(busy ? [task, rule] : []), footer];
    terminal.bytes('\x1b[2J\x1b[H' + rows.join('\r\n') + `\x1b[2;${draft.length + 3}H`);
  };
  paint('', false);
  await terminal.settle();
  const mail = recordedMailbox(terminal.session);
  const id = mail.send();
  let draft = '';
  terminal.observed.write = data => {
    if (data !== '\r') draft += data;
    paint(draft, data === '\r');
  };
  await eventually(async () => {
    await mail.tick();
    return terminal.writes.includes('\r');
  });
  const { screen } = await terminal.session.snapshot();
  expect(screen).toContain('> ' + batch.line);
  expect(screen).toContain('esc to cancel');
  expect(terminal.writes).toEqual([batch.line, '\r']);
  const inbox = () => mail.mailbox.inbox(terminal.session.id, { markRead: false });
  expect(inbox()).toMatchObject([{ id, state: 'waiting' }]);

  paint('', false);
  await eventually(async () => {
    await mail.tick();
    return inbox()[0]?.state === 'nudged';
  });
  expect(terminal.writes).toEqual([batch.line, '\r']);
});

it.each([
  { cols: 80, rows: 24, layout: 'five rows', text: message },
  { cols: 120, rows: 34, layout: 'three rows', text: message },
  { cols: 159, rows: 79, layout: 'two rows', text: 'apricot '.repeat(19) + 'harvest', scheduled: true },
  { cols: 80, rows: 24, layout: 'trailing space', text: 'a'.repeat(75) + ' pear ' },
  { cols: 80, rows: 24, layout: 'space on its own row', text: 'a'.repeat(75) + ' ' + 'b'.repeat(78) + ' ' },
  { cols: 80, rows: 24, layout: 'wrong-indent', text: message },
  { cols: 120, rows: 34, layout: 'inside-word', text: message },
])('checks Antigravity submission at $cols x $rows ($layout)', async ({ cols, rows, layout, text, scheduled }) => {
  const td = await startTestDaemon();
  try {
    const input = join(td.home, 'received.input');
    const started = await api(td.port, td.token, '/sessions', { body: {
      command: process.execPath, args: [join(repoRoot, 'test/fixtures/agy/composer.mjs'), input, layout],
      agent: 'agy', label: 'worker', cols, rows, shell: false, openViewer: false,
    } });
    expect(started.status).toBe(200);
    const session = td.daemon['manager'].get(String(started.body['id']))!;
    await eventually(() => session.nudgeReady(Date.now()), 15_000);

    const withheld = layout === 'wrong-indent' || layout === 'inside-word';
    if (scheduled) {
      const result = await td.daemon['deliverScheduled']({ name: 'harvest', session: 'worker', message: text,
        cron: '* * * * *', whenBusy: 'queue', enabled: true }, () => true);
      expect(result).toMatchObject({ outcome: 'sent' });
    } else {
      const result = await api(td.port, td.token, `/sessions/${session.id}/input`, {
        body: { data: text }, headers: { 'x-shellpuppet-submit': 'on' },
      });
      expect(result.body).toMatchObject(withheld
        ? { outcome: 'withheld', reason: 'line-not-seen' } : { outcome: 'unconfirmed' });
    }
    await eventually(() => existsSync(input) && readFileSync(input, 'utf8') === text + (withheld ? '' : '\r'));
  } finally {
    await td.stop();
  }
});
