import { expect, it } from 'vitest';
import { line, read, station } from './acceptance-nudges.js';

it('2. a wait alone returns the message during paste and the nudge still submits once', async () => {
  const s = await station('acceptance-wait-only');
  await s.paint();
  const id = await s.accepted('read by wait alone');
  const result = () => JSON.parse(read(s.input + '.wait') || 'null') as unknown;
  await expect.poll(result, { timeout: 12_000 }).toMatchObject({
    wait: { message: { id, text: 'read by wait alone' } }, submits: 0,
  });
  await s.typed(line(id) + '\r');
  const prompts = async () => String(await s.screen()).split('\n').filter(row => row.startsWith('❯')).map(row => row.trimEnd());
  await expect.poll(prompts).toEqual(['❯ ' + line(id), '❯']);
  await s.scan(2200);
  expect(s.bytes()).toBe(line(id) + '\r');
});
