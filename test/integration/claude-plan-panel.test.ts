import path from 'node:path';
import type { IPty } from 'node-pty';
import { expect, it, vi } from 'vitest';
import { recordedSession, recordedMailbox, batch } from './recorded-nudge.js';
import { claudePanel, claudePlain } from '../fixtures/claudePlanPanel.js';
import { api, claimFixtureParent, eventually, repoRoot, startTestDaemon } from './helpers.js';
import type { SessionDeps } from '../../src/core/session.js';
import { Daemon } from '../../src/daemon/server.js';

it.each([120, 220, 90] as const)('holds mail and scheduled Enter for an empty synthetic plan panel at %i columns', async cols => {
  const f = recordedSession('claude', { cols, rows: 24 });
  f.bytes(claudePanel(cols).ansi);
  await f.session.snapshot();
  expect(f.session.answerablePrompt(f.session.getScreen())?.question).toBe('Plan awaiting approval');
  expect(f.session.nudgeState(f.session.lastChangeAt() + 2000, undefined, true).reason).toBe('plan-panel-open');
  expect(await f.session.deliverMailNudge(batch, () => f.session.lastChangeAt() + 2000))
    .toMatchObject({ outcome: 'wait', reason: 'plan-panel-open' });
  expect(f.writes).toEqual([]);
  const result = await f.session.writeNudgeWithReason('scheduled reminder\r', () => true);
  expect(result).toMatchObject({ outcome: 'aborted', reason: 'plan-panel-open' });
  expect(f.writes).toEqual([]);
});

it.each([120, 90] as const)('holds every automatic Enter path under a tall synthetic plan at %i columns', async cols => {
  const f = recordedSession('claude', { cols, rows: 37 });
  f.bytes(claudePanel(cols, 'plan', 'idle', 'Person draft', true, false, 33).ansi);
  await f.session.snapshot();
  expect(f.session.answerablePrompt(f.session.getScreen())?.question).toBe('Plan awaiting approval');
  expect(f.session.nudgeState(f.session.lastChangeAt() + 2000, undefined, true).reason).toBe('plan-panel-open');
  expect(await f.session.deliverMailNudge(batch, () => f.session.lastChangeAt() + 2000))
    .toMatchObject({ outcome: 'wait', reason: 'plan-panel-open' });
  expect(await f.session.writeNudgeWithReason('scheduled reminder\r', () => true))
    .toMatchObject({ outcome: 'aborted', reason: 'plan-panel-open' });
  expect((await f.session.writeWithResult('\r')).message).toBe('plan-panel-open');
  expect((await f.session.writeWithResult('', { submitMode: 'on' })).message).toBe('plan-panel-open');
  expect(f.session['writeMailSubmitKey']({ line: batch.line } as never, false)).toBeNull();
  expect(await f.session['checkTypedSubmission']('owned body', '\r', 0, true, '', false, null))
    .toMatchObject({ submitRetried: false, message: 'plan-panel-open' });
  expect(f.writes).toEqual([]);
});

it.each([120, 90] as const)('holds every automatic Enter path under synthetic panels at %i columns', async cols => {
  for (const kind of ['plan', 'diff', 'file', 'unknown'] as const) {
    const f = recordedSession('claude', { cols, rows: 24 });
    f.bytes(claudePanel(cols, kind, 'idle', 'Person draft', true, false, 6, false).ansi);
    await f.session.snapshot();
    const reason = kind === 'plan' ? 'plan-panel-open' : 'side-panel-open';
    expect(f.session.answerablePrompt(f.session.getScreen())?.question ?? null, kind)
      .toBe(kind === 'plan' ? 'Plan awaiting approval' : null);
    expect(f.session.nudgeState(f.session.lastChangeAt() + 2000, undefined, true).reason, kind).toBe(reason);
    expect(await f.session.deliverMailNudge(batch, () => f.session.lastChangeAt() + 2000))
      .toMatchObject({ outcome: 'wait', reason });
    expect(await f.session.writeNudgeWithReason('scheduled reminder\r', () => true))
      .toMatchObject({ outcome: 'aborted', reason });
    expect((await f.session.writeWithResult('\r')).message).toBe(reason);
    expect((await f.session.writeWithResult('', { submitMode: 'on' })).message).toBe(reason);
    expect(f.session['writeMailSubmitKey']({ line: batch.line } as never, false)).toBeNull();
    expect(await f.session['checkTypedSubmission']('owned body', '\r', 0, true, '', false, null))
      .toMatchObject({ submitRetried: false, message: reason });
    expect(f.writes).toEqual([]);
  }
});

