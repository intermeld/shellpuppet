import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createAuditor } from '../../src/daemon/audit.js';
import { api, makeTempHome, startTestDaemon } from './helpers.js';

it('audits each unauthenticated restart preparation once without claiming a credential', async () => {
  const home = makeTempHome('shellpuppet-prepare-refusal-');
  const td = await startTestDaemon({ home, audit: createAuditor(home) });
  const path = '/daemon/prepare-restart';
  try {
    const body = { instanceId: 'untrusted', cancel: false };
    const headers = { 'x-shellpuppet-actor': 'daemon' };
    expect((await api(td.port, null, path, { body, headers })).status).toBe(401);
    expect((await api(td.port, 'invalid', path + '?unused=value', { body, headers })).status).toBe(401);
    expect((await api(td.port, null, path, { body, headers: { cookie: 'sp_dash=invalid' } })).status).toBe(401);
    expect((await api(td.port, td.token, path, { body, headers: { 'x-shellpuppet-actor': 'cli' } })).status).toBe(409);

    const records = readFileSync(join(home, 'audit.log'), 'utf8').trim().split('\n')
      .map(line => JSON.parse(line) as { time: string; action: string; meta?: { path?: string } })
      .filter(row => row.meta?.path === path || row.action === 'dashboard-prepare-restart');
    const refusal = (actor: string) => ({ time: expect.any(String) as unknown, actor, action: 'refuse',
      meta: { method: 'POST', path, reason: 'unauthenticated' } });
    expect(records.slice(0, 3)).toEqual([
      refusal('client'), refusal('client'), refusal('dashboard'),
    ]);
    expect(records).toHaveLength(4);
    expect(records[3]).toMatchObject({ actor: 'cli', credential: 'client', action: 'dashboard-prepare-restart',
      meta: { action: 'refused' } });
  } finally { await td.stop(); }
}, 60_000);
