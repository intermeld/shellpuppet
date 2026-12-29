import { resolve } from 'node:path';
import type { IPty } from 'node-pty';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { muse } from '../../src/agents/muse/index.js';
import { Session, submitOutcome } from '../../src/core/session.js';
import { buildNudge, Mailbox } from '../../src/core/mailbox.js';
import { Daemon } from '../../src/daemon/server.js';
import { ScreenAge } from '../../src/daemon/screenAge.js';
import { frame as nudgeFrame } from '../integration/nudge-frame.js';

const folder = 'sample-folder';
const line = 'sample line';
const clear = '\x1b[2J\x1b[H';
const rule = '──────────────────────────────────────────';
const museRule = '─'.repeat(119);
const voice = '── Voice input (Alt+V to start) ';
const title = (s: string) => `\x1b]2;${s}\x07`;
const frame = (body: string, offset = 0) => clear + '\r\n'.repeat(offset) +
  styledMuseRule(voice + '─'.repeat(museRule.length - voice.length)) + '\r\n❯ ' + body + '\r\n' +
  styledMuseRule(museRule) +
  `\x1b[${String(offset + 2)};3H`;
const hint = '\x1b[38;2;103;108;116mSample tip\x1b[0m';
const running = title('⠋ ' + folder);
const focus = '\x1b[I';
const sessions: Session[] = [];

function fixture(agent: string, onWrite?: (data: string) => void) {
  let output!: (data: string) => void;
  let exit!: (event: { exitCode: number }) => void;
  const writes: string[] = [];
  const pty = {
    pid: 0, cols: 100, rows: 24, process: 'fixture', handleFlowControl: false,
    onData(listener) { output = listener; return { dispose() {} }; },
    onExit(listener) { exit = listener; return { dispose() {} }; }, write(data: string) { writes.push(data); onWrite?.(data); },
    resize() {}, kill() {}, clear() {}, pause() {}, resume() {},
  } satisfies IPty;
  const session = new Session('s1', { command: process.execPath, cwd: resolve(folder), agent, shell: false },
    { platform: 'linux', spawn: () => pty });
  sessions.push(session);
  const paint = (data: string) => { output(data); return session['renderer'].flush(); };
  return { session, paint, writes, exit: () => exit({ exitCode: 0 }) };
}

afterEach(async () => {
  for (const session of sessions.splice(0)) await session['renderer'].dispose();
});

async function type(session: Session, data: string, options: { submit?: boolean }) {
  const written = await session.writeWithResult(data);
  return { ...written, ...(options.submit ? submitOutcome(written) : {}) };
}

async function museTurn(options: { submit?: boolean }, afterEnter: string, afterDraft = '') {
  const f = fixture('muse', data => {
    if (data === line) void f.paint(frame(line) + afterDraft);
    if (data === '\r') void f.paint(afterEnter);
  });
  await f.paint(frame('') + title(folder));
  return { result: await type(f.session, line + '\r', options), writes: f.writes };
}

const styledMuseRule = (text: string) => '\x1b[2;38;2;103;108;116m' + text + '\x1b[0m';
const styledMuseFrame = (body: string, task: number) => clear +
  styledMuseRule(voice + '─'.repeat(museRule.length - voice.length)) + '\r\n' +
  '\x1b[38;2;204;211;219m❯ ' + body + '\x1b[0m\r\n' +
  styledMuseRule(museRule) + '\r\nbackground task ' + String(task) + '\x1b[2;3H';

async function tickingStyledMuse(marked: boolean) {
  let typed = false;
  let recognised = false;
  let task = 0;
  const f = fixture('muse', data => {
    if (data === line) {
      typed = true;
      void f.paint(styledMuseFrame(line, task)).then(() => {
        recognised = muse.nudge?.readiness({ ...f.session['nudgeView'](), expectedDraft: line }) === 'ready';
      });
    }
    if (data === '\r') {
      typed = false;
      void f.paint(styledMuseFrame('', task));
    }
  });
  await f.paint(styledMuseFrame('', 0));
  // A delayed real interval can leave the 150 ms quiet period that permits Enter.
  // Advance the footer, parser and submit polls on the same clock.
  vi.useFakeTimers().setTimerTickMode('nextTimerAsync');
  const timer = setInterval(() => {
    if (typed) void f.paint(styledMuseFrame(line, ++task));
  }, 100);
  const started = performance.now();
  try {
    const result = await f.session.writeWithResult(marked ? line : line + '\r',
      marked ? { submitMode: 'on' } : {});
    return { writes: f.writes, elapsedMs: performance.now() - started, result, task, recognised };
  } finally {
    clearInterval(timer);
    vi.useRealTimers();
  }
}

