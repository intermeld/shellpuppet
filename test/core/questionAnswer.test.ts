import type { IPty } from 'node-pty';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { codex } from '../../src/agents/codex/index.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { canTypeQuestionAnswer } from '../../src/core/questionAnswer.js';
import { trackReadiness, waitUntilReady } from '../../src/core/readiness.js';
import { Session, submitOutcome } from '../../src/core/session.js';
import type { WaitTarget } from '../../src/core/waiter.js';

const screens = {
  codex: 'Folder access\nTrust this folder?\n› 1. Trust and continue\n  2. Back to Agent Command Center\npress enter to continue, esc back',
  agy: 'Do you trust this workspace?\n> Trust and continue\n  Back to Agent Command Center\n↑/↓ Navigate · enter Confirm',
  claude: 'Do you want to proceed?\n❯ 1. Yes\n  2. No',
  grok: 'Would you like to run the following command?\n  │  1 (○) Yes, proceed\n  │  2 (•) No, reject\n  1/2:select',
} as const;

const sessions: Session[] = [];
function fixture(agent: keyof typeof screens | 'generic' | 'claude', size = { cols: 80, rows: 24 }) {
  let output!: (data: string) => void;
  const writes: string[] = [];
  const pty = {
    pid: 0, cols: size.cols, rows: size.rows, process: agent, handleFlowControl: false,
    onData(listener) { output = listener; return { dispose() {} }; },
    onExit() { return { dispose() {} }; },
    write(data: string) { writes.push(data); },
    resize() {}, kill() {}, clear() {}, pause() {}, resume() {},
  } satisfies IPty;
  const session = new Session('q', { command: process.execPath, shell: false, agent,
    cols: size.cols, rows: size.rows }, { spawn: () => pty });
  sessions.push(session);
  const paint = async (screen: string) => {
    output('\x1b[2J\x1b[H' + screen.replaceAll('\n', '\r\n'));
    await session['renderer'].flush();
  };
  return { session, writes, paint, bytes: (data: string) => output(data), pty };
}

const askFooter = 'Send or clear your message to answer · ctrl+s to stash';
function askPanel(cols: number, footer: string) {
  const rule = '─'.repeat(cols);
  return [rule, '  Ask · Example', '', '  Which option should I take?',
    '    1. First option (Recommended)', '       Explanation of the first option.',
    '    2. Second option', '       Explanation of the second option.',
    '    3. Type something else', '', '',
    '  ' + footer,
    '◐ medium · /effort'.padStart(cols - 2),
    rule, '❯ ', rule, '  ? for shortcuts'].join('\n');
}
const claudeApproval = [' Bash command', '', '   echo sample', '', ' Do you want to proceed?',
  ' ❯ 1. Yes', '   2. No', ' Esc to cancel'].join('\n');

afterEach(async () => {
  vi.useRealTimers();
  for (const session of sessions.splice(0)) await session['renderer'].dispose();
});

function stallFlush(session: Session, shouldStall = () => true) {
  let entered!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const stalled = new Promise<void>(resolve => { release = resolve; });
  const renderer = session['renderer'];
  const flush = renderer.flush.bind(renderer);
  vi.spyOn(renderer, 'flush').mockImplementation(() => {
    if (!shouldStall()) return flush();
    entered();
    return stalled;
  });
  return { waiting, release };
}

