import path from 'node:path';
import type { IPty } from 'node-pty';
import { afterEach, expect, it } from 'vitest';
import { hiddenMarker, hideReasoning, signatureFor } from '../../src/core/reasoning.js';
import type { SessionDeps } from '../../src/core/session.js';
import { api, claimFixtureParent, connectWs, eventually, repoRoot, startTestDaemon, type TestDaemon } from './helpers.js';
import { completedClaudeTurn } from '../fixtures/claudeDraft.js';
import { longMusePermission, musePermission } from '../fixtures/musePermission.js';

let td: TestDaemon;
let time: number;
afterEach(async () => { await td?.stop(); });

type Agent = 'claude' | 'opencode' | 'muse';

async function start(agent: Agent, pty?: IPty, initiallyWaiting = true) {
  time = 1000;
  td = await startTestDaemon({ now: () => time, monotonicNow: () => time, promptScanIntervalMs: 300_000,
    messaging: { enabled: true, allow: ['parent-child'] } });
  if (pty) {
    const manager = td.daemon['manager'] as unknown as { sessionDeps: SessionDeps };
    manager.sessionDeps = { ...manager.sessionDeps, platform: 'linux', spawn: () => pty,
      treeKiller: () => Promise.resolve(null) };
  }
  td.daemon['notices'].configure(1);
  const headers = await claimFixtureParent(td.port, td.token);
  const child = await api(td.port, td.token, '/sessions', { headers, body: { agent, shell: false, command: process.execPath,
    args: [path.join(repoRoot, 'test', 'fixtures', 'episode-prompt.mjs'), agent],
    cols: pty?.cols ?? 112, rows: pty?.rows ?? 26, cwd: td.home } });
  expect(child.status).toBe(200);
  const id = String(child.body.id);
  const session = td.daemon['manager'].get(id)!;
  const scan = () => td.daemon['scanForPromptStalls']();
  const history = () => td.daemon['mailbox'].log({ participantId: headers['x-shellpuppet-claim'] });
  const age = async () => {
    const list = await api(td.port, td.token, '/sessions?waitingOnly=true');
    return (list.body.sessions as { id: string; waitingMs: number }[]).find(row => row.id === id)?.waitingMs;
  };
  if (initiallyWaiting) await eventually(async () => { await scan(); return history().length === 1; });
  return { id, session, scan, history, age };
}

