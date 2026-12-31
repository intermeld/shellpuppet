import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildNudge } from '../../src/core/mailbox.js';
import { NUDGE_SUBMIT_DELAY_MS } from '../../src/core/session.js';
import { createAuditor, auditLogPath } from '../../src/daemon/audit.js';
import { createFileLogger } from '../../src/daemon/logger.js';
import { api, connectWs, eventually, hasContent, makeTempHome } from './helpers.js';
import { echoBeforeSubmit, startNudgeDaemon } from './nudge-fixture.js';
import { recordedSession } from './recorded-nudge.js';

it('keeps MiMo mail waiting when a text redraw leaves the cursor on the footer', async () => {
  const capture = new URL('../fixtures/nudge/mimo-after-draft.ansi', import.meta.url);
  const f = recordedSession('mimo', { cols: 96, rows: 31 });
  f.bytes(fs.readFileSync(capture, 'utf8'));
  await f.session.snapshot();
  const draft = 'draft words not sent';
  const view = f.session['nudgeView']();
  const input = view.rows.findIndex(row => row.includes(draft));
  expect(input).toBeGreaterThan(0);
  expect(view.cursor.y).toBe(input);
  // The captured cursor is on the line but short of its end.
  expect(view.cursor.x).toBeLessThan(view.rows[input]!.length);
  expect(f.session.nudgeReadyWithLine(draft)).toBe(false);
  const rows = fs.readFileSync(new URL('mimo-after-draft.txt', capture), 'utf8').trimEnd().split(/\r?\n/u);
  expect(view.rows.slice(0, rows.length)).toEqual(rows);
  rows[input] = '  ┃';
  f.bytes('\x1b[2J\x1b[H' + rows.join('\r\n'));
  await f.session.snapshot();
  expect(f.session['nudgeView']().cursor.y).toBe(rows.length - 1);
  await f.deliver();
  expect(f.writes).toEqual([]);
});

it.each([
  { agent: 'mimo', stalled: false }, { agent: 'mimo', stalled: true },
  { agent: 'grok', stalled: false }, { agent: 'grok', stalled: true },
] as const)('submits the notice once in the recorded $agent composer (stalled: $stalled)', async ({ agent, stalled }) => {
  const fixture = (file: string) => fs.readFileSync(new URL(`../fixtures/nudge/${file}.txt`, import.meta.url), 'utf8')
    .trimEnd().split(/\r?\n/u);
  const paint = (body: string) => {
    const grok = agent === 'grok';
    const rows = fixture(grok ? (body ? 'grok-after-draft' : 'grok-after-empty') : 'mimo-after-draft');
    const input = rows.findIndex(row => grok ? row.startsWith('  │ > ') : row.includes('draft words not sent'));
    const width = grok ? rows[input]!.lastIndexOf('│') - 6 : rows.find(row => row.includes('╹▀'))!.length - 5;
    const lines: string[] = [];
    for (let offset = 0; offset < Math.max(1, body.length); offset += width) {
      const chunk = body.slice(offset, offset + width);
      lines.push(grok ? (offset === 0 ? '  │ > ' : '  │   ') + chunk.padEnd(width) + '│' : ('  ┃  ' + chunk).trimEnd());
    }
    rows.splice(input, 1, ...lines);
    // Plain rows omit the cursor movement. Paint a focused echo for both editors.
    const x = (grok ? 6 : 5) + body.length - (lines.length - 1) * width;
    const caret = `\x1b[${input + lines.length};${x + 1}H`;
    return { rows, caret };
  };
  const empty = paint('').rows;
  const f = recordedSession(agent, { cols: Math.max(...empty.map(row => row.length)) + 1, rows: empty.length + 4 });
  const draw = (body: string) => {
    const { rows, caret } = paint(body);
    f.bytes('\x1b[2J\x1b[H' + rows.join('\r\n') + caret);
  };
  f.observed.write = data => {
    draw(data === '\r' ? '' : data);
    // Hold the whole process past the time allowed for the echo.
    if (stalled && data !== '\r') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
  };
  draw('');
  await f.settle();
  const permission = { kind: 'permission', phase: 'first' } as const;
  const entries = agent === 'mimo' ? [{ id: 'm1', from: { id: 's3', name: 'child' }, notice: permission }] :
    [{ id: 'm1', from: { id: 's2', name: 'X' } }, { id: 'm2', from: { id: 's3', name: 'Y' }, notice: permission }];
  const ids = entries.map(entry => entry.id);
  const line = buildNudge(entries);
  const deliver = () => f.session.deliverMailNudge({ line, ids }, () => f.session.lastChangeAt() + 2000);
  let result = await deliver();
  if (stalled) {
    expect(result.outcome).toBe('wait');
    expect(f.writes).toEqual([line]);
  }
  // A slow machine can also use up that time. The next scan then sends Enter for the same line.
  await eventually(async () => {
    if (result.outcome === 'wait') result = await deliver();
    return result.outcome !== 'wait';
  });
  expect(result).toMatchObject({ outcome: 'sent', ids });
  expect(f.writes).toEqual([line, '\r']);
});

