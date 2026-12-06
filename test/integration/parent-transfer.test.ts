import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createAuditor } from '../../src/daemon/audit.js';
import { api, eventually, makeTempHome, startTestDaemon, type TestDaemon } from './helpers.js';

const home = makeTempHome(), finished = join(home, 'finished');
let td: TestDaemon, now = Date.now();
const program = "console.log('Continue with this item? [y/n]');setInterval(()=>{if(require('fs').existsSync(process.argv[1]))process.exit(0)},100)";

beforeAll(async () => {
  td = await startTestDaemon({ home, audit: createAuditor(home), now: () => now, monotonicNow: () => now,
    promptScanIntervalMs: 300000, messaging: { enabled: true, allow: ['parent-child'] } });
}, 60000);
afterAll(async () => {
  writeFileSync(finished, '');
  if (td) {
    try { await eventually(() => td.daemon.liveSessions === 0, 30000); } finally { await td.stop(); }
  }
}, 90000);

it('adopts and moves a waiting session with one feed update and one handover per revision', async () => {
  const start = async () => {
    const result = await api(td.port, td.token, '/sessions', { body: {
      command: process.execPath, args: ['-e', program, finished], cwd: home, shell: false, openViewer: false,
    } });
    expect(result.status).toBe(200);
    return String(result.body.id);
  };
  const first = await start(), child = await start(), next = await start();
  const instanceId = String((await api(td.port, td.token, '/sessions')).body.instanceId);
  const headers = (id: string) => ({ 'x-shellpuppet-session': id,
    'x-shellpuppet-session-token': td.daemon['manager']['identities'].get(id)!.token });
  const move = (id: string, operation: string, actor: string, args: Record<string, unknown>) =>
    api(td.port, td.token, '/sessions/' + id + '/' + operation, { headers: headers(actor), body: { instanceId, ...args } });
  const mail = (id: string) => td.daemon['mailbox'].inbox(id, { markRead: true });
  const changes: unknown[] = [];
  const off = td.daemon.subscribeDashboardFeed(frame => {
    if (frame.type === 'session-updated' && frame.session.id === child && frame.changed.includes('parent')) changes.push(frame.session);
  });
  try {
    await eventually(() => td.daemon['manager'].get(child)!.getScreen().includes('[y/n]'), 30000);
    await td.daemon['scanForPromptStalls']();
    const since = td.daemon['waitingReports'].get(child)!.since;
    now += 60000;
    const adopt = await move(child, 'adopt', first, { expectedParentRevision: 1, requestId: 'take' });
    const denied = await move(child, 'reassign', next, { parent: next });
    expect.soft(adopt.status).toBe(200);
    expect(denied.status).toBe(403);
    expect(adopt.body).toMatchObject({ session: child, parent: first, parentRevision: 2, instanceId });
    const adoptionMail = mail(first);
    expect(adoptionMail).toMatchObject([{ notice: { phase: 'handover', kind: 'prompt' } }]);
    expect(adoptionMail[0]?.text).toContain('waiting 1 min');
    expect((await move(first, 'adopt', child, {})).status).toBe(409);
    expect((await move(child, 'reassign', child, { parent: next })).status).toBe(403);
    expect((await move(child, 'reassign', first, { parent: next, expectedParentRevision: 1 })).status).toBe(409);
    const args = { parent: next, expectedParentRevision: 2, requestId: 'move' };
    now += 60000;
    const reassigned = await move(child, 'reassign', first, args);
    expect(reassigned.status).toBe(200);
    expect((await move(child, 'reassign', first, args))).toEqual(reassigned);
    expect((await move(child, 'reassign', first, { ...args, parent: first })).status).toBe(409);
    const row = { id: child, parent: next, parentStatus: 'parented', parentKind: 'session', parentRevision: 3 };
    expect(changes).toMatchObject([{ parent: first, parentRevision: 2 }, row]);
    expect((await api(td.port, td.token, '/sessions')).body.sessions).toContainEqual(expect.objectContaining(row));
    const transferMail = mail(next);
    expect(transferMail).toMatchObject([{ notice: { phase: 'handover', kind: 'prompt' } }]);
    expect(transferMail[0]?.text).toContain('waiting 2 min');
    now = since + 16 * 60000;
    td.daemon['notices'].tick();
    expect(mail(next)).toMatchObject([{ notice: { phase: 'reminder' } }]);
    expect(mail(first)).toEqual([]);
    const send = (actor: string) => api(td.port, td.token, '/messages', { headers: headers(actor), body: { to: child, text: 'Checking in' } });
    expect((await send(first)).status).toBe(403);
    expect((await send(next)).status).toBeLessThan(300);
    const audit = readFileSync(join(home, 'audit.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { action: string });
    expect(audit.filter(e => e.action === 'parent-adopted' || e.action === 'parent-reassigned')).toMatchObject([
      { session: child, meta: { actorId: first, former: null, parent: first, beforeRevision: 1, afterRevision: 2, requestId: 'take' } },
      { session: child, meta: { actorId: first, former: first, parent: next, beforeRevision: 2, afterRevision: 3, requestId: 'move' } },
    ]);
  } finally { off(); }
}, 120000);