it('submits a styled Muse editor while a task footer repaints', async () => {
  const legacy = await tickingStyledMuse(false);
  expect(legacy.recognised).toBe(true);
  expect(legacy.task).toBeGreaterThan(1);
  expect(legacy.writes).toEqual([line, '\r']);
  expect(legacy.elapsedMs).toBeLessThan(2_200);
}, 8_000);

it('matches main PTY writes and timing for marked Muse submit with a ticking footer', async () => {
  const legacy = await tickingStyledMuse(false);
  const marked = await tickingStyledMuse(true);
  expect(legacy.recognised).toBe(true);
  expect(marked.recognised).toBe(true);
  expect(marked.task).toBeGreaterThan(1);
  expect(marked.writes).toEqual(legacy.writes);
  expect(marked.writes).toEqual([line, '\r']);
  expect(marked.elapsedMs).toBeLessThan(2_200);
  expect(Math.abs(marked.elapsedMs - legacy.elapsedMs)).toBeLessThan(600);
}, 12_000);

it('keeps the main generic write path during the exit grace period', async () => {
  for (const data of ['x', 'x\r']) {
    const f = fixture('generic');
    f.exit();
    expect((await f.session.writeWithResult(data)).before).toBe('');
    expect(f.writes).toEqual(data.endsWith('\r') ? ['x', '\r'] : ['x']);
  }
});

it('matches main ended-session PTY writes for explicit on and off', async () => {
  for (const mode of ['on', 'off'] as const) {
    const f = fixture('generic');
    f.exit();
    expect((await f.session.writeWithResult('x', { submitMode: mode })).before).toBe('');
    expect(f.writes).toEqual(mode === 'on' ? ['x', '\r'] : ['x']);
  }
});

