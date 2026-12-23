import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { recordedMailbox, recordedSession } from '../integration/recorded-nudge.js';

it.each(['mail', 'schedule'] as const)('keeps a %s delivery behind an undrawn viewer key', async route => {
  const f = recordedSession('claude');
  await f.prepare();
  await f.session.write('x', { humanInput: true });
  const mail = recordedMailbox(f.session);
  if (route === 'mail') mail.send();
  // Age only the existing ten second recent-input guard. The viewer key is
  // still undrawn in the PTY, measured by the monotonic redraw deadline.
  const now = Date.now.bind(Date);
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + 10_001);
  try {
    const delivery = route === 'mail' ? mail.tick() : mail.due();
    await delay(250);
    expect(f.writes).toEqual(['x']);
    f.bytes('\x1b[31;3H\x1b[0m\x1b[Kx');
    await delivery;
    expect(f.writes).toEqual(['x']);
    if (route === 'mail') expect(mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state).toBe('waiting');
  } finally { clock.mockRestore(); }
}, 10_000);
