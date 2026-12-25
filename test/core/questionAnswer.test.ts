import type { IPty } from 'node-pty';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { codex } from '../../src/agents/codex/index.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { canTypeQuestionAnswer } from '../../src/core/questionAnswer.js';
import { hideReasoning, signatureFor } from '../../src/core/reasoning.js';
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
function fixture(agent: keyof typeof screens | 'generic', size = { cols: 80, rows: 24 }, command?: string) {
  let output!: (data: string) => void;
  const writes: string[] = [];
  const pty = {
    pid: 0, cols: size.cols, rows: size.rows, process: agent, handleFlowControl: false,
    onData(listener) { output = listener; return { dispose() {} }; },
    onExit() { return { dispose() {} }; },
    write(data: string) { writes.push(data); },
    resize() {}, kill() {}, clear() {}, pause() {}, resume() {},
  } satisfies IPty;
  const session = new Session('q', { command: command ?? process.execPath, shell: command !== undefined, agent,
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

describe.each(['20;20;20', '64;64;64', ''])('a Grok box quoted above the input with background %s', colour => {
  it.each([true, false])('keeps the release input checks with a thinking heading: %s', async thinking => {
    const rule = '─'.repeat(77);
    const box = ['  │', '  │  >  Check the samples?', '  │  │ echo sample', '  │  plain sample', '  │',
      '  │  1 (○) Always allow', '  │  2 (•) Yes, proceed', '  │  3 (○) No, reject', '  │'];
    const lead = thinking ? ['  │  ♦ Thinking…', '  │  invented first'] : ['     Quoted from a sample'];
    const page = ['     > Ask', ...lead, ...box, '  1/3:select  │  Tab:next option',
      '  ┌' + rule + '┐', '  │ > '.padEnd(80) + '│', '  └' + rule + '┘', '', '  Shift+Tab:mode  │  Ctrl+x:shortcuts'];
    const drawing = page.map(row => {
      const ink = box.includes(row) ? colour : '20;20;20';
      return colour ? '\x1b[48;2;' + ink + 'm' + row.padEnd(83) + '\x1b[0m' : row.padEnd(83);
    }).join('') + '\x1b[' + String(page.length - 3) + ';7H';
    const draw = async () => {
      const f = fixture('grok', { cols: 83, rows: 25 });
      await f.paint(drawing);
      return f;
    };
    const { session, writes } = await draw();
    const lines = session['renderer'].styledLines().lines;
    const filtered = hideReasoning(lines, signatureFor('grok')!)!;
    const styles = filtered.rows.map((r, i) => filtered.markers[i] ? { text: filtered.lines[i]!, spans: [] } : lines[r]!);
    for (const rows of [lines, styles]) {
      const text = rows.map(row => row.text).join('\n');
      expect.soft(detectPrompt(text, 'grok')).toBeNull();
      expect.soft(detectPrompt(text, 'grok', 25, rows)).toBeNull();
    }
    expect.soft(filtered.lines.join('\n')).not.toMatch(/plain sample|invented/);
    expect.soft(session.answerablePrompt(session.getScreen())).toBeNull();
    expect.soft(session.nudgeState(Date.now() + 5_000, 'skip', true)).toMatchObject({
      ready: false, reason: thinking ? 'busy' : 'input-box-not-found',
    });
    await session.writeWithResult('See item 2', { submitMode: 'off' });
    expect.soft(writes).toEqual(['See item 2']);
    const answer = await draw();
    vi.useFakeTimers();
    const pending = answer.session.writeWithResult('2', { submitMode: 'on' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(submitOutcome(await pending, true)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
    expect(answer.writes).toEqual(['2']);
  });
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

describe('Claude Code menu answers', () => {
  const question = 'Which colour do you prefer?';
  const edge = '─'.repeat(80);
  const rule = '\x1b[38;2;136;136;136m' + edge + '\x1b[0m';
  const heading = '  Ask · Colour';
  const choices = ['  ❯ 1. Red', '       Choose red as your preferred colour.',
    '    2. Blue', '       Choose blue as your preferred colour.', '    3. Type something else'];
  const controls = '  ↑/↓ to navigate · enter to select · esc to cancel';
  const panel = [edge, heading, '', '  ' + question, ...choices, '', controls].join('\n');
  const nextPanel = panel.replace(question, 'Which shape do you prefer?');
  const review = [edge, '  Review your answers', '', '  Colour: Blue', '',
    '  ❯ 1. Submit answers', '    2. Cancel', '', controls].join('\n');
  const answer = ["● Answered Claude's questions:", '  ⎿  · ' + question + ' → Blue'];
  const done = [...answer, '', '● noted', '', '✻ Cooked for 3s · done 15:41'];
  const running = [...answer, '', '✻ Thinking… (2s)'];
  function editor(above: string[], below = ['  ⏸ manual mode on'], input = '❯\u00a0') {
    return [...above, rule, input, rule, ...below].join('\n') + '\x1b[' + (above.length + 2) + ';3H';
  }

  async function choose(first: string, next?: string, mode: 'on' | 'auto' = 'on') {
    const f = fixture('claude', undefined, 'claude');
    await f.paint(panel);
    expect(f.session.answerablePrompt(f.session.getScreen())?.question).toBe(question);
    vi.spyOn(f.pty, 'write').mockImplementation(data => {
      f.writes.push(data);
      if (data === '2') void f.paint(first);
    });
    vi.useFakeTimers();
    const pending = f.session.writeWithResult('2', { submitMode: mode });
    await vi.advanceTimersByTimeAsync(150);
    if (next !== undefined) {
      const repaint = f.paint(next);
      await vi.advanceTimersByTimeAsync(0);
      await repaint;
    }
    await vi.advanceTimersByTimeAsync(1_300);
    const result = await pending;
    expect(f.writes).toEqual(['2']);
    expect(result.submitApplied).toBe(true);
    expect(result.inputBytes).toBe(1);
    return result;
  }

  const resetStyle = '\x1b[0m';
  const moveHighlight = '\x1b[5;3H \x1b[7;3H❯';
  it.each([
    ['one update', [100], 550, resetStyle],
    ['several updates', [100, 250, 500], 550, resetStyle],
    ['a late repaint', [100], 900, resetStyle],
    ['a repaint just before the deadline', [100], 990, resetStyle],
    ['a move to the chosen row', [100], 550, moveHighlight],
    ['an update with the panel left open', [100], undefined, resetStyle],
  ] as const)('watches the original question through %s', async (_name, updates, closedAt, bytes) => {
    const f = fixture('claude');
    await f.paint(panel);
    vi.useFakeTimers();
    const started = performance.now();
    const advanceTo = (ms: number) => vi.advanceTimersByTimeAsync(ms - (performance.now() - started));
    const pending = f.session.writeWithResult('2', { submitMode: 'on' }).then(result => ({
      outcome: submitOutcome(result, true), elapsed: performance.now() - started,
    }));
    for (const at of updates) {
      await advanceTo(at);
      expect(f.writes).toEqual(['2']);
      f.bytes(bytes);
      await vi.advanceTimersByTimeAsync(1);
      const screen = f.session.getScreen();
      expect(f.session.answerablePrompt(screen)?.question).toBe(question);
      expect(screen).toContain(bytes === moveHighlight ? '❯ 2. Blue' : '❯ 1. Red');
    }
    if (closedAt !== undefined) {
      await advanceTo(closedAt);
      const repaint = f.paint(editor(running, ['  esc to interrupt']));
      await vi.advanceTimersByTimeAsync(1);
      await repaint;
    }
    await advanceTo(1_300);
    const { outcome, elapsed } = await pending;
    expect(f.writes).toEqual(['2']);
    expect(outcome).toEqual({ outcome: closedAt === undefined ? 'unconfirmed' : 'submitted' });
    if (closedAt === undefined) expect(elapsed).toBe(1_000);
    else {
      expect(elapsed).toBeGreaterThanOrEqual(closedAt + 300);
      expect(elapsed).toBeLessThanOrEqual(Math.min(closedAt + 350, 1_300));
    }
  });

  it.each([
    ['the next question', nextPanel, undefined],
    ['the next question during confirmation', editor(running), nextPanel],
    ['the review panel', review, undefined],
    ['the question after its choices', choices.join('\n'), nextPanel],
  ] as const)('reports %s without Enter', async (_name, first, next) => {
    const result = await choose(first, next);
    expect(submitOutcome(result, true)).toEqual({ outcome: 'withheld', reason: 'prompt-showing' });
    expect(result.message).toBe('The answer was written and another question is now open.');
  });

  it.each([
    ['after completion', editor(done), 'on'],
    ['during a turn', editor(running, ['  Project status', '  esc to interrupt']), 'auto'],
    ['with a new suggestion', editor(done, [], '❯ \x1b[2mTry another colour\x1b[0m'), 'on'],
  ] as const)('confirms a choice repeated in the transcript %s without Enter', async (_name, screen, mode) => {
    expect(submitOutcome(await choose(screen, undefined, mode), true)).toEqual({ outcome: 'submitted' });
  });

  it('waits for the input box to finish painting below the transcript', async () => {
    const result = await choose([...answer, rule, '❯ '].join('\n'), editor(running));
    expect(submitOutcome(result, true)).toEqual({ outcome: 'submitted' });
  });

  it.each([
    ['the box has scrolled away', done.join('\n')],
    ['the box and question have both scrolled away', '● More output'],
    ['only the heading has appeared', [edge, heading].join('\n')],
    ['only the options have appeared', choices.join('\n')],
    ['the question is still being drawn', [edge, heading, '  ' + question].join('\n')],
    ['a partial panel sits above the box', editor([edge, heading, '  ' + question])],
    ['a question returns above the box', editor([...done, '  ' + question])],
    ['one option remains above the box', editor([...done, '    2. Blue'])],
    ['a new panel heading replaces the status', editor(done, [heading])],
    ['options precede the next question above the box', editor([...running, ...choices])],
    ['the question follows the box', editor(done, ['  ' + question])],
    ['the question is in the input', editor(done, [], '❯ ' + question)],
    ['the input holds a draft', editor(running, [], '❯ Other text')],
    ['the box has no rule colours', editor(done).replaceAll(rule, edge)],
    ['the caret has left the box', editor(done) + '\x1b[1;1H'],
    ['the next question has no controls', nextPanel.replace(controls, '')],
    ['the next question has only one choice', nextPanel.replace(choices.join('\n'), choices[0]!)],
    ['the options and controls have no question', panel.replace(question, '')],
    ['only the controls are visible', controls],
    ['the same question follows its answer', [...answer, panel].join('\n')],
    ['the same panel is painted again immediately', panel],
    ['the panel loses its controls', panel.replace(controls, '')],
  ])('leaves the choice unconfirmed when %s', async (_name, screen) => {
    expect(submitOutcome(await choose(screen), true)).toEqual({ outcome: 'unconfirmed' });
  });

  it.each([
    ['the question paints first', '  ' + question, panel],
    ['the options paint first', choices.join('\n'), panel],
    ['the screen clears first', '', panel],
    ['the same question returns', editor(done), panel],
    ['the input scrolls away', editor(running), '● More output'],
  ])('withholds Enter through a redraw when %s', async (_name, first, next) => {
    expect(submitOutcome(await choose(first, next), true)).toEqual({ outcome: 'unconfirmed' });
  });

  it('sends Enter for a question that remains unchanged without a repaint', async () => {
    const f = fixture('claude');
    await f.paint(panel);
    vi.useFakeTimers();
    const pending = f.session.writeWithResult('2', { submitMode: 'on' });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(submitOutcome(await pending, true)).toEqual({ outcome: 'submitted' });
    expect(f.writes).toEqual(['2', '\r']);
  });
});

describe('Codex menu answers', () => {
  it('keeps a repeated question unconfirmed above an input box', async () => {
    const f = fixture('codex');
    await f.paint(screens.codex);
    vi.spyOn(f.pty, 'write').mockImplementation(data => {
      f.writes.push(data);
      if (data === '2') void f.paint('Trust this folder? → Yes\n› Ask Codex');
    });
    vi.useFakeTimers();
    const pending = f.session.writeWithResult('2', { submitMode: 'on' });
    await vi.advanceTimersByTimeAsync(1_300);
    expect(submitOutcome(await pending, true)).toEqual({ outcome: 'unconfirmed' });
    expect(f.writes).toEqual(['2']);
  });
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
