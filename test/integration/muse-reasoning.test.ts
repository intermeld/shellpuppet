import { expect, it, onTestFinished } from 'vitest';
import { musePermission } from '../fixtures/musePermission.js';
import { api, eventually, startTestDaemon } from './helpers.js';

it('keeps the same full-width Muse approval across filtered reads', async () => {
  const cols = 112;
  const menu = ['── Voice input (Alt+V to start) '.padEnd(cols, '─'),
    ...musePermission(cols, 'inspect sample.txt', 'sample.txt'), '─'.repeat(cols)];
  const page = ['◆ Private', '  detail', ...menu];
  let covered: readonly number[] | undefined;
  const td = await startTestDaemon({
    viewer: { browserPath: process.execPath },
    capture: options => {
      covered = options.hiddenRows;
      return Promise.resolve({ png: Buffer.from('sample'), width: 800, height: 600, rows: page });
    },
  });
  onTestFinished(td.stop);
  const started = await api(td.port, td.token, '/sessions', { body: {
    agent: 'muse', cols, rows: 24, command: process.execPath, shell: false,
    args: ['-e', 'console.log("ready"); setInterval(() => {}, 500)'],
  } });
  expect(started.status).toBe(200);
  const id = String(started.body['id']);
  const session = td.daemon['manager'].get(id)!;
  await eventually(() => session.getScreen().includes('ready'));
  // Bypass host PTY reflow so xterm sees one continuous run from the thought.
  await session['renderer'].write('\x1bc\x1b[38;2;103;108;116m' + page[0]!.padEnd(cols) +
    '\x1b[0m' + page.slice(1).map(row => row.padEnd(cols)).join(''));
  const read = (path: string) => api(td.port, td.token, '/sessions/' + id + path);
  const list = async (hide: boolean) => {
    const reply = await api(td.port, td.token, '/sessions?waitingOnly=1&hideReasoning=' + String(hide));
    return (reply.body['sessions'] as { id: string; question?: string; options?: string[] }[])[0];
  };
  await eventually(async () => (await list(false))?.id === id, 15_000);
  const listed = (await list(false))!;
  expect(listed.question).toBe(menu[1]);
  const hidden = await list(true);
  expect(hidden?.id).toBe(id);
  expect(hidden?.question).toBeUndefined();
  expect(hidden?.options).toBeUndefined();
  const snapshot = await read('/snapshot?hideReasoning=1&lastLines=4');
  const wait = await read('/wait?hideReasoning=1&prompt=1&timeout=5000');
  const find = await read('/find?hideReasoning=1&pattern=sample.txt');
  const shot = await api(td.port, td.token, '/sessions/' + id + '/screenshot', { body: { hideReasoning: true } });
  for (const reply of [snapshot, wait, find, shot]) {
    expect.soft(reply.status).toBe(200);
    expect.soft(JSON.stringify(reply.body)).not.toContain('Private');
    expect.soft(JSON.stringify(reply.body)).toContain('inspect sample.txt');
  }
  expect(wait.body).toMatchObject({ reason: 'prompt', prompt: {
    question: listed.question, options: listed.options, selectedOption: 0,
  } });
  expect(snapshot.body['lastLines']).toEqual(menu.slice(-4));
  expect(find.body['matches']).toEqual((await read('/find?pattern=sample.txt')).body['matches']);
  expect(covered).toEqual([0, 1]);
});
