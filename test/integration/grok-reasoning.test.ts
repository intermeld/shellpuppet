import { expect, it } from 'vitest';
import { api, eventually, startTestDaemon } from './helpers.js';

it('omits Grok reasoning and the spinner from all four filtered session reads', async () => {
  const cols = 83;
  const page = ['     > Check sample', '', '  │  ♦ Thinking…', '  │  invented detail', '',
    '   / invented caption 2s', '     Visible sample'];
  const privateText = /♦ Thinking|invented/u;
  let covered: readonly number[] | undefined;
  const td = await startTestDaemon({
    viewer: { browserPath: process.execPath },
    capture: options => {
      covered = options.hiddenRows;
      return Promise.resolve({ png: Buffer.from('sample'), width: 800, height: 600, rows: page });
    },
  });
  try {
    const started = await api(td.port, td.token, '/sessions', { body: {
      agent: 'grok', cols, rows: 25, command: process.execPath, shell: false,
      args: ['-e', 'console.log("ready"); setInterval(() => {}, 500)'],
    } });
    expect(started.status).toBe(200);
    const id = String(started.body['id']);
    const session = td.daemon['manager'].get(id)!;
    await eventually(() => session.getScreen().includes('ready'));
    // Feed the session's terminal directly so the host PTY cannot reflow the drawing.
    await session['renderer'].write('\x1bc' + page.map((row, i) =>
      [1, 2, 4].includes(i) ? row.padEnd(cols) : row + '\r\n').join(''));
    const url = '/sessions/' + id;
    const raw = await api(td.port, td.token, url + '/snapshot');
    expect(raw.body['screen']).toMatch(privateText);
    const snapshot = await api(td.port, td.token, url + '/snapshot?hideReasoning=1&lastLines=20');
    const wait = await api(td.port, td.token, url + '/wait?hideReasoning=1&text=Visible&timeout=3000');
    const find = await api(td.port, td.token, url + '/find?hideReasoning=1&pattern=.');
    const shot = await api(td.port, td.token, url + '/screenshot', { body: { hideReasoning: true } });
    for (const [call, reply] of Object.entries({ snapshot, wait, find, shot })) {
      expect.soft(reply.status, call).toBe(200);
      const body = JSON.stringify(reply.body);
      expect.soft(body, call).toContain('Visible sample');
      expect.soft(body, call).not.toMatch(privateText);
    }
    expect(wait.body['matched']).toBe(true);
    expect(covered).toEqual([2, 3, 5]);
  } finally {
    await td.stop();
  }
});