async function startPermission(agent: Agent, initiallyWaiting = true) {
  const original = ['inspect', 'sample.txt'];
  let output: (data: string) => void = () => {};
  const paint = (command: readonly string[] | null) => {
    const rows = command === null ? [] : agent === 'opencode'
      ? ['  ┃  △ Permission required', ...command.map(row => '  ┃  ' + row), '  ┃   Allow once   Always allow   Reject']
      : agent === 'muse'
        ? ['── Voice input (Alt+V to start) ──', 'Would you like to run the following command?',
          ...command.map(row => '  ' + row), '⟩ 1. Yes, proceed (y)', '  2. No, and tell Muse Code what to do differently (esc)']
        : [' Bash command', '', ...command.map(row => '   ' + row), '', ' Do you want to proceed?',
          ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel'];
    output('\x1b[2J\x1b[H' + rows.join('\r\n'));
  };
  const pty = {
    pid: 99_999_999, cols: 80, rows: 24, process: 'synthetic', handleFlowControl: false,
    onData: (fn: (data: string) => void) => {
      output = fn;
      const ready = agent === 'muse' ? '── Voice input (Alt+V to start) ──\r\n❯ ' : 'Ready';
      queueMicrotask(() => initiallyWaiting ? paint(original) : output(ready));
      return { dispose() {} };
    },
    onExit: () => ({ dispose() {} }),
    resize(cols: number, rows: number) { Object.assign(this, { cols, rows }); },
    write() {}, clear() {}, kill() {}, pause() {}, resume() {},
  } satisfies IPty;
  const child = await start(agent, pty, initiallyWaiting);
  const wider = () => api(td.port, td.token, `/sessions/${child.id}/snapshot?wider=200x24&widerTimeout=500`);
  const grid = (cols: number) => eventually(() => child.session.cols === cols, 5000, 10, `grid width ${cols}`);
  return { ...child, original, paint, wider, grid };
}

it.each([80, 170])('keeps an idle Claude child ready while its draft grows at %i columns', async cols => {
  const draft = ['Add some blue flowers along the front.', 'Keep the taller plants near the wall.', 'Could we discuss the colours?'];
  let output: (data: string) => void = () => {};
  const paint = (lines: readonly string[]) => output('\x1b[2J\x1b[H' + completedClaudeTurn(cols, lines).join('\r\n'));
  const pty = {
    pid: 99_999_999, cols, rows: 24, process: 'synthetic', handleFlowControl: false,
    onData(fn: (data: string) => void) {
      output = fn;
      queueMicrotask(() => paint([]));
      return { dispose() {} };
    },
    onExit: () => ({ dispose() {} }),
    resize(cols: number, rows: number) { Object.assign(this, { cols, rows }); },
    write() {}, clear() {}, kill() {}, pause() {}, resume() {},
  } satisfies IPty;
  const { id, session, scan, history, age } = await start('claude', pty, false);
  const viewer = await connectWs(td.port, id, td.token);
  try {
    await eventually(() => session.getScreen().includes('auto mode on'));
    const ages: (number | undefined)[] = [];
    const readiness: boolean[] = [];
    for (let i = 0; i < draft.length; i++) {
      const input = session.reportInputRevision;
      viewer.ws.send(JSON.stringify({ type: 'input', data: draft[i] }));
      await eventually(() => session.reportInputRevision > input);
      paint(draft.slice(0, i + 1));
      await session.snapshot();
      time += 5000;
      await scan();
      ages.push(await age());
      readiness.push(session.summary().ready);
    }
    expect(history().map(m => [m.notice?.kind, m.notice?.phase, m.notice?.episode])).toEqual([]);
    expect(ages).toEqual([undefined, undefined, undefined]);
    expect(readiness).toEqual([true, true, true]);
    for (const hide of [0, 1]) {
      const waited = await api(td.port, td.token, `/sessions/${id}/wait?prompt=true&hideReasoning=${hide}&timeout=200`);
      expect(waited.body).toMatchObject({ matched: false, reason: 'timeout' });
    }
  } finally {
    viewer.close();
  }
});

it('keeps one Muse notice when a command containing a pointer is repainted and resized', async () => {
  const { id, session, scan, history, age } = await startPermission('muse', false);
  for (const [step, cols] of [80, 80, 112, 129].entries()) {
    if (cols !== 80) {
      const resize = await api(td.port, td.token, '/sessions/' + id + '/resize', { body: { cols, rows: 24 } });
      expect(resize.status).toBe(200);
    }
    const rows = ['── Voice input (Alt+V to start) '.padEnd(cols, '─'), 'Would you like to run the following command?',
      '  $ inspect', '    ❯ 1. sample', '⟩ 1. Run (y)', '  2. Stop (esc)', '─'.repeat(cols)];
    const screen = step === 0 ? rows.join('\r\n') : rows.map(row => row.padEnd(cols)).join('');
    await session['renderer'].write('\x1b[2J\x1b[H' + screen);
    time += 5000;
    await scan();
    expect(history().map(m => [m.notice?.phase, m.notice?.kind])).toEqual([['first', 'permission']]);
  }
  expect(await age()).toBe(15_000);
});

it('keeps one Muse wait through resizes until the text behind a command bar changes', async () => {
  const { session, scan, history, age } = await startPermission('muse', false);
  const paint = async (cols: number, body: string, continuous: boolean) => {
    const menu = musePermission(cols, 'inspect ' + 'x'.repeat(68) + ' <<EOF');
    menu.splice(menu.indexOf('  Stage 1/2'), 0, '  │ ❯ 1. sample', '  │   2. No', '  │ ────────────', '  │ ' + body, '  │ EOF');
    const rows = ['◆ Private', '── Voice input (Alt+V to start) '.padEnd(cols, '─'), ...menu, '─'.repeat(cols)];
    const painted = rows.map(row => continuous ? row.padEnd(cols) : row);
    painted[0] = '\x1b[38;2;103;108;116m' + painted[0] + '\x1b[0m';
    painted[2] = '\x1b[1m' + painted[2] + '\x1b[0m';
    await session['renderer'].write('\x1b[2J\x1b[H' + painted.join(continuous ? '' : '\r\n'));
    const visible = hideReasoning(session['renderer'].styledLines().lines, signatureFor('muse')!)!;
    expect(visible.lines).toEqual([hiddenMarker(1), ...rows.slice(1)]);
    time += 2000;
    await scan();
  };
  for (const [step, cols] of [80, 112, 129, 80, 129, 112, 80].entries()) {
    if (step) {
      await session.resize(cols, 24);
      await scan();
      expect(await age()).toBe((step - 1) * 2000);
    }
    await paint(cols, 'first line', step % 2 === 1);
    expect(history().map(m => [m.notice?.phase, m.notice?.kind])).toEqual([['first', 'permission']]);
    expect(await age()).toBe(step * 2000);
  }
  await session.resize(129, 24);
  await paint(129, 'first  line', false);
  expect(history().map(m => m.notice?.phase)).toEqual(['first', 'first']);
  expect(await age()).toBe(0);
});

it('keeps one parent notice when Muse moves a word and its space to the next row', async () => {
  const { session, scan, history, age } = await startPermission('muse', false);
  const paint = async (cols: 80 | 112 | 129, padded: boolean, word = 'blue boat') => {
    const rows = longMusePermission(cols).map(row => row.replace('blue boat', word));
    const lines = padded ? rows.map(row => row.padEnd(cols)) : rows;
    lines[1] = '\x1b[1m' + lines[1] + '\x1b[0m';
    await session['renderer'].write('\x1b[2J\x1b[H' + lines.join('\r\n'));
    time += 2000;
    await scan();
  };
  const widths = [80, 112, 129, 80, 129, 112, 80] as const;
  for (const [i, cols] of widths.entries()) {
    if (i) {
      await session.resize(cols, 24);
      await scan();
      expect(await age()).toBe((i - 1) * 2000);
    }
    await paint(cols, i % 2 === 1);
    expect(history().map(m => m.notice?.phase)).toEqual(['first']);
    expect(await age()).toBe(i * 2000);
  }
  await session.resize(112, 24);
  await paint(112, true, 'blue  boat');
  expect(history().map(m => m.notice?.phase)).toEqual(['first', 'first']);
  expect(await age()).toBe(0);
});

it('reports a new Muse permission by the deadline while a wider resize stays queued', async () => {
  const { session, paint, wider, scan, history } = await startPermission('muse', false);
  expect(history()).toHaveLength(0);
  let release = (): void => undefined;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  session['submissionsQueued']++;
  session['writeChain'] = blocked;
  const pending = wider();
  try {
    await eventually(() => session['writeChain'] !== blocked, 5000, 10, 'wider resize queued behind submit');
    expect(session.cols).toBe(80);
    paint(['$ node --version']);
    time += 5000;
    await scan();
    const atDeadline = history().map(m => [m.notice?.phase, m.notice?.kind]);
    time += 1000;
    await scan();
    expect(session.cols).toBe(80);
    expect(atDeadline).toEqual([['first', 'permission']]);
    expect(history()).toHaveLength(1);
  } finally {
    session['submissionsQueued']--;
    release();
    await pending;
  }
  expect(await pending).toMatchObject({ status: 200, body: { cols: 200, restored: true } });
  expect(session.cols).toBe(80);
});

it('reports a new OpenCode permission within five seconds while wider reads continue', async () => {
  const { session, original, paint, wider, grid, scan, history } = await startPermission('opencode', false);
  const began = time;
  expect(history()).toHaveLength(0);
  for (let read = 0; read < 20; read++) {
    const pending = wider();
    await grid(200);
    paint([original.join(' ')]);
    expect(await pending).toMatchObject({ status: 200, body: { cols: 200, restored: true } });
    expect(session.cols).toBe(80);
    paint(original);
    time += 850;
    await scan();
    if (time - began >= 5000) {
      expect(history().map(m => [m.notice?.phase, m.withdrawalReason])).toEqual([['first', undefined]]);
    } else expect(history()).toHaveLength(0);
  }
  time += 1000;
  await scan();
  expect(history().map(m => [m.notice?.phase, m.withdrawalReason])).toEqual([['first', undefined]]);
});

it('scans after the read that crosses the deadline before letting the next read grow', async () => {
  const { original, paint, wider, grid, scan, history } = await startPermission('opencode', false);
  const pending = wider();
  await grid(200);
  paint([original.join(' ')]);
  time += 5000;
  await scan();
  expect(history()).toHaveLength(0);
  expect(await pending).toMatchObject({ status: 200, body: { restored: true } });
  paint(original);

  const next = wider();
  await grid(200);
  const observedBeforeGrowth = history().map(m => [m.notice?.phase, m.withdrawalReason]);
  expect(await next).toMatchObject({ status: 200, body: { restored: true } });
  expect(observedBeforeGrowth).toEqual([['first', undefined]]);
});

it('gives a wide drawing exposed by restore one settle window at the deadline', async () => {
  const { original, paint, wider, grid, scan, history, age } = await startPermission('opencode');
  const first = history()[0]!.notice!.episode;
  const pending = wider();
  await grid(200);
  paint([original.join(' ')]);
  time += 5000;
  expect(await pending).toMatchObject({ status: 200, body: { restored: true } });
  await scan();
  expect(history().map(m => [m.notice?.phase, m.notice?.episode, m.withdrawalReason]))
    .toEqual([['first', first, undefined]]);

  paint(original);
  await scan();
  expect(history().map(m => [m.notice?.phase, m.notice?.episode, m.withdrawalReason]))
    .toEqual([['first', first, undefined]]);
  expect(await age()).toBe(5000);
});

it.each(['opencode', 'claude'] as const)('keeps one %s permission notice through ten wider reads', async agent => {
  const { session, original, paint, wider, grid, scan, history, age } = await startPermission(agent);
  const first = history()[0]!.notice!.episode;
  for (let read = 0; read < 10; read++) {
    time += 1000;
    const pending = wider();
    await grid(200);
    paint(read === 0 ? null : [original.join(' ')]);
    await session.snapshot();
    td.daemon['refreshWaitingReport'](session);
    await scan();
    if (read === 0) {
      time += 1100;
      await scan();
    }
    await grid(80);
    // The restore may expose either a blank or the old wide drawing before the TUI repaints.
    paint(read % 2 === 0 ? null : [original.join(' ')]);
    await scan();
    paint(original);
    expect(await pending).toMatchObject({ status: 200, body: { cols: 200, restored: true } });
    await scan();
  }
  time += 1000;
  await scan();
  expect(history().map(m => [m.notice?.phase, m.notice?.episode, m.withdrawalReason]))
    .toEqual([['first', first, undefined]]);
  expect(await age()).toBe(12_100);
});

it('keeps one permission notice through a viewer bounce from 80 to 83 and back', async () => {
  const { id, original, paint, scan, history, age } = await startPermission('opencode');
  const first = history()[0]!.notice!.episode;
  const viewer = await connectWs(td.port, id, td.token);
  try {
    await viewer.waitForControl(frame => frame['type'] === 'geometry' && frame['cols'] === 80);
    for (const cols of [83, 80]) {
      time += 100;
      const received = viewer.controls().length;
      viewer.ws.send(JSON.stringify({ type: 'resize', cols, rows: 24, take: true }));
      await eventually(() => viewer.controls().slice(received).some(frame => frame['type'] === 'geometry' && frame['cols'] === cols));
      paint(cols === 83 ? [original.join(' ')] : original);
      await scan();
    }
    time += 1100;
    await scan();
    expect(history().map(m => [m.notice?.phase, m.notice?.episode])).toEqual([['first', first]]);
    expect(await age()).toBe(1300);
  } finally {
    viewer.close();
  }
});

it('counts external column changes towards the same prompt scan deadline', async () => {
  const { id, original, paint, scan, history } = await startPermission('opencode', false);
  const began = time;
  const viewer = await connectWs(td.port, id, td.token);
  try {
    await viewer.waitForControl(frame => frame['type'] === 'geometry' && frame['cols'] === 80);
    for (const cols of [83, 80, 83, 80, 83, 80]) {
      const received = viewer.controls().length;
      viewer.ws.send(JSON.stringify({ type: 'resize', cols, rows: 24, take: true }));
      await eventually(() => viewer.controls().slice(received).some(frame => frame['type'] === 'geometry' && frame['cols'] === cols));
      paint(original);
      time += 900;
      await scan();
      expect(history()).toHaveLength(time - began >= 5000 ? 1 : 0);
    }
    expect(history()[0]!.notice?.phase).toBe('first');
  } finally {
    viewer.close();
  }
});

it.each(['during', 'after'] as const)('reports a different decision painted %s a wider read', async when => {
  const { original, paint, wider, grid, scan, history, age } = await startPermission('opencode');
  const first = history()[0]!.notice!.episode!;
  const replacement = ['inspect', 'replacement.txt'];
  time += 1000;
  const pending = wider();
  await grid(200);
  paint([(when === 'during' ? replacement : original).join(' ')]);
  await scan();
  await grid(80);
  paint(when === 'during' ? replacement : original);
  expect(await pending).toMatchObject({ status: 200, body: { restored: true } });
  if (when === 'after') paint(replacement);
  time += 1000;
  await scan();
  expect(history().map(m => [m.notice?.phase, m.notice?.episode, m.withdrawalReason]))
    .toEqual([['first', first, 'episode-replaced'], ['first', first + 1, undefined]]);
  expect(await age()).toBe(0);
});

it('keeps the Claude trust episode and reminder clock through lasting viewer resizes', async () => {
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
    time += 1000;
    await scan();
    expect(td.daemon['promptStates'].get(id)).toMatchObject({ since: 1000, alerted: true });
    expect(notices()).toEqual(expected);
    expect(await age()).toBe(66_000 + step * 11_000);

    time += 5000;
    await scan();
    td.daemon['notices'].tick();
    expect(notices()).toEqual(expected);
    expect(await age()).toBe(71_000 + step * 11_000);
  }
});

it('keeps one OpenCode permission episode through a minute of changing footer frames', async () => {
  const { id, session, scan, history, age } = await start('opencode');
  const episode = history()[0]!.notice!.episode;
  for (let i = 0; i < 13; i++) {
    const footer = session.getScreen().split('\n').at(-1);
    await eventually(() => session.getScreen().split('\n').at(-1) !== footer);
    time += 5000;
    // A scan can land halfway through a repaint. The daemon looks again
    // within a second, so do the same before the clock moves on.
    await eventually(async () => { await scan(); return td.daemon['waitingReports'].get(id)?.missing === false; });
    td.daemon['notices'].tick();
  }
  expect({ age: await age(), history: history().map(m => [m.notice?.phase, m.notice?.episode]) })
    .toEqual({ age: 65_000, history: [['first', episode], ['reminder', episode]] });
});
