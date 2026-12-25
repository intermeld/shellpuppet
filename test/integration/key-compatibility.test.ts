import { expect, it, vi } from 'vitest';
import { api, startTestDaemon } from './helpers.js';
import { recordedSession } from './recorded-nudge.js';

it.each([['ctrl+j', '\n'], ['ctrl+m', '\r']] as const)('keeps %s raw in an empty editor and inside the paste window', async (key, bytes) => {
  const td = await startTestDaemon();
  try {
    const get = vi.spyOn(td.daemon['manager'], 'get');
    const audit = vi.spyOn(td.daemon['audit'], 'record');
    for (const paste of [false, true]) {
      const f = recordedSession();
      await f.prepare();
      get.mockReturnValue(f.session);
      if (paste) f.session['pasteWindowEnd'] = Infinity;
      const write = vi.spyOn(f.session, 'writeWithResult');
      const waits = f.session as unknown as { waitForViewerRedraw(): unknown; pauseSubmit(): unknown };
      const redraw = vi.spyOn(waits, 'waitForViewerRedraw');
      const submit = vi.spyOn(waits, 'pauseSubmit');
      audit.mockClear();
      const reply = await api(td.port, td.token, '/sessions/' + f.session.id + '/key', { body: { key } });
      const call = write.mock.results[0]!;
      if (call.type !== 'return') throw new Error('Expected a raw key write');
      const result = await call.value;
      const recorded = audit.mock.calls.filter(call => call[1] === 'key').map(call => call[3]);
      const observed = { status: reply.status, body: reply.body, writes: f.writes, submitted: f.session['viewerEdit']?.submitted,
        warning: result.warning, redraw: redraw.mock.calls.length, submit: submit.mock.calls.length, recorded };
      expect.soft(observed).toEqual({ status: 200, body: { ok: true, key }, writes: [bytes], submitted: true,
        warning: undefined, redraw: 0, submit: 0, recorded: [{ key }] });
    }
  } finally {
    vi.restoreAllMocks();
    await td.stop();
  }
});
