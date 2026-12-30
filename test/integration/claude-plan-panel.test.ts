import path from 'node:path';
import type { IPty } from 'node-pty';
import { expect, it, vi } from 'vitest';
import { recordedSession, recordedMailbox, batch, runRecordedInput } from './recorded-nudge.js';
import { claudePanel, claudeLivePanel, claudePlain } from '../fixtures/claudePlanPanel.js';
import { api, claimFixtureParent, eventually, repoRoot, startTestDaemon } from './helpers.js';
import type { SessionDeps } from '../../src/core/session.js';
import { Daemon } from '../../src/daemon/server.js';
import { latestResult, compileSignatures } from '../../src/core/reasoning.js';
import { BUILT_IN_SIGNATURES } from '../../src/agents/index.js';

const signature = compileSignatures(BUILT_IN_SIGNATURES, 'built-in').signatures.find(s => s.name === 'claude')!;

it.each([90, 120, 220] as const)('reads the synthetic live answer through the session tail at %i columns', async cols => {
  for (const state of ['open', 'focused', 'closed', 'suggestion'] as const) {
    const f = recordedSession('claude', { cols, rows: cols === 220 ? 40 : 34 });
    f.bytes(claudeLivePanel(cols, state).ansi);
    await f.session.snapshot();
    expect(latestResult((await f.session.styledTail(120)).lines, signature), state).toMatchObject({ found: true,
      answer: ['● The garden note plan is ready for review.', '  It has three simple steps.'] });
  }
});

it.each([90, 120, 220] as const)('holds all automatic delivery while the live plan is focused at %i columns', async cols => {
  const f = recordedSession('claude', { cols, rows: cols === 220 ? 40 : 34 });
  f.bytes(claudeLivePanel(cols, 'focused').ansi);
  await f.session.snapshot();
  expect(f.session.nudgeState(f.session.lastChangeAt() + 2000, undefined, true).reason).toBe('plan-panel-open');
  expect(await f.session.deliverMailNudge(batch, () => f.session.lastChangeAt() + 2000))
    .toMatchObject({ outcome: 'wait', reason: 'plan-panel-open' });
  expect(await f.session.writeNudgeWithReason('scheduled reminder\r', () => true))
    .toMatchObject({ outcome: 'aborted', reason: 'plan-panel-open' });
  expect((await f.session.writeWithResult('typed reminder', { submitMode: 'on' })).message).toBe('plan-panel-open');
  expect(f.writes).toEqual([]);
});

it.each([90, 120, 220] as const)('submits only its own proved text in the unfocused plan input at %i columns', async cols => {
  const f = recordedSession('claude', { cols, rows: cols === 220 ? 40 : 34 });
  f.bytes(claudeLivePanel(cols).ansi);
  await f.session.snapshot();
  expect((await f.session.writeWithResult('\r')).message).toBe('plan-panel-open');
  expect(f.writes).toEqual([]);
  f.observed.write = data => {
    if (data === 'Owned message') f.bytes(claudeLivePanel(cols, 'draft', data).ansi);
  };
  const result = await runRecordedInput(() => f.session.writeWithResult('Owned message', { submitMode: 'on' }));
  expect(f.writes).toContain('Owned message');
  expect(f.writes, result.message).toContain('\r');
});

it.each([90, 120, 220] as const)('never submits a dim follow-up suggestion at %i columns', async cols => {
  const f = recordedSession('claude', { cols, rows: cols === 220 ? 40 : 34 });
  f.bytes(claudeLivePanel(cols, 'suggestion').ansi);
  await f.session.snapshot();
  expect((await f.session.writeWithResult('\r')).message).toBe('draft');
  expect((await f.session.writeWithResult('', { submitMode: 'on' })).message).toBe('draft');
  expect(f.writes).toEqual([]);
});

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
    const result = await runRecordedInput(() => f.session.writeWithResult('owned body', { submitMode: 'on' }));
    if (state === 'empty') {
      expect(result.message).toBe(kind === 'plan' ? 'plan-panel-open' : 'side-panel-open');
      expect(f.writes).toEqual(['owned body']);
    } else expect(f.writes, result.message).toContain('\r');
  }
});

it.each(['plan', 'diff', 'file'] as const)('holds a plan and checks an owned mail draft when a synthetic %s panel opens during paste', async kind => {
  for (const state of ['empty', 'owned'] as const) {
    const f = recordedSession('claude', { cols: 120, rows: 24 });
    f.bytes(claudePlain().ansi);
    await f.settle();
    f.observed.write = data => {
      if (data.includes(batch.line)) f.bytes(claudePanel(120, kind, state === 'owned' ? 'draft' : 'idle',
        batch.line, true, false, 6, false).ansi);
    };
    const result = await runRecordedInput(f.deliver);
    const pending = f.session.pendingMailReason;
    const detail = JSON.stringify({ kind, state, result, pending });
    if (state === 'empty' || kind === 'plan') {
      expect(f.writes, detail).toEqual([batch.line]);
      expect(result, detail).toMatchObject({ outcome: 'wait', reason: kind === 'plan' ? 'plan-panel-open' : 'side-panel-open' });
    } else {
      expect(f.writes, detail).toEqual([batch.line, '\r']);
      // This recording never reads the inbox after Enter.
      expect(pending, detail).toBe('pending-confirmation');
    }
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
    const result = await runRecordedInput(() => f.session.writeNudgeWithReason(line + '\r', () => true));
    const reason = kind === 'plan' ? 'plan-panel-open' : 'side-panel-open';
    if (state === 'empty') {
      expect(result).toMatchObject({ outcome: 'aborted', reason });
      expect(f.writes).toEqual([line]);
    } else expect(f.writes, JSON.stringify(result)).toEqual([line, '\r']);
  }
});

