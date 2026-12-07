import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it } from 'vitest';
import { auditLogPath, createAuditor } from '../../src/daemon/audit.js';
import { registerTools } from '../../src/mcp/tools.js';
import { api, eventually, makeTempHome, startTestDaemon } from './helpers.js';
import { nudgeExitArgs, stopNudgeFixtures } from './nudge-fixture.js';

it('returns the peer ruling before one live permission notice after several unanswered inbox nudges', async () => {
  const home = makeTempHome();
  const td = await startTestDaemon({ home, promptScanIntervalMs: 120000, messaging: { enabled: true,
    allow: ['parent-child', { group: 'peers', members: ['parent', 'chair'] }] } });
  const server = new McpServer({ name: 'test', version: '1' });
  const client = new Client({ name: 'reader', version: '1' });
  try {
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).not.toBe(true);
      return (result.content as { text: string }[]).map(item => item.text).join('\n');
    };
    const claim = async (name: string) => {
      const res = await api(td.port, td.token, '/messages/claims', { body: { name } });
      expect(res.status).toBe(201);
      return { 'x-shellpuppet-claim': String(res.body.claimId), 'x-shellpuppet-claim-secret': String(res.body.secret) };
    };
    const parent = await claim('parent'), chair = await claim('chair');
    registerTools(server, { home, autoStart: false, claim: parent['x-shellpuppet-claim'] + ':' + parent['x-shellpuppet-claim-secret'] });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b); await client.connect(a);
    const program = `process.stdin.setRawMode(true);let n=0;
      function draw(){process.stdout.write('\\x1b[2J\\x1b[H  ┃  △ Permission required\\r\\n  ┃  $ inspect file-'+(++n)+'\\r\\n  ┃   Allow once   Reject')}
      process.stdin.on('data',draw);draw()`;
    const child = await api(td.port, td.token, '/sessions', { headers: parent, body: {
      command: process.execPath, cwd: home, openViewer: false, shell: false, agent: 'opencode', args: [...nudgeExitArgs, '-e', program],
    } });
    expect(child.status).toBe(200);
    const session = td.daemon['manager'].get(String(child.body.id))!;
    for (let stage = 1; stage <= 5; stage++) {
      if (stage > 1) await session.write('y');
      await eventually(() => session.getScreen().includes('file-' + stage));
      await td.daemon['scanForPromptStalls']();
    }
    expect((await api(td.port, td.token, '/messages', { headers: chair, body: { to: 'parent', text: 'Chair ruling' } })).status).toBe(201);
    const waiting = await call('session_wait_message', { timeoutMs: 0 });
    expect(waiting).toContain('Chair ruling');
    expect(waiting).toContain('1 live notice');
    const limited = await call('session_inbox', { limit: 1, markRead: false });
    expect(limited).toContain('Chair ruling');
    expect(limited).toContain('1 live notice');
    expect(limited).not.toContain('Daemon parent notice');
    const inbox = await call('session_inbox');
    expect(inbox).toContain('1 live notice');
    expect(inbox.match(/Daemon parent notice for episode/g)).toHaveLength(1);
    expect(inbox.indexOf('Chair ruling')).toBeLessThan(inbox.indexOf('Daemon parent notice'));
    expect(await call('session_inbox')).toBe('Inbox empty.');
    const history = td.daemon['mailbox'].outbox(session.id);
    expect(history.map(m => m.state)).toEqual(['withdrawn', 'withdrawn', 'withdrawn', 'withdrawn', 'read']);
  } finally {
    await client.close(); await server.close(); await stopNudgeFixtures(td);
  }
}, 90000);

it('retains withdrawal across restart after the first shutdown audit write fails', async () => {
  const home = makeTempHome();
  const options = { home, audit: createAuditor(home), messaging: { enabled: true, allow: ['parent-child' as const] } };
  const first = await startTestDaemon(options);
  let current = first;
  try {
    const box = first.daemon['mailbox'];
    const parent = box.claim('parent');
    const headers = { 'x-shellpuppet-claim': parent.claimId, 'x-shellpuppet-claim-secret': parent.secret };
    const started = await api(first.port, first.token, '/sessions', { headers, body: { command: process.execPath,
      args: ['-e', "process.stdout.write('Proceed? [y/n]');process.stdin.resume()"], shell: false, openViewer: false, cwd: home } });
    expect(started.status).toBe(200);
    await eventually(async () => {
      await first.daemon['scanForPromptStalls']();
      return box.inbox(parent.claimId, { markRead: false }).length === 1;
    });
    const [notice] = box.inbox(parent.claimId, { markRead: false });
    const append = first.daemon['appendNoticeAudit']!;
    let failed = false;
    first.daemon['appendNoticeAudit'] = (...args) => {
      if (!failed && args[3]?.outcome === 'withdrawn') {
        failed = true;
        throw new Error('Temporary audit write failure');
      }
      append(...args);
    };
    await first.daemon.stop({ restart: true });
    expect(failed).toBe(true);
    current = await startTestDaemon(options);
    expect(current.daemon['mailbox'].log()).toEqual([]);
    const rows = readFileSync(auditLogPath(home), 'utf8').trim().split('\n')
      .map(row => JSON.parse(row) as { action: string; meta?: Record<string, unknown> });
    expect(rows.filter(row => row.action === 'parent-notice').map(row => row.meta)).toContainEqual(expect.objectContaining({
      messageId: notice!.id, instance: first.daemon['instanceId'], outcome: 'withdrawn', reason: 'daemon-stopped',
    }));
  } finally { await current.stop(); }
}, 90000);
