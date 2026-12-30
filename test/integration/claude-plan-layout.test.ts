import { expect, it } from 'vitest';
import type { IPty } from 'node-pty';
import { recordedSession, runRecordedInput } from './recorded-nudge.js';
import { claudeLivePanel, claudeShortPlan } from '../fixtures/claudePlanPanel.js';
import { api, claimFixtureParent, eventually, startTestDaemon } from './helpers.js';
import { compileSignatures, latestResult } from '../../src/core/reasoning.js';
import { BUILT_IN_SIGNATURES } from '../../src/agents/index.js';
import { claudePanel, withoutClaudePanel } from '../../src/agents/claude/panel.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import type { SessionDeps } from '../../src/core/session.js';

const signature = compileSignatures(BUILT_IN_SIGNATURES, 'built-in').signatures.find(item => item.name === 'claude')!;
const at = (row: number, col = 0) => `\x1b[${row + 1};${col + 1}H`;
const paint = (rows: readonly string[], cursor: { x: number; y: number }, clear = true) =>
  (clear ? '\x1b[2J\x1b[H' : '') +
  rows.map((line, row) => at(row) + '\x1b[2K' + (/^─{10,}$/u.test(line)
    ? `\x1b[38;2;136;136;136m${line}\x1b[0m` : line)).join('') + at(cursor.y, cursor.x);

function scrolledUpperPanel(title = 'Plan: garden note') {
  const source = claudeLivePanel(90);
  const rows = [...source.rows];
  const inside = (text: string) => '│  ' + text.padEnd(84) + '  │';
  rows[18] = inside(title);
  rows[20] = inside('Goal: one garden note.');
  rows[21] = inside('Location: the garden folder.');
  rows[22] = inside('');
  rows[23] = inside('↓ 26 more');
  rows[24] = inside('');
  rows[25] = inside('');
  return { rows, cursor: source.view.cursor! };
}

function openPlan(cols: 90 | 120 | 220) {
  const { rows, view } = claudeLivePanel(cols);
  return { cols, rows, cursor: view.cursor! };
}

function planEditor(cols: 80 | 90 | 120 | 220, draft = '') {
  const frame = cols === 80 ? claudeShortPlan(cols, 'editor') : openPlan(cols);
  const { rows, cursor } = frame;
  if (cols === 220) {
    // Fit the 40-row fixture into 34 rows by dropping empty divider rows.
    rows.splice(6, 6);
    cursor.y -= 6;
  }
  if (draft) {
    const action = rows.findIndex(row => row.includes('[ Start ]'));
    rows[action] = rows[action]!.replace(/enter to start[^│]*/u,
      hint => 'clear the prompt to comment'.padEnd(hint.length)).trimEnd();
    rows[cursor.y] = '❯\u00a0' + draft;
    cursor.x += draft.length;
  }
  return frame;
}

