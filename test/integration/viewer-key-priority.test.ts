import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { api, connectWs, eventually, makeTempHome, startTestDaemon } from './helpers.js';
import { startNudgeDaemon } from './nudge-fixture.js';
import { recordedSession } from './recorded-nudge.js';

it('reports explicit keys and a numbered answer as withheld while the reader keeps failing', async () => {
  const td = await startTestDaemon();
  const f = recordedSession('grok');
  try {
    vi.spyOn(td.daemon['manager'], 'get').mockReturnValue(f.session);
    vi.spyOn(f.session['agentModule']!.nudge!, 'inputProof').mockImplementation(() => { throw new Error('read failed'); });
    await f.session.write('x', { humanInput: true });
    f.paint('reasoning/grok-permission-box');
    await f.session.snapshot();
    f.session['viewerEdit']!.at -= 12_000;
    f.session['recentInputUntil'] = 0;
    const path = '/sessions/' + f.session.id;
    for (const key of ['down', 'enter', 'ctrl+j', 'ctrl+m']) {
      const response = await api(td.port, td.token, path + '/key', { body: { key } });
      expect.soft(response.status).toBe(409);
      expect.soft(response.body).toMatchObject({ outcome: 'withheld', reason: 'draft', acceptedChars: 0 });
    }
    const typed = await api(td.port, td.token, path + '/input', { body: { data: '2' }, headers: { 'x-shellpuppet-submit': 'off' } });
    expect(typed.body).toMatchObject({ outcome: 'withheld', reason: 'draft', bytes: 0 });
    expect(f.writes).toEqual(['x']);
  } finally {
    vi.restoreAllMocks();
    await td.stop();
  }
});

it('keeps both viewers’ keys ahead of an HTTP type while the input box redraws', async () => {
  const home = makeTempHome('viewer-key-priority-');
  const td = await startNudgeDaemon({ home }, { recipient: 'delayed' });
  let first: Awaited<ReturnType<typeof connectWs>> | undefined;
  let second: Awaited<ReturnType<typeof connectWs>> | undefined;
  try {
    const launched = await td.launch('recipient');
    expect(launched.status).toBe(200);
    const id = String(launched.body['id']);
    const input = join(home, 'recipient.input');
    first = await connectWs(td.port, id, td.token);
    second = await connectWs(td.port, id, td.token);
    first.ws.send('a');
    await eventually(() => existsSync(input) && readFileSync(input, 'utf8') === 'a');
    second.ws.send('b');
    await eventually(() => readFileSync(input, 'utf8') === 'ab');
    const typed = api(td.port, td.token, `/sessions/${id}/input`, {
      body: { data: 'automatic' }, headers: { 'x-shellpuppet-submit': 'off' },
    });
    await delay(100);
    expect(readFileSync(input, 'utf8')).toBe('ab');
    const reply = await typed;
    expect(reply.status).toBe(200);
    expect(reply.body['bytes']).toBe(0);
    expect(readFileSync(input, 'utf8')).toBe('ab');
  } finally {
    first?.close();
    second?.close();
    await td.stop();
  }
}, 45_000);

it('withholds an HTTP key when a viewer frame arrives during its redraw wait', async () => {
  const home = makeTempHome('viewer-key-call-priority-');
  const td = await startNudgeDaemon({ home }, { recipient: 'unpainted' });
  let viewer: Awaited<ReturnType<typeof connectWs>> | undefined;
  try {
    const launched = await td.launch('recipient');
    expect(launched.status).toBe(200);
    const id = String(launched.body['id']);
    const input = join(home, 'recipient.input');
    const session = td.daemon['manager'].get(id)!;
    viewer = await connectWs(td.port, id, td.token);
    viewer.ws.send('x');
    await eventually(() => existsSync(input) && readFileSync(input, 'utf8') === 'x');
    const key = api(td.port, td.token, `/sessions/${id}/key`, { body: { key: 'up' } });
    await eventually(() => session['viewerRedrawWaiters'].size === 1, 2_000, 5);
    await delay(80);
    expect(readFileSync(input, 'utf8')).toBe('x');
    viewer.ws.send('y');
    await eventually(() => readFileSync(input, 'utf8') === 'xy');
    const reply = await key;
    expect(reply.status).toBe(409);
    expect(reply.body).toMatchObject({ outcome: 'withheld', reason: 'other-input-arrived', acceptedChars: 0 });
    expect(readFileSync(input, 'utf8')).toBe('xy');
  } finally {
    viewer?.close();
    await td.stop();
  }
}, 45_000);
