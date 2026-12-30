import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { runInNewContext } from 'node:vm';
import xterm from '@xterm/xterm';
import { expect, it, onTestFinished } from 'vitest';
import { permissionPreview } from '../../src/agents/grok/permissionPreview.js';
import { withoutSidePanel } from '../../src/agents/mimo/readingRules.js';
import { matchProseRows } from '../../src/agents/nudgeReading.js';
import { detectPrompt, type DetectedPrompt } from '../../src/core/promptDetector.js';
import { detectStall, signatureFor } from '../../src/core/reasoning.js';
import { ScreenRenderer } from '../../src/core/renderer.js';
import { columnOffset, stringWidth } from '../../src/core/stringWidth.js';
import { panePrelude } from '../../src/daemon/paneScript.js';
import { Daemon } from '../../src/daemon/server.js';
import { clippedSuggestion } from '../fixtures/stalls/clipped-suggestion.mjs';

function screen(cols = 80, rows = 24) {
  const renderer = new ScreenRenderer({ cols, rows });
  onTestFinished(() => renderer.dispose());
  return renderer;
}

// Exercise the pane up to open() with the actual viewer parser, without a DOM or a socket.
function paneTerminal(script = panePrelude + readFileSync('src/viewer/pane.js', 'utf8')) {
  const opened = new Error('stop before drawing');
  const terminals: xterm.Terminal[] = [];
  class Terminal extends xterm.Terminal {
    override open() { terminals.push(this); throw opened; }
  }
  const window = {} as { ShellPuppetPane: { create(options: object): void } };
  runInNewContext(script, { window, document: {}, Terminal });
  expect(() => window.ShellPuppetPane.create({})).toThrow(opened);
  const term = terminals[0]!;
  onTestFinished(() => term.dispose());
  return term;
}

const samples = [
  ['A', 1], ['é', 1], ['e\u0301', 1], ['─', 1], ['·', 1], ['✓', 1], ['❤', 1], ['❤︎', 1],
  ['界', 2], ['Ａ', 2], ['𠀀', 2], ['\u{1b000}', 2], ['\u{17000}', 2],
  ['🌷', 2], ['😀', 2], ['✅', 2], ['🫠', 2], ['😀\u0301', 2], ['🌷😀', 4],
  ['👍🏽', 2], ['👨‍👩‍👧‍👦', 2], ['🇬🇧', 2], ['🇦🇧🇨🇩', 4], ['❤️', 1], ['1️⃣', 1], ['#\u20e3', 1],
  ['⚠️', 1], ['✅️', 2], ['❤️‍🔥', 2], ['❤️‍⚕️', 1], ['🏳️‍🌈', 2], ['👩‍⚕️', 2],
  ['a\uFE0F', 1], ['a\u200db', 2], ['1\u200d🌷', 3], ['1', 1], ['#', 1], ['\u0301', 1],
] as const;

it('measures plain text, daemon cells and viewer cells alike', async () => {
  const renderer = screen();
  const viewer = paneTerminal();
  for (const [text, width] of samples) {
    const bytes = '\r\x1b[K' + text + '!';
    await renderer.write(bytes);
    await new Promise<void>(done => viewer.write(bytes, done));
    expect.soft([stringWidth(text), renderer.cursor.x - 1, viewer.buffer.active.cursorX - 1], text)
      .toEqual([width, width, width]);
    expect.soft(viewer.buffer.active.getLine(0)?.getCell(width)?.getChars(), text).toBe('!');
  }
});

it('serves the width table with the pane through the daemon route', async () => {
  const daemon = Object.create(Daemon.prototype) as Daemon;
  daemon['portValue'] = 4200;
  const req = { method: 'GET', url: '/viewer/pane.js', headers: { host: 'localhost:4200' } } as IncomingMessage;
  const chunks: string[] = [];
  const append = (chunk: string | Buffer) => chunks.push(chunk.toString());
  const res = { setHeader() {}, writeHead(status: number) { expect(status).toBe(200); }, write: append, end: append };
  await daemon['handleRequest'](req, res as unknown as ServerResponse);
  const viewer = paneTerminal(chunks.join(''));
  await new Promise<void>(done => viewer.write('🌷⚠️!', done));
  expect(viewer.buffer.active.getLine(0)?.getCell(3)?.getChars()).toBe('!');
});