it('holds every automatic Enter path under a synthetic plan with a titled editor', async () => {
  const f = recordedSession('claude', { cols: 90, rows: 24 });
  f.bytes(claudePanel(90, 'plan', 'idle', 'Person draft', true, false, 6, false, true).ansi);
  await f.session.snapshot();
  expect(f.session.answerablePrompt(f.session.getScreen())?.signature).toBe('claude-plan-panel');
  expect(f.session.nudgeState(f.session.lastChangeAt() + 2000, undefined, true).reason).toBe('plan-panel-open');
  expect(await f.session.deliverMailNudge(batch, () => f.session.lastChangeAt() + 2000))
    .toMatchObject({ outcome: 'wait', reason: 'plan-panel-open' });
  expect(await f.session.writeNudgeWithReason('scheduled reminder\r', () => true))
    .toMatchObject({ outcome: 'aborted', reason: 'plan-panel-open' });
  expect((await f.session.writeWithResult('\r')).message).toBe('plan-panel-open');
  expect((await f.session.writeWithResult('', { submitMode: 'on' })).message).toBe('plan-panel-open');
  expect(f.session['writeMailSubmitKey']({ line: batch.line } as never, false)).toBeNull();
  expect(await f.session['checkTypedSubmission']('owned body', '\r', 0, true, '', false, null))
    .toMatchObject({ submitRetried: false, message: 'plan-panel-open' });
  expect(f.writes).toEqual([]);
});

it.each([
  ['Claude /model chooser', ['Choose a model', '  Opus', '❯ Sonnet']],
  ['Claude permission dialog', ['Do you want to proceed?', '❯ 1. Yes', '  2. No']],
] as const)('mail and scheduled delivery do not write into a live-shaped %s', async (_name, rows) => {
  const f = recordedSession('claude', { cols: 90, rows: 24 });
  f.bytes('\x1b[?25l\x1b[2J\x1b[H' + rows.join('\r\n'));
  await f.session.snapshot();
  expect(f.session['agentModule']!.nudge!.inputProof!(f.session['nudgeView']()).span).toBeUndefined();
  expect((await f.session.deliverMailNudge(batch, () => f.session.lastChangeAt() + 2000)).outcome).toBe('wait');
  expect(await recordedMailbox(f.session).due()).toMatchObject({ outcome: 'skipped' });
  expect(f.writes).toEqual([]);
});

it('refuses raw automatic Enter while a synthetic side panel survives an incomplete editor repaint', async () => {
  const f = recordedSession('claude', { cols: 120, rows: 24 });
  const fixture = claudePanel(120, 'unknown');
  f.bytes(fixture.ansi + `\x1b[${fixture.markerRow + 2};1H\x1b[2K` +
    `\x1b[${fixture.markerRow + 1};3H`);
  await f.session.snapshot();
  expect((await f.session.writeWithResult('\r')).message).toBe('side-panel-open');
  expect(f.writes).toEqual([]);
});

it('reports a non-Claude answerable prompt before a recent-input nudge hold', async () => {
  const f = recordedSession('codex');
  f.bytes('\x1b[2J\x1b[HContinue? (y/n)');
  await f.session.snapshot();
  vi.spyOn(f.session, 'nudgeState').mockReturnValue({ ready: false, reason: 'recent-input',
    queued: false, paneQuiet: false, regionKey: '' });
  vi.spyOn(f.session, 'answerablePrompt').mockReturnValue({
    signature: 'permission', question: 'Continue? (y/n)', options: ['Yes', 'No'], rows: [0, 0], basis: 'frame',
  });
  const daemon = Object.create(Daemon.prototype) as Daemon;
  Object.assign(daemon, { now: () => Date.now() });
  expect(await daemon['deliverLine'](f.session, 'scheduled reminder', undefined, () => true))
    .toEqual({ outcome: 'skipped', reason: 'prompt' });
  expect(f.writes).toEqual([]);
});

