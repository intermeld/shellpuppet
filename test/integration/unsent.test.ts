import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { IPty } from 'node-pty';
import { expect, it, onTestFinished, vi } from 'vitest';
import { buildNudge } from '../../src/core/mailbox.js';
import { NULL_LOGGER } from '../../src/core/types.js';
import type { FeedFrame } from '../../src/daemon/sessionFeed.js';
import { findBrowser } from '../../src/daemon/viewerLauncher.js';
import { captureDashboard } from './dashboardCapture.js';
import { api, claimFixtureParent, connectWs, eventually, repoRoot, startTestDaemon } from './helpers.js';
import { frame } from './nudge-frame.js';

const body = 'Private task for the green team';

it('reports an idle real terminal with messaging off and clears when the programme accepts Enter', async () => {
  let now = 1000;
  const td = await startTestDaemon({ promptScanIntervalMs: 300_000, monotonicNow: () => now });
  onTestFinished(() => td.stop());
  const received = join(td.home, 'received');
  const start = await api(td.port, td.token, '/sessions', { body: { command: process.execPath,
    args: [join(repoRoot, 'test/fixtures/opencode-composer.mjs'), received], agent: 'opencode',
    cwd: td.home, shell: false, openViewer: false, cols: 80, rows: 24 } });
  expect(start.status).toBe(200);
  const id = String(start.body.id);
  const session = td.daemon['manager'].get(id)!;
  await eventually(() => session['pendingComposerVerdict']().ready, 20_000);
  const path = '/sessions/' + id;
  const list = async () => (await api(td.port, td.token, '/sessions?waitingOnly=true')).body.sessions;
  await api(td.port, td.token, path + '/input', { body: { data: body } });
  await eventually(async () => {
    const { screen, cursor } = await session.snapshot();
    return screen.includes(body) && cursor.x === 5 + body.length && cursor.y === 2;
  });
  await td.daemon['scanForPromptStalls']();
  now += 30_000;
  await td.daemon['scanForPromptStalls']();
  expect(await list()).toMatchObject([{ id, unsentMs: 30_000 }]);
  expect(td.daemon['mailbox'].log()).toEqual([]);
  expect(readFileSync(received, 'utf8')).toBe(body);
  await api(td.port, td.token, path + '/key', { body: { key: 'enter' } });
  await eventually(async () => (await list() as unknown[]).length === 0);
  expect(readFileSync(received, 'utf8')).toBe(body + '\r');
});

async function station() {
  let time = 1000, dashboard = '';
  const records: unknown[] = [];
  const record = (...args: unknown[]) => { records.push(args); };
  const td = await startTestDaemon({ promptScanIntervalMs: 300_000, monotonicNow: () => time,
    messaging: { enabled: true, allow: ['parent-child'] },
    audit: { captureContent: true, record, recordRequired: record },
    logger: { ...NULL_LOGGER, info: record, warn: record, error: record, debug: record },
    launcher: url => { dashboard = url; return Promise.resolve({ launched: true, mode: 'isolated-app' }); } });
  onTestFinished(() => td.stop());
  const { daemon, port, token } = td;
  const headers = await claimFixtureParent(port, token);
  const parent = headers['x-shellpuppet-claim']!;
  const writes: string[] = [];
  let output!: (data: string) => void;
  let exit!: (event: { exitCode: number }) => void;
  const draw = (text: string) => output(frame('muse', 100, 'word', text));
  const pty = {
    pid: 99_999_999, cols: 100, rows: 24, process: 'fixture', handleFlowControl: false,
    onData(listener) { output = listener; queueMicrotask(() => draw('')); return { dispose() {} }; },
    onExit(listener) { exit = listener; return { dispose() {} }; },
    write(data) { writes.push(data.toString()); if (data.toString() === body) draw(body); },
    resize() {}, clear() {}, kill() {}, pause() {}, resume() {},
  } satisfies IPty;
  Object.assign(daemon['manager']['sessionDeps'], { platform: 'linux', spawn: () => pty, treeKiller: () => Promise.resolve(null) });
  const frames: FeedFrame[] = [];
  onTestFinished(daemon.subscribeDashboardFeed(event => frames.push(event)));
  const started = await api(port, token, '/sessions', { headers, body: { command: process.execPath,
    shell: false, agent: 'muse', cols: 100, rows: 24, hold: true, openViewer: false, cwd: td.home } });
  expect(started.status).toBe(200);
  const id = String(started.body.id);
  const session = daemon['manager'].get(id)!;
  await session.snapshot();
  const scan = async (ms: number) => { time += ms; await daemon['scanForPromptStalls'](); };
  const list = async (query = '') => (await api(port, token, '/sessions' + query)).body.sessions;
  const type = async (legacy = false) => {
    const result = await api(port, token, '/sessions/' + id + '/input', {
      body: { data: body }, headers: legacy ? {} : { 'x-shellpuppet-submit': 'off' } });
    expect(result.status).toBe(200);
    await session.snapshot();
    return result.body;
  };
  return { ...td, records, writes, id, frames, session, draw, scan, list, type, url: () => dashboard,
    end: () => exit({ exitCode: 0 }), history: () => daemon['mailbox'].log({ participantId: parent }),
    enter: () => api(port, token, '/sessions/' + id + '/key', { body: { key: 'enter' } }) };
}

