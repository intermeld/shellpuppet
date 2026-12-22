import { join } from 'node:path';
import { expect, it } from 'vitest';
import { api, repoRoot, startTestDaemon } from './helpers.js';

it('tells the parent once when MiMo refuses a turn with the cursor below the editor', async () => {
  const td = await startTestDaemon({ messaging: { enabled: true, allow: ['parent-child'] } });
  try {
    const claim = await api(td.port, td.token, '/messages/claims', { body: { name: 'supervisor' } });
    expect(claim.status).toBe(201);
    const headers = { 'x-shellpuppet-claim': String(claim.body.claimId), 'x-shellpuppet-claim-secret': String(claim.body.secret) };
    const start = await api(td.port, td.token, '/sessions', { headers, body: {
      command: process.execPath, args: [join(repoRoot, 'test/fixtures/stalled-screen.mjs'), '--responsive'],
      shell: false, agent: 'mimo', cols: 120, rows: 30, openViewer: false,
    } });
    expect(start.status).toBe(200);
    const id = String(start.body.id);
    const wait = await api(td.port, td.token, '/sessions/' + id + '/wait?stalled=true&timeout=10000');
    expect(wait.body).toMatchObject({ matched: true, stalled: { reason: 'provider-refused' } });
    const inbox = await api(td.port, td.token, '/messages/inbox?markRead=false', { headers });
    expect(inbox.body.messages).toMatchObject([{ from: { id }, notice: { kind: 'stalled', phase: 'first' } }]);
    expect(JSON.stringify(inbox.body.messages)).not.toContain('content safety filter');
  } finally { await td.stop(); }
});