for (const cols of [120, 220, 90, 80] as const) {
  const rows = cols === 80 ? 24 : 34;
  const body = 'Review the garden note';
  const empty = planEditor(cols);
  const draft = planEditor(cols, body);

  it(`submits one message without starting the plan at ${cols}x${rows}`, async () => {
    const f = recordedSession('claude', { cols, rows });
    f.bytes(paint(empty.rows, empty.cursor));
    await f.session.snapshot();
    expect((await f.session.writeWithResult('', { submitMode: 'on' })).message).toBe('plan-panel-open');
    expect(f.writes).toEqual([]);
    f.observed.write = data => {
      if (data === body) f.bytes(paint(draft.rows, draft.cursor));
      if (data === '\r') {
        expect(f.session.getScreen()).toBe(draft.rows.join('\n'));
        // Echo the submitted turn in the transcript and restore the empty editor.
        queueMicrotask(() => f.bytes(paint(empty.rows, empty.cursor) + at(6) + '❯ ' + body +
          at(empty.cursor.y, empty.cursor.x)));
      }
    };
    const result = await runRecordedInput(() => f.session.writeWithResult(body, { submitMode: 'on' }));
    expect(result, result.message).toMatchObject({ submitted: true, submitRetried: false });
    expect(f.writes).toEqual([body, '\r']);
    expect(f.session.getScreen()).toContain('[ Start ]  enter to start');
    expect(f.session.planPanelOpen()).toBe(true);
    expect((await f.session.writeWithResult('\r')).message).toBe('plan-panel-open');
    expect(f.writes).toEqual([body, '\r']);
  });

  it(`keeps one WAITING episode as the draft appears and clears at ${cols}x${rows}`, async () => {
    await expectPlanEpisode(empty, draft, empty);
  });

  it(`recognises a plan first painted with a draft and holds mail at ${cols}x${rows}`, async () => {
    const f = recordedSession('claude', { cols, rows });
    f.bytes(paint(draft.rows, draft.cursor));
    await f.session.snapshot();
    expect.soft(f.session.answerablePrompt(f.session.getScreen())?.signature).toBe('claude-plan-panel');
    expect(await f.deliver()).toMatchObject({ outcome: 'wait', reason: 'plan-panel-open' });
    expect(f.writes).toEqual([]);
  });

  it(`excludes the plan from the result while a draft is visible at ${cols}x${rows}`, async () => {
    const f = recordedSession('claude', { cols, rows });
    f.bytes(paint(empty.rows, empty.cursor));
    await f.session.snapshot();
    f.bytes(paint(draft.rows, draft.cursor));
    const { lines } = await f.session.styledTail(3000);
    expect(latestResult(lines, signature, rows)).toEqual({
      found: false, reason: 'prompt-typed', status: draft.rows.slice(-2),
    });
    expect(withoutClaudePanel(lines, rows).map(line => line.text).join('\n'))
      .not.toMatch(/│|✕|Plan: garden note|Spring garden checklist|\[ Start \]|clear the prompt/u);
  });
}

it.each([[90, 88], [120, 88], [120, 118]] as const)(
  'preserves an answer quoting a plan at %i columns with a %i-cell box', async (cols, width) => {
    const { rows, view } = claudeLivePanel(cols, 'closed');
    const inside = (text: string) => '  │  ' + text.padEnd(width - 6) + '  │';
    const answer = [
      cols === 90 ? '● Here is the example you requested.' : '● Example panel.',
      '  ╭' + '─'.repeat(width - 4) + '✕─╮',
      inside('Plan: garden note'), inside('Goal: one note.'), inside('↓ 26 more'),
      inside('[ Start ]  enter to start · → to comment · esc to close'),
      '  ╰' + '─'.repeat(width - 2) + '╯', '  This is just an example.',
    ];
    const prompt = '❯ Show a sample of the plan panel.';
    const clock = '✻ Worked for 1s · done 12:34';
    rows[0] = prompt;
    rows.splice(2, answer.length + 1, ...answer, clock);
    const f = recordedSession('claude', { cols, rows: rows.length });
    f.bytes(paint(rows, view.cursor!));
    const { lines } = await f.session.styledTail(3000);
    expect(detectPrompt(f.session.getScreen(), 'claude', rows.length)).toBeNull();
    expect(latestResult(lines, signature, rows.length)).toMatchObject({
      found: true, prompt, answer, trailer: [clock], status: rows.slice(-2),
    });
  });

it('keeps a scrolled plan decision through 120, 90, 220 and 120 columns', async () => {
  const scrolled = scrolledUpperPanel();
  expect(claudePanel(scrolled.rows)?.plan).toBe(true);
  for (const title of ['Diff viewer', 'File viewer', 'Preview', '/diff']) {
    expect(claudePanel(scrolledUpperPanel(title).rows)?.plan).toBe(false);
  }

  await expectPlanEpisode(openPlan(120), { cols: 90, ...scrolled }, openPlan(220), openPlan(120));
});

for (const focus of ['editor', 'panel'] as const) {
  it.each([90, 80] as const)(`reports WAITING and one first notice at %ix24 with ${focus} focus`, async cols => {
    await expectPlanEpisode(claudeShortPlan(cols, focus));
  });
}

it('keeps one plan episode through 120x34, 90x24, 80x24 and 90x34', async () => {
  await expectPlanEpisode(openPlan(120), claudeShortPlan(90, 'editor'), claudeShortPlan(80, 'panel'), openPlan(90));
});

