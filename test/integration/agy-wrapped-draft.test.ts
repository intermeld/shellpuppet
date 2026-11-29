import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { api, eventually, repoRoot, startTestDaemon } from './helpers.js';

const message = 'apricot '.repeat(39) + 'harvest';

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
