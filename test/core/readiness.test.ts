import * as fs from 'node:fs';
import * as path from 'node:path';
import type { IPty } from 'node-pty';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { moduleFor, resolveAgent } from '../../src/agents/index.js';
import { ScreenRenderer } from '../../src/core/renderer.js';
import { readinessFor, readinessMatches, trackReadiness, waitUntilReady } from '../../src/core/readiness.js';
import { detectPrompt, MUSE_MENU_SETTLE_MS, StalePromptGuard } from '../../src/core/promptDetector.js';
import { DEFAULT_WAIT_TIMEOUT_MS, startReadyLine } from '../../src/core/types.js';
import { Session } from '../../src/core/session.js';
import type { WaitTarget } from '../../src/core/waiter.js';

function target(): WaitTarget & { screen: string; ready: boolean; exited: boolean; painted: boolean; changed: number } {
  return {
    screen: '', ready: false, exited: false, painted: false, changed: Date.now(),
    getScreen() { return this.screen; }, lastChangeAt() { return this.changed; },
    isExited() { return this.exited; }, hasPainted() { return this.painted; },
    lastInput: () => null, observePrompt: () => undefined, isStalePrompt: () => false,
    answerablePrompt: screen => detectPrompt(screen),
  };
}

afterEach(() => vi.useRealTimers());

