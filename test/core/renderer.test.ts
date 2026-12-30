import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScreenRenderer } from '../../src/core/renderer.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { markFilteredSelectedOption } from '../../src/core/selection.js';

const renderers: ScreenRenderer[] = [];

function makeRenderer(cols = 40, rows = 5, scrollback = 100): ScreenRenderer {
  const r = new ScreenRenderer({ cols, rows, scrollback });
  renderers.push(r);
  return r;
}

afterEach(async () => {
  while (renderers.length > 0) await renderers.pop()?.dispose();
});

describe('ScreenRenderer row paint revisions', () => {
  it('attributes parsed text to its row and input revision across queued writes', async () => {
    const r = makeRenderer();
    // The editor write arrived before the settle boundary and is still in the
    // parser queue. The labelled writes bracket the editor with unrelated ink.
    void r.write('\x1b[3;1Howned draft');
    void r.write('\x1b[s\x1b[1;1Howned draft\x1b[', 2);
    void r.write('5;1Hstatus\x1b[u', 3);
    await r.flush();
    expect(r.regionPaintedAfter(0, 1, 1)).toBe(true);
    expect(r.regionPaintedAfter(4, 5, 2)).toBe(true);
    expect(r.regionPaintedAfter(1, 4, 1)).toBe(false);
    // Identical ink on the editor is a fresh paint. A later key must acquire
    // its own revision, even when its spinner output includes the draft text.
    void r.write('\x1b[3;1Howned draft', 4);
    void r.write('\x1b[1;1Howned draft', 5);
    await r.flush();
    expect(r.regionPaintedAfter(2, 3, 3)).toBe(true);
    expect(r.regionPaintedAfter(2, 3, 4)).toBe(false);
  });

  it('follows painted lines through a scroll and leaves a pending wrap on its destination row', async () => {
    const r = makeRenderer(8, 4);
    await r.write('12345678');
    await r.write('next', 1);
    expect(r.regionPaintedAfter(0, 1, 0)).toBe(false);
    expect(r.regionPaintedAfter(1, 2, 0)).toBe(true);
    await r.write('\x1b[4;1H\r\n');
    expect(r.regionPaintedAfter(0, 1, 0)).toBe(true);
    expect(r.regionPaintedAfter(1, 2, 0)).toBe(false);
  });

  it('counts a printed caret space and ignores a wide character discarded at the margin', async () => {
    const r = makeRenderer(8, 4);
    await r.write('\x1b[?7l\x1b[2;8H界', 1);
    expect(r.regionPaintedAfter(1, 2, 0)).toBe(false);
    await r.write('\x1b[2;8H\x1b[7m \x1b[0m', 2);
    expect(r.regionPaintedAfter(1, 2, 1)).toBe(true);
  });
});

