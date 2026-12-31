import * as fs from 'node:fs';
import * as vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

/** Exercise the shipped pane script without starting a browser or a daemon. */
function fixture(captureMode = false, withScreen = false, dashboard = false) {
  const fonts = new EventTarget();
  const cell = { width: 8, height: 16 };
  let glyphWidth = cell.width;
  const screen = { clientWidth: 889, clientHeight: 606, offsetWidth: 889, offsetHeight: 606,
    classList: { toggle() {} }, addEventListener() {}, removeEventListener() {}, getBoundingClientRect: () => ({ top: 0, bottom: 240, height: 240 }) };
  let input: (data: string) => void = () => {};
  let binaryInput: (data: string) => void = () => {};
  const sent: (string | Uint8Array)[] = [];
  const calls: string[] = [];
  const writes: (() => void)[] = [];
  const frames: (() => void)[] = [];
  const textarea = new EventTarget();
  const element = new EventTarget();
  const clipboard = { writeText: vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined) };
  const banner = { hidden: true, textContent: '', querySelector: () => null };
  const modeHint = { textContent: '' };
  const showBanner = vi.spyOn(banner, 'querySelector');
  const document = Object.assign(new EventTarget(), { fonts, activeElement: textarea, hasFocus: (): boolean => true });
  let osc!: (data: string) => boolean;
  class Terminal {
    cols = 80;
    rows = 24;
    options = { fontSize: 13 };
    element = Object.assign(element, { querySelector: (selector: string) => withScreen && selector === '.xterm-screen' ? screen : null, style: {} });
    textarea = textarea;
    parser = { registerOscHandler: (code: number, handler: typeof osc) => {
      expect(code).toBe(52);
      osc = handler;
    } };
    buffer = { active: { cursorX: 0, cursorY: 0, baseY: 0, viewportY: 0 } };
    _core = {
      _coreBrowserService: { onDprChange: () => ({ dispose() {} }) },
      _viewport: { queueSync() {} },
      _renderService: { dimensions: { device: { cell } }, addRefreshCallback() {} },
      _charSizeService: { measure() { cell.width = glyphWidth; } },
    };
    open() {}
    attachCustomKeyEventHandler() {}
    onData(callback: (data: string) => void) { input = callback; }
    onBinary(callback: (data: string) => void) { binaryInput = callback; }
    write(data: string | Uint8Array, done: () => void) {
      calls.push(data.length === 0 ? 'marker' : 'write');
      writes.push(done);
    }
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
      calls.push(`resize ${String(cols)} ${String(rows)}`);
    }
    dispose() { calls.push('dispose'); }
  }
  let message: (event: { data: string | ArrayBuffer }) => void = () => {};
  const sockets: Socket[] = [];
  class Socket {
    readyState = 1;
    onopen = () => {};
    onclose = () => {};
    constructor() { sockets.push(this); }
    set onmessage(callback: typeof message) { message = callback; }
    send(data: string | Uint8Array) { sent.push(data); }
    close() { this.readyState = 3; this.onclose(); }
  }
  const window = Object.assign(new EventTarget(), {
    atob, btoa, TextDecoder,
    queueMicrotask, devicePixelRatio: 1,
    getComputedStyle: () => ({ width: '889px', height: '606px', paddingLeft: 0, paddingRight: 0, paddingTop: 0, paddingBottom: 0 }),
    requestAnimationFrame: (callback: () => void) => { frames.push(callback); },
    cancelAnimationFrame() {},
    performance: { now: () => Date.now() },
  });
  vm.runInNewContext(fs.readFileSync('src/viewer/pane.js', 'utf8'), {
    window, document, installTerminalWidth() {},
    navigator: { userAgent: 'test', clipboard }, location: { host: 'localhost' },
    Terminal, WebSocket: Socket, ArrayBuffer, Uint8Array, Date, setTimeout, clearTimeout,
  });
  const readyReasons: string[] = [];
  const pane = (Reflect.get(window, 'ShellPuppetPane') as { create(config: unknown): {
    belowDashboardFloor(): boolean; destroy(): void; relayout(deliberate: boolean): void;
    setFontOverride(value: number): void; setReadOnly(value: boolean): void;
    registerLayout(eligible: boolean, real?: boolean): void; autoFitGrid(): boolean;
  } }).create({ container: { clientWidth: 889, clientHeight: 606, parentElement: withScreen ? screen : null, dataset: {} },
    sessionId: 'fixture',
    captureMode, initialFontOverride: 13, elements: { banner, modeHint },
    ...(dashboard ? { dashboardProof: 'test-proof', onGeometryReady: (reason: string) => readyReasons.push(reason) } : {}) });
  return {
    pane, calls, window, clipboard, document, textarea, sent, banner, showBanner, modeHint,
    readyReasons, closeSocket: () => sockets.at(-1)!.close(), openSocket: () => sockets.at(-1)!.onopen(),
    control: (frame: Record<string, unknown>) => { message({ data: JSON.stringify({ type: 'geometry', ...frame }) }); },
    input: (data: string) => input(data), binaryInput: (data: string) => binaryInput(data),
    osc: (data: string) => osc(data),
    gesture(type = 'keydown', trusted = true, values: Record<string, unknown> = {}) {
      const event = new Event(type);
      for (const [name, value] of Object.entries({
        key: 'x', repeat: false, button: 0, isTrusted: trusted, timeStamp: Date.now(), ...values,
      })) Object.defineProperty(event, name, { value });
      (type === 'mouseup' || type === 'pointerup' ? window : element).dispatchEvent(event);
    },
    loadFont(width: number) { glyphWidth = width; fonts.dispatchEvent(new Event('loadingdone')); },
    frame: () => { for (const callback of frames.splice(0)) callback(); },
    bytes: () => { message({ data: new Uint8Array([65, 10]).buffer }); },
    geometry: (cols: number) => { message({ data: JSON.stringify({ type: 'geometry', cols, rows: 24, control: 'held' }) }); },
    drain: () => { while (writes.length > 0) writes.shift()!(); },
    paint: () => { while (frames.length > 0) frames.shift()!(); },
  };
}