describe('recorded module readiness', () => {
  it.each([
    ['claude', 'claude-answered', '❯'],
    ['codex', 'codex-answered', 'Ask Codex'],
    ['agy', 'agy-answered', '? for shortcuts'],
    ['grok', 'grok-answered', '│ >'],
    ['opencode', 'opencode-answered', 'ctrl+p'],
    ['mimo', 'mimo-answered', 'ctrl+p'],
    ['qoder', 'qoder-answered-first-turn', 'Type your message'],
    ['muse', 'live96-3-done-composer-hint', 'Voice input (Alt+V to start)'],
  ])('%s recognises %s and needs its recorded signal', async (name, capture, signal) => {
    const base = path.join(__dirname, '..', 'fixtures', 'reasoning', capture);
    const meta = JSON.parse(fs.readFileSync(`${base}.json`, 'utf8')) as { cols: number; rows: number };
    const renderer = new ScreenRenderer(meta);
    try {
      await renderer.write(fs.readFileSync(`${base}.ansi`, 'utf8'));
      const screen = renderer.snapshot().screen;
      const readiness = moduleFor(name)!.readiness!;
      expect(readinessMatches(readiness, screen, target(), 0)).toBe(true);
      expect(readinessMatches(readiness, screen.replaceAll(signal, ''), target(), 0)).toBe(false);
      if (name === 'muse') {
        expect(readinessMatches(readiness, `${screen.split('Voice input')[0]}Voice input (Alt+V to start)`, target(), 0)).toBe(false);
      }
    } finally { await renderer.dispose(); }
  });

  it('selects defaults only on opt-in and refuses unknown programs before spawning', () => {
    const module = moduleFor(resolveAgent(undefined, 'qodercli').agent)!;
    expect(readinessFor({ command: 'qodercli' }, module)).toBeUndefined();
    expect(readinessFor({ command: 'qodercli', waitReady: true }, module)).toBe(module.readiness);
    expect(readinessFor({ command: 'qodercli', waitReady: true, readyText: 'CUSTOM' }, module)).toEqual({ readyText: ['CUSTOM'] });
    expect(readinessFor({ command: 'qodercli', waitReady: true, readyQuiet: 150 }, module)).toEqual({ readyQuietMs: 150 });
    expect(moduleFor('generic')!.readiness).toBeUndefined();
    const spawn = vi.fn();
    for (const command of ['plain-shell', 'unknown-program']) {
      expect(() => new Session('refused', { command, waitReady: true }, { spawn })).toThrow(/readyText or readyQuiet/);
    }
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe('Claude Code startup readiness', () => {
  const hint = '❯ \x1b[2mTry "how do I log an error?"\x1b[0m';
  const rule = (cols: number) => '\x1b[38;2;136;136;136m' + '─'.repeat(cols) + '\x1b[0m';
  function editor(cols: number, footer: string[], input = hint, above: string[] = []) {
    return [...above, rule(cols), input, rule(cols), ...footer].join('\r\n') +
      '\x1b[' + (above.length + 2) + ';3H';
  }
  function plainEditor(cols: number, footer: string[], input = '❯ Try "fix typecheck errors"', above: string[] = []) {
    return editor(cols, footer, input, above).replaceAll(rule(cols), '─'.repeat(cols));
  }

  async function start(cols: number, screen: string, args: string[] = []) {
    vi.useFakeTimers();
    let output!: (data: string) => void;
    const writes: string[] = [];
    const pty = {
      pid: 0, cols, rows: 24, process: 'claude', handleFlowControl: false,
      onData(listener) { output = listener; return { dispose() {} }; },
      onExit() { return { dispose() {} }; }, write(data: string) { writes.push(data); },
      resize() {}, kill() {}, clear() {}, pause() {}, resume() {},
    } satisfies IPty;
    const session = new Session('startup', { command: process.execPath, agent: 'claude', args, cols, rows: 24,
      waitReady: true }, { spawn: () => pty, pidWaitMs: 0 });
    try {
      output(screen);
      const result = session.waitUntilReady(240);
      await vi.advanceTimersByTimeAsync(320);
      expect(writes).toEqual([]);
      return (await result).reason;
    } finally { await session.kill(); }
  }

  it.each([40, 80, 200])('recognises a dim suggestion in manual mode at %i columns', async cols => {
    const screen = editor(cols, ['  Haiku 5.5 xhigh ░░░░░░░░░░ 0%', '  ⏸ manual mode on']);
    expect(await start(cols, screen)).toBe('condition-met');
  });

  for (const mode of ['  ⏸ manual mode on', '  shift+tab to cycle']) {
    it.each([40, 80, 200])('recognises an uncoloured suggestion at %i columns with ' + mode.trim(), async cols => {
      expect(await start(cols, plainEditor(cols, ['  Project status', mode]))).toBe('condition-met');
    });
  }

  const status = ['  garden branch main', '  plot 3 of 9', '  weather dry', '  water 40%',
    '❯ project status', '● connected', '1. current branch', '  last update today'];
  const modeRow = '  ⏵⏵ auto mode on (shift+tab to cycle)';
  for (const count of [2, 4, 8]) {
    const footer = [...status.slice(0, count), modeRow, '', '', ''];
    const suggestion = 'Try "write a test for <filepath>"';
    for (const colour of [true, false]) {
      const label = colour ? 'with colour' : 'without colour';
      it.each([40, 80, 200])('recognises ' + count + ' status rows and a mode row ' + label + ' at %i columns', async cols => {
        const screen = colour ? editor(cols, footer, '❯ \x1b[2m' + suggestion + '\x1b[0m')
          : plainEditor(cols, footer, '❯ ' + suggestion);
        expect(await start(cols, screen)).toBe('condition-met');
      });
    }
  }

  it.each([
    ['with colour', editor(80, ['❯ project status', '  Context 50%'])],
    ['without colour', plainEditor(80, ['❯ project status', '  Context 50%'], '❯ Try "how do I log an error?"')],
  ])('keeps a question mark in the suggestion separate from status rows %s', async (_name, screen) => {
    expect(await start(80, screen)).toBe('condition-met');
  });

  it('ignores blank rows retained below the mode row in the viewport', () => {
    const rows = [edge, '❯', edge, '  Project status', modeRow, '', '', ''];
    const view = { rows, cursor: { x: 2, y: 1 }, viewportCols: 80 };
    expect(readinessMatches(moduleFor('claude')!.readiness!, rows.join('\n'), target(), 0, () => view)).toBe(true);
  });

  it('recognises a painted caret above custom status rows and a notice without a mode row', async () => {
    const screen = editor(80, [...status, '  Update available'], '❯ \x1b[7mT\x1b[0;2mry a test\x1b[0m') + '\x1b[?25l\x1b[H';
    expect(await start(80, screen)).toBe('condition-met');
  });

  it.each([
    ['a blank uncoloured box', plainEditor(80, [], '❯ ')],
    ['plain text between coloured rules', editor(80, ['  ? for shortcuts'], '❯ Try "how do I log an error?"')],
    ['a painted caret without colour', plainEditor(80, [], '❯ \x1b[7mT\x1b[0mry a test') + '\x1b[?25l\x1b[H'],
  ])('recognises %s at startup', async (_name, screen) => {
    expect(await start(80, screen)).toBe('condition-met');
  });

  it.each([40, 80, 200])('keeps a focused box below a file viewer ready at %i columns', async cols => {
    const left = ' '.repeat(cols / 2);
    const edge = '─'.repeat(cols / 2 - 2);
    const panel = [left + '┌' + edge + '┐', ...['File viewer', 'notes.txt', 'Esc to close'].map(
      text => left + '│ ' + text.padEnd(cols / 2 - 3) + '│'), left + '└' + edge + '┘'];
    for (const mode of ['  ? for shortcuts', '  shift+tab to cycle']) {
      expect(await start(cols, editor(cols, ['  Project status', mode], '❯\u00a0', panel))).toBe('condition-met');
    }
  });

  it.each([
    ['no footer', []],
    ['manual mode alone', ['  ⏸ manual mode on']],
    ['a custom status', ['❯ project status', '  Context 50%']],
    ['a status with a bullet', ['● Project status']],
  ] as const)('recognises the empty box with %s', async (_name, footer) => {
    expect(await start(80, editor(80, [...footer], '❯ '))).toBe('condition-met');
  });

  it('recognises a painted caret on the first letter of a dim hint', async () => {
    const screen = editor(80, [], '❯ \x1b[7mT\x1b[0;2mry a test\x1b[0m') + '\x1b[?25l\x1b[H';
    expect(await start(80, screen)).toBe('condition-met');
  });

  it('reports readiness during the first turn started on the command line', async () => {
    const screen = editor(80, ['  shift+tab to cycle'], '❯ ', ['❯ Hello', '✻ Thinking… (2s)']);
    expect(await start(80, screen, ['Hello'])).toBe('condition-met');
  });

  it.each([
    ['an empty screen', ''],
    ['a shell prompt', 'PS> echo "? for shortcuts"'],
    ['a missing lower edge', [rule(80), '❯ ', '  shift+tab'].join('\r\n') + '\x1b[2;3H'],
    ['a short rule', [rule(80), '❯ ', rule(40), '  ? for shortcuts'].join('\r\n') + '\x1b[2;3H'],
    ['a transcript example', editor(80, ['  ? for shortcuts', 'More output']) + '\x1b[5;12H'],
    ['an uncoloured transcript example', plainEditor(80, ['More output']) + '\x1b[4;12H'],
    ['an earlier box above the transcript', plainEditor(80, ['● Output', 'More output', 'PS>'])],
    ['an incomplete uncoloured box', '─'.repeat(80) + '\r\n❯ Try this\x1b[2;3H'],
    ['two short uncoloured rules', plainEditor(40, [])],
    ['an uncoloured box without its marker', plainEditor(80, [], '  Try this')],
    ['an uncoloured box with the caret on the marker', plainEditor(80, []) + '\x1b[2;1H'],
    ['a hidden caret without a painted replacement', plainEditor(80, []) + '\x1b[?25l'],
  ])('waits on %s', async (_name, screen) => {
    expect(await start(80, screen)).toBe('timeout');
  });

  it.each([
    ['a question', 'Which colour?\r\n❯ 1. Red\r\n  2. Blue'],
    ['a permission', 'Do you want to proceed?\r\n ❯ 1. Yes\r\n   2. No'],
    ['folder trust', 'Is this a project you created or one you trust?\r\n ❯ No, exit\r\n   Yes, I trust this folder\r\n Enter to confirm'],
  ])('reports %s before readiness', async (_name, panel) => {
    expect(await start(80, editor(80, ['  ? for shortcuts'], '❯ ', panel.split('\r\n'))))
      .toBe('prompt');
    expect(await start(80, plainEditor(80, ['  shift+tab'], '❯ ', panel.split('\r\n'))))
      .toBe('prompt');
  });

  it('requires the box in a text snapshot even when the transcript lists shortcuts', async () => {
    const renderer = new ScreenRenderer({ cols: 120, rows: 34 });
    try {
      const fixture = path.join(__dirname, '..', 'fixtures', 'reasoning', 'claude-transcript-view.ansi');
      await renderer.write(fs.readFileSync(fixture, 'utf8'));
      const readiness = moduleFor('claude')!.readiness!;
      expect(readinessMatches(readiness, renderer.snapshot().screen, target(), 0)).toBe(false);
    } finally { await renderer.dispose(); }
  });

  const edge = '─'.repeat(80);
  function textReady(footer: readonly string[], input = '❯') {
    const screen = [edge, input, edge, ...footer].join('\n');
    return readinessMatches(moduleFor('claude')!.readiness!, screen, target(), 0);
  }

  it('recognises a blank ruled input in a text snapshot without a footer', () => {
    expect(textReady([])).toBe(true);
  });

  it.each([2, 4, 8])('recognises a blank text input above %i status rows and a mode row', count => {
    expect(textReady([...status.slice(0, count), modeRow, '', '', ''])).toBe(true);
  });

  it.each(['❯ project status', '● connected', '1. current branch'])('allows %s just below a blank text input', row => {
    expect(textReady([row])).toBe(true);
  });

  it('still requires a blank input when a text snapshot cannot show focus', () => {
    expect(textReady([], '❯ Try this')).toBe(false);
  });

  it.each([
    ['another input box', [edge, '❯ next', edge]],
    ['a new rule and marker awaiting the lower rule', [edge, '❯ next']],
    ['a narrower marker frame', ['─'.repeat(40), '❯ next', '─'.repeat(40)]],
    ['a voice input box after a status row', ['● connected', '── Voice input (Alt+V to start) '.padEnd(80, '─'), '❯', edge]],
    ['a transcript ending at a shell prompt', ['● Output', 'More output', 'PS D:\\work>', '', '']],
    ['a framed panel after a status row', ['● connected', '╭── Settings ──╮', '│ General      │', '╰──────────────╯']],
  ] as const)('waits when %s appears below the original box', async (_name, below) => {
    expect(textReady(below)).toBe(false);
    expect(await start(80, plainEditor(80, [...below], '❯ '))).toBe('timeout');
  });

  it.each([
    ['a numbered question', ['Which colour?', '❯ 1. Red', '  2. Blue']],
    ['a pointer chooser', ['Which colour?', '❯ Red', '  Blue']],
  ] as const)('reports %s below the focused box before readiness', async (_name, question) => {
    expect(await start(80, editor(80, [...status, ...question]))).toBe('prompt');
  });
});

describe('readiness timing', () => {
  it('keeps tracking after a call timeout and stops at five minutes', async () => {
    vi.useFakeTimers();
    const t = target();
    const tracked = trackReadiness(t, { readyText: ['READY'] }, true).then(ready => { t.ready = ready; return ready; });
    const short = waitUntilReady(t, 160);
    await vi.advanceTimersByTimeAsync(160);
    expect((await short).reason).toBe('timeout');
    t.screen = 'READY';
    await vi.advanceTimersByTimeAsync(80);
    expect(await tracked).toBe(true);
    const never = trackReadiness(target(), { readyText: ['READY'] }, true);
    let finished = false;
    void never.then(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(299_999);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await never).toBe(false);
    const pty = {
      pid: 0, cols: 80, rows: 24, process: 'stand-in', handleFlowControl: false,
      onData: () => ({ dispose(): void {} }), onExit: () => ({ dispose(): void {} }),
      resize(): void {}, write(): void {}, clear(): void {}, kill(): void {}, pause(): void {}, resume(): void {},
    } satisfies IPty;
    const session = new Session('never-ready', { command: 'stand-in', shell: true, waitReady: true, readyText: 'READY' },
      { platform: 'linux', spawn: () => pty, pidWaitMs: 0 });
    try {
      expect(session.summary()).toMatchObject({ ready: false, readyReason: 'pending' });
      await vi.advanceTimersByTimeAsync(300_000);
      expect(session.summary()).toMatchObject({ ready: false, readyReason: 'never-held' });
    } finally { await session.kill(); }
  });

  it('uses a thirty second start default and caps a longer call at five minutes', async () => {
    vi.useFakeTimers();
    expect(DEFAULT_WAIT_TIMEOUT_MS).toBe(60_000);
    for (const [timeout, expected] of [[undefined, 30_000], [900_000, 300_000]] as const) {
      const pending = waitUntilReady(target(), timeout);
      let finished = false;
      void pending.then(() => { finished = true; });
      await vi.advanceTimersByTimeAsync(expected - 1);
      expect(finished).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual({ reason: 'timeout', waitedMs: expected });
    }
  });

  it('requires paint for quiet and a full new settling interval after a missing signal', async () => {
    vi.useFakeTimers();
    const t = target();
    const quiet = { readyQuietMs: 100 };
    expect(readinessMatches(quiet, '', t, Date.now() + 200)).toBe(false);
    t.painted = true;
    expect(readinessMatches(quiet, 'paint', t, Date.now() + 99)).toBe(false);
    expect(readinessMatches(quiet, 'paint', t, Date.now() + 100)).toBe(true);
    t.screen = 'Type your message';
    let ready = false;
    const tracked = trackReadiness(t, moduleFor('qoder')!.readiness!, true).then(value => { ready = value; });
    await vi.advanceTimersByTimeAsync(1600);
    expect(ready).toBe(false);
    t.screen = '';
    await vi.advanceTimersByTimeAsync(80);
    t.screen = 'Type your message';
    await vi.advanceTimersByTimeAsync(1600);
    expect(ready).toBe(false);
    await vi.advanceTimersByTimeAsync(480);
    await tracked;
    expect(ready).toBe(true);
  });

  it('returns a question before readiness, excludes it from tracking and reports exit', async () => {
    vi.useFakeTimers();
    const t = target();
    t.screen = 'READY\nContinue? (y/n)';
    let ready = false;
    const tracked = trackReadiness(t, { readyText: ['READY'] }, true).then(value => { ready = value; });
    await vi.advanceTimersByTimeAsync(160);
    expect(ready).toBe(false);
    t.ready = true;
    expect(await waitUntilReady(t)).toMatchObject({ reason: 'prompt', prompt: { question: 'Continue? (y/n)' } });
    t.exited = true;
    expect((await waitUntilReady(t)).reason).toBe('exited');
    await vi.advanceTimersByTimeAsync(80);
    await tracked;
    expect(ready).toBe(false);
  });

  it('waits for a queued screen repaint before using latched readiness', async () => {
    vi.useFakeTimers();
    const t = { ...target(), hasPendingScreenWrites: true };
    t.screen = 'READY';
    t.ready = true;
    const tracked = trackReadiness(t, { readyText: ['READY'] }, true, Date.now() + 500);
    let trackingSettled = false;
    void tracked.then(() => { trackingSettled = true; });
    const pending = waitUntilReady(t, 500);
    let settled = false;
    void pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(80);
    expect(settled).toBe(false);
    expect(trackingSettled).toBe(false);
    t.screen = 'READY\nContinue? (y/n)';
    t.hasPendingScreenWrites = false;
    await vi.advanceTimersByTimeAsync(80);
    expect(await pending).toMatchObject({ reason: 'prompt', prompt: { question: 'Continue? (y/n)' } });
    await vi.advanceTimersByTimeAsync(400);
    expect(await tracked).toBe(false);
  });

  it('cancels a disconnected call without retaining a poll', async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const pending = waitUntilReady(target(), undefined, abort.signal);
    abort.abort();
    expect((await pending).reason).toBe('aborted');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('recognises an answered question again after polling its disappearance', async () => {
    vi.useFakeTimers();
    const t = target();
    const guard = new StalePromptGuard();
    t.screen = 'Continue? (y/n)';
    guard.noteInput(t.screen);
    t.observePrompt = signature => guard.observe(signature);
    t.isStalePrompt = signature => guard.isStale(signature);
    const pending = waitUntilReady(t, 800);
    await vi.advanceTimersByTimeAsync(160);
    t.screen = '';
    await vi.advanceTimersByTimeAsync(160);
    t.screen = 'Continue? (y/n)';
    await vi.advanceTimersByTimeAsync(480);
    expect(await pending).toMatchObject({ reason: 'prompt', prompt: { question: 'Continue? (y/n)' } });
  });

  it('does not report readiness while an answered question still shows', async () => {
    vi.useFakeTimers();
    const t = target();
    t.ready = true;
    t.screen = 'Continue? (y/n)';
    t.isStalePrompt = () => true;
    const pending = waitUntilReady(t, 160);
    await vi.advanceTimersByTimeAsync(160);
    expect((await pending).reason).toBe('timeout');
  });

  it('describes a timeout according to whether readiness is still tracked', () => {
    const result = { reason: 'timeout', waitedMs: 300_000 } as const;
    expect(startReadyLine(result, null, 'pending')).toContain('readiness is still tracked');
    const ended = startReadyLine(result, null, 'never-held');
    expect(ended).toContain('Started, not ready yet');
    expect(ended).toContain('Readiness tracking has ended');
    expect(ended).not.toContain('still tracked');
  });

  it('restarts guarded tracking after a late question within the original deadline', async () => {
    vi.useFakeTimers();
    const pty = {
      pid: 0, cols: 80, rows: 24, process: 'stand-in', handleFlowControl: false,
      onData: () => ({ dispose(): void {} }), onExit: () => ({ dispose(): void {} }),
      resize(): void {}, write(): void {}, clear(): void {}, kill(): void {}, pause(): void {}, resume(): void {},
    } satisfies IPty;
    const session = new Session('late-question', { command: 'stand-in', shell: true, waitReady: true, readyText: 'READY' },
      { platform: 'linux', spawn: () => pty, pidWaitMs: 0 });
    let screen = 'READY';
    const read = vi.spyOn(session, 'getScreen').mockImplementation(() => screen);
    try {
      await vi.advanceTimersByTimeAsync(80);
      expect(session.readyReason).toBe('condition-met');
      await vi.advanceTimersByTimeAsync(299_120);
      screen = 'READY\nContinue? (y/n)';
      expect((await session.waitUntilReady(0)).reason).toBe('prompt');
      expect(session.summary()).toMatchObject({ ready: false, readyReason: 'pending' });
      await vi.advanceTimersByTimeAsync(800);
      expect(session.summary()).toMatchObject({ ready: false, readyReason: 'never-held' });
    } finally {
      read.mockRestore();
      await session.kill();
    }
  });

  it('invalidates a latched ready value on a completed question and requires a fresh match', async () => {
    let output: ((data: string) => void) | undefined;
    const pty = {
      pid: 0, cols: 80, rows: 24, process: 'stand-in', handleFlowControl: false,
      onData: (listener: (data: string) => void) => { output = listener; return { dispose(): void {} }; },
      onExit: () => ({ dispose(): void {} }),
      resize(): void {}, write(): void {}, clear(): void {}, kill(): void {}, pause(): void {}, resume(): void {},
    } satisfies IPty;
    const session = new Session('late-question-summary',
      { command: 'stand-in', shell: true, waitReady: true, readyText: 'READY' },
      { platform: 'linux', spawn: () => pty, pidWaitMs: 0 });
    const paint = async (screen: string): Promise<void> => {
      output!(`\x1b[2J\x1b[H${screen}`);
      await session['renderer'].flush();
    };
    try {
      await paint('READY');
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(session.ready).toBe(true);
      await paint('READY\r\nContinue? (y/n)');
      expect(session.summary()).toMatchObject({ ready: false, readyReason: 'pending' });
      expect(session.ready).toBe(false);
      expect(session.readyReason).toBe('pending');
      await paint('');
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(session.ready).toBe(false);
      await paint('READY');
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(session.summary()).toMatchObject({ ready: true, readyReason: 'condition-met' });
    } finally { await session.kill(); }
  });

  it('invalidates cached readiness when an observed Muse menu settles without output', async () => {
    let output: ((data: string) => void) | undefined;
    const pty = {
      pid: 0, cols: 120, rows: 34, process: 'stand-in', handleFlowControl: false,
      onData: (listener: (data: string) => void) => { output = listener; return { dispose(): void {} }; },
      onExit: () => ({ dispose(): void {} }),
      resize(): void {}, write(): void {}, clear(): void {}, kill(): void {}, pause(): void {}, resume(): void {},
    } satisfies IPty;
    const session = new Session('muse-settle-ready',
      { command: 'stand-in', shell: true, agent: 'muse', waitReady: true, readyText: 'READY', cols: 120, rows: 34 },
      { platform: 'linux', spawn: () => pty, pidWaitMs: 0 });
    try {
      output!('READY');
      await session['renderer'].flush();
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(session.ready).toBe(true);
      const fixture = path.join(__dirname, '..', 'fixtures', 'reasoning', 'muse-8b-between-stages.ansi');
      output!(fs.readFileSync(fixture, 'utf8'));
      await session['renderer'].flush();
      const screen = session.getScreen();
      expect(session.answerablePrompt(screen)).toBeNull();
      expect(session.ready).toBe(true); // Cache an unsettled screen.
      await new Promise(resolve => setTimeout(resolve, MUSE_MENU_SETTLE_MS + 50));
      // No observing scan runs after the settle clock starts.
      expect(session.answerablePrompt(screen, Date.now(), undefined, false)?.question)
        .toBe('Would you like to run the following command?');
      expect(session.ready).toBe(false);
      expect(session.readyReason).toBe('pending');
      expect(session.summary()).toMatchObject({ ready: false, readyReason: 'pending' });
    } finally { await session.kill(); }
  });

  it('keeps a stable no-question readiness result cached across reads', async () => {
    const pty = {
      pid: 0, cols: 80, rows: 24, process: 'stand-in', handleFlowControl: false,
      onData: () => ({ dispose(): void {} }), onExit: () => ({ dispose(): void {} }),
      resize(): void {}, write(): void {}, clear(): void {}, kill(): void {}, pause(): void {}, resume(): void {},
    } satisfies IPty;
    const session = new Session('stable-ready',
      { command: 'stand-in', shell: true, waitReady: true, readyText: 'READY' },
      { platform: 'linux', spawn: () => pty, pidWaitMs: 0 });
    const screen = vi.spyOn(session, 'getScreen').mockReturnValue('READY');
    try {
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(session.ready).toBe(true);
      const detect = vi.spyOn(session, 'answerablePrompt');
      expect(session.ready).toBe(true);
      expect(session.readyReason).toBe('condition-met');
      expect(session.summary()).toMatchObject({ ready: true, readyReason: 'condition-met' });
      expect(detect).not.toHaveBeenCalled();
    } finally {
      screen.mockRestore();
      await session.kill();
    }
  });
});