describe('viewer keys during typed screen checks', () => {
  it.each(['off', 'on', undefined] as const)(
    'gives a viewer key priority before a typed body with submit %s', async mode => {
      const f = fixture('codex');
      await f.paint('› Ask Codex');
      vi.spyOn(f.session['renderer'], 'hasPendingWrites', 'get').mockReturnValue(true);
      const stall = stallFlush(f.session);
      const typed = f.session.writeWithResult('Plan the work', mode === undefined ? {} : { submitMode: mode });
      await stall.waiting;
      const viewer = f.session.write('\x03', { humanInput: true });
      try {
        await vi.waitFor(() => expect(f.writes).toEqual(['\x03']), { timeout: 300 });
        const result = await typed;
        expect(submitOutcome(result, mode === 'on')).toEqual({ outcome: 'withheld', reason: 'other-input-arrived' });
        expect(result.inputBytes).toBe(0);
      } finally { stall.release(); await viewer; }
      expect(f.writes).toEqual(['\x03']);
    }, 5_000);

  it('gives a viewer key priority after a menu answer', async () => {
    const f = fixture('codex');
    await f.paint(screens.codex);
    vi.spyOn(f.session['renderer'], 'hasPendingWrites', 'get').mockImplementation(() => f.writes.length > 0);
    const stall = stallFlush(f.session, () => f.writes.length > 0);
    const typed = f.session.writeWithResult('2', { submitMode: 'on' });
    await stall.waiting;
    const viewer = f.session.write('\x1b', { humanInput: true });
    try {
      await vi.waitFor(() => expect(f.writes).toEqual(['2', '\x1b']), { timeout: 300 });
      expect(submitOutcome(await typed, true)).toEqual({ outcome: 'withheld', reason: 'other-input-arrived' });
    } finally { stall.release(); await viewer; }
    expect(f.writes).toEqual(['2', '\x1b']);
  }, 5_000);

  it('keeps the accepted chunk and withholds the rest when a viewer key arrives', async () => {
    const f = fixture('codex');
    await f.paint('› Ask Codex');
    const first = 'x'.repeat(1024);
    vi.spyOn(f.session['renderer'], 'hasPendingWrites', 'get').mockImplementation(() => f.writes.length > 0);
    const stall = stallFlush(f.session, () => f.writes.length > 0);
    const typed = f.session.writeWithResult(first + 'tail', { submitMode: 'off' });
    await stall.waiting;
    const viewer = f.session.write('\x03', { humanInput: true });
    try {
      await vi.waitFor(() => expect(f.writes).toEqual([first, '\x03']), { timeout: 300 });
      const result = await typed;
      expect(submitOutcome(result, false)).toEqual({ outcome: 'withheld', reason: 'other-input-arrived' });
      expect(result.inputBytes).toBe(first.length);
    } finally { stall.release(); await viewer; }
    expect(f.writes).toEqual([first, '\x03']);
  }, 5_000);

  it('ends a menu check when the screen never drains', async () => {
    const f = fixture('codex');
    await f.paint(screens.codex);
    vi.spyOn(f.session['renderer'], 'hasPendingWrites', 'get').mockImplementation(() => f.writes.length > 0);
    stallFlush(f.session, () => f.writes.length > 0);
    const started = performance.now();
    const result = await f.session.writeWithResult('2', { submitMode: 'on' });
    expect(performance.now() - started).toBeLessThan(1_500);
    expect(f.writes).toEqual(['2']);
    expect(submitOutcome(result, true)).toEqual({ outcome: 'unconfirmed' });
  }, 4_000);

  it('writes ordinary text within the limit when the screen never drains', async () => {
    const f = fixture('generic');
    await f.paint('Ready');
    vi.spyOn(f.session['renderer'], 'hasPendingWrites', 'get').mockReturnValue(true);
    stallFlush(f.session);
    const started = performance.now();
    const result = await f.session.writeWithResult('message', { submitMode: 'off' });
    expect(performance.now() - started).toBeLessThan(2_500);
    expect(result.inputBytes).toBe(7);
    expect(result.writeWithheld).toBeUndefined();
    expect(f.writes).toEqual(['message']);
  }, 4_000);
});

