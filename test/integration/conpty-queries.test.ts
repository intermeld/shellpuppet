import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import xterm from '@xterm/headless';
import type { Terminal } from '@xterm/headless';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditLogPath, createAuditor } from '../../src/daemon/audit.js';
import { panePrelude } from '../../src/daemon/paneScript.js';
import { api, connectWsWithCookie, eventually, makeTempHome, redeemViewerUrl, repoRoot, startTestDaemon } from './helpers.js';
import type { TestDaemon, WsClient } from './helpers.js';

// Run the page's actual identity, parser and keyboard handlers. Substitute
// headless xterm for the DOM, and use the viewer's authenticated socket.
function pane(identity: Record<string, unknown>, client?: WsClient) {
  const sent: string[] = [];
  const socket = {
    readyState: 1, close() {}, onmessage: (() => {}) as (event: { data: string | ArrayBuffer }) => void,
    send(text: string) { sent.push(text); client?.ws.send(text); },
  };
  class Screen extends xterm.Terminal {
    open() {
      Object.assign((this as unknown as { _core: object })._core, {
        _coreBrowserService: { onDprChange: () => ({ dispose() {} }) },
      });
    }
    attachCustomKeyEventHandler() {}
  }
  const window = { queueMicrotask } as {
    ShellPuppetPane?: { create(options: object): { getTerminal(): Terminal; destroy(): void } };
  };
  runInNewContext(panePrelude + readFileSync(join(repoRoot, 'src/viewer/pane.js'), 'utf8'), {
    Terminal: Screen, window, document: new EventTarget(), location: {}, navigator: {}, clearTimeout,
    WebSocket: function () { return socket; }, ArrayBuffer, Uint8Array,
  });
  const view = window.ShellPuppetPane!.create({ container: {}, sessionId: identity.session });
  const identify = (frame: Record<string, unknown>) => socket.onmessage({ data: JSON.stringify(frame) });
  identify(identity);
  const term = view.getTerminal();
  const paint = (text: string) => socket.onmessage({ data: new TextEncoder().encode(text).buffer });
  if (client) {
    paint(client.received());
    client.ws.on('message', (bytes: Buffer, binary) => { if (binary) paint(bytes.toString('utf8')); });
  }
  return { sent, term, identify, paint, close: () => view.destroy(), flush: () => new Promise<void>(done => term.write('', done)) };
}

it('keeps ordinary viewer replies without the flag and preserves focus and colour reports with it', async () => {
  const identity = { type: 'identity', session: 's1' };
  const view = pane(identity);
  try {
    view.paint('\x1b[6n');
    await view.flush();
    expect(view.sent).toEqual(['\x1b[1;1R']);
    const colour = '\x1b]11;rgb:0000/0000/0000\x1b\\';
    // Supply the browser's colour service for this headless instance.
    view.term.parser.registerOscHandler(11, data => {
      if (data === '?') view.term.input(colour);
      return true;
    });
    for (let i = 0; i < 2; i++) view.identify({ ...identity, daemonAnswersQueries: true });
    view.paint('\x1bc\x1b[?1004h\x1b[6');
    view.paint('n\x1b]11;?\x07');
    await view.flush();
    expect(view.term.modes.sendFocusMode).toBe(true);
    view.term.input('\x1b[I');
    expect(view.sent).toEqual(['\x1b[1;1R', colour, '\x1b[I']);
    view.identify(identity);
    view.paint('\x1b[5n');
    await view.flush();
    expect(view.sent.at(-1)).toBe('\x1b[0n');
  } finally { view.close(); }
});

const queries = [
  '\x1b[c', '\x1b[0c', '\x1b[>c', '\x1b[=c', '\x1b[1;2H\x1b[6n', '\x1b[?6n',
  '\x1b[?2026$p', '\x1b[?2004$p', '\x1b[?25$p', '\x1b[4$p', '\x1bP$qm\x1b\\', '\x1b[18t', '\x1b[5n',
].join('');
const primary = '\x1b[?61;6;7;21;22;23;24;28;32;42c';
const shiftF3 = '\x1b[1;2R';
const replies = [
  primary, primary, '\x1b[>0;10;1c', '\x1bP!|00000000\x1b\\', shiftF3, '\x1b[?1;2;1R',
  '\x1b[?2026;2$y', '\x1b[?2004;2$y', '\x1b[?25;1$y', '\x1b[4;2$y', '\x1bP1$r0m\x1b\\', '\x1b[8;40;320t', '\x1b[0n',
].join('');