it('allows a person to press Enter while the synthetic plan panel is open', async () => {
  const f = recordedSession('claude', { cols: 120, rows: 24 });
  f.bytes(claudePanel(120).ansi);
  await f.session.snapshot();
  await f.session.write('\r', { humanInput: true });
  expect(f.writes).toEqual(['\r']);
});

it('allows a person and an explicit key call under a synthetic file panel', async () => {
  const f = recordedSession('claude', { cols: 120, rows: 24 });
  f.bytes(claudePanel(120, 'file').ansi);
  await f.session.snapshot();
  await f.session.write('\r', { humanInput: true });
  await f.session.writeEnter();
  expect(f.writes).toEqual(['\r', '\r']);
});

it('keeps automatic raw and typed fallback Enter out of an empty synthetic panel editor', async () => {
  const f = recordedSession('claude', { cols: 120, rows: 24 });
  f.bytes(claudePanel(120).ansi);
  await f.session.snapshot();
  const raw = await f.session.writeWithResult('\r');
  const typed = await f.session.writeWithResult('', { submitMode: 'on' });
  expect(raw.message).toBe('plan-panel-open');
  expect(typed.message).toBe('plan-panel-open');
  expect(f.writes).toEqual([]);
  await f.session.writeEnter();
  expect(f.writes).toEqual(['\r']);
});

it('holds a synthetic mail recovery key and the extra Enter retry while the plan editor is empty', async () => {
  const f = recordedSession('claude', { cols: 120, rows: 24 });
  f.bytes(claudePanel(120).ansi);
  await f.session.snapshot();
  expect(f.session['writeMailSubmitKey']({ line: batch.line } as never, false)).toBeNull();
  const retry = await f.session['checkTypedSubmission']('owned body', '\r', 0, true, '', false, null);
  expect(retry).toMatchObject({ submitRetried: false, message: 'plan-panel-open' });
  expect(f.writes).toEqual([]);
});

it.each(['plan', 'diff', 'file'] as const)('allows only an owned typed draft under a synthetic %s panel', async kind => {
  for (const state of ['empty', 'owned'] as const) {
  const f = recordedSession('claude', { cols: 120, rows: 24 });
  f.bytes(claudePanel(120, kind, 'idle', 'Person draft', true, false, 6, false).ansi);
  await f.session.snapshot();
  f.observed.write = data => {
    if (data === 'owned body') f.bytes(claudePanel(120, kind, state === 'owned' ? 'draft' : 'idle',
      data, true, false, 6, false).ansi);
  };
  const result = await f.session.writeWithResult('owned body', { submitMode: 'on' });
  if (state === 'empty') {
    expect(result.message).toBe(kind === 'plan' ? 'plan-panel-open' : 'side-panel-open');
    expect(f.writes).toEqual(['owned body']);
  } else expect(f.writes).toContain('\r');
  }
});

it.each(['plan', 'diff', 'file'] as const)('allows only an owned mail draft when a synthetic %s panel opens during paste', async kind => {
  for (const state of ['empty', 'owned'] as const) {
  const f = recordedSession('claude', { cols: 120, rows: 24 });
  f.bytes(claudePlain().ansi);
  await f.settle();
  f.observed.write = data => {
    if (data.includes(batch.line)) f.bytes(claudePanel(120, kind, state === 'owned' ? 'draft' : 'idle',
      batch.line, true, false, 6, false).ansi);
  };
  const result = await f.session.deliverMailNudge(batch, () => f.session.lastChangeAt() + 2000);
  const enters = f.writes.filter(data => data === '\r');
  if (state === 'empty') {
    expect(enters).toEqual([]);
    expect(result).toMatchObject({ outcome: 'wait', reason: kind === 'plan' ? 'plan-panel-open' : 'side-panel-open' });
  }
  else expect(enters).toHaveLength(1);
  }
});