describe('typed answers to a live question', () => {
  it.each(Object.entries(screens) as [keyof typeof screens, string][])(
    'refuses prose containing choice digits on %s with every submit mode', async (agent, screen) => {
      const f = fixture(agent);
      await f.paint(screen);
      expect(f.session.answerablePrompt(f.session.getScreen())).not.toBeNull();
      for (const mode of ['on', 'off', 'auto'] as const) {
        for (const digit of ['1', '2']) {
          const result = await f.session.writeWithResult(`See item ${digit} of the list`, { submitMode: mode });
          expect(submitOutcome(result, mode === 'on')).toEqual({ outcome: 'withheld', reason: 'prompt-showing' });
          expect(result.message).toMatch(/question is open/i);
        }
      }
      expect(f.writes).toEqual([]);
    }, 10_000);

  it('accepts a displayed number, complete option text and a single key', async () => {
    for (const answer of ['2', 'Trust and continue', '  tRuSt AnD cOnTiNuE  ', 'x']) {
      const f = fixture('codex');
      await f.paint(screens.codex);
      const result = await f.session.writeWithResult(answer, { submitMode: 'off' });
      expect(result.writeWithheld).toBeUndefined();
      expect(f.writes).toEqual([answer]);
    }
  });

  it('submits a displayed answer when the same question remains open', async () => {
    const f = fixture('codex');
    await f.paint(screens.codex);
    vi.useFakeTimers();
    const pending = f.session.writeWithResult('2', { submitMode: 'on' });
    await vi.advanceTimersByTimeAsync(1_100);
    const result = await pending;
    expect(submitOutcome(result, true)).toEqual({ outcome: 'submitted' });
    expect(f.writes).toEqual(['2', '\r']);
  });

  it('leaves named keys and a viewer reply unrestricted', async () => {
    const f = fixture('codex');
    await f.paint(screens.codex);
    await f.session.writeWithResult('See item 1 of the list', { humanInput: true });
    await f.session.writeWithResult('\r', { kind: 'enter', humanInput: true });
    expect(f.writes).toEqual(['See item 1 of the list', '\r']);
  });

  it('keeps ordinary typing for an unknown programme', async () => {
    const f = fixture('generic');
    await f.paint(screens.codex);
    const answer = 'See item 1 of the list';
    const result = await f.session.writeWithResult(answer, { submitMode: 'off' });
    expect(result.writeWithheld).toBeUndefined();
    expect(f.writes).toEqual([answer]);
  });

  it('accepts a free-text reply in the question panel editor', async () => {
    const rule = '─'.repeat(80);
    const screen = [rule, '  Ask · Example', '', '  Which colour?',
      '    1. Blue', '    2. Green', '',
      '  Send or clear your message to answer · ctrl+s to stash',
      rule, '❯ ', rule, '  ? for shortcuts'].join('\n');
    const prompt = detectPrompt(screen, 'claude', 24, undefined, true, undefined, 80)!;
    expect(prompt?.options).toEqual(['1. Blue', '2. Green']);
    const answer = 'Please use the shade from the design.';
    expect(canTypeQuestionAnswer(answer, prompt, screen, 'claude')).toBe(true);
    const f = fixture('claude');
    await f.paint(screen);
    const result = await f.session.writeWithResult(answer, { submitMode: 'off' });
    expect(result.writeWithheld).toBeUndefined();
    expect(f.writes).toEqual([answer]);
  });

  it.each([
    [80, 'unwrapped', askFooter],
    [80, 'wrapped', askFooter.replace('answer', 'ans\n  wer')],
    [80, 'cut', 'Send or clear your message to answer · ctrl…'],
    [120, 'unwrapped', askFooter],
    [120, 'wrapped', askFooter.replace('message to', 'message\n  to')],
    [120, 'cut', 'Send or clear your message to answer · ctrl…'],
  ] as const)('accepts a free-text reply at %i columns with a %s Claude footer', async (cols, _shape, footer) => {
    const screen = askPanel(cols, footer);
    const f = fixture('claude', { cols, rows: 30 });
    await f.paint(screen);
    expect(f.session.answerablePrompt(f.session.getScreen())).not.toBeNull();
    const answer = 'Please discuss these questions before starting.';
    const result = await f.session.writeWithResult(answer, { submitMode: 'off' });
    expect(result.writeWithheld).toBeUndefined();
    expect(f.writes).toEqual([answer]);
  });

  it('still refuses a sentence at a Claude Code approval', async () => {
    const f = fixture('claude');
    await f.paint(claudeApproval);
    expect(f.session.answerablePrompt(f.session.getScreen())?.question).toBe('Do you want to proceed?');
    const result = await f.session.writeWithResult('See item 2 of the list', { submitMode: 'on' });
    expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'prompt-showing' });
    expect(f.writes).toEqual([]);
  });

  it('names terminal_key when the refused text is a key name', async () => {
    const f = fixture('codex');
    await f.paint(screens.codex);
    const result = await f.session.writeWithResult('esc', { submitMode: 'off' });
    expect(f.writes).toEqual([]);
    expect(result.writeWithheld).toBe('prompt-showing');
    expect(result.message).toContain('terminal_key');
    expect(result.message).toContain('esc');
  });

  it('does not borrow a quoted Claude reply field for another question', () => {
    const approval = detectPrompt(claudeApproval, 'claude')!;
    const panel = askPanel(80, askFooter);
    const quoted = panel + '\n' + claudeApproval;
    const answer = 'Please discuss these questions before starting.';
    expect(canTypeQuestionAnswer(answer, approval, quoted, 'claude')).toBe(false);
    const panelPrompt = detectPrompt(panel, 'claude', 30, undefined, true, undefined, 80)!;
    expect(canTypeQuestionAnswer(answer, panelPrompt, panel, 'codex')).toBe(false);
  });

  it('writes 200 texts through fresh output without losing bytes or order', async () => {
    const f = fixture('generic');
    await f.paint('Ready');
    const renderer = f.session['renderer'];
    const flush = renderer.flush.bind(renderer);
    const repaint = () => f.bytes('\x1b7\x1b[5;1H✻ Thinking…\x1b8');
    vi.spyOn(renderer, 'flush').mockImplementation(() => {
      repaint();
      return flush();
    });
    vi.spyOn(f.pty, 'write').mockImplementation(data => {
      f.writes.push(data);
      repaint();
    });
    const expected: string[] = [];
    for (let i = 0; i < 200; i++) {
      const body = i % 10 === 0 ? 'x'.repeat(2200) + i : `text ${i}`;
      for (let at = 0; at < body.length; at += 1024) expected.push(body.slice(at, at + 1024));
      repaint();
      const result = await f.session.writeWithResult(body, { submitMode: 'off' });
      expect(result.inputBytes).toBe(body.length);
      expect(result.writeWithheld).toBeUndefined();
    }
    expect(f.writes).toEqual(expected);
  }, 30_000);

  it('writes an explicit submit body while output arrives during its screen check', async () => {
    const f = fixture('codex');
    await f.paint('› Ask Codex');
    const renderer = f.session['renderer'];
    const flush = renderer.flush.bind(renderer);
    const repaint = () => f.bytes('\x1b7\x1b[5;1H✻ Thinking…\x1b8');
    let injected = false;
    vi.spyOn(renderer, 'flush').mockImplementation(() => {
      if (!injected) { injected = true; repaint(); }
      return flush();
    });
    vi.spyOn(f.pty, 'write').mockImplementation(data => {
      f.writes.push(data);
      repaint();
    });
    vi.spyOn(f.session as unknown as { waitForTypedDraft: () => Promise<boolean> },
      'waitForTypedDraft').mockResolvedValue(false);
    repaint();
    const body = 'Plan the work';
    const result = await f.session.writeWithResult(body, { submitMode: 'on' });
    expect(result.inputBytes).toBe(body.length);
    expect(f.writes[0]).toBe(body);
  });

  it('uses short text only when choices are unreadable', () => {
    const prompt = detectPrompt('Continue? (y/n)', 'codex')!;
    expect(prompt.options).toEqual([]);
    expect(canTypeQuestionAnswer('yes', prompt, 'Continue? (y/n)')).toBe(true);
    expect(canTypeQuestionAnswer('12345678', prompt, 'Continue? (y/n)')).toBe(true);
    expect(canTypeQuestionAnswer('123456789', prompt, 'Continue? (y/n)')).toBe(false);
    expect(canTypeQuestionAnswer('See item 1', prompt, 'Continue? (y/n)')).toBe(false);
  });

  it('accepts a long code in a question with its own input field', () => {
    const screen = 'Enter your access code:\n│ >                            │';
    const prompt = { question: 'Enter your access code:', options: [], signature: 'code',
      rows: [0, 0] as [number, number], basis: 'frame' as const };
    expect(canTypeQuestionAnswer('long-synthetic-code-12345', prompt, screen)).toBe(true);
  });

  it('accepts a full reply in a tell-the-agent field', () => {
    const screen = 'Tell the agent what to do differently:\n❯ ';
    const prompt = { question: 'Tell the agent what to do differently:', options: [], signature: 'reply',
      rows: [0, 0] as [number, number], basis: 'frame' as const };
    expect(canTypeQuestionAnswer('Please describe the change before editing.', prompt, screen)).toBe(true);
  });

  it('checks again after an earlier look and before the body write', async () => {
    const f = fixture('codex');
    await f.paint('› Ask Codex');
    vi.spyOn(f.session as unknown as { waitForViewerRedraw: () => Promise<undefined> }, 'waitForViewerRedraw')
      .mockImplementation(async () => {
      await f.paint(screens.codex);
      return undefined;
      });
    const result = await f.session.writeWithResult('See item 1 of the list', { submitMode: 'off' });
    expect(submitOutcome(result, false)).toEqual({ outcome: 'withheld', reason: 'prompt-showing' });
    expect(f.writes).toEqual([]);
  });

  it('checks at the write when a question paints after the first queue check', async () => {
    const f = fixture('codex');
    await f.paint('› Ask Codex');
    const guard = f.session['stalePrompts'];
    const note = guard.noteInput.bind(guard);
    let painted: Promise<void> | undefined;
    vi.spyOn(guard, 'noteInput').mockImplementation((...args) => {
      note(...args);
      painted = f.paint(screens.codex);
    });
    const result = await f.session.writeWithResult('See item 1 of the list', { submitMode: 'off' });
    await painted;
    expect(submitOutcome(result, false)).toEqual({ outcome: 'withheld', reason: 'prompt-showing' });
    expect(f.writes).toEqual([]);
  });

  it('withholds Enter when the answer changes the question after the body', async () => {
    const f = fixture('codex');
    await f.paint(screens.codex);
    vi.spyOn(f.pty, 'write').mockImplementation(data => {
      f.writes.push(data);
      void f.paint('Choose another option?\n› 1. Continue\n  2. Back\npress enter to continue');
    });
    vi.useFakeTimers();
    const pending = f.session.writeWithResult('1', { submitMode: 'on' });
    await vi.advanceTimersByTimeAsync(1_100);
    const result = await pending;
    expect(f.writes).toEqual(['1']);
    expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'prompt-showing' });
    expect(result.message).toMatch(/answer was written and another question is now open/i);
  }, 10_000);

  it('reports submitted when a menu digit closes the question', async () => {
    const f = fixture('codex');
    await f.paint(screens.codex);
    vi.spyOn(f.pty, 'write').mockImplementation(data => {
      f.writes.push(data);
      if (data === '2') void f.paint('› Ask Codex');
    });
    vi.useFakeTimers();
    const pending = f.session.writeWithResult('2', { submitMode: 'on' });
    await vi.advanceTimersByTimeAsync(400);
    const result = await pending;
    expect(f.writes).toEqual(['2']);
    expect(result.submitted).toBe(true);
    expect(submitOutcome(result, true)).toEqual({ outcome: 'submitted' });
    expect(result.message).toMatch(/accepted without Enter/i);
  }, 10_000);

  it('leaves a menu answer unconfirmed when the screen goes blank', async () => {
    const f = fixture('codex');
    await f.paint(screens.codex);
    vi.spyOn(f.pty, 'write').mockImplementation(data => {
      f.writes.push(data);
      if (data === '2') void f.paint('');
    });
    vi.useFakeTimers();
    const pending = f.session.writeWithResult('2', { submitMode: 'on' });
    await vi.advanceTimersByTimeAsync(1_100);
    const result = await pending;
    expect(f.writes).toEqual(['2']);
    expect(result.submitted).not.toBe(true);
    expect(result.writeWithheld).toBeUndefined();
    expect(submitOutcome(result, true)).toEqual({ outcome: 'unconfirmed' });
  }, 10_000);

  it.each([
    'Folder access',
    'Folder access\nWorking on it',
    '› Ask Codex\n  2. Back to Agent Command Center',
  ])('never sends Enter after the question vanishes in a half painted frame: %s', async partial => {
    const f = fixture('codex');
    await f.paint(screens.codex);
    vi.spyOn(f.pty, 'write').mockImplementation(data => {
      f.writes.push(data);
      if (data === '2') void f.paint(partial);
    });
    vi.useFakeTimers();
    const pending = f.session.writeWithResult('2', { submitMode: 'on' });
    await vi.advanceTimersByTimeAsync(200);
    const restored = f.paint(screens.codex);
    await vi.advanceTimersByTimeAsync(0);
    await restored;
    await vi.advanceTimersByTimeAsync(1_100);
    const result = await pending;
    expect(f.writes).toEqual(['2']);
    expect(submitOutcome(result, true)).toEqual({ outcome: 'unconfirmed' });
    expect(result.message).toMatch(/Enter was not sent.*look at the screen/i);
  });

  it('leaves a returning identical question unconfirmed after it disappeared', async () => {
    const f = fixture('codex');
    await f.paint(screens.codex);
    vi.spyOn(f.pty, 'write').mockImplementation(data => {
      f.writes.push(data);
      if (data === '2') void f.paint('Folder access');
    });
    vi.useFakeTimers();
    const pending = f.session.writeWithResult('2', { submitMode: 'on' });
    await vi.advanceTimersByTimeAsync(200);
    const restored = f.paint(screens.codex);
    await vi.advanceTimersByTimeAsync(0);
    await restored;
    await vi.advanceTimersByTimeAsync(1_100);
    const result = await pending;
    expect(f.writes).toEqual(['2']);
    expect(submitOutcome(result, true)).toEqual({ outcome: 'unconfirmed' });
  });

  it('leaves a menu answer unconfirmed when the programme ends after the body', async () => {
    const f = fixture('codex');
    await f.paint(screens.codex);
    vi.spyOn(f.pty, 'write').mockImplementation(data => {
      f.writes.push(data);
      if (data === '2') Reflect.set(f.session, 'exitedFlag', true);
    });
    vi.useFakeTimers();
    const pending = f.session.writeWithResult('2', { submitMode: 'on' });
    await vi.advanceTimersByTimeAsync(1_100);
    const result = await pending;
    expect(f.writes).toEqual(['2']);
    expect(submitOutcome(result, true)).toEqual({ outcome: 'unconfirmed' });
  });

  it('gives a late closed screen its full confirmation wait', async () => {
    const f = fixture('codex');
    await f.paint(screens.codex);
    vi.useFakeTimers();
    const pending = f.session.writeWithResult('2', { submitMode: 'on' });
    await vi.advanceTimersByTimeAsync(900);
    const closed = f.paint('› Ask Codex');
    await vi.advanceTimersByTimeAsync(0);
    await closed;
    await vi.advanceTimersByTimeAsync(400);
    const result = await pending;
    expect(f.writes).toEqual(['2']);
    expect(submitOutcome(result, true)).toEqual({ outcome: 'submitted' });
  });

  it('withholds Enter when a slow redraw looks like another question', async () => {
    const f = fixture('codex');
    await f.paint(screens.codex);
    const partial = 'Folder access\nTrust this folder?\n› 1. Trust and continue\npress enter to continue, esc back';
    vi.spyOn(f.pty, 'write').mockImplementation(data => {
      f.writes.push(data);
      if (data === '2') void f.paint(partial);
    });
    vi.useFakeTimers();
    const pending = f.session.writeWithResult('2', { submitMode: 'on' });
    await vi.advanceTimersByTimeAsync(700);
    const restored = f.paint(screens.codex);
    await vi.advanceTimersByTimeAsync(0);
    await restored;
    await vi.advanceTimersByTimeAsync(400);
    const result = await pending;
    expect(f.writes).toEqual(['2']);
    expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'prompt-showing' });
  }, 10_000);

  it('withholds Enter when a question appears after an ordinary body', async () => {
    const f = fixture('codex');
    await f.paint('› Ask Codex to do anything\n\n  ? for shortcuts');
    vi.spyOn(f.pty, 'write').mockImplementation(data => {
      f.writes.push(data);
      void f.paint(screens.codex);
    });
    const result = await f.session.writeWithResult('Plan the work', { submitMode: 'on' });
    expect(f.writes).toEqual(['Plan the work']);
    expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'prompt-showing' });
  }, 15_000);
});

