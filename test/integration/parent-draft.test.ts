import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Session } from '../../src/core/session.js';
import { buildNudge } from '../../src/core/mailbox.js';
import { api, eventually, makeTempHome, repoRoot, startTestDaemon } from './helpers.js';
import { echoBeforeSubmit, nudgeExitArgs, scansForNudge, stopNudgeFixtures } from './nudge-fixture.js';

it('preserves a typed draft and confirms one busy-queue wake-up for three generated parent notices', async () => {
  const home = makeTempHome(), input = join(home, 'received');
  const td = await startTestDaemon({ home, promptScanIntervalMs: 120000, messaging: { enabled: true, allow: ['parent-child'] } });
  try {
    const audit = vi.spyOn(td.daemon['audit'], 'record');
    const claim = await api(td.port, td.token, '/messages/claims', { body: { name: 'outer-' + randomUUID().slice(0, 8) } });
    const headers = { 'x-shellpuppet-claim': String(claim.body.claimId), 'x-shellpuppet-claim-secret': String(claim.body.secret) };
    const programme = { command: process.execPath, cwd: home, shell: false, openViewer: false };
    const root = await api(td.port, td.token, '/sessions', { headers, body: { ...programme, agent: 'opencode',
      args: [...nudgeExitArgs, join(repoRoot, 'test', 'fixtures', 'opencode-composer.mjs'), input, 'busy'] } });
    expect(root.status).toBe(200);
    const parent = td.daemon['manager'].get(String(root.body.id))!;
    await eventually(() => parent.getScreen().includes('Example Model'), 20000);
    const draft = 'generated draft ' + randomUUID().slice(0, 8);
    await parent.write(draft);
    await eventually(() => parent.getScreen().includes(draft), 15000);
    const source = (await api(td.port, td.token, '/sessions')).body.instanceId;
    const observed = typeof source === 'string' ? { ...headers, 'x-shellpuppet-expected-instance': source } : headers;
    const children: Session[] = [];
    for (let i = 0; i < 3; i++) {
      const child = await api(td.port, td.token, '/sessions', { headers: observed, body: { ...programme,
        label: 'child-' + randomUUID().slice(0, 6), parent: parent.id, args: [...nudgeExitArgs, '-e',
          "process.stdout.write('Generated decision? [y/n]');setInterval(()=>{},1000)"] } });
      expect(child.status).toBe(200);
      children.push(td.daemon['manager'].get(String(child.body.id))!);
    }
    await eventually(() => children.every(child => child.getScreen().includes('Generated decision?')), 20000);
    await td.daemon['scanForPromptStalls']();
    const unread = () => td.daemon['mailbox'].inbox(parent.id, { markRead: false });
    const entries = unread();
    expect(entries.map(m => m.notice?.phase)).toEqual(['first', 'first', 'first']);
    expect(existsSync(input) && readFileSync(input, 'utf8')).toBe(draft);
    await parent.write('\r');
    await eventually(() => !parent.getScreen().includes(draft), 15000);
    echoBeforeSubmit(parent);
    const scan = scansForNudge(td, parent);
    await eventually(async () => { await scan(); return unread().every(m => m.state === 'nudged'); }, 30000);
    expect(readFileSync(input, 'utf8')).toBe(draft + '\r' + buildNudge(entries) + '\r');
    const ids = entries.map(m => m.id);
    expect(audit.mock.calls.filter(([, action]) => action === 'nudge')).toEqual([
      ['daemon', 'nudge', parent.id, { messageIds: ids, count: 3, queued: true }, undefined, 'daemon'],
    ]);
    expect(td.daemon['mailbox'].inbox(parent.id).map(m => m.id)).toEqual(ids);
  } finally { await stopNudgeFixtures(td); }
}, 100000);
