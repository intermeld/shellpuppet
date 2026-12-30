import { expect, it, vi } from 'vitest';
import { batch, recordedMailbox, recordedSession, runRecordedInput } from './recorded-nudge.js';
import { claudeLivePanel } from '../fixtures/claudePlanPanel.js';
import { claudeTurn } from './nudge-frame.js';

for (const whenBusy of ['skip', 'queue'] as const) {
  it.each(['repeated', 'new'])('checks a %s scheduled line when a plan opens (' + whenBusy + ')', async state => {
    const f = recordedSession('claude', { cols: 90, rows: 34 });
    const body = 'Review the notes';
    const previous = state === 'repeated' ? body : 'Earlier request';
    const draw = (panel: 'closed' | 'draft') => claudeLivePanel(90, panel, body).ansi
      .replace('❯ Draft a short plan for a garden note.', claudeTurn(previous));
    f.bytes(draw('closed'));
    await f.settle();
    f.observed.write = text => f.bytes(draw(text === body ? 'draft' : 'closed'));
    const result = await runRecordedInput(() => recordedMailbox(f.session).due(whenBusy, body));
    if (state === 'repeated') {
      expect(f.writes, JSON.stringify(result)).toEqual([body]);
      expect(result).toMatchObject({ outcome: 'aborted', reason: 'plan-panel-open' });
    } else {
      expect(f.writes, JSON.stringify(result)).toEqual([body, '\r']);
      expect(result).toMatchObject({ outcome: 'sent' });
    }
  });
}

it.each([90, 120] as const)('holds automatic input above a prompt glyph on the first status row at %i columns', async cols => {
  const f = recordedSession('claude', { cols, rows: 34 });
  Reflect.set(f.session, 'command', 'claude');
  f.bytes(claudeLivePanel(cols).ansi.replace('  Mythos high', '❯ status output'));
  await f.session.snapshot();
  expect.soft(f.session.planPanelOpen()).toBe(true);
  expect.soft((await f.session.writeWithResult('', { submitMode: 'auto' })).message).toBe('plan-panel-open');
  expect(f.writes).toEqual([]);
});

it.each(['mail', 'schedule', 'reply'])('allows %s delivery after closure with a prompt glyph in the status', async path => {
  const cols = path === 'mail' ? 90 : 120;
  const f = recordedSession('claude', { cols, rows: 35 });
  const screen = (state: 'closed' | 'open') => claudeLivePanel(cols, state).ansi +
    '\x1b[33;1H\x1b[J  Project example\r\n❯ status output\r\n  ⏵⏵ auto mode on\x1b[31;3H';
  f.bytes(screen('closed'));
  await f.settle();
  f.bytes(screen('open'));
  await f.session.snapshot();
  const message = { ids: ['m1'], line: 'Please read m1' };
  const deliver = () => f.session.deliverMailNudge(message, () => f.session.lastChangeAt() + 3000);
  expect(await deliver()).toMatchObject({ outcome: 'wait', reason: 'plan-panel-open' });
  expect(f.writes).toEqual([]);
  f.bytes(screen('closed'));
  await f.session.snapshot();
  const body = path === 'mail' ? message.line : path === 'schedule' ? 'scheduled reminder' : 'Review the changes';
  f.observed.write = data => {
    if (data === body) f.bytes('\x1b[31;1H❯\u00a0' + body);
    if (data === '\r') { f.bytes(screen('closed')); f.readInbox(message.ids); }
  };
  const result = await runRecordedInput(async () => {
    if (path === 'mail') return deliver();
    if (path === 'schedule') return recordedMailbox(f.session).due();
    return f.session.writeWithResult(body, { submitMode: 'on' });
  });
  if (path === 'mail') expect.soft(result).toMatchObject({ outcome: 'sent', ids: message.ids });
  if (path === 'schedule') expect.soft(result).toMatchObject({ outcome: 'sent' });
  expect(f.writes, JSON.stringify(result)).toEqual([body, '\r']);
});

it.each([[90, 17], [90, 26], [90, 27], [120, 0], [120, 27]] as const)(
  'holds a known plan while only its control or border remains at %i columns on row %i', async (cols, row) => {
    const f = recordedSession('claude', { cols, rows: 34 });
    const panel = claudeLivePanel(cols);
    f.bytes(panel.ansi);
    await f.session.snapshot();
    expect(f.session.planPanelOpen()).toBe(true);
    const closed = claudeLivePanel(cols, 'closed').ansi;
    f.bytes(closed + '\x1b[' + (row + 1) + ';1H' + panel.rows[row] + '\x1b[31;3H');
    await f.session.snapshot();
    expect(f.session.planPanelOpen()).toBe(true);
    f.bytes(closed);
    await f.session.snapshot();
    expect(f.session.panelOpen()).toBe(false);
  });

it('drains a pending focused repaint before bare Enter', async () => {
  const f = recordedSession('claude', { cols: 120, rows: 34 });
  f.bytes(claudeLivePanel(120).ansi);
  await f.session.snapshot();
  f.bytes(claudeLivePanel(120, 'focused').ansi);
  expect((await f.session.writeWithResult('\r')).message).toBe('plan-panel-open');
  expect(f.writes).toEqual([]);
});

