import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { api, connectWs, eventually } from './helpers.js';
import { echoBeforeSubmit, mailFixture } from './nudge-fixture.js';

it.each([['codex-hidden', 0], ['codex-visible', 0], ['codex-visible', 320]] as const)(
  'holds mail during the input guard across an unrelated Codex turn (%s, %i ms)', async (mode, wait) => {
    const f = await mailFixture(mode);
    const path = '/sessions/' + f.session.id;
    await f.session.resize(194, 101); // Dimensions of the recorded independent turn.
    const personal = 'unfinished personal text';
    await api(f.td.port, f.td.token, path + '/input', { body: { data: personal }, headers: { 'x-shellpuppet-submit': 'off' } });
    if (wait) await delay(wait);
    const requestedAt = Date.now();
    const result = await api(f.td.port, f.td.token, path + '/key', { body: { key: 'enter' } });
    writeFileSync(f.file + '.busy', '');
    await eventually(() => f.session.getScreen().includes('esc to interrupt'));
    writeFileSync(f.file + '.idle', '');
    await eventually(() => f.session['pendingComposerVerdict']().ready);
    const mail = await f.send();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(requestedAt + 2_000);
    try { await f.tick(); } finally { clock.mockRestore(); }
    expect(f.input()).toBe(personal + '\r');
    expect(existsSync(f.file + '.consumed')).toBe(false);
    expect(f.td.daemon['mailbox'].inbox(f.session.id, { markRead: false })).toMatchObject([{ id: mail.id, state: 'waiting' }]);
    expect(result.body).toMatchObject({ ok: true, key: 'enter' });
  }, 45_000);

it.each(['\r', '\x15'])('delivers after a person submits or clears their draft with %j', async key => {
  const f = await mailFixture('editor');
  echoBeforeSubmit(f.session);
  await f.session.write('my draft');
  await eventually(() => f.session.nudgeReadyWithLine('my draft'));
  const mail = await f.send();
  await f.tick();
  expect(f.input()).toBe('my draft');
  await f.session.write(key);
  await eventually(async () => { await f.tick(); return f.audit('nudge').length === 1; }, 5000);
  expect(f.audit('nudge').map(entry => entry.meta.messageIds)).toEqual([[mail.id]]);
  expect(f.input()).toBe('my draft' + key + mail.line + '\r');
}, 45_000);

it('applies a person’s typing after the nudge has been submitted', async () => {
  const f = await mailFixture('editor');
  echoBeforeSubmit(f.session);
  const mail = await f.send();
  const delivering = f.confirmed(mail.id);
  await eventually(() => f.input() === mail.line, 5000, 5);
  await Promise.all([f.session.write('my reply'), delivering]);
  await eventually(() => f.session.nudgeReadyWithLine('my reply'));
  expect(f.input()).toBe(mail.line + '\rmy reply');
  expect(f.audit('nudge').map(entry => entry.meta.messageIds)).toEqual([[mail.id]]);
}, 45_000);

it.each([
  { name: 'short draft', typed: 'my reply' },
  { name: 'wrapped ASCII', typed: 'x'.repeat(329) },
  { name: 'wrapped Unicode', typed: 'λ'.repeat(160) },
  { name: 'viewer Backspace', typed: 'my replyx\x7f' },
])('delivers mail after the Codex input guard expires for $name', async ({ name, typed }) => {
  const f = await mailFixture('codex-echo');
  echoBeforeSubmit(f.session);
  const path = '/sessions/' + f.session.id;
  if (name === 'viewer Backspace') {
    const viewer = await connectWs(f.td.port, f.session.id, f.td.token);
    try {
      viewer.ws.send('my replyx');
      await eventually(() => f.session.nudgeReadyWithLine('my replyx'));
      viewer.ws.send('\x7f');
      await eventually(() => f.session.nudgeReadyWithLine('my reply'));
    } finally { viewer.close(); }
  } else {
    await api(f.td.port, f.td.token, path + '/input', { body: { data: typed }, headers: { 'x-shellpuppet-submit': 'off' } });
    await eventually(() => f.session.getScreen().includes('? for shortcuts'));
  }
  const requestedAt = Date.now();
  await api(f.td.port, f.td.token, path + '/key', { body: { key: 'enter' } });
  await eventually(() => f.session.getScreen().includes('esc to interrupt'));
  writeFileSync(f.file + '.idle', '');
  await eventually(() => f.session.getScreen().includes('• Done'));
  if (name === 'wrapped Unicode') {
    const rows = f.session.getScreen().split('\n').filter(row => row.includes('λ'));
    expect(rows).toHaveLength(2);
    expect(rows.join('').match(/λ/gu)).toHaveLength(typed.length);
  }
  const mail = await f.send();
  const now = Date.now;
  // The guard starts inside the key handler, between the request and its reply.
  const clock = vi.spyOn(Date, 'now').mockReturnValue(requestedAt + 9_999);
  try {
    await f.tick();
    expect(f.input()).toBe(typed + '\r');
    expect(f.td.daemon['mailbox'].inbox(f.session.id, { markRead: false })).toMatchObject([{ id: mail.id, state: 'waiting' }]);
    clock.mockImplementation(() => now() + 10_001);
    await f.confirmed(mail.id);
  } finally { clock.mockRestore(); }
  expect(f.td.daemon['mailbox'].inbox(f.session.id, { markRead: false })).toMatchObject([{ id: mail.id, state: 'nudged' }]);
  await expect.poll(f.input).toBe(typed + '\r' + mail.line + '\r');
}, 45_000);
