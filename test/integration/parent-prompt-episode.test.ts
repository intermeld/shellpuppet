import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { api, claimFixtureParent, eventually, repoRoot, startTestDaemon, type TestDaemon } from './helpers.js';

let td: TestDaemon;
let time: number;
afterEach(async () => { await td?.stop(); });

async function start(agent: 'claude' | 'opencode') {
  time = 1000;
  td = await startTestDaemon({ now: () => time, monotonicNow: () => time, promptScanIntervalMs: 300_000,
    messaging: { enabled: true, allow: ['parent-child'] } });
  td.daemon['notices'].configure(1);
  const headers = await claimFixtureParent(td.port, td.token);
  const child = await api(td.port, td.token, '/sessions', { headers, body: { agent, shell: false, command: process.execPath,
    args: [path.join(repoRoot, 'test', 'fixtures', 'episode-prompt.mjs'), agent], cols: 112, rows: 26, cwd: td.home } });
  expect(child.status).toBe(200);
  const id = String(child.body.id);
  const session = td.daemon['manager'].get(id)!;
  const scan = () => td.daemon['scanForPromptStalls']();
  const history = () => td.daemon['mailbox'].log({ participantId: headers['x-shellpuppet-claim'] });
  const age = async () => {
    const list = await api(td.port, td.token, '/sessions?waitingOnly=true');
    return (list.body.sessions as { id: string; waitingMs: number }[]).find(row => row.id === id)?.waitingMs;
  };
  await eventually(async () => { await scan(); return history().length === 1; });
  return { id, session, scan, history, age };
}

it('opens one new Claude trust episode per width change that redraws a hard break', async () => {
  const { id, session, scan, history, age } = await start('claude');
  const first = history()[0]!.notice!.episode!;
  const expected = [['first', first], ['reminder', first]];
  const notices = () => history().map(m => [m.notice?.phase, m.notice?.episode]);
  time += 60_000;
  await scan();
  td.daemon['notices'].tick();
  expect(notices()).toEqual(expected);
  expect(await age()).toBe(60_000);

  for (const [step, cols] of [83, 112].entries()) {
    time += 5000;
    const resize = await api(td.port, td.token, '/sessions/' + id + '/resize', { body: { cols, rows: 26 } });
    expect(resize.status).toBe(200);
    const text = cols === 83 ? 'folder?\n Review the files' : 'folder? Review the files';
    await eventually(() => session.getScreen().includes(text));
    await scan();
    expect(td.daemon['promptStates'].get(id)).toMatchObject({ since: 1000, alerted: true });
    expected.push(['first', first + step + 1]);
    expect(notices()).toEqual(expected);
    expect(await age()).toBe(0);

    time += 5000;
    await scan();
    td.daemon['notices'].tick();
    expect(notices()).toEqual(expected);
    expect(await age()).toBe(5000);
  }
});

it('keeps one OpenCode permission episode through a minute of changing footer frames', async () => {
  const { session, scan, history, age } = await start('opencode');
  const episode = history()[0]!.notice!.episode;
  for (let i = 0; i < 13; i++) {
    const footer = session.getScreen().split('\n').at(-1);
    await eventually(() => session.getScreen().split('\n').at(-1) !== footer);
    time += 5000;
    await scan();
    td.daemon['notices'].tick();
  }
  expect({ age: await age(), history: history().map(m => [m.notice?.phase, m.notice?.episode]) })
    .toEqual({ age: 65_000, history: [['first', episode], ['reminder', episode]] });
});