it.each(['identity', 'exited', 'input-refused'])('shows an unknown exit code from %s', type => {
  const f = fixture();
  try {
    f.control({ type, exited: true, reason: 'exited', exitCode: null, exitCodeUnknown: true });
    expect(f.modeHint.textContent).toContain('ended (exit code unknown)');
  } finally { f.pane.destroy(); }
});

describe('pane binary input', () => {
  it('sends one byte per onBinary character in one binary frame', () => {
    const f = fixture();
    try {
      f.sent.length = 0;
      f.binaryInput('\x1b[M \x84%');
      expect(f.sent).toHaveLength(1);
      expect(f.sent[0]).toBeInstanceOf(Uint8Array);
      expect(Array.from(f.sent[0] as Uint8Array)).toEqual([0x1b, 0x5b, 0x4d, 0x20, 0x84, 0x25]);
      f.input('x');
      expect(f.sent[1]).toBe('x');
    } finally { f.pane.destroy(); }
  });

  it('suppresses binary reports while the pane is read-only', () => {
    const f = fixture();
    try {
      f.pane.setReadOnly(true);
      f.sent.length = 0;
      f.binaryInput('\x1b[M \x84%');
      expect(f.sent).toHaveLength(0);
    } finally { f.pane.destroy(); }
  });
});

