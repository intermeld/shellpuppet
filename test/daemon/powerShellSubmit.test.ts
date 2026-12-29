import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { Daemon } from '../../src/daemon/server.js';
import { recordedSession } from '../integration/recorded-nudge.js';

afterEach(() => { vi.useRealTimers(); });

const modes = ['submitted', 'disconnected', 'timeout', 'closed after Enter', 'exit after Enter'];
it.each(modes)('reports a slow PowerShell input request when %s', async mode => {
  const owner = vi.fn(() => new Promise<number>(resolve => setTimeout(() => resolve(42), mode === 'timeout' ? 10_001 : 9_500)));
  const f = recordedSession('codex', { cols: 80, rows: 24, command: 'pwsh', shell: true },
    { platform: 'win32', powerShellInputOwner: owner });
  f.bytes('PS D:\\work> ');
  await f.session['renderer'].flush();
  vi.useFakeTimers();
  const record = vi.fn();
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, {
    manager: { get: () => f.session }, audit: { record }, broadcastControl: vi.fn(),
  });
  const req = Object.assign(new EventEmitter(), { method: 'POST', headers: { 'x-shellpuppet-submit': 'on' } });
  const res = Object.assign(new EventEmitter(), { writeHead: vi.fn(), end: vi.fn() });
  f.observed.write = data => {
    if (data === 'example') f.bytes(data);
    if (data === '\r') queueMicrotask(() => {
      if (mode === 'closed after Enter') res.emit('close');
      if (mode === 'exit after Enter') f.exit();
    });
  };
  const url = new URL('http://localhost/sessions/recipient/input');
  const response = daemon['handleClientRequest'](req as unknown as IncomingMessage, res as unknown as ServerResponse,
    url, url.pathname.slice(1).split('/'), 'client');
  req.emit('data', Buffer.from('{"data":"example"}'));
  req.emit('end');
  await vi.advanceTimersByTimeAsync(9_999);
  expect(res.end).not.toHaveBeenCalled();
  if (mode === 'disconnected') res.emit('close');
  const sent = mode !== 'disconnected' && mode !== 'timeout';
  await vi.advanceTimersByTimeAsync(sent ? 9_101 : 1);
  await response;
  expect(res.listenerCount('close')).toBe(0);
  const reporting = sent ? { outcome: mode === 'submitted' ? 'submitted' : 'unconfirmed' } :
    { outcome: 'withheld', reason: mode === 'timeout' ? 'shell-owner-timeout' : 'request-cancelled' };
  expect(record).toHaveBeenCalledOnce();
  expect(record.mock.calls[0]!.slice(1, 4)).toEqual(['input', 'recipient',
    { chars: sent ? 8 : 7, submitMode: 'on', ...reporting }]);
  if (mode === 'disconnected' || mode === 'closed after Enter') {
    expect(res.writeHead).not.toHaveBeenCalled();
    expect(res.end).not.toHaveBeenCalled();
  } else {
    expect(res.end).toHaveBeenCalledOnce();
    const body: unknown = JSON.parse(String(res.end.mock.calls[0]![0]));
    expect(body).toMatchObject({ ...reporting, bytes: sent ? 8 : 7 });
    if (mode === 'exit after Enter') {
      expect(body).toHaveProperty('message', expect.stringContaining('Submit key sent'));
      expect(body).not.toHaveProperty('submitted');
    }
  }
  await vi.advanceTimersByTimeAsync(20_000);
  expect(f.writes).toEqual(sent ? ['example', '\r'] : ['example']);
});