describe('fixed message nudges through a real terminal', () => {
  it('delivers a nudge while a viewer forwards a continuing mouse-report flood', async () => {
    const home = makeTempHome('nudge-mouse-flood-');
    const td = await startNudgeDaemon({ home, audit: createAuditor(home), promptScanIntervalMs: 30_000,
      messaging: { enabled: true, allow: [{ group: 'peers', members: ['sender'], roles: ['chair'] }],
        nudgeIntervalMs: 60_000 } }, { recipient: 'mouse-ready' });
    let flood: ReturnType<typeof setInterval> | undefined;
    let viewer: Awaited<ReturnType<typeof connectWs>> | undefined;
    try {
      const input = path.join(home, 'recipient.input');
      const started = await td.launch('recipient');
      expect(started.status).toBe(200);
      const id = String(started.body['id']);
      const session = td.daemon['manager'].get(id)!;
      viewer = await connectWs(td.port, id, td.token);
      await eventually(() => session.nudgeReady(Date.now()), 10_000);
      const mouse = '\x1b[<35;12;7M';
      let reports = 0;
      flood = setInterval(() => { viewer?.ws.send(mouse); reports++; }, 16);
      await eventually(() => reports >= 12 && fs.existsSync(input) &&
        fs.readFileSync(input, 'utf8').includes(mouse), 5_000);
      const claim = await api(td.port, td.token, '/messages/claims', { body: { name: 'sender' } });
      const headers = { 'x-shellpuppet-claim': String(claim.body['claimId']),
        'x-shellpuppet-claim-secret': String(claim.body['secret']) };
      const sent = await api(td.port, td.token, '/messages', { body: { to: 'recipient', text: 'notice' }, headers });
      expect(sent.status).toBe(201);
      const line = buildNudge([{ id: String(sent.body['id']), from: {
        id: String(claim.body['claimId']), name: 'sender' } }]);
      const scheduler = td.daemon['nudges'];
      let scanTime = Date.now();
      vi.spyOn(scheduler['options'], 'now').mockImplementation(() => scanTime);
      await eventually(async () => {
        await scheduler.tick();
        if (session.hasUnconfirmedMail) scanTime += 60_000;
        return td.daemon['mailbox'].inbox(id, { markRead: false }).some(m => m.id === sent.body['id'] && m.state === 'nudged');
      });
      const outbox = await api(td.port, td.token, '/messages/outbox', { headers });
      expect(outbox.body['messages']).toMatchObject([{ id: sent.body['id'], state: 'nudged' }]);
      expect(reports).toBeGreaterThan(12);
      expect(fs.readFileSync(input, 'utf8')).toContain(`${line}\r`);
      const audit = fs.readFileSync(auditLogPath(home), 'utf8').split('\n').filter(Boolean)
        .map(row => JSON.parse(row) as { action: string; actor: string; session?: string; credential?: string });
      expect(audit.some(entry => entry.session === id && entry.action === 'report' && entry.actor === 'client')).toBe(true);
      expect(audit.some(entry => entry.session === id && entry.action === 'input' && entry.actor === 'client')).toBe(false);
      expect(audit.some(entry => entry.session === id && entry.action === 'nudge-typed' &&
        entry.actor === 'daemon' && entry.credential === 'daemon')).toBe(true);
    } finally {
      if (flood !== undefined) clearInterval(flood);
      viewer?.close();
      await td.stop();
    }
  }, 45_000);

  it('types once only to an idle covered session and records a text-free audit', async () => {
    const messaging = { enabled: true, allow: [{ group: 'peers',
      members: ['sender', 'outside'], roles: ['chair' as const] }], nudgeIntervalMs: 1_000 };
    const home = makeTempHome('nudge-delivery-', { audit: { captureContent: true } });
    const logFile = path.join(home, 'daemon.log');
    let elapsed = 0;
    const td = await startNudgeDaemon({ home, logger: createFileLogger(logFile),
      now: () => Date.now() + elapsed,
      audit: createAuditor(home, { captureContent: true }), promptScanIntervalMs: 250,
      messaging }, { ready: 'ready', draft: 'draft', shell: 'shell' });

    try {
      const files = (name: string) => ({ input: path.join(home, `${name}.input`),
        signal: path.join(home, `${name}.read`) });
      const started = new Map<string, string>();
      for (const name of ['ready', 'draft', 'shell']) {
        const response = await td.launch(name);
        expect(response.status).toBe(200);
        started.set(name, String(response.body['id']));
      }
      const claim = await api(td.port, td.token, '/messages/claims', { body: { name: 'sender' } });
      expect(claim.status).toBe(201);
      const headers = { 'x-shellpuppet-claim': String(claim.body['claimId']),
        'x-shellpuppet-claim-secret': String(claim.body['secret']) };
      const outside = await api(td.port, td.token, '/messages/claims', { body: { name: 'outside' } });
      expect(outside.status).toBe(201);
      const sent = new Map<string, string>();
      const sendStatuses: { send: string; status: number; body: Record<string, unknown> }[] = [];
      const expectSend = (send: string, response: Awaited<ReturnType<typeof api>>) => {
        sendStatuses.push({ send, status: response.status,
          body: response.status === 201 ? { id: response.body['id'] } : response.body });
        expect(response.status, JSON.stringify({ sendStatuses, claim: {
          present: td.daemon['mailbox'].participant(String(claim.body['claimId'])) !== undefined,
          expired: td.daemon['mailbox'].claimExpired(String(claim.body['claimId'])),
        }, messagingEnabled: td.daemon['reload']?.state.messaging.enabled,
        reload: td.daemon['reload']?.status, elapsed })).toBe(201);
      };
      const ready = td.daemon['manager'].get(started.get('ready')!)!;
      echoBeforeSubmit(ready);
      const readyPty = ready['pty'];
      const write = readyPty.write.bind(readyPty);
      const writes: { data: string | Buffer; at: number }[] = [];
      vi.spyOn(readyPty, 'write').mockImplementation(data => {
        writes.push({ data, at: performance.now() });
        write(data);
      });
      const marker = 'private-message-body-91b4';
      for (const name of started.keys()) {
        const response = await api(td.port, td.token, '/messages', { body: { to: name, text: marker }, headers });
        expectSend(name, response);
        sent.set(name, String(response.body['id']));
      }
      const outsideMessage = await api(td.port, td.token, '/messages', {
        body: { to: 'outside', text: marker }, headers });
      expectSend('outside', outsideMessage);
      const outbox = async () => (await api(td.port, td.token, '/messages/outbox', { headers }))
        .body['messages'] as { id: string; state: string }[];
      await eventually(async () => (await outbox()).find((entry) => entry.id === sent.get('ready'))?.state === 'nudged',
        15_000);
      const expected = buildNudge([{ id: sent.get('ready')!, from: { id: String(claim.body['claimId']), name: 'sender' } }]);
      await eventually(() => fs.existsSync(files('ready').input) &&
        fs.readFileSync(files('ready').input, 'utf8') === `${expected}\r`);
      expect(fs.readFileSync(files('ready').input, 'utf8')).toBe(`${expected}\r`);
      expect(writes.map(event => event.data)).toEqual([expected, '\r']);
      // Measure the minimum paste delay at the daemon's writes, before PTY buffering.
      // Enter can come later while the daemon waits for the composer to paint the draft.
      expect(writes[1]!.at - writes[0]!.at).toBeGreaterThanOrEqual(NUDGE_SUBMIT_DELAY_MS - 5);
      expect((await outbox()).filter((entry) => entry.state === 'nudged')).toHaveLength(1);
      expect((await outbox()).find((entry) => entry.id === outsideMessage.body['id'])?.state).toBe('waiting');
      const second = await api(td.port, td.token, '/messages', {
        body: { to: 'ready', text: marker }, headers });
      expectSend('ready again', second);
      const secondLine = buildNudge([
        { id: String(second.body['id']), from: { id: String(claim.body['claimId']), name: 'sender' } },
      ]);
      await eventually(() => fs.readFileSync(files('ready').input, 'utf8') === `${expected}\r${secondLine}\r`, 10_000);
      await eventually(async () => (await outbox()).find(entry => entry.id === second.body['id'])?.state === 'nudged');
      elapsed += 2_000;
      await td.daemon['nudges'].tick();
      expect(writes.map(event => event.data)).toEqual([expected, '\r', secondLine, '\r']);
      expect(fs.readFileSync(files('ready').input, 'utf8')).toBe(`${expected}\r${secondLine}\r`);
      expect((await outbox()).find((entry) => entry.id === second.body['id'])?.state).toBe('nudged');
      expect(fs.existsSync(files('draft').input)).toBe(false);
      expect(fs.existsSync(files('shell').input)).toBe(false);
      fs.writeFileSync(files('ready').signal, 'read');
      await eventually(async () => (await outbox()).find((entry) => entry.id === sent.get('ready'))?.state === 'read');
      expect((await outbox()).find((entry) => entry.id === second.body['id'])?.state).toBe('read');
      // The fixture writes its result after the read marks the messages read.
      await eventually(() => hasContent(`${files('ready').signal}.result`));
      expect(fs.readFileSync(`${files('ready').signal}.result`, 'utf8')).toContain(marker);
      // A transient failed config read must not turn off this test's file-backed messaging.
      td.daemon['reload']!.reject('Simulated configuration read failure.');
      await td.daemon['configWatcher']!.request();
      const third = await api(td.port, td.token, '/messages', {
        body: { to: 'ready', text: marker }, headers });
      expectSend('ready after read', third);
      await eventually(async () => (await outbox()).find((entry) => entry.id === third.body['id'])?.state === 'nudged');
      const next = buildNudge([{ id: String(third.body['id']), from: {
        id: String(claim.body['claimId']), name: 'sender' } }]);
      await eventually(() => fs.existsSync(files('ready').input) &&
        fs.readFileSync(files('ready').input, 'utf8') === `${expected}\r${secondLine}\r${next}\r`);
      expect(fs.readFileSync(files('ready').input, 'utf8')).toBe(`${expected}\r${secondLine}\r${next}\r`);
      expect((await api(td.port, td.token, `/sessions/${started.get('draft')!}`, { method: 'DELETE' })).status).toBe(200);
      await eventually(async () => (await outbox()).find((entry) => entry.id === sent.get('draft'))?.state === 'not-delivered');
      const audit = fs.readFileSync(auditLogPath(home), 'utf8');
      const nudges = audit.split('\n').filter(Boolean).map((line) => JSON.parse(line) as {
        actor: string; action: string; session?: string; meta?: { messageIds?: string[]; count?: number };
      }).filter((entry) => entry.action === 'nudge');
      expect(nudges).toHaveLength(3);
      expect(nudges[0]).toMatchObject({ actor: 'daemon', session: started.get('ready'),
        meta: { messageIds: [sent.get('ready')], count: 1 } });
      expect(nudges[1]).toMatchObject({ actor: 'daemon', session: started.get('ready'),
        meta: { messageIds: [second.body['id']], count: 1 } });
      expect(nudges[2]).toMatchObject({ actor: 'daemon', session: started.get('ready'),
        meta: { messageIds: [third.body['id']], count: 1 } });
      expect(audit).not.toContain(marker);
      expect(logFile && fs.readFileSync(logFile, 'utf8')).not.toContain(marker);
      expect(audit).not.toContain(expected);
    } finally { await td.stop(); }
  }, 90_000);
});