// Both request shapes use the 0.4.1 client's encoding. Assert individual writes so a
// pasted body and Enter in one call cannot silently become two calls, or vice versa.
describe.each([{ name: 'legacy', options: {} }, { name: 'reported', options: { submit: true } }])(
  'PTY parity ($name)', ({ options }) => {
    it('sends one Enter even when another buffer shows a running turn', async () => {
      const f = fixture('muse', data => {
        if (data === line) void f.paint(frame(line));
        if (data === '\r') void f.paint('\x1b[?1049h' + frame(hint, 1) + running);
      });
      await f.paint(frame('') + title(folder));
      await type(f.session, line + '\r', options);
      expect(f.writes).toEqual([line, '\r']);
      await f.paint('\x1b[?1049l');
      expect(f.session['renderer'].snapshot().screen).toContain('❯ ' + line);
    });

    it('checks a pending frame before writing an ordinary character', async () => {
      let painted = false;
      const f = fixture('qoder', () => expect(painted).toBe(true));
      const painting = f.paint(clear + rule + '\r\n > \r\n' + rule).then(() => { painted = true; });
      const result = await type(f.session, 'x', 'submit' in options ? { submit: false } : {});
      await painting;
      expect(result.before).toContain(' > ');
      expect(result).not.toHaveProperty('outcome');
      expect(f.writes).toEqual(['x']);
    });

    it.each(['generic', 'muse', 'claude', 'codex', 'agy', 'grok', 'opencode', 'mimo', 'qoder',
      'hermes', 'gemini', 'goose'])('keeps the multiline write intact for %s', async agent => {
      const f = fixture(agent);
      await type(f.session, 'A\nB\r', options);
      expect(f.writes).toEqual(['A\nB\r']);
    });

    it('keeps the original bracketed paste threshold and trailing Enter', async () => {
      const f = fixture('generic');
      await f.paint('\x1b[?2004h');
      const body = 'a'.repeat(511) + '\n' + 'b'.repeat(512);
      await type(f.session, body + '\r', options);
      expect(f.writes).toEqual(['\x1b[200~' + body + '\x1b[201~\r']);
    });

    it('writes the queued terminal focus report after Enter', async () => {
      let reply: Promise<string> | undefined;
      // This submit path now proves Qoder's painted, focused input frame.
      const paintedRule = '\x1b[38;2;149;148;144m' + '─'.repeat(120) + '\x1b[0m';
      const qoder = (s: string) => clear + paintedRule + '\r\n > ' + (s ?
        '\x1b[38;2;238;238;235m' + s + '\x1b[0m' :
        '\x1b[38;2;149;149;143m  Type your message or @path/to/file\x1b[0m') + '\r\n' + paintedRule +
        `\x1b[2;${String(4 + s.length)}H`;
      const f = fixture('qoder', data => {
        if (data === line) {
          void f.paint(qoder(line));
          reply = f.session.write(focus, { terminalReport: true });
        }
      });
      await f.paint(qoder(''));
      await type(f.session, line + '\r', options);
      await reply;
      expect(f.writes).toEqual([line, '\r', focus]);
    });

    it.each(['missing upper rule', 'unfocused input'])('holds Qoder Enter with %s after typing', async fault => {
      const rule = '\x1b[38;2;149;148;144m' + '─'.repeat(120) + '\x1b[0m';
      const frame = (body: string, complete = true) => clear + (complete ? rule : 'status repaint') +
        '\r\n > ' + (body ? '\x1b[38;2;238;238;235m' + body + '\x1b[0m' :
          '\x1b[38;2;149;149;143m  Type your message or @path/to/file\x1b[0m') +
        '\r\n' + rule + (fault === 'unfocused input' && body ? '\x1b[3;1H' :
          `\x1b[2;${String(4 + body.length)}H`);
      const f = fixture('qoder', data => {
        if (data === line) void f.paint(frame(line, fault !== 'missing upper rule'));
      });
      await f.paint(frame(''));
      await type(f.session, line + '\r', options);
      expect(f.writes).toEqual([line]);
    });

    it('retries once when only an unrelated title changed at the first Enter', async () => {
      let enters = 0;
      const f = fixture('muse', data => {
        if (data === line) void f.paint(frame(line));
        if (data === '\r') void f.paint(++enters === 1 ? title('different title') : frame(''));
      });
      await f.paint(frame('') + title(folder));
      const result = await type(f.session, line + '\r', options);
      expect(result.submitRetried).toBe(true);
      expect(f.writes).toEqual([line, '\r', '\r']);
    });

    it.each(['schedule', 'mailbox'])('allows %s delivery within the original recent-input window', async kind => {
      const mailbox = new Mailbox({ enabled: true, policy: () => true });
      mailbox.register({ id: 's1', name: 'worker', kind: 'session' });
      const editor = (text: string): string => nudgeFrame('claude', f.session.cols, 'word', text);
      let draft = '';
      const f = fixture('claude', data => {
        if (data === '\r' && draft.startsWith('[ShellPuppet]')) {
          queueMicrotask(() => f.session.noteInboxRead(mailbox.inbox('s1').map(entry => entry.id)));
        }
        draft = data === '\r' ? '' : data;
        void f.paint(editor(draft));
      });
      await f.paint(editor(''));
      const inputAt = Date.now();
      const result = await type(f.session, line + '\r', options);
      expect(result.submitted).toBe(true);
      expect(f.session.recentInput).toBe(false);
      const daemon = Object.create(Daemon.prototype) as Daemon;
      const now = () => Date.now() + 1600;
      Object.assign(daemon, { mailbox, pendingSchedules: new Map(), manager: { get: () => f.session },
        now, audit: { record() {} } });
      let body = 'Run the check.';
      if (kind === 'schedule') {
        const schedule = { name: 'check', session: 'worker', message: body, cron: '* * * * *', enabled: true, whenBusy: 'skip' } as const;
        expect(await daemon['deliverScheduled'](schedule, () => true)).toMatchObject({ outcome: 'sent' });
      } else {
        mailbox.send(mailbox.claim('sender').claimId, 'worker', body);
        body = buildNudge(mailbox.inbox('s1', { markRead: false }));
        const decision = await vi.waitUntil(async () => {
          const result = await daemon['deliverNudge']('s1');
          return result === 'wait' ? false : result;
        });
        expect(decision).toBe('sent');
      }
      expect(f.writes).toEqual([line, '\r', body, '\r']);
      expect(now() - inputAt).toBeLessThan(10_000);
    });
  },
);

it.each([
  ['a running title and grey hint', frame(hint) + running + title(folder), '', undefined],
  ['a replacement editor at the same rows', clear + 'Choose an item' + frame(hint) + running, '', undefined],
  ['a title sequence started before Enter', folder + '\x07' + frame(hint), '\x1b]2;⠋ ', undefined],
  ['an empty editor without a title change', frame(''), '', true],
] as const)('reports the existing Muse verdict for %s', async (_name, after, partial, submitted) => {
  const { result } = await museTurn({ submit: true }, after, partial);
  expect(result.submitted).toBe(submitted);
  expect(result).toMatchObject({ outcome: submitted ? 'submitted' : 'unconfirmed' });
});