it('keeps the notice and holds Enter while the upper plan title repaints', async () => {
  await expectPlanEpisode({ ...openPlan(90), eraseRow: 18 });
});

it('keeps the notice and holds automatic submit while the short plan paragraph repaints', async () => {
  await expectPlanEpisode({ ...claudeShortPlan(80, 'editor'), eraseRow: 13 });
});

type PanelFrame = { cols: number; rows: string[]; cursor: { x: number; y: number } };

async function expectPlanEpisode(initial: PanelFrame & { eraseRow?: number }, ...repaints: PanelFrame[]) {
  let output: (data: string) => void = () => {};
  const writes: string[] = [];
  let time = 1000;
  const pty = { pid: 99_999_999, cols: initial.cols, rows: initial.rows.length, process: 'synthetic', handleFlowControl: false,
    onData(fn: (data: string) => void) { output = fn; queueMicrotask(() => output(paint(initial.rows, initial.cursor)));
      return { dispose() {} }; },
    onExit() { return { dispose() {} }; },
    resize(cols: number, rows: number) { Object.assign(this, { cols, rows }); },
    write(data: string | Buffer) { writes.push(data.toString()); }, clear() {}, kill() {}, pause() {}, resume() {},
  } satisfies IPty;
  const td = await startTestDaemon({ now: () => time, monotonicNow: () => time, promptScanIntervalMs: 300_000,
    messaging: { enabled: true, allow: ['parent-child'] } });
  try {
    const manager = td.daemon['manager'] as unknown as { sessionDeps: SessionDeps };
    manager.sessionDeps = { ...manager.sessionDeps, platform: 'linux', spawn: () => pty,
      treeKiller: () => Promise.resolve(null) };
    td.daemon['notices'].configure(1);
    const headers = await claimFixtureParent(td.port, td.token);
    const child = await api(td.port, td.token, '/sessions', { headers, body: { agent: 'claude', shell: false,
      command: process.execPath, cols: pty.cols, rows: pty.rows, cwd: td.home } });
    expect(child.status).toBe(200);
    const id = String(child.body.id);
    const session = td.daemon['manager'].get(id)!;
    await eventually(() => session.getScreen() === initial.rows.join('\n'));
    const scan = async (elapsed: number) => {
      await session.snapshot();
      time += elapsed;
      await td.daemon['scanForPromptStalls']();
    };
    const notices = () => td.daemon['mailbox'].log({ participantId: headers['x-shellpuppet-claim'] })
      .filter(row => row.notice?.kind === 'permission');
    const waiting = async () => ((await api(td.port, td.token, '/sessions?waitingOnly=true')).body.sessions as
      { id: string; waitingMs: number }[]).find(row => row.id === id);
    await scan(5000);
    await scan(25_000);
    const first = await waiting();
    expect(first).toMatchObject({ id, question: 'Plan awaiting approval' });
    await eventually(() => notices().length === 1);
    expect(notices()).toMatchObject([{ notice: { kind: 'permission', phase: 'first', episode: 1 } }]);
    expect(notices()[0]?.state).not.toBe('withdrawn');
    const since = time - first!.waitingMs;
    if (initial.eraseRow !== undefined) {
      const erase = at(initial.eraseRow) + '\x1b[2K' + at(initial.cursor.y, initial.cursor.x);
      output(erase);
      await scan(100);
      expect.soft(await waiting()).toMatchObject({ id, waitingMs: time - since });
      expect.soft(notices()[0]?.state).not.toBe('withdrawn');
      expect.soft(session.nudgeState(session.lastChangeAt() + 3000).reason).toBe('plan-panel-open');
      output(paint(initial.rows, initial.cursor));
      await scan(5000);
      expect.soft(await waiting()).toMatchObject({ id, waitingMs: time - since });
      expect.soft(notices().map(row => row.notice?.episode)).toEqual([1]);
      output(erase);
      await session.snapshot();
      Reflect.set(session, 'command', 'claude');
      const auto = initial.cols === 80;
      const reply = await api(td.port, td.token, '/sessions/' + id + '/input', {
        headers: { 'x-shellpuppet-submit': auto ? 'auto' : 'off' }, body: { data: auto ? '' : '\r' },
      });
      expect(reply.status).toBe(200);
      expect.soft(reply.body.bytes).toBe(0);
      expect(writes).toEqual([]);
    }
    for (const { cols, rows, cursor } of repaints) {
      if (cols !== pty.cols || rows.length !== pty.rows) await session.resize(cols, rows.length);
      output(paint(rows, cursor));
      await scan(5000);
      await scan(25_000);
      expect(session.getScreen()).toBe(rows.join('\n'));
      expect(session.answerablePrompt(session.getScreen())?.signature).toBe('claude-plan-panel');
      expect(session.planPanelOpen()).toBe(true);
      expect(await waiting()).toMatchObject({ id, waitingMs: time - since });
      expect(notices().map(row => row.notice?.episode)).toEqual([1]);
      expect(notices()[0]?.state).not.toBe('withdrawn');
    }
  } finally { await td.stop(); }
}