describe('ScreenRenderer.snapshot', () => {
  it('marks an inverse-video selected menu option in text and reports its index', async () => {
    const r = makeRenderer(60, 6);
    await r.write('Choose a build?\r\n  1. Debug\r\n\x1b[7m  2. Release\x1b[0m');
    const screen = r.snapshot().screen;
    expect(screen).toContain('⟦SP:selected⟧   2. Release');
    expect(detectPrompt(screen)?.options).toEqual(['1. Debug', '2. Release']);
    expect(detectPrompt(screen)?.selectedOption).toBe(1);
    expect(r.lastLines(2)).toEqual(['  1. Debug', '⟦SP:selected⟧   2. Release']);
    expect(await r.serialize()).not.toContain('⟦SP:selected⟧');
  });

  it('marks a background-colour selected menu option', async () => {
    const r = makeRenderer(60, 6);
    await r.write('Choose a build?\r\n\x1b[44m  1. Debug\x1b[0m\r\n  2. Release');
    expect(r.snapshot().screen).toContain('⟦SP:selected⟧   1. Debug');
  });

  it('leaves ordinary highlighting and unstyled menus alone', async () => {
    const r = makeRenderer(60, 6);
    await r.write('Status: \x1b[7mREADY\x1b[0m\r\nChoose a build?\r\n  1. Debug\r\n  2. Release');
    expect(r.snapshot().screen).toBe('Status: READY\nChoose a build?\n  1. Debug\n  2. Release');
  });

  it('keeps the same prompt signature as a styled selection moves', async () => {
    const r = makeRenderer(60, 6);
    await r.write('Choose a build?\r\n\x1b[7m  1. Debug\x1b[0m\r\n  2. Release');
    const first = detectPrompt(r.snapshot().screen)!;
    await r.write('\x1b[2;1H\x1b[0K  1. Debug\x1b[3;1H\x1b[7m  2. Release\x1b[0m');
    const moved = detectPrompt(r.snapshot().screen)!;
    expect(moved.signature).toBe(first.signature);
    expect(first.selectedOption).toBe(0);
    expect(moved.options).toEqual(['1. Debug', '2. Release']);
    expect(moved.selectedOption).toBe(1);
  });

  it('does not infer a selection when two option rows are highlighted', async () => {
    const r = makeRenderer(60, 6);
    await r.write('Choose a build?\r\n\x1b[7m  1. Debug\x1b[0m\r\n\x1b[44m  2. Release\x1b[0m');
    const screen = r.snapshot().screen;
    expect(screen).toBe('Choose a build?\n  1. Debug\n  2. Release');
    expect(detectPrompt(screen)?.selectedOption).toBeUndefined();
  });

  it('does not infer a selection from a highlighted keyword under half the row', async () => {
    const r = makeRenderer(60, 6);
    await r.write('Choose a build?\r\n  1. \x1b[7mAlpha\x1b[0mBeta\r\n  2. Release');
    const screen = r.snapshot().screen;
    expect(screen).toBe('Choose a build?\n  1. AlphaBeta\n  2. Release');
    expect(detectPrompt(screen)?.selectedOption).toBeUndefined();
  });

  it('keeps the selection marker when preceding reasoning is filtered', async () => {
    const r = makeRenderer(60, 6);
    await r.write('Thinking\r\nChoose a build?\r\n  1. Debug\r\n\x1b[44m  2. Release\x1b[0m');
    const filtered = ['[reasoning hidden: 1 line]', 'Choose a build?', '  1. Debug', '  2. Release'];
    expect(markFilteredSelectedOption(filtered, r.styledLines().lines)).toEqual([
      '[reasoning hidden: 1 line]', 'Choose a build?', '  1. Debug', '⟦SP:selected⟧   2. Release',
    ]);
    expect(detectPrompt(markFilteredSelectedOption(filtered, r.styledLines().lines).join('\n'))?.selectedOption).toBe(1);
  });

  it('renders plain text with the cursor after it', async () => {
    const r = makeRenderer();
    await r.write('hello');
    const snap = r.snapshot();
    expect(snap.screen).toBe('hello');
    expect(snap.cursor).toEqual({ x: 5, y: 0 });
  });

  it('applies cursor movement sequences', async () => {
    const r = makeRenderer();
    await r.write('abc\x1b[1;1HX'); // move to row 1 col 1, overwrite the a
    expect(r.snapshot().screen).toBe('Xbc');
  });

  it('clears the screen on ED2 + home', async () => {
    const r = makeRenderer();
    await r.write('line1\r\nline2\r\nline3');
    await r.write('\x1b[2J\x1b[H');
    const snap = r.snapshot();
    expect(snap.screen).toBe('');
    expect(snap.cursor).toEqual({ x: 0, y: 0 });
  });

  it('wraps long lines at the column limit', async () => {
    const r = makeRenderer(10, 5);
    await r.write('abcdefghijKL');
    expect(r.snapshot().lines).toEqual(['abcdefghij', 'KL']);
  });

  it('preserves interior blank lines while trimming the blank tail', async () => {
    const r = makeRenderer();
    await r.write('a\r\n\r\nb');
    expect(r.snapshot().lines).toEqual(['a', '', 'b']);
  });

  it('renders wide (CJK) characters, occupying two cells each', async () => {
    const r = makeRenderer();
    await r.write('你好');
    const snap = r.snapshot();
    expect(snap.screen).toBe('你好');
    expect(snap.cursor.x).toBe(4); // two cells per character
  });

  it('switches to the alternate screen buffer and back', async () => {
    const r = makeRenderer();
    await r.write('main content');
    // Enter the alt screen and home the cursor: 1049 preserves the cursor
    // position across the switch, so real TUIs home it before drawing.
    await r.write('\x1b[?1049h\x1b[H');
    expect(r.snapshot().screen).toBe('');
    await r.write('alt content');
    expect(r.snapshot().screen).toBe('alt content');
    await r.write('\x1b[?1049l'); // leave alt screen
    expect(r.snapshot().screen).toBe('main content');
  });

  it('shows only the final viewport once output scrolls', async () => {
    const r = makeRenderer(40, 3, 100);
    await r.write(['one', 'two', 'three', 'four', 'five'].join('\r\n'));
    expect(r.snapshot().lines).toEqual(['three', 'four', 'five']);
  });

  it('reports new geometry after resize', async () => {
    const r = makeRenderer(40, 5);
    await r.write('resize me');
    r.resize(80, 10);
    const snap = r.snapshot();
    expect(snap.cols).toBe(80);
    expect(snap.rows).toBe(10);
    expect(snap.screen).toContain('resize me');
  });

  it.each([
    { name: 'missing buffer set', buffers: undefined },
    { name: 'read-only capacity', buffers: { alt: { lines: Object.freeze({ length: 0, maxLength: 34 }) } } },
  ])('keeps a healthy viewport usable with a $name in xterm', async ({ buffers }) => {
    const onFault = vi.fn();
    const r = new ScreenRenderer({ cols: 80, rows: 34, onFault });
    renderers.push(r);
    await r.write('shell prompt');
    const term = r['term'];
    const core = (term as unknown as { _core: { buffer: unknown } })._core;
    // xterm itself keeps its real buffers. Only the private interface seen by the renderer changes.
    r['term'] = new Proxy(term, {
      get(target, key): unknown {
        if (key === '_core') return { buffer: core.buffer, buffers };
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    r.resize(80, 24);
    r.resize(100, 30);
    expect(onFault).not.toHaveBeenCalled();
    await r.write('\r\nstill live');
    expect(r.snapshot()).toMatchObject({ cols: 100, rows: 30, lines: ['shell prompt', 'still live'] });
  });

  it.each([
    { name: 'null', lines: (): unknown => null },
    { name: 'a throwing getter', lines: (): unknown => { throw new Error('private interface changed'); } },
  ])('keeps a session live when narrowing with an alternate line list that is $name', async ({ lines }) => {
    const onFault = vi.fn();
    const r = new ScreenRenderer({ cols: 80, rows: 24, onFault });
    renderers.push(r);
    await r.write('shell prompt');
    r.resize(140, 40);
    const term = r['term'];
    const core = (term as unknown as { _core: { buffer: unknown; buffers: { normal: unknown } } })._core;
    const alt = {};
    Object.defineProperty(alt, 'lines', { get: lines });
    r['term'] = new Proxy(term, {
      get(target, key): unknown {
        if (key === '_core') return { buffer: core.buffer, buffers: { normal: core.buffers.normal, alt } };
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    r.resize(80, 24);
    expect(onFault).not.toHaveBeenCalled();
    await r.write('\r\nstill live');
    expect(r.snapshot()).toMatchObject({ cols: 80, rows: 24 });
    expect(r.snapshot().screen).toContain('still live');
  });

  it.each([[220, 40], [96, 31], [81, 25]])(
    'preserves an alternate-screen dialog when growing to %ix%i after a shrink',
    async (cols, rows) => {
      const onFault = vi.fn();
      const r = new ScreenRenderer({ cols: 120, rows: 34, onFault });
      renderers.push(r);
      await r.write('shell prompt');
      r.resize(80, 24);
      // Scroll at the foot of the alternate screen, then draw the dialog with
      // its cursor above the footer, as a full-screen program does.
      await r.write('\x1b[?1049h\x1b[24;1H' + 'loading\r\n'.repeat(10) +
        '\x1b[2J\x1b[HPermission required\x1b[24;1HAllow once?\x1b[12;1H');
      const dialog = r.snapshot();
      r.resize(cols, rows);
      expect(onFault).not.toHaveBeenCalled();
      expect(r.snapshot()).toMatchObject({ cols, rows, lines: dialog.lines, cursor: dialog.cursor });
      await r.write(`\x1b[${String(rows)};${String(cols)}HX`);
      expect(r.snapshot().lines[rows - 1]?.[cols - 1]).toBe('X');
      r.resize(80, 24);
      expect(onFault).not.toHaveBeenCalled();
      await r.write('\x1b[?1049l');
      expect(r.snapshot().screen).toBe('shell prompt');
    },
  );
});

describe('ScreenRenderer.lastLines', () => {
  it('crosses the scrollback boundary in order', async () => {
    // Design §6 names this case explicitly: lastLines across the scrollback
    // boundary. 20 lines into a 5-row viewport → lines 1 to 15 live in
    // scrollback, 16 to 20 in the viewport. Asking for 10 must span both, in order.
    const r = makeRenderer(40, 5, 100);
    const numbered = Array.from({ length: 20 }, (_, i) => `line-${String(i + 1).padStart(2, '0')}`);
    await r.write(numbered.join('\r\n'));

    expect(r.snapshot().lines).toEqual(numbered.slice(15)); // viewport: 16 to 20
    expect(r.lastLines(10)).toEqual(numbered.slice(10)); // 11 to 20: scrollback + viewport
  });

  it('returns everything written when asked for more than exists', async () => {
    const r = makeRenderer(40, 5, 100);
    await r.write('a\r\nb\r\nc');
    expect(r.lastLines(500)).toEqual(['a', 'b', 'c']);
  });

  it('ignores the blank viewport tail but keeps interior blanks', async () => {
    const r = makeRenderer(40, 10, 100);
    await r.write('top\r\n\r\nbottom');
    expect(r.lastLines(3)).toEqual(['top', '', 'bottom']);
  });

  it('returns an empty array for a blank terminal or a non-positive count', async () => {
    const r = makeRenderer();
    expect(r.lastLines(5)).toEqual([]);
    await r.write('x');
    expect(r.lastLines(0)).toEqual([]);
    expect(r.lastLines(-3)).toEqual([]);
  });
});

describe('ScreenRenderer.flush', () => {
  it('resolves only after queued writes are parsed', async () => {
    const r = makeRenderer();
    // Deliberately not awaiting the individual writes.
    void r.write('first ');
    void r.write('second');
    await r.flush();
    expect(r.snapshot().screen).toBe('first second');
  });
});

describe('ScreenRenderer.styledLines', () => {
  it('keeps string offsets and visible padding styles across wide and combined characters', async () => {
    const r = makeRenderer(10, 5);
    await r.write('\x1b[31m你🙂e\u0301\x1b[44m  \x1b[0mX\x1b[42m  Y');
    const { lines } = r.styledLines();
    expect(lines.map(line => line.text)).toEqual(['你🙂e\u0301  X', 'Y']);
    expect(lines[0]!.wrapPadding).toBe(2);
    expect(lines[1]!.wrapped).toBe(true);
    expect(lines[0]!.spans.map(({ from, to, fg, bg }) => ({ from, to, fg, bg }))).toEqual([
      { from: 0, to: 5, fg: 'p1', bg: null },
      { from: 5, to: 7, fg: 'p1', bg: 'p4' },
      { from: 7, to: 8, fg: null, bg: null },
    ]);
    expect(lines[1]!.spans[0]).toMatchObject({ from: 0, to: 1, fg: null, bg: 'p2' });
  });
});