it('does the same viewport reads before the next queued write with and without reporting', async () => {
  async function readsBeforeNextWrite(submit: boolean) {
    let count = -1;
    const f = fixture('muse', data => {
      if (data === line) void f.paint(frame(line));
      if (data === '\r') {
        // Earlier polling depends on paint timing. Count just the work between these two PTY writes.
        reads.mockClear();
        void f.paint(frame(hint) + running);
      }
      if (data === 'x') count = reads.mock.calls.length;
    });
    await f.paint(frame('') + title(folder));
    const reads = vi.spyOn(f.session['renderer'], 'styledLines');
    await Promise.all([type(f.session, line + '\r', { submit }), f.session.write('x')]);
    expect(f.writes).toEqual([line, '\r', 'x']);
    expect(count).toBeGreaterThan(0);
    return count;
  }
  expect(await readsBeforeNextWrite(true)).toBe(await readsBeforeNextWrite(false));
});

it('reports the existing refusal after the supplied text failed to appear', async () => {
  const f = fixture('qoder');
  await f.paint(clear + rule + '\r\n > \r\n' + rule);
  expect(await type(f.session, line + '\r', { submit: true })).toMatchObject({
    submitted: false, submitRetried: false, outcome: 'withheld', reason: 'line-not-seen',
  });
  expect(f.writes).toEqual([line]);
}, 12_000);

it('reports unconfirmed when the draft remains after both Enters', async () => {
  const { result, writes } = await museTurn({ submit: true }, running);
  expect(result).toMatchObject({ submitted: false, submitRetried: true, outcome: 'unconfirmed', inputBytes: line.length + 2 });
  expect(result).not.toHaveProperty('reason');
  expect(writes).toEqual([line, '\r', '\r']);
});

it('counts both accepted keys when cancellation interrupts the retry check', async () => {
  const request = new AbortController();
  const f = fixture('muse', data => {
    if (data === line) void f.paint(frame(line));
    if (data === '\r') void f.paint(running);
    if (f.writes.length === 3) queueMicrotask(() => request.abort());
  });
  await f.paint(frame('') + title(folder));
  const result = await f.session.writeWithResult(line, { submitMode: 'on', signal: request.signal });
  expect(f.writes).toEqual([line, '\r', '\r']);
  expect(result).toMatchObject({ submitRetried: true, inputBytes: line.length + 2 });
  expect(result.message).toContain('Submit key');
  expect(submitOutcome(result, true)).toEqual({ outcome: 'unconfirmed' });
});

it.each(['queued edit', 'running turn', 'menu'])('keeps empty wire data empty over a %s', async scenario => {
  const f = fixture(scenario === 'menu' ? 'codex' : 'muse', data => {
    if (data === 'x') void f.paint(frame(line + 'x') + '\x1b[2;6H');
  });
  const screen = scenario === 'menu' ? 'Choose a colour\r\n› Blue\x1b[2;5H' :
    frame(line) + '\x1b[2;6H' + (scenario === 'running turn' ? running : '');
  await f.paint(screen);
  const edit = scenario === 'queued edit' ? f.session.write('x', { humanInput: true }) : undefined;
  await type(f.session, '', { submit: true });
  await edit;
  expect(f.writes).toEqual(scenario === 'queued edit' ? ['x', ''] : ['']);
});

it.each(['restored viewer draft', 'transcript copy'])('omits an idle flag for a %s', async scenario => {
  const qoder = (s: string) => clear + rule + '\r\n > ' + s + '\r\n' + rule;
  const f = fixture(scenario === 'restored viewer draft' ? 'muse' : 'qoder');
  if (scenario === 'restored viewer draft') {
    await f.session.write(line, { humanInput: true });
    await f.paint(frame(line) + '\x1b[2;5H\x1b[?1049h' + clear);
  } else {
    await f.paint(qoder(''));
  }
  await type(f.session, line, { submit: false });
  await f.paint(scenario === 'restored viewer draft' ? '\x1b[?1049l' : qoder(line) + '\x1b[2;5H');
  let now = Date.now() + 61_000;
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { manager: { list: () => [f.session.summary()], get: () => f.session },
    reload: { state: { schedules: { read: () => [] } } }, nudges: { tick() {} }, promptGraceTimers: new Map(), promptStates: new Map(),
    widerReads: new Map(), promptGeometryGrace: new Map(), promptScans: new Map(), promptObservedCols: new WeakMap(), screenAge: new ScreenAge(),
    startingIds: new Set(), waitingReports: new Map(), options: {}, now: () => now, updateFeedSession() {} });
  await daemon['scanForPromptStalls']();
  expect(f.session.summary()).not.toHaveProperty('unsubmittedInput');
  if (scenario === 'transcript copy') {
    await f.paint(clear + 'History\r\n > ' + line + '\r\n' + rule + '\r\nEnd of history');
    now += 60_000;
    await daemon['scanForPromptStalls']();
    expect(f.session.summary()).not.toHaveProperty('unsubmittedInput');
  }
});