it.each(['plan', 'diff', 'file'] as const)('allows only an owned scheduled draft when a synthetic %s panel opens during paste', async kind => {
  for (const state of ['empty', 'owned'] as const) {
    const f = recordedSession('claude', { cols: 120, rows: 24 });
    f.bytes(claudePlain().ansi);
    await f.settle();
    const line = 'scheduled reminder';
    f.observed.write = data => {
      if (data === line) f.bytes(claudePanel(120, kind, state === 'owned' ? 'draft' : 'idle',
        line, true, false, 6, false).ansi);
    };
    const result = await f.session.writeNudgeWithReason(line + '\r', () => true);
    const reason = kind === 'plan' ? 'plan-panel-open' : 'side-panel-open';
    if (state === 'empty') {
      expect(result).toMatchObject({ outcome: 'aborted', reason });
      expect(f.writes).toEqual([line]);
    } else expect(f.writes).toContain('\r');
  }
});

it.each([[120, false], [90, true]] as const)(
  'raises one parent notice for a synthetic plan episode at %i columns (titled editor: %s)', async (cols, titled) => {
  let output: (data: string) => void = () => {};
  let time = 1000;
  const pty = { pid: 99_999_999, cols, rows: 24, process: 'synthetic', handleFlowControl: false,
    onData(fn: (data: string) => void) { output = fn; queueMicrotask(() => output(claudePanel(cols,
      'plan', 'idle', 'Person draft', true, false, 6, false, titled).ansi));
      return { dispose() {} }; },
    onExit() { return { dispose() {} }; },
    resize(cols: number, rows: number) { Object.assign(this, { cols, rows }); },
    write() {}, clear() {}, kill() {}, pause() {}, resume() {},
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
      command: process.execPath, args: [path.join(repoRoot, 'test', 'fixtures', 'episode-prompt.mjs'), 'claude'],
      cols, rows: 24, cwd: td.home } });
    expect(child.status).toBe(200);
    const id = String(child.body.id);
    await eventually(() => td.daemon['manager'].get(id)?.getScreen().includes('Plan awaiting approval') === true);
    time += 5000;
    await td.daemon['scanForPromptStalls']();
    const waiting = await api(td.port, td.token, '/sessions?waitingOnly=true');
    expect(waiting.body.sessions).toEqual(expect.arrayContaining([expect.objectContaining({ id })]));
    const history = () => td.daemon['mailbox'].log({ participantId: headers['x-shellpuppet-claim'] });
    time += 25_000;
    await td.daemon['scanForPromptStalls']();
    await eventually(() => history().length === 1);
    expect(history()[0]?.notice?.kind).toBe('permission');
    time += 5000;
    await td.daemon['scanForPromptStalls']();
    expect(history()).toHaveLength(1);
    output(claudePanel(cols, 'diff').ansi);
    await td.daemon['manager'].get(id)!.snapshot();
    time += 5000;
    await td.daemon['scanForPromptStalls']();
    time += 5000;
    await td.daemon['scanForPromptStalls']();
    const cleared = await api(td.port, td.token, '/sessions?waitingOnly=true');
    expect((cleared.body.sessions as { id: string }[]).some(row => row.id === id)).toBe(false);
    output(claudePanel(cols, 'file').ansi);
    await td.daemon['manager'].get(id)!.snapshot();
    expect(td.daemon['manager'].get(id)!.answerablePrompt(td.daemon['manager'].get(id)!.getScreen())).toBeNull();
    time += 5000;
    await td.daemon['scanForPromptStalls']();
    const fileWaiting = await api(td.port, td.token, '/sessions?waitingOnly=true');
    expect((fileWaiting.body.sessions as { id: string }[]).some(row => row.id === id)).toBe(false);
  } finally { await td.stop(); }
});