it.each(['approval', 'compact-approval'])('fits every Hermes %s row in its 56-column frame', async name => {
  const lines = readFileSync('test/fixtures/hermes/' + name + '.ansi', 'utf8').split(/\r?\n/u);
  const start = lines.findIndex(line => line.includes('╭'));
  const end = lines.findIndex((line, i) => i > start && line.startsWith('╰'));
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start + 1);
  const frame = lines.slice(start, end + 1);
  const cols = frame[0]!.slice(frame[0]!.indexOf('╭')).length;
  expect(cols).toBe(56);
  const renderer = screen(cols, frame.length + 1);
  const viewer = paneTerminal();
  viewer.resize(cols, frame.length + 1);
  const bytes = frame.join('\r\n');
  await renderer.write(bytes);
  await new Promise<void>(done => viewer.write(bytes, done));
  for (const term of [renderer['term'], viewer]) {
    for (const [i, line] of frame.entries()) {
      const row = term.buffer.active.getLine(i)!;
      expect(row.isWrapped).toBe(false);
      expect(row.getCell(cols - 1)?.getChars()).toBe(line.at(-1));
      expect(stringWidth(row.translateToString(true))).toBe(cols);
    }
  }
});

it.each([['🌷', 2], ['✅', 2], ['👍🏽', 2], ['🇬🇧', 2], ['👩‍👩‍👦', 2], ['❤️', 1], ['1️⃣', 1], ['❤️‍🔥', 2]] as const)(
  'keeps %s in one cell across writes and at a column cut', async (text, width) => {
    const renderer = screen();
    await renderer.write('a');
    for (const point of text) await renderer.write(point);
    await renderer.write('z');
    expect(renderer.cursor.x).toBe(2 + width);
    const cell = renderer['term'].buffer.active.getLine(0)!.getCell(1)!;
    expect([cell.getChars(), cell.getWidth()]).toEqual([text, width]);
    expect(columnOffset('a' + text + 'z', width)).toBe(1);
    expect(columnOffset('a' + text + 'z', 1 + width)).toBe(1 + text.length);
  });

it('replaces both columns in the middle of a row on successive repaints', async () => {
  const renderer = screen();
  await renderer.write('abcdefgh');
  for (const row of ['ab🌷tail', 'ab✅done']) {
    await renderer.write('\r' + row);
    expect.soft(renderer.snapshot().screen).toBe(row);
    expect.soft(renderer.cursor.x).toBe(8);
  }
});

it('rejects a wrap through a skin tone even if the joined rows spell the draft', () => {
  const draft = 'abcd👍🏽end';
  expect(matchProseRows(['abcd👍', '🏽end'], draft, 5)).toBe(false);
  expect(matchProseRows(['abcd', '👍🏽end'], draft, 5)).toBe(true);
});

it('withholds a scrolled tail when the width of a hidden skin tone is unknown', () => {
  const tail = ['first', 'last'];
  expect(matchProseRows(tail, '👍🏽 now first last', 5, 'above')).toBe('partial');
  expect(matchProseRows(tail, '👍 now first last', 5, 'above')).toBe('folded');
});