it.each([90, 120, 220] as const)(
  'raises one parent notice per live plan episode at %i columns', async cols => {
  let output: (data: string) => void = () => {};
  let time = 1000;
  const pty = { pid: 99_999_999, cols, rows: cols === 220 ? 40 : 34, process: 'synthetic', handleFlowControl: false,
    onData(fn: (data: string) => void) { output = fn; queueMicrotask(() => output(claudeLivePanel(cols).ansi));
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
      cols, rows: cols === 220 ? 40 : 34, cwd: td.home } });
    expect(child.status).toBe(200);
    const id = String(child.body.id);
    await eventually(() => td.daemon['manager'].get(id)?.getScreen().includes('Plan: garden note') === true);
    time += 5000;
    await td.daemon['scanForPromptStalls']();
    const waiting = await api(td.port, td.token, '/sessions?waitingOnly=true');
    expect(waiting.body.sessions).toEqual(expect.arrayContaining([expect.objectContaining({ id })]));
    expect((await api(td.port, td.token, `/sessions/${id}/result`)).body).toMatchObject({ found: true,
      answer: ['● The garden note plan is ready for review.', '  It has three simple steps.'] });
    const history = () => td.daemon['mailbox'].log({ participantId: headers['x-shellpuppet-claim'] });
    time += 25_000;
    await td.daemon['scanForPromptStalls']();
    await eventually(() => history().length === 1);
    expect(history()[0]?.notice?.kind).toBe('permission');
    time += 5000;
    await td.daemon['scanForPromptStalls']();
    expect(history()).toHaveLength(1);
    if (cols === 120) {
      output('\x1b[2;67H\x1b[2K');
      await td.daemon['manager'].get(id)!.snapshot();
      for (let scan = 0; scan < 2; scan++) {
        time += 5000;
        await td.daemon['scanForPromptStalls']();
      }
      expect((await api(td.port, td.token, '/sessions?waitingOnly=true')).body.sessions)
        .toEqual(expect.arrayContaining([expect.objectContaining({ id })]));
      expect(history()).toHaveLength(1);
    }
    const session = td.daemon['manager'].get(id)!;
    const readiness = () => session.nudgeState(session.lastChangeAt() + 3000, undefined, true);
    const closed = claudeLivePanel(cols, 'closed');
    if (cols === 120) await session.resize(cols, 35);
    const status = '\x1b[33;1H\x1b[J  Project example\r\n❯ status output\r\n  ⏵⏵ auto mode on\x1b[31;3H';
    output(closed.ansi + (cols === 120 ? status : ''));
    await session.snapshot();
    for (const elapsed of [5000, 25_000, 25_000]) {
      time += elapsed;
      await td.daemon['scanForPromptStalls']();
      const cleared = await api(td.port, td.token, '/sessions?waitingOnly=true');
      expect.soft((cleared.body.sessions as { id: string }[]).some(row => row.id === id)).toBe(false);
      expect.soft(readiness().ready).toBe(true);
    }
    expect.soft(history()[0]?.state).toBe('withdrawn');
    output(closed.ansi);
    await session.snapshot();
    expect((await api(td.port, td.token, `/sessions/${id}/result`)).body).toMatchObject({ found: true });
    output(claudeLivePanel(cols, 'suggestion').ansi);
    await td.daemon['manager'].get(id)!.snapshot();
    expect(td.daemon['manager'].get(id)!.answerablePrompt(td.daemon['manager'].get(id)!.getScreen())).toBeNull();
    time += 5000;
    await td.daemon['scanForPromptStalls']();
    const fileWaiting = await api(td.port, td.token, '/sessions?waitingOnly=true');
    expect((fileWaiting.body.sessions as { id: string }[]).some(row => row.id === id)).toBe(false);
    output(claudeLivePanel(cols, 'open').ansi);
    await td.daemon['manager'].get(id)!.snapshot();
    time += 5000;
    await td.daemon['scanForPromptStalls']();
    expect((await api(td.port, td.token, '/sessions?waitingOnly=true')).body.sessions)
      .toEqual(expect.arrayContaining([expect.objectContaining({ id })]));
    time += 25_000;
    await td.daemon['scanForPromptStalls']();
    await eventually(() => history().length === 2);

    expect(readiness().reason).toBe('plan-panel-open');
    const footer = cols === 90 ? '? for shortcuts' : cols === 120 ? '⏸ plan mode on (shift+tab to cycle)' :
      '⏸ plan mode on (shift+tab to cycle) · → for plan';
    const idle = closed.ansi.replace(closed.rows.at(-1)!, '  ' + footer);
    // All panel controls and borders have gone, even though the editor is incomplete.
    output(idle + `\x1b[${closed.markerRow + 2};1H\x1b[2K\x1b[${closed.markerRow + 1};3H`);
    await session.snapshot();
    time += 5000;
    await td.daemon['scanForPromptStalls']();
    expect(session.panelOpen()).toBe(false);
    expect((await api(td.port, td.token, '/sessions?waitingOnly=true')).body.sessions).toEqual([]);
    output(idle);
    await session.snapshot();
    for (const elapsed of [5000, 25_000, 25_000]) {
      time += elapsed;
      await td.daemon['scanForPromptStalls']();
      expect((await api(td.port, td.token, '/sessions?waitingOnly=true')).body.sessions).toEqual([]);
      expect(readiness().ready).toBe(true);
    }
    await eventually(() => history()[1]?.state === 'withdrawn');
  } finally { await td.stop(); }
});
