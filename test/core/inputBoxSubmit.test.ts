import type { IPty } from 'node-pty';
import { afterEach, expect, it, vi } from 'vitest';
import { Session, submitOutcome } from '../../src/core/session.js';

const first = 'An idle canvas holds samples of amber violet silver and jade.';
const line = first + ' ' + first + ' Every label fits inside the same notebook.';
const pathLine = 'A sample entry. '.repeat(3) + 'D:\\work\\archives\\colour-notes\\summer-index.md beside the autumn-index.md sample.';
const wrapped: Record<number, string[]> = {
  80: [first + ' An idle canvas', 'holds samples of amber violet silver and jade. Every label fits inside the', 'same notebook.'],
  120: [first + ' An idle canvas holds samples of amber violet silver and', 'jade. Every label fits inside the same notebook.'],
};
const clear = '\x1b[2J\x1b[H';
const at = (y: number, x = 0) => '\x1b[' + (y + 1) + ';' + (x + 1) + 'H';

function codex(cols: number, pieces: string[], popup = false, cursorRow = pieces.length - 1) {
  const rule = '\x1b[38;2;128;128;128m' + '─'.repeat(cols) + '\x1b[0m';
  // Continuing immediately after the full rule reproduces ConPTY's wrap flag on the marker.
  const text = pieces.map((piece, i) => (i ? '  ' : '\x1b[1m›\x1b[0m ') +
    (piece.startsWith('[Pasted Content') ? '\x1b[36m' + piece + '\x1b[0m' : piece));
  return clear + (popup ? at(1) + '\x1b[7m› /quit  exit Codex\x1b[0m' : '') +
    at(2) + rule + text.join('\r\n') + '\r\n' + rule +
    at(4 + pieces.length) + '  GPT-6.2-Sol default · D:\\scratch' +
    at(3 + cursorRow, 2 + (pieces[cursorRow]?.length ?? 0));
}

function opencode(cols: number, pieces: string[], popup?: string) {
  // The welcome bar stays 75 cells wide and is centred in both captures.
  const pad = ' '.repeat((cols - 80) / 2 + 3);
  const gutter = pad + '┃';
  const menu = popup ? [(gutter + ' ' + popup + '         Exit the app').padEnd(pad.length + 74) + '┃'] : [];
  return clear + [...menu, gutter, ...pieces.map(piece => gutter + '  ' + piece), gutter,
    gutter + '  Build · Example', pad + '╹' + '▀'.repeat(74),
    pad + 'D:\\scratch  shift+tab agents  ctrl+p commands', '', pad + '2.4.5'].join('\r\n') +
    at(menu.length + pieces.length, gutter.length + 2 + pieces.at(-1)!.length);
}

const sessions: Session[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const session of sessions.splice(0)) await session['renderer'].dispose();
});

async function terminal(agent: string, cols: number, initial: string) {
  const writes: string[] = [];
  let paint!: (frame: string) => void;
  const pty = {
    pid: 0, cols, rows: 24, process: agent, handleFlowControl: false,
    onData(listener) { paint = listener; return { dispose() {} }; },
    onExit() { return { dispose() {} }; },
    write(data) { writes.push(data.toString()); },
    resize() {}, clear() {}, kill() {}, pause() {}, resume() {},
  } satisfies IPty;
  const session = new Session('compose', { agent, command: agent, shell: false, cols, rows: 24 },
    { platform: 'linux', spawn: () => pty });
  sessions.push(session);
  paint(initial);
  await session['renderer'].flush();
  session['lastChange'] = Date.now() - 5_000;
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const clock = (tick: (ms: number) => void) => vi.spyOn(session, 'pauseSubmit').mockImplementation(ms => {
    now += ms;
    tick(now);
    return Promise.resolve();
  });
  return { session, writes, paint, clock };
}

it.each([80, 120])('sends one Enter in the ruled Codex box at %i columns', async cols => {
  const f = await terminal('codex', cols, codex(cols, ['']));
  f.clock(() => f.paint(codex(cols, wrapped[cols]!)));
  const result = await f.session.writeWithResult(line, { submitMode: 'on' });
  expect(f.writes).toEqual([line, '\r']);
  expect(result.submitRetried).toBe(false);
  // Mailbox ownership on this frame still uses its original composer checks.
  expect(f.session['typedDraftVisible'](line, new Set(), false)).toBe(false);
});

it.each([true, false])('checks which Codex field owns the slash command (focused %s)', async focused => {
  const f = await terminal('codex', 80, codex(80, ['']));
  f.clock(() => f.paint(codex(80, ['/quit'], true, focused ? 0 : -2)));
  await f.session.writeWithResult('/quit', { submitMode: 'on' });
  expect(f.writes).toEqual(focused ? ['/quit', '\r'] : ['/quit']);
});

