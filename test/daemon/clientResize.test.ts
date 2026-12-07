import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { NULL_LOGGER } from '../../src/core/types.js';
import { Daemon } from '../../src/daemon/server.js';
import { sessionFixture } from '../core/sessionFixture.js';

it('uses the live controller at the time a queued client resize would change the PTY', async () => {
  const daemon = new Daemon({ home: tmpdir(), logger: NULL_LOGGER });
  const { session, exit } = sessionFixture('watched', 'muse');
  const controller = { readyState: WebSocket.OPEN, OPEN: WebSocket.OPEN };
  const owners = daemon['geometryController'];
  const resize = vi.spyOn(session['pty'], 'resize');
  const original = [session.cols, session.rows];
  try {
    session['submissionsQueued']++;
    const pending = daemon['resizeFromClient'](session, 182, 90, false, 'cli');
    owners.set(session.id, controller as WebSocket);
    expect(await pending).toBe(false);
    expect(resize).not.toHaveBeenCalled();
    expect([session.cols, session.rows]).toEqual(original);
    expect(owners.get(session.id)).toBe(controller);
    expect(daemon['explicitResizeRevision'].has(session.id)).toBe(false);

    const afterDeparture = daemon['resizeFromClient'](session, 182, 46, false, 'cli');
    Object.assign(controller, { readyState: WebSocket.CLOSING });
    expect(await afterDeparture).toBe(true);
    expect(resize.mock.calls).toEqual([[182, 46]]);
    expect([session.cols, session.rows]).toEqual([182, 46]);
  } finally { exit(); }
});
