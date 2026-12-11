import { expect, it } from 'vitest';
import { line, read, station } from './acceptance-nudges.js';

it('1. submits once on an idle composer without waiting for a slow paste repaint', async () => {
  const s = await station('acceptance-slow-paint');
  await s.paint();
  const id = await s.accepted('idle');
  const body = line(id);
  await s.typed(body + '\r');
  await expect.poll(() => s.events().some(e => e.data.includes('\r'))).toBe(true);
  const events = s.events();
  const enter = events.find(e => e.data.includes('\r'))!;
  // Claude's measured paste window is 150 ms. PTY reception may coalesce
  // writes, so only an upper bound can be measured here. Even with 250 ms
  // scheduling allowance this cannot pass by waiting for the 1200 ms repaint.
  expect(enter.at - events[0]!.at, 'body to Enter at the PTY (ms)').toBeLessThanOrEqual(400);
  await expect.poll(() => s.state(id)).toBe('nudged');
  await s.scan(2200);
  expect(s.bytes()).toBe(body + '\r');
});

it('1. keeps mail waiting after an empty repaint, nudges again, and retries only Enter on the visible line', async () => {
  const s = await station('acceptance-no-signal', undefined, true);
  await s.paint();
  const id = await s.accepted('no submit signal');
  const body = line(id);
  await s.firstSubmit();
  await s.typed(body + '\r');
  expect(await s.state(id)).toBe('waiting');
  await expect.poll(s.screen).not.toContain(body);

  const retried = body + '\r' + body;
  await expect.poll(s.afterScan(s.bytes), { timeout: 12_000 }).toContain(retried + '\r\r\r');
  await expect.poll(s.screen, { timeout: 5000 }).toContain(body);
  expect(await s.state(id)).toBe('waiting');
  expect(s.audits('nudge')).toHaveLength(0);

  await s.consumeAfterIgnoredSubmits(3);
  await expect.poll(s.afterScan(() => s.state(id)), { timeout: 12_000 }).toBe('nudged');
  const recorded = s.bytes();
  expect(recorded.slice(0, retried.length)).toBe(retried);
  expect(recorded.slice(retried.length)).toMatch(/^\r{4,}$/u);
  expect(s.audits('nudge')).toHaveLength(1);
});

it('2. finishes the line after an in-flight wait reads the mail, then delivers later mail (#297)', async () => {
  const s = await station('acceptance-wait');
  await s.paint({ echoBeforeSubmit: true });
  const first = await s.accepted('read during paste');
  await expect.poll(() => JSON.parse(read(s.input + '.wait') || 'null') as unknown, { timeout: 12_000 }).toMatchObject({
    wait: { message: { id: first, text: 'read during paste' } }, submits: 0,
  });
  expect(await s.state(first)).toBe('read');
  const second = await s.accepted('next turn');
  await s.typed(line(first) + '\r' + line(second) + '\r');
  await expect.poll(() => s.state(second)).toBe('nudged');
});

it.each([['clears', '\x15'], ['submits', '\r']])(
  '3. leaves a draft alone until the person %s it, then delivers promptly', async (_action, key) => {
    const s = await station();
    await s.paint({ echoBeforeSubmit: true });
    const viewer = await s.viewer();
    const draft = 'my unfinished thought';
    viewer.send(draft);
    await expect.poll(s.screen).toContain(draft);
    const id = await s.accepted('after draft');
    // Longer than main's 10 s input quiet period: a timer alone cannot
    // protect a person who is still composing but has paused typing.
    await s.scanAfterInputSettles();
    expect(s.bytes()).toBe(draft);
    expect(await s.state(id)).toBe('waiting');
    viewer.send(key);
    // Allow the module's 1.5 s screen settling time and several 250 ms scans.
    await s.typed(draft + key + line(id) + '\r', 5000);
    await expect.poll(() => s.state(id)).toBe('nudged');
  });

it.each([
  { mode: 'acceptance-idle', echoed: true, draft: 'the exact body is visible' },
  { mode: 'acceptance-slow-paint', echoed: false, draft: 'the body has yet to appear' },
])('gives the person’s keystroke priority over the nudge’s Enter when $draft', async ({ mode, echoed }) => {
  const s = await station(mode);
  await s.paint();
  const viewer = await s.viewer();
  s.holdSubmitUntil(() => s.audits('input').length > 0, 12_000);
  const id = await s.accepted('input during paste');
  const body = line(id);
  const composer = () => s.recipient.getScreen().split('\n').filter(row => row.startsWith('❯')).at(-1)?.slice(1).trim();
  await s.typed(body);
  if (echoed) await expect.poll(composer).toBe(body);
  else expect(s.recipient.getScreen()).not.toContain(body);
  viewer.send('x');

  const expectedBytes = body + (echoed ? '\x15' : '') + 'x';
  await s.typed(expectedBytes);
  await expect.poll(composer, { timeout: 5000 }).toBe(echoed ? 'x' : body + 'x');
  expect(await s.state(id)).toBe('waiting');
  expect(s.bytes()).toBe(expectedBytes);
});

it('5. queues each new ID once with Tab during one busy Hermes turn (#274)', async () => {
  const s = await station('busy-resized');
  await s.paint({ echoBeforeSubmit: true });
  const first = await s.accepted('first');
  await s.typed(line(first) + '\t');
  await expect.poll(() => s.state(first)).toBe('nudged');
  // Leave the first message unread and the same busy screen up. An inbox
  // read here would release the historical hold and hide the regression.
  const second = await s.accepted('second');
  const both = line(first) + '\t' + line(second) + '\t';
  await s.typed(both);
  await expect.poll(() => s.state(second)).toBe('nudged');
  await s.scan(2200);
  expect(s.bytes()).toBe(both);
});
