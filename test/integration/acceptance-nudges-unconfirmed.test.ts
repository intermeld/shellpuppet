import { writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { line, station } from './acceptance-nudges.js';

async function unconfirmed() {
  const s = await station('acceptance-sticky');
  await s.paint();
  const id = await s.accepted('composer keeps the pasted line');
  const body = line(id);
  await expect.poll(s.bytes, { timeout: 12_000 }).toContain(body + '\r');
  // This PTY ignores Enter and continuously shows the exact line. The first
  // submit key cannot establish that the turn started or was queued.
  expect.soft(await s.state(id), 'unconsumed submit').toBe('waiting');
  const failures = () => s.audits('nudge-unconfirmed');
  await expect.poll(() => failures().length, { timeout: 10_000 }).toBe(1);
  const at = Date.parse(failures()[0]!.time);
  const atFailure = s.events().filter(event => event.at <= at).map(event => event.data).join('');
  expect(atFailure, 'initial submit and one retry before the audit').toBe(body + '\r\r');
  expect(await s.state(id)).toBe('waiting');
  return { s, id, body, failures };
}

it('8. retries only Enter on later scans, confirms once, and delivers the next message (#297)', async () => {
  const { s, id, body, failures } = await unconfirmed();
  // Keep ignoring submits through a later scan, then accept the next one.
  await expect.poll(s.bytes, { timeout: 12_000 }).toContain(body + '\r\r\r');
  writeFileSync(s.input + '.consume', '');
  await expect.poll(() => s.state(id), { timeout: 12_000 }).toBe('nudged');
  const recovered = s.bytes();
  expect(recovered.slice(0, body.length)).toBe(body);
  expect(recovered.slice(body.length)).toMatch(/^\r{4,}$/u);
  expect(failures()).toHaveLength(1);
  const next = await s.accepted('after recovery');
  await s.typed(recovered + line(next) + '\r');
  expect(failures()).toHaveLength(1);
});

it('8. leaves the person-edited line in place across later scans', async () => {
  const s = await station('acceptance-sticky');
  await s.paint();
  const body = line(await s.accepted('edit the unconsumed line'));
  await expect.poll(s.bytes, { timeout: 12_000 }).toContain(body + '\r');
  await expect.poll(s.screen).toContain(body);
  const viewer = await s.viewer();
  viewer.send('!');
  await expect.poll(s.screen, { timeout: 12_000 }).toContain(body + '!');
  const before = s.bytes();
  expect(before.slice(0, body.length)).toBe(body);
  expect(before.slice(body.length)).toMatch(/^\r+!$/u);
  const next = await s.accepted('waiting behind the edited line');
  await delay(11_000);
  expect(s.bytes(), 'no resubmit, erase or second body after the edit').toBe(before);
  expect(await s.screen()).toContain(body + '!');
  expect(await s.state(next)).toBe('waiting');
});