it.each([80, 120])('submits a path split inside a word in the OpenCode box at %i columns', async cols => {
  const f = await terminal('opencode', cols, opencode(cols, ['']));
  const pieces = ['A sample entry. '.repeat(3) + 'D:\\work\\archives\\', 'colour-notes\\summer-index.md beside the autumn-index.md sample.'];
  f.clock(() => f.paint(opencode(cols, pieces)));
  await f.session.writeWithResult(pathLine, { submitMode: 'on' });
  expect(f.writes).toEqual([pathLine, '\r']);
});

it.each(['/quit', '/qu'])('checks the selected OpenCode command against %s', async body => {
  const f = await terminal('opencode', 80, opencode(80, ['']));
  f.clock(() => f.paint(opencode(80, [body], '/quit')));
  await f.session.writeWithResult(body, { submitMode: 'on' });
  expect(f.writes).toEqual(body === '/quit' ? [body, '\r'] : [body]);
});

const paste = 'a'.repeat(1300) + '\r\n' + 'b'.repeat(1305);

it('keeps a final CRLF inside the paste before automatic submission', async () => {
  const body = paste + '\r\n';
  const f = await terminal('codex', 80, '\x1b[?2004h' + codex(80, ['']));
  f.clock(() => f.paint(codex(80, ['[Pasted Content 2609 chars]'])));
  await f.session.writeWithResult(body, { submitMode: 'auto' });
  expect(f.writes).toEqual(['\x1b[200~' + body + '\x1b[201~', '\r']);
});

it.each([
  ['[Pasted Content 2607 chars]', true],
  ['[Pasted Content 2606 chars]', true],
  ['[Pasted Content 2608 chars]', false],
  ['[Pasted Content 2605 chars]', false],
  ['[Pasted Content 2607 chars] [Pasted Content 2607 chars]', false],
  ['[Pasted Content 2607 chars] extra', false],
] as const)('checks the complete delayed Codex placeholder %s', async (label, matches) => {
  const f = await terminal('codex', 80, '\x1b[?2004h' + codex(80, ['']));
  let painted = false;
  f.clock(ms => {
    if (!painted && ms >= 8_000) {
      expect(f.writes).not.toContain('\r');
      painted = true;
      f.paint(codex(80, [label]));
    }
  });
  const result = await f.session.writeWithResult(paste, { submitMode: 'on' });
  expect(painted).toBe(true);
  expect(f.writes.filter(write => write === '\r')).toHaveLength(matches ? 1 : 0);
  expect(result.submitRetried).toBe(false);
  if (!matches) expect(submitOutcome(result)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
});

it('keeps a pre-existing placeholder and an edited continuation unsubmitted', async () => {
  const mark = '[Pasted Content 2607 chars]';
  const f = await terminal('codex', 80, codex(80, [mark]));
  expect(f.session['typedDraftVisible'](paste, new Set([mark]))).toBe(false);
  f.paint(codex(80, [...wrapped[80]!, 'more']));
  await f.session['renderer'].flush();
  expect(f.session['typedDraftVisible'](line, new Set())).toBe(false);
});

it('withholds Enter when the original box already showed the requested text', async () => {
  const f = await terminal('codex', 80, codex(80, wrapped[80]!));
  f.clock(() => {});
  const result = await f.session.writeWithResult(line, { submitMode: 'on' });
  expect(submitOutcome(result)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
  expect(f.writes).toEqual([line]);
});

it('withholds a multiline body when the Codex box has disabled bracketed paste', async () => {
  const f = await terminal('codex', 80, codex(80, ['']));
  const result = await f.session.writeWithResult(paste, { submitMode: 'on' });
  expect(submitOutcome(result)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
  expect(f.writes).toEqual([]);
});

it('passes Escape and Ctrl+C in order while Codex is painting a paste', async () => {
  const f = await terminal('codex', 80, '\x1b[?2004h' + codex(80, ['']));
  const submit = f.session.writeWithResult(paste, { submitMode: 'on' });
  await vi.waitFor(() => expect(f.writes.length).toBeGreaterThan(0));
  const escape = f.session.write('\x1b', { humanInput: true });
  const interrupt = f.session.writeBinary(Buffer.from([3]));
  await Promise.all([escape, interrupt]);
  expect(submitOutcome(await submit)).toEqual({ outcome: 'withheld', reason: 'other-input-arrived' });
  expect(f.writes.slice(1)).toEqual(['\x1b', '\x03']);
});
