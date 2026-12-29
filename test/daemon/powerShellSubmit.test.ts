import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { Daemon } from '../../src/daemon/server.js';
import { recordedSession } from '../integration/recorded-nudge.js';

afterEach(() => { vi.useRealTimers(); });

it.each(['submitted', 'disconnected', 'timeout'])('reports a slow PowerShell input request when %s', async mode => {
  const owner = vi.fn(() => new Promise<number>(resolve => setTimeout(() => resolve(42), mode === 'timeout' ? 10_001 : 9_500)));
  const f = recordedSession('codex', { cols: 80, rows: 24, command: 'pwsh', shell: true },
    { platform: 'win32', powerShellInputOwner: owner });
  f.bytes('PS D:\\work> ');
  await f.session['renderer'].flush();
  vi.useFakeTimers();
  f.observed.write = data => { if (data === 'example') f.bytes(data); };
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, {
    manager: { get: () => f.session }, audit: { record: vi.fn() }, broadcastControl: vi.fn(),
  });
  const req = Object.assign(new EventEmitter(), { method: 'POST', headers: { 'x-shellpuppet-submit': 'on' } });
  const res = Object.assign(new EventEmitter(), { writeHead: vi.fn(), end: vi.fn() });
  const url = new URL('http://localhost/sessions/recipient/input');
  const response = daemon['handleClientRequest'](req as unknown as IncomingMessage, res as unknown as ServerResponse,
    url, url.pathname.slice(1).split('/'), 'client');
  req.emit('data', Buffer.from('{"data":"example"}'));
  req.emit('end');
  await vi.advanceTimersByTimeAsync(9_999);
  expect(res.end).not.toHaveBeenCalled();
  if (mode === 'disconnected') res.emit('close');
  await vi.advanceTimersByTimeAsync(mode === 'submitted' ? 9_101 : 1);
  expect(res.end).toHaveBeenCalledOnce();
  await response;
  expect(res.listenerCount('close')).toBe(0);
  const body: unknown = JSON.parse(String(res.end.mock.calls[0]![0]));
  if (mode === 'submitted') expect(body).toMatchObject({ outcome: 'submitted', bytes: 8 });
  else expect(body).toMatchObject({ outcome: 'withheld', bytes: 7,
    reason: mode === 'timeout' ? 'shell-owner-timeout' : 'request-cancelled' });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(f.writes).toEqual(mode === 'submitted' ? ['example', '\r'] : ['example']);
});