function lateSidePanel(cols: 120 | 220) {
  const source = claudeLivePanel(cols);
  const rows = [...source.rows];
  const left = cols === 120 ? 66 : 153;
  const editorTop = cols === 120 ? 29 : 35;
  const transcript = [
    '❯ reply with the single word pong', '', '● pong', '', '✻ Churned for 1s · done 21:20', '',
    '❯ Plan: make a three-step plan for a garden note.', '  Do not start it.', '',
    '  Made 1 scratchpad edit +35, listed 1 directory · 1 failed', '',
    '● The garden note plan is ready for review.', '  I will wait before writing it.', '',
    '✻ Sautéed for 8s · done 21:21',
  ];
  for (let row = 0; row < editorTop; row++) {
    const right = rows[row]!.slice(left);
    rows[row] = (transcript[row] ?? '').padEnd(left) + right;
  }
  return { rows, cursor: source.view.cursor! };
}

async function resultAfter(action: 'redraw' | 'widen' | 'held message', cols: 120 | 220) {
  const late = lateSidePanel(cols);
  const rows = cols === 120 ? 34 : 40;
  const f = recordedSession('claude', { cols: action === 'widen' ? 90 : cols, rows: action === 'widen' ? 34 : rows });
  if (action === 'widen') {
    f.bytes(claudeLivePanel(90).ansi);
    await f.session.snapshot();
    await f.session.resize(cols, rows);
  }
  f.bytes(paint(late.rows, late.cursor));
  await f.session.snapshot();
  if (action === 'redraw') {
    await f.session.resize(cols, rows);
    f.bytes(paint(late.rows, late.cursor, false));
    await f.session.snapshot();
  }
  if (action === 'held message') {
    expect(await f.deliver()).toMatchObject({ outcome: 'wait', reason: 'plan-panel-open' });
  }
  // Forward printing a full-width panel row gives the following row a physical
  // wrap flag, even though the answer in the left transcript starts at column zero.
  f.bytes(at(10) + 'X'.repeat(cols) + late.rows[11] + at(10) + '\x1b[2K' + late.rows[10] +
    at(late.cursor.y, late.cursor.x));
  await f.session.snapshot();
  expect(f.session.getScreen()).toBe(late.rows.join('\n'));
  const lines = (await f.session.styledTail(3000)).lines;
  expect(lines.find(line => line.text.startsWith('● The garden note plan'))?.wrapped).toBe(true);
  expect(f.session.planPanelOpen()).toBe(true);
  expect(latestResult(lines, signature, rows)).toMatchObject({ found: true,
    answer: ['● The garden note plan is ready for review.', '  I will wait before writing it.'] });
}

it.each([
  { label: 'a same-size redraw', action: 'redraw', cols: 120 },
  { label: 'a widening from 90 columns', action: 'widen', cols: 220 },
  { label: 'a held message', action: 'held message', cols: 120 },
] as const)('keeps the answer beside an open plan after $label', async ({ action, cols }) => {
  await resultAfter(action, cols);
});