describe('OSC 52 clipboard writes', () => {
  it('validates the OSC handler payload as canonical base64 and UTF-8 up to one MiB', () => {
    const f = fixture();
    try {
      const limit = 1024 * 1024;
      f.gesture();
      for (const payload of ['c;?', 'p;YQ==', 'cp;YQ==', 'YQ==', 'c;YQ', 'c;Y Q=',
        'c;AA=A', 'c;YR==', 'c;____', 'c;/w==',
        'c;' + Buffer.alloc(limit + 1).toString('base64'), 'c;' + 'A'.repeat(4 * Math.ceil(limit / 3) + 4)]) {
        expect(f.osc(payload)).toBe(true);
      }
      expect(f.clipboard.writeText).not.toHaveBeenCalled();
      for (const [target, text] of [['c', ''], ['', 'line\n✓'], ['c', 'a'.repeat(limit)]] as const) {
        expect(f.osc(target + ';' + Buffer.from(text).toString('base64'))).toBe(true);
        expect(f.clipboard.writeText).toHaveBeenLastCalledWith(text);
      }
    } finally { f.pane.destroy(); }
  });

  it('admits printable characters, the listed editing and navigation keys, and the primary button', () => {
    const f = fixture();
    const admits = (type: string, values: Record<string, unknown>) => {
      f.textarea.dispatchEvent(new Event('blur'));
      f.clipboard.writeText.mockClear();
      f.gesture(type, true, values);
      f.osc('c;YQ==');
      return f.clipboard.writeText.mock.calls.length === 1;
    };
    try {
      for (const key of [' ', '5', '?', 'é', 'a\u0301', '界', '😀', 'Enter', 'Tab', 'Backspace',
        'Delete', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']) {
        expect(admits('keydown', { key }), key).toBe(true);
      }
      for (const key of ['Alt', 'AltGraph', 'CapsLock', 'Control', 'Fn', 'FnLock', 'Hyper', 'Meta',
        'NumLock', 'ScrollLock', 'Shift', 'Super', 'Symbol', 'SymbolLock', 'F1', 'Paste', 'MediaPlayPause',
        'Unidentified', 'Dead', 'Insert', '', '\n', '\u0001', '\ud800', 'x\n', 'xy']) {
        expect(admits('keydown', { key }), key).toBe(false);
      }
      for (const button of [0, 1, 2, 3, 4]) expect(admits('mousedown', { button })).toBe(button === 0);
      f.document.activeElement = new EventTarget();
      f.gesture();
      f.document.activeElement = f.textarea;
      f.osc('c;YQ==');
      expect(f.clipboard.writeText).not.toHaveBeenCalled();
    } finally { f.pane.destroy(); }
  });

  it('requires both clocks to show a recent gesture, including time spent waiting for dispatch', () => {
    vi.useFakeTimers();
    const f = fixture();
    let eventNow = 8000;
    f.window.performance.now = () => eventNow;
    try {
      for (const [dispatchDelay, elapsedEvent, elapsedWall, accepted] of [
        [0, 3000, 3000, true], [0, 3001, 0, false], [0, 0, 3001, false],
        [1000, 0, 0, true], [1001, 0, 0, false], [1000, 0, 1001, true], [1000, 0, 2001, false],
        [2001, 0, 0, false], [-1, 0, 0, false],
        [0, -1, 0, false], [0, 0, -1, false], [NaN, 0, 0, false], [0, Infinity, 0, false],
      ] as const) {
        f.clipboard.writeText.mockClear();
        eventNow = 8000;
        vi.setSystemTime(10_000);
        f.gesture('keydown', true, { timeStamp: eventNow - dispatchDelay });
        eventNow += elapsedEvent;
        vi.setSystemTime(10_000 + elapsedWall);
        f.osc('c;YQ==');
        expect(f.clipboard.writeText).toHaveBeenCalledTimes(accepted ? 1 : 0);
        if (!accepted) {
          eventNow = 8000;
          vi.setSystemTime(10_000);
          f.osc('c;YQ==');
          expect(f.clipboard.writeText).not.toHaveBeenCalled();
        }
      }
    } finally { f.pane.destroy(); vi.useRealTimers(); }
  });

  it.each(['event clock', 'wall clock', 'focus'])('rechecks the %s after decoding and before writing', change => {
    vi.useFakeTimers({ now: 10_000 });
    const f = fixture();
    try {
      let eventNow = 10_000;
      f.window.performance.now = () => eventNow;
      f.gesture();
      eventNow += 2999;
      vi.setSystemTime(12_999);
      f.window.atob = vi.fn((encoded: string) => {
        if (change === 'event clock') eventNow += 2;
        if (change === 'wall clock') vi.setSystemTime(13_001);
        if (change === 'focus') f.document.activeElement = new EventTarget();
        return atob(encoded);
      });
      expect(f.osc('c;YQ==')).toBe(true);
      expect(f.window.atob).toHaveBeenCalledOnce();
      expect(f.clipboard.writeText).not.toHaveBeenCalled();
    } finally { f.pane.destroy(); vi.useRealTimers(); }
  });

  it('requires a trusted action in the focused pane within three seconds and forgets it on blur', () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      const copy = () => f.osc('c;YQ==');
      try {
        copy();
        f.gesture('mousemove');
        f.gesture('mousedown', false);
        copy();
        expect(f.clipboard.writeText).not.toHaveBeenCalled();
        f.gesture('mousedown');
        vi.advanceTimersByTime(3000);
        copy();
        expect(f.clipboard.writeText).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(1);
        copy();
        f.gesture();
        f.document.hasFocus = () => false;
        copy();
        f.window.dispatchEvent(new Event('blur'));
        f.document.hasFocus = () => true;
        copy();
        f.gesture();
        f.document.activeElement = new EventTarget();
        copy();
        f.textarea.dispatchEvent(new Event('blur'));
        f.document.activeElement = f.textarea;
        copy();
        expect(f.clipboard.writeText).toHaveBeenCalledTimes(1);
        f.gesture();
        copy();
        expect(f.clipboard.writeText).toHaveBeenCalledTimes(2);
      } finally { f.pane.destroy(); }
      copy();
      expect(f.clipboard.writeText).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('accepts Claude Code OSC 52 after a long drag ends in the focused pane', () => {
    vi.useFakeTimers();
    const f = fixture();
    try {
      f.gesture('mousedown');
      vi.advanceTimersByTime(2500);
      f.gesture('mouseup');
      vi.advanceTimersByTime(2600);
      f.osc('c;cmVhZHk=');
      expect(f.clipboard.writeText).toHaveBeenCalledExactlyOnceWith('ready');
    } finally { f.pane.destroy(); vi.useRealTimers(); }
  });

  it('copies after /copy Enter and shows the failure banner once for later unprompted writes', () => {
    vi.useFakeTimers();
    const f = fixture();
    try {
      f.gesture('keydown', true, { key: 'Enter' });
      vi.advanceTimersByTime(860);
      f.osc('c;cmVhZHk=');
      expect(f.clipboard.writeText).toHaveBeenCalledExactlyOnceWith('ready');
      vi.advanceTimersByTime(3001);
      f.osc('c;cmVhZHk=');
      f.osc('c;cmVhZHk=');
      expect(f.clipboard.writeText).toHaveBeenCalledTimes(1);
      expect(f.banner.hidden).toBe(false);
      expect(f.banner.textContent).toContain('Could not copy');
      expect(f.showBanner).toHaveBeenCalledTimes(1);
    } finally { f.pane.destroy(); vi.useRealTimers(); }
  });
});

describe('pane parser lifetime', () => {
  it('registers virtually on reconnect and schedules exactly one stale-layout recovery', () => {
    vi.useFakeTimers();
    const f = fixture(false, true, true);
    try {
      f.openSocket();
      f.control({ cols: 83, rows: 25, control: 'adopt', owned: true, choiceRevision: 1 });
      expect(f.readyReasons).toEqual(['connect']);
      f.pane.registerLayout(true, true);
      expect(f.pane.autoFitGrid()).toBe(false);
      f.closeSocket();
      vi.advanceTimersByTime(2000);
      f.openSocket();
      f.sent.length = 0;
      f.readyReasons.length = 0;
      f.control({ cols: 83, rows: 25, control: 'adopt', owned: false, choiceRevision: 3 });
      expect(f.readyReasons).toEqual(['connect']);
      f.pane.registerLayout(true, false);
      expect(f.pane.autoFitGrid()).toBe(true);
      f.control({ cols: 83, rows: 25, control: 'adopt', owned: false, choiceRevision: 3,
        refusedTakeId: 1, staleLayoutId: true });
      expect(f.readyReasons).toEqual(['connect', 'ready']);
      expect(f.pane.autoFitGrid()).toBe(true);
      expect(f.sent.map(data => JSON.parse(String(data)) as unknown)).toEqual([
        { type: 'layout', layoutId: 2, eligible: true, real: false },
        expect.objectContaining({ type: 'resize', automatic: true, takeId: 1, layoutId: 2 }),
        { type: 'layout', layoutId: 3, eligible: true, real: false },
        expect.objectContaining({ type: 'resize', automatic: true, takeId: 2, layoutId: 3 }),
      ]);
      f.control({ cols: 83, rows: 25, control: 'adopt', owned: false, choiceRevision: 3,
        refusedTakeId: 2, staleLayoutId: true });
      expect(f.readyReasons).toEqual(['connect', 'ready']);
      expect(f.sent).toHaveLength(4);
    } finally { f.pane.destroy(); vi.useRealTimers(); }
  });

  it('uses the loaded font for a floor check before the font refresh frame', () => {
    const f = fixture(false, true);
    try {
      expect(f.pane.belowDashboardFloor()).toBe(false);
      f.loadFont(13);
      const beforeRefresh = f.pane.belowDashboardFloor();
      f.frame();
      expect({ beforeRefresh, afterRefresh: f.pane.belowDashboardFloor() })
        .toEqual({ beforeRefresh: true, afterRefresh: true });
    } finally { f.pane.destroy(); }
  });

  it('defers dashboard disposal, drops late frames and disposes once', async () => {
    const f = fixture();
    f.bytes();
    f.geometry(100);
    f.pane.destroy();
    f.pane.destroy();
    f.bytes();
    f.geometry(120);
    f.pane.relayout(true);
    f.pane.setFontOverride(14);
    expect(f.calls).toEqual(['write', 'marker']);
    f.drain();
    await Promise.resolve();
    expect(f.calls).toEqual(['write', 'marker', 'dispose']);
  });

  it('keeps output and repeated geometry frames in wire order', () => {
    const f = fixture();
    f.bytes();
    f.geometry(100);
    f.geometry(80);
    expect(f.calls).toEqual(['write', 'marker', 'marker']);
    f.drain();
    expect(f.calls).toEqual(['write', 'marker', 'marker', 'resize 100 24', 'resize 80 24']);
    f.pane.destroy();
  });

  it('does not publish screenshot readiness after a capture is closed', async () => {
    const f = fixture(true);
    f.bytes();
    f.drain();
    f.pane.destroy();
    f.paint();
    await Promise.resolve();
    expect(Reflect.get(f.window, '__shellpuppetPainted')).toBeUndefined();
    expect(f.calls.filter(call => call === 'dispose')).toHaveLength(1);
  });
});
