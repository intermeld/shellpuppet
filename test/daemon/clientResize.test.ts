import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { NULL_LOGGER } from '../../src/core/types.js';
import { Daemon } from '../../src/daemon/server.js';
import { sessionFixture } from '../core/sessionFixture.js';

it('applies a queued client resize when the open controller has no heartbeat evidence', async () => {
  const daemon = new Daemon({ home: tmpdir(), logger: NULL_LOGGER });
  const { session, exit } = sessionFixture('unconfirmed', 'muse');
  const controller = { readyState: WebSocket.OPEN, OPEN: WebSocket.OPEN } as WebSocket;
  const resize = vi.spyOn(session['pty'], 'resize');
  try {
    session['submissionsQueued']++;
    const pending = daemon['resizeFromClient'](session, 182, 90, false, 'cli');
    daemon['geometryController'].set(session.id, controller);
    expect(await pending).toBe(true);
    expect(resize.mock.calls).toEqual([[182, 90]]);
    expect([session.cols, session.rows]).toEqual([182, 90]);
    expect(daemon['geometryController'].has(session.id)).toBe(false);
  } finally { exit(); }
});

it('refuses a queued client resize when the open controller has recent heartbeat evidence', async () => {
  const daemon = new Daemon({ home: tmpdir(), logger: NULL_LOGGER });
  const { session, exit } = sessionFixture('watched', 'muse');
  const controller = { readyState: WebSocket.OPEN, OPEN: WebSocket.OPEN } as WebSocket;
  const owners = daemon['geometryController'];
  const resize = vi.spyOn(session['pty'], 'resize');
  const original = [session.cols, session.rows];
  try {
    session['submissionsQueued']++;
    const pending = daemon['resizeFromClient'](session, 182, 90, false, 'cli');
    owners.set(session.id, controller);
    daemon['socketHeartbeats'].set(controller, { isRecent: () => true, stop: () => {} });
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