it('replays the serialised screen and capture in the same cells after a resize', async () => {
  const renderer = screen();
  const viewer = paneTerminal();
  await renderer.write('\x1b[?1049h1234567🌷tail');
  renderer.resize(8, 4);
  await renderer.flush();
  expect.soft(renderer.snapshot().lines).toEqual(['1234567']);
  await renderer.write('\x1b[H1234567🌷\x1b[32m✅\x1b[0m❤️!');
  expect(renderer.snapshot().lines).toEqual(['1234567', '🌷✅❤️!']);
  expect(renderer.cursor).toEqual({ x: 6, y: 1 });
  viewer.resize(8, 4);
  for (const state of [await renderer.serialize(), (await renderer.capture({ above: 0, scrollback: 0 })).state]) {
    await new Promise<void>(done => viewer.write('\x1bc' + state, done));
    const grid = viewer.buffer.active;
    expect([grid.cursorX, grid.cursorY]).toEqual([6, 1]);
    expect(grid.getLine(1)?.translateToString(true)).toBe('🌷✅❤️!');
    expect(grid.getLine(1)?.getCell(5)?.getChars()).toBe('!');
  }
});

it('recognises a wrapped question when wide ticks bring the message to the margin', () => {
  // The heading and first choice both occupy 17 columns.
  const rows = ['●  ✅✅Review the', 'se?', '◆', '│  ● Continue now', '│  ○ Stop', '└'];
  expect(detectPrompt(rows.join('\n'), 'mimo')?.question).toBe('✅✅Review these?');
});

it('checks the key hints of a chooser in columns', () => {
  const rows = 'Continue?\n  Yes ✅  y\n  No      n';
  expect(detectPrompt(rows, 'grok')?.options).toEqual(['Yes ✅ y', 'No n']);
  expect(detectPrompt(rows.replace('No ', 'No'), 'grok')).toBeNull();
});

it('recognises a wide joined cell on a wrapped choice and keeps a text heart narrow', () => {
  const rows = ['  │  > Continue?', '  │  1 (•) Yes', '  │  2 (○) Stop', '❤️‍🔥 here', '  │', '  1/2:select'];
  const prompt: DetectedPrompt = { question: 'Continue?', options: ['Yes', 'Stop'], optionRows: [1, 2],
    rows: [0, 3], basis: 'marker', signature: 'sample' };
  expect(permissionPreview(rows, prompt, undefined, 16)).toBeDefined();
  rows[3] = '❤️ here';
  expect(permissionPreview(rows, prompt, undefined, 16)).toBeUndefined();
});

it('does not extend the Grok footer across an empty next row one cell short of a wrap', () => {
  const footer = '  1/2:select  │  ';
  const cols = footer.length + 1;
  const rows = ['  │  > Continue?', '  │  1 (•) Yes', '  │  2 (○) Stop', '  │', footer, '', 'Ctrl+f:expand'];
  const cells = rows.map(text => ({ text: text || ' '.repeat(cols), wrapped: false }));
  const prompt: DetectedPrompt = { question: 'Continue?', options: ['Yes', 'Stop'], optionRows: [1, 2],
    rows: [0, 2], basis: 'marker', signature: 'sample' };
  expect(permissionPreview(rows, prompt, cells, cols)).toEqual({ canToggle: false });
});

it('cuts the MiMo side panel at the same column on rows with different emoji', async () => {
  const renderer = screen();
  const rows = ['  ┃  👩‍👩‍👦        !', '  ┃  Build · ✅ ', '  ╹' + '▀'.repeat(13)];
  await renderer.write(rows.map(row => row + '█ side').join('\r\n'));
  const cropped = withoutSidePanel(renderer.styledLines().lines);
  expect(cropped.map(line => line.text)).toEqual(rows.map(row => row.trimEnd()));
  expect(cropped[0]!.spans.at(-1)?.to).toBe(rows[0]!.length);
});

it('checks the clipped suggestion against the right edge in columns', async () => {
  const renderer = screen();
  await renderer.write(clippedSuggestion().replace('Consider', '✅✅ the'));
  const view = renderer.styledLines({ above: 128, extendWrapped: false });
  expect(detectStall(view.lines, signatureFor('mimo', 'mimo')!, false, view.firstVisible)?.reason).toBe('output-limit');
});