it('withholds a submitted body while the caret is on the plan footer', async () => {
  const f = recordedSession('claude', { cols: 120, rows: 34 });
  f.bytes(claudeLivePanel(120, 'focused').ansi);
  await f.session.snapshot();
  f.bytes('\x1b[34;3H');
  await f.session.snapshot();
  expect((await f.session.writeWithResult('Review note', { submitMode: 'on' })).message).toBe('plan-panel-open');
  expect(f.writes).toEqual([]);
});

it('withholds a multiline body before its first Enter on an open plan', async () => {
  const f = recordedSession('claude', { cols: 120, rows: 34 });
  f.bytes(claudeLivePanel(120).ansi);
  await f.session.snapshot();
  expect((await f.session.writeWithResult('\rReview note', { submitMode: 'on' })).message).toBe('plan-panel-open');
  expect(f.writes).toEqual([]);
});

it('withholds a leading Enter in a typed body over a dim suggestion', async () => {
  const f = recordedSession('claude', { cols: 120, rows: 34 });
  f.bytes(claudeLivePanel(120, 'suggestion').ansi);
  await f.session.snapshot();
  expect((await f.session.writeWithResult('\rReview note', { submitMode: 'on' })).message).toBe('draft');
  expect(f.writes).toEqual([]);
});

it('holds Enter across a missing title and an unsettled resize', async () => {
  const f = recordedSession('claude', { cols: 120, rows: 34 });
  const panel = claudeLivePanel(120, 'focused');
  f.bytes(panel.ansi);
  await f.session.snapshot();
  f.bytes('\x1b[2;67H\x1b[2K');
  await f.session.snapshot();
  expect((await f.session.writeWithResult('\r')).message).toBe('plan-panel-open');
  await f.session.resize(110, 34);
  expect((await f.session.writeWithResult('\r')).message).toBe('plan-panel-open');
  expect(f.writes).toEqual([]);
});

it('keeps held mail through a control repaint and delivers it after a deliberate Enter', async () => {
  const f = recordedSession('claude', { cols: 120, rows: 34 });
  const plan = claudeLivePanel(120);
  f.bytes(plan.ansi);
  await f.session.snapshot();
  expect(await f.deliver()).toMatchObject({ outcome: 'wait', reason: 'plan-panel-open' });
  // The divider and close control are still painted while the Start row redraws.
  f.bytes('\x1b[28;68H\x1b[K\x1b[31;3H');
  await f.session.snapshot();
  expect((await f.session.writeWithResult('\r')).message).toBe('plan-panel-open');
  expect(f.writes).toEqual([]);
  f.bytes(plan.ansi);
  await f.session.snapshot();
  await f.session.writeEnter();
  expect(f.writes).toEqual(['\r']);
  const closed = claudeLivePanel(120, 'closed');
  const idle = closed.ansi.replace(closed.rows.at(-1)!, '  ? for shortcuts');
  f.bytes(idle);
  await f.session.snapshot();
  f.observed.write = data => {
    if (data === batch.line) f.line(data);
    if (data === '\r') { f.bytes(idle); f.readInbox(); }
  };
  const result = await runRecordedInput(() => {
    vi.setSystemTime(Date.now() + 15_000);
    return f.deliver();
  });
  expect(result).toMatchObject({ outcome: 'sent', ids: batch.ids });
  expect(f.writes, JSON.stringify(result)).toEqual(['\r', batch.line, '\r']);
});

it('allows explicit text under a plan but holds its submit', async () => {
  const f = recordedSession('claude', { cols: 120, rows: 34 });
  f.bytes(claudeLivePanel(120, 'focused').ansi);
  await f.session.snapshot();
  await f.session.writeWithResult('Review note', { submitMode: 'off' });
  expect(f.writes.join('')).toBe('Review note');
  expect((await f.session.writeWithResult('\r')).message).toBe('plan-panel-open');
});

it('withholds bare Enter when only the suggestion lower rule is missing', async () => {
  const f = recordedSession('claude', { cols: 120, rows: 34 });
  const suggestion = claudeLivePanel(120, 'suggestion');
  f.bytes(suggestion.ansi);
  await f.session.snapshot();
  f.bytes(`\x1b[${suggestion.markerRow + 2};1H\x1b[2K\x1b[34;3H`);
  await f.session.snapshot();
  expect((await f.session.writeWithResult('\r')).message).toBe('draft');
  expect(f.writes).toEqual([]);
});

it('stops a submitted unframed body when the focused plan opens after its first chunk', async () => {
  const f = recordedSession('claude', { cols: 120, rows: 34 });
  f.bytes(claudeLivePanel(120, 'closed').ansi);
  await f.session.snapshot();
  f.observed.write = () => { if (f.writes.length === 1) f.bytes(claudeLivePanel(120, 'focused').ansi); };
  const result = await f.session.writeWithResult('x'.repeat(2400), { submitMode: 'on' });
  expect(result.inputBytes).toBeLessThan(2400);
  expect(result.message).toBe('plan-panel-open');
});
