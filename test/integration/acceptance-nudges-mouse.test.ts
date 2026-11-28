import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { line, station } from './acceptance-nudges.js';

it('4. delivers through mouse traffic and a click in the composer during paste (#269)', async () => {
  const s = await station();
  await s.paint();
  const viewer = await s.viewer();
  const move = '\x1b[<35;12;31M';
  const click = '\x1b[<0;12;31M';
  const flood = setInterval(() => viewer.send(move), 35);
  try {
    await expect.poll(() => s.audits('report').some(row => row.meta?.data === move), { timeout: 5000 }).toBe(true);
    const id = await s.accepted('click');
    await expect.poll(s.bytes, { timeout: 12_000, interval: 5 }).toContain(line(id));
    viewer.send(click);
    viewer.send('\x1b[<0;12;31m');
    const clicked = () => s.audits('report').find(row => row.meta?.data === click);
    await expect.poll(clicked, { timeout: 5000 }).toBeDefined();
    await expect.poll(() => s.state(id), { timeout: 5000 }).toBe('nudged');
    const enter = s.events().find(e => e.data.includes('\r'));
    expect(enter?.at, 'click reached the daemon during paste').toBeGreaterThanOrEqual(Date.parse(clicked()!.time));
    await delay(2000);
    // eslint-disable-next-line no-control-regex
    expect(s.bytes().replace(/\x1b\[<\d+;\d+;\d+[Mm]/g, '')).toBe(line(id) + '\r');
  } finally { clearInterval(flood); }
});