// The DSR at the end and a separate stop key delimit the entire reply
// stream. The parent waits for every viewer's parser before sending the key.
const program = [
  'process.stdin.setRawMode(true)',
  "let received = ''",
  "process.stdin.on('data', bytes => {",
  "if (String(bytes) === '!') return process.stdout.write(" + JSON.stringify(queries + 'QUERIED') + ')',
  'received += bytes',
  "if (received.endsWith('\\x1b[0n')) console.log('ANSWERED')",
  "if (received.endsWith('#')) { console.log('RESULT ' + Buffer.from(received.slice(0, -1)).toString('base64')); process.exit() }",
  '})',
  "console.log('READY')",
].join(';');

describe.skipIf(process.platform !== 'win32')('bundled ConPTY terminal queries', () => {
  let td: TestDaemon;
  beforeAll(async () => {
    const home = makeTempHome();
    td = await startTestDaemon({ home, audit: createAuditor(home, { captureContent: true }) });
  });
  afterAll(async () => { await td.stop(); });

  it.each(['none', 'one', 'two', 'read-only', 'late'])('answers once with viewers: %s', async mode => {
    const started = await api(td.port, td.token, '/sessions', { body: {
      command: process.execPath, args: ['-e', program], shell: false, cols: 320, rows: 40, hold: true, openViewer: false,
    } });
    expect(started.status).toBe(200);
    const id = String(started.body.id);
    const session = td.daemon['manager'].get(id)!;
    const clients: WsClient[] = [];
    const views: ReturnType<typeof pane>[] = [];
    async function joinViewer() {
      const grant = await api(td.port, td.token, '/sessions/' + id + '/viewer', { body: { readOnly: mode === 'read-only' } });
      const client = await connectWsWithCookie(td.port, id, await redeemViewerUrl(String(grant.body.viewerUrl)));
      clients.push(client);
      const identity = await client.waitForControl(frame => frame.type === 'identity');
      expect(identity.readOnly).toBe(mode === 'read-only');
      await eventually(client.sawBinary);
      views.push(pane(identity, client));
    }
    try {
      await eventually(() => session.getScreen().includes('READY'));
      if (mode !== 'none' && mode !== 'late') await joinViewer();
      if (mode === 'two') await joinViewer();
      await session.write('!');
      await eventually(() => session.getScreen().includes('QUERIED'));
      await eventually(() => session.getScreen().includes('ANSWERED'), 5000, 50, 'DSR from the terminal', () => session.getScreen());
      if (mode === 'late') {
        await joinViewer();
        const resized = await api(td.port, td.token, '/sessions/' + id + '/resize', {
          body: { cols: 310, rows: 39, hold: true },
        });
        expect(resized.status).toBe(200);
        await eventually(() => clients[0]!.received().split('\x1bc\x1b[3J').length >= 3);
      }
      for (const client of clients) await client.waitForData('QUERIED');
      for (const view of views) {
        await view.flush();
        expect(view.sent).toEqual([]);
      }
      expect(session.lastInput()).toBe('!');
      const inputs = () => readFileSync(auditLogPath(td.home), 'utf8').trim().split('\n')
        .map(line => JSON.parse(line) as { session: string; action: string })
        .filter(entry => entry.session === id && entry.action === 'input');
      expect(inputs()).toEqual([]);
      if (mode === 'two') {
        views[0]!.term.input(shiftF3);
        await eventually(() => session.lastInput() === shiftF3);
        await eventually(() => inputs().length === 1);
      }
      await session.write('#', { humanInput: true });
      await eventually(() => session.exited);
      const result = /RESULT (\S+)/.exec(session.getScreen())?.[1] ?? '';
      expect(Buffer.from(result, 'base64').toString()).toBe(replies + (mode === 'two' ? shiftF3 : ''));
    } finally {
      for (const view of views) view.close();
      for (const client of clients) client.close();
      if (!session.exited) await session.write('#', { humanInput: true }).catch(() => {});
      await api(td.port, td.token, '/sessions/' + id, { method: 'DELETE' });
    }
  });
});