it('lists an ignored Enter, sends one private notice across repaints and withdraws it on viewer input', async () => {
  const f = await station();
  expect(await f.type()).toMatchObject({ outcome: 'not-requested' });
  await f.scan(2000);
  expect((await f.enter()).status).toBe(200);
  await f.scan(27_999);
  expect(await f.list('?waitingOnly=1')).toEqual([]);
  expect(f.history()).toEqual([]);
  await f.scan(1);
  const row = { id: f.id, unsent: true, unsentMs: 30_000 };
  const read = vi.spyOn(f.session['renderer'], 'styledLines');
  const full = await f.list();
  const waiting = await f.list('?waitingOnly=1&hideReasoning=1');
  expect(read).not.toHaveBeenCalled();
  read.mockRestore();
  expect(full).toMatchObject([row]);
  expect(waiting).toMatchObject([{ ...row, waitingMs: 30_000 }]);
  expect((await api(f.port, f.token, '/sessions/wait?prompt=true&now=true')).body.sessions).toEqual([]);
  expect(f.history()).toMatchObject([{ state: 'waiting', notice: { kind: 'unsent', phase: 'first' } }]);
  expect(buildNudge(f.history())).toContain('unsent');
  const events = f.frames.length;
  f.draw(body);
  await f.scan(61_000);
  f.daemon['notices'].configure(1);
  expect(f.history()).toHaveLength(1);
  expect(f.frames).toHaveLength(events);
  expect(f.frames.at(-1)).toMatchObject({ type: 'session-updated', changed: ['unsent'], session: { unsent: true } });
  expect(JSON.stringify(f.frames)).not.toContain('unsentMs');
  expect(await f.list('?waitingOnly=1&unchangedForMinutes=1')).toMatchObject([{ unsentMs: 91_000 }]);
  expect(f.writes).toEqual([body, '\r']);
  const viewer = await connectWs(f.port, f.id, f.token);
  try {
    viewer.ws.send('x');
    await eventually(() => f.writes.includes('x'));
    expect(await f.list('?waitingOnly=1')).toEqual([]);
    expect(f.history()).toMatchObject([{ state: 'withdrawn' }]);
    expect(f.frames.filter(event => event.type === 'session-updated' && event.changed.includes('unsent'))).toHaveLength(2);
    expect(JSON.stringify([full, waiting, f.frames, f.history(), f.records])).not.toContain(body);
  } finally { viewer.close(); }
});

it('keeps legacy input and waiting rows usable and shows the age in CLI and MCP', async () => {
  const f = await station();
  const reply = await f.type(true);
  expect(reply).not.toHaveProperty('outcome');
  await f.scan(32_000);
  // A client that knows only the original compact row can still read its age.
  const [old] = await f.list('?waitingOnly=true') as { id: string; label: string; waitingMs: number }[];
  expect(old?.id).toBe(f.id);
  expect(old?.waitingMs).toBe(32_000);
  const env = { ...process.env, SHELLPUPPET_HOME: f.home };
  const client = new Client({ name: 'list-test', version: '1' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [join(repoRoot, 'dist/mcp/index.js')], env, stderr: 'pipe',
    }));
    for (const waitingOnly of [true, false]) {
      const cli = await promisify(execFile)(process.execPath, [join(repoRoot, 'dist/cli/index.js'), 'list',
        ...(waitingOnly ? ['--waiting'] : [])], { env, windowsHide: true });
      const tool = await client.callTool({ name: 'terminal_list', arguments: { waitingOnly } });
      for (const text of [cli.stdout, JSON.stringify(tool.content)]) {
        expect(text).toContain('UNSENT 32s');
        expect(text).not.toContain(body);
      }
    }
  } finally { await client.close(); }
  f.draw('');
  await f.session.snapshot();
  expect(await f.list('?waitingOnly=1')).toEqual([]);
  await f.type();
  await f.scan(30_000);
  expect(f.history()).toHaveLength(2);
  f.end();
  expect(await f.list('?waitingOnly=1')).toEqual([]);
  expect(f.history().map(entry => entry.state)).toEqual(['withdrawn', 'withdrawn']);
}, 120_000);

it('rechecks the box when messaging resumes and yields to a question', async () => {
  const f = await station();
  const box = f.daemon['mailbox'];
  box.configure(false, () => true, new Set());
  await f.type();
  await f.scan(30_000);
  expect(await f.list()).toMatchObject([{ unsent: true }]);
  expect(f.history()).toEqual([]);
  box.configure(true, () => true, new Set());
  f.daemon['notices'].configure(1);
  expect(f.history()).toMatchObject([{ notice: { kind: 'unsent', phase: 'first' } }]);
  await f.session['renderer'].write('\x1b[2J\x1b[HContinue? [y/n]');
  await f.scan(1000);
  const waiting = await f.list('?waitingOnly=1') as { question?: string }[];
  expect(waiting[0]?.question).toContain('Continue?');
  expect(JSON.stringify(waiting)).not.toContain('unsent');
  expect(f.history()).toMatchObject([{ state: 'withdrawn' }, { notice: { kind: 'prompt' } }]);
});

it('shows and clears the unsent badge in the dashboard', async context => {
  const browser = await findBrowser();
  if (!browser) return context.skip();
  const f = await station();
  await f.type();
  await f.scan(30_000);
  expect(await f.list('?waitingOnly=1')).toMatchObject([{ unsent: true }]);
  await api(f.port, f.token, '/dashboard/open', { body: {} });
  const badge = `document.querySelector('[data-session="${f.id}"] .badge')?.textContent`;
  const result = await captureDashboard({ browser, viewerUrl: f.url(), width: 1100, height: 700, drive: true,
    probeOnly: true, timeoutMs: 60_000, probe: badge + " === '● Unsent text' ? true : null",
    interact: async page => {
      f.draw('');
      await eventually(async () => await page.evaluate(badge) === '');
      return 'cleared';
    } });
  expect(result.probe).toBe('cleared');
}, 120_000);
