import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { api, eventually } from './helpers.js';
import { mailFixture } from './nudge-fixture.js';

it.each([['codex-hidden', 0], ['codex-visible', 0], ['codex-visible', 320]] as const)(
  'protects buffered personal input across an unrelated turn (%s, %i ms)', async (mode, wait) => {
    const f = await mailFixture(mode);
    const path = '/sessions/' + f.session.id;
    await f.session.resize(194, 101); // Dimensions of the recorded independent turn.
    const personal = 'unfinished personal text';
    await api(f.td.port, f.td.token, path + '/input', { body: { data: personal }, headers: { 'x-shellpuppet-submit': 'off' } });
    if (wait) await delay(wait);
    const result = await api(f.td.port, f.td.token, path + '/key', { body: { key: 'enter' } });
    writeFileSync(f.file + '.busy', '');
    await eventually(() => f.session.getScreen().includes('esc to interrupt'));
    writeFileSync(f.file + '.idle', '');
    await eventually(() => f.session['pendingComposerVerdict']().ready);
    await delay(1650); // The idle screen now qualifies for delivery apart from the person's input.
    const mail = await f.send();
    await f.tick();
    const later = Date.now() + 10_001;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    try { await f.tick(); } finally { clock.mockRestore(); }
    expect(f.input()).toBe(personal + '\r');
    expect(existsSync(f.file + '.consumed')).toBe(false);
    expect(f.td.daemon['mailbox'].inbox(f.session.id, { markRead: false })).toMatchObject([{ id: mail.id, state: 'waiting' }]);
    expect(result.body).toMatchObject({ ok: true, key: 'enter' });
  }, 45_000);

it.each(['\r', '\x15'])('delivers after a person submits or clears their draft with %j', async key => {
  const f = await mailFixture('editor');
  await f.session.write('my draft');
  await eventually(() => f.session.nudgeReadyWithLine('my draft'));
  const mail = await f.send();
  await f.tick();
  expect(f.input()).toBe('my draft');
  await f.session.write(key);
  await eventually(async () => { await f.tick(); return f.audit('nudge').length === 1; }, 5000);
  expect(f.input()).toBe('my draft' + key + mail.line + '\r');
}, 45_000);

it('applies a person’s typing after the nudge has been submitted', async () => {
  const f = await mailFixture('editor');
  const mail = await f.send();
  const delivering = f.tick();
  await eventually(() => f.input() === mail.line, 5000, 5);
  await Promise.all([f.session.write('my reply'), delivering]);
  await eventually(() => f.session.nudgeReadyWithLine('my reply'));
  expect(f.input()).toBe(mail.line + '\rmy reply');
  expect(f.audit('nudge').map(entry => entry.meta.messageIds)).toEqual([[mail.id]]);
}, 45_000);

it.each(['my reply', 'x'.repeat(329)])('delivers mail after Codex echoes the complete submitted turn', async personal => {
  const f = await mailFixture('codex-echo');
  const path = '/sessions/' + f.session.id;
  await api(f.td.port, f.td.token, path + '/input', { body: { data: personal }, headers: { 'x-shellpuppet-submit': 'off' } });
  await eventually(() => f.session.nudgeReadyWithLine(personal));
  await api(f.td.port, f.td.token, path + '/key', { body: { key: 'enter' } });
  await eventually(() => f.session.getScreen().includes('esc to interrupt'));
  writeFileSync(f.file + '.idle', '');
  await eventually(() => f.session.getScreen().includes('• Done'));
  const mail = await f.send();
  const scan = Date.now() + 3_000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(scan);
  try { await f.tick(); } finally { clock.mockRestore(); }
  expect(f.td.daemon['mailbox'].inbox(f.session.id, { markRead: false })).toMatchObject([{ id: mail.id, state: 'nudged' }]);
  expect(f.input()).toBe(personal + '\r' + mail.line + '\r');
}, 45_000);
