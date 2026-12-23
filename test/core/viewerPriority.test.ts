import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { PersonInputQueued } from '../../src/core/session.js';
import { recordedSession } from '../integration/recorded-nudge.js';

it('waits for a viewer Backspace to redraw an occupied composer', async () => {
  const f = recordedSession('claude');
  f.paint('reasoning/claude-answered');
  f.bytes('\x1b[31;3H\x1b[0m\x1b[Kmine');
  await f.session.snapshot();
  await f.session.write('\x7f', { humanInput: true });
  let settled = false;
  const automatic = f.session.writeWithResult('automatic', { submitMode: 'off' }).finally(() => { settled = true; });
  await delay(40);
  expect(settled).toBe(false);
  expect(f.writes).toEqual(['\x7f']);
  f.bytes('\x1b[31;3H\x1b[0m\x1b[Kmin');
  await automatic;
  expect(f.writes).toEqual(['\x7f']);
}, 10_000);

it('uses the last of two viewers’ undrawn keys as the redraw boundary', async () => {
  const f = recordedSession('claude');
  f.paint('reasoning/claude-answered');
  await f.session.snapshot();
  await f.session.write('a', { humanInput: true }); // first viewer
  await delay(450);
  await f.session.write('b', { humanInput: true }); // second viewer
  const automatic = f.session.writeWithResult('automatic', { submitMode: 'off' });
  await delay(100);
  expect(f.writes).toEqual(['a', 'b']);
  f.bytes('\x1b[31;3H\x1b[0m\x1b[Kab');
  await automatic;
  expect(f.writes).toEqual(['a', 'b']);
}, 10_000);

it('a viewer key between automatic text and Enter stops Enter and clearing', async () => {
  const f = recordedSession('claude');
  f.paint('reasoning/claude-answered');
  await f.session.snapshot();
  let viewer: Promise<string> | undefined;
  f.observed.write = data => {
    if (data === 'automatic') {
      f.bytes('\x1b[31;3H\x1b[0m\x1b[Kautomatic');
      viewer = f.session.write('x', { humanInput: true });
    }
  };
  const result = await f.session.writeWithResult('automatic', { submitMode: 'on' });
  await viewer;
  expect(result.submitted).toBe(false);
  expect(f.writes).toEqual(['automatic', 'x']);
}, 10_000);

it.each(['text', 'key', 'mail'] as const)('writes a viewer key promptly during a %s redraw wait', async route => {
  const f = recordedSession('claude');
  await f.prepare();
  await f.session.write('x', { humanInput: true });
  const now = Date.now.bind(Date);
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + 10_001);
  try {
    const automatic = route === 'text'
      ? f.session.writeWithResult('automatic', { submitMode: 'off' })
      : route === 'key' ? f.session.write('\x1b[A') : f.deliver();
    const outcome = automatic.then(value => ({ value }), (error: unknown) => ({ error }));
    await delay(30);
    expect(f.writes).toEqual(['x']);
    let writtenAt = Infinity;
    f.observed.write = data => { if (data === 'y') writtenAt = performance.now(); };
    const frameAt = performance.now();
    await f.session.write('y', { humanInput: true });
    expect(writtenAt - frameAt).toBeLessThan(50);
    const result = await outcome;
    if (route === 'key') expect('error' in result && result.error).toBeInstanceOf(PersonInputQueued);
    else {
      if (!('value' in result)) throw result.error;
      expect(result.value).toMatchObject(route === 'text'
        ? { writeWithheld: 'other-input-arrived', inputBytes: 0 }
        : { outcome: 'wait', reason: 'other-input-arrived' });
    }
    expect(f.writes).toEqual(['x', 'y']);
  } finally { clock.mockRestore(); }
}, 10_000);