describe('Codex startup readiness', () => {
  function target(initial: string) {
    let screen = initial;
    let ready = false;
    const base: WaitTarget = {
      getScreen: () => screen, lastChangeAt: () => Date.now(), isExited: () => false,
      hasPainted: () => true, lastInput: () => null, observePrompt: () => {},
      isStalePrompt: () => false, answerablePrompt: text => detectPrompt(text, 'codex'),
    };
    const waiting = { ...base, get ready() { return ready; } };
    return { waiting, setScreen: (text: string) => { screen = text; },
      track: () => { void trackReadiness(base, codex.readiness!, true).then(value => { ready = value; }); } };
  }

  it('reports a question that replaces the first box', async () => {
    vi.useFakeTimers();
    const t = target('› Ask Codex');
    t.track();
    const result = waitUntilReady(t.waiting, 6_000);
    await vi.advanceTimersByTimeAsync(1_000);
    t.setScreen(screens.codex);
    await vi.advanceTimersByTimeAsync(100);
    expect((await result).reason).toBe('prompt');
  });

  it('reports a question that appears first', async () => {
    vi.useFakeTimers();
    const t = target(screens.codex);
    t.track();
    expect((await waitUntilReady(t.waiting, 6_000)).reason).toBe('prompt');
  });

  it('reports a settled box within three seconds in a known folder', async () => {
    vi.useFakeTimers();
    const t = target('› Ask Codex');
    t.track();
    const result = waitUntilReady(t.waiting, 6_000);
    await vi.advanceTimersByTimeAsync(3_100);
    const outcome = await result;
    expect(outcome.reason).toBe('condition-met');
    expect(outcome.waitedMs).toBeGreaterThanOrEqual(3_000);
    expect(outcome.waitedMs).toBeLessThanOrEqual(3_100);
  });
});
