import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { api, eventually, makeTempHome, repoRoot, startTestDaemon } from './helpers.js';
import { nudgeExitArgs, stopNudgeFixtures } from './nudge-fixture.js';
import { batch, recordedMailbox, recordedSession, runRecordedInput } from './recorded-nudge.js';

const agents = ['codex', 'agy', 'mimo', 'qoder'] as const;
type Agent = typeof agents[number];
const cols = 120;
const size = { cols, rows: 32 };
const rule = '─'.repeat(cols);
const greyRule = '\x1b[38;2;149;148;144m' + rule + '\x1b[0m';
const dim = (text: string) => '\x1b[2m' + text + '\x1b[0m';
const mimoBusy = '🛸∙˙·∙˙          \x1b[38;2;238;238;238mesc\x1b[38;2;128;128;128m interrupt\x1b[0m';
function frame(agent: Agent, draft = '', queued = '', dialog = false, overlay: string[] = []) {
  let lines: string[], editor: number, origin: number;
  switch (agent) {
    case 'codex':
      lines = ['• Working (4s • esc to interrupt)', ...(queued ? ['• Queued follow-up inputs',
        '  ↳ ' + queued, '    shift+← edit last queued message'] : []), '',
        '› ' + (draft || dim('Ask Codex to do anything')), '', '  GPT-example high · Context 90% left · weekly 75% left',
        draft ? '  tab to queue message' : '  ? for shortcuts'];
      editor = lines.length - 4; origin = 2; break;
    case 'agy':
      lines = ['⣻  Working...', ...(queued ? ['▸ ' + queued + ' (alt+m to send immediately)'] : []),
        rule, '> ' + draft, rule, (queued ? '  Press up to edit queued messages' : 'esc to cancel') + '    auto · Example · high'];
      editor = lines.length - 3; origin = 2; break;
    case 'qoder':
      lines = [...(queued ? ['  Queued (press ↑ to edit):', '    ' + queued, ''] : []),
        ' ⠸ Generating... (esc to cancel, 4s)     ? for shortcuts', rule, ' Default Shift+Tab to Accept Edits',
        greyRule, ' > ' + (draft ? '\x1b[38;2;238;238;235m' + draft + '\x1b[0m' :
          '\x1b[48;2;149;149;143m \x1b[0;38;2;149;149;143m Type your message or @path/to/file\x1b[0m'),
        greyRule, ' Example Model · High · ctx ░░░░░░░░░░ 1% · C:\\example'];
      editor = lines.length - 3; origin = 3; break;
    case 'mimo':
      lines = ['     ▣  Build · MiMo-Example', ...(queued ? ['  ┃  ' + queued, '  ┃   QUEUED'] : []),
        '', '  ┃', '  ┃  ' + draft, '  ┃', '  ┃  Build · MiMo-Example Xiaomi', '  ╹' + '▀'.repeat(114),
        '   ' + mimoBusy + '                tab switch mode  ctrl+p settings'];
      editor = lines.length - 5; origin = 5; break;
  }
  if (dialog) lines.push(' Would you like to continue?', ' ❯ 1. Yes', '   2. No', ' Enter to confirm');
  return '\x1b[2J\x1b[H' + [...overlay, ...lines].join('\r\n') +
    `\x1b[${overlay.length + editor + 1};${origin + draft.length + 1}H`;
}

it.each(['agy', 'codex'] as const)('%s does not retype a submitted batch after a prompt hides its receipt', async agent => {
  const f = recordedSession(agent, size);
  const key = agent === 'codex' ? '\t' : '\r';
  f.bytes(frame(agent));
  await f.session.snapshot();
  f.session.nudgeState(f.session.lastChangeAt(), undefined, true);
  f.observed.write = data => f.bytes(data === key ? frame(agent, '', '', true) : frame(agent, data));
  // Run the paste delay and the submit deadline on one clock. The prompt
  // must arrive in response to the key, after the paste has been submitted.
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const advance = async <T>(operation: Promise<T>, ms = 2000) => {
    await vi.advanceTimersByTimeAsync(ms);
    return operation;
  };
  try {
    const mail = recordedMailbox(f.session);
    const id = mail.send();
    await advance(mail.tick());
    expect(f.writes).toEqual([expect.stringContaining(id), key]);
    expect(f.session['unconfirmedNudge']?.lastKey).toBeDefined();
    f.bytes(frame(agent, '', '', true));
    await advance(f.session.snapshot(), 5);
    f.session['expireMail']('confirmation-timeout');
    for (let i = 0; i < 3; i++) {
      await advance(mail.tick());
    }
    expect(f.writes).toEqual([expect.stringContaining(id), key]);
    if (agent === 'codex') {
      // A timed-out Tab releases the attempt without confirming the message.
      expect(f.session.hasPendingMailOperation).toBe(false);
      expect(mail.mailbox.waitingNudges(f.session.id, 'typed')).toEqual([]);
      f.bytes(frame(agent));
      await advance(f.session.snapshot(), 5);
      await advance(mail.tick());
      expect(mail.mailbox.log()).toMatchObject([{ id, state: 'waiting' }]);
      expect(f.writes).toEqual([expect.stringContaining(id), key]);
      return;
    }
    // The approval has hidden the Antigravity receipt for over ten minutes.
    expect(f.session['busyMailHold']).toBeDefined();
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    await advance(mail.tick());
    f.bytes(frame(agent));
    await advance(f.session.snapshot(), 5);
    const result = await advance(f.session.deliverMailNudge({ ids: [id], line: f.writes[0]! },
      () => f.session.lastChangeAt() + 2000, undefined,
      ids => { mail.mailbox.markNudged(ids); }));
    expect(result).toMatchObject({ outcome: 'sent', queued: true });
    await advance(mail.tick());
    expect(mail.mailbox.log()).toMatchObject([{ id, state: 'nudged' }]);
    expect(f.writes).toEqual([expect.stringContaining(id), key]);
  } finally { vi.useRealTimers(); }
});

it.each(['empty', 'receipt', 'redraw'] as const)('preserves submitted Antigravity mail after approval with %s', async outcome => {
  const f = recordedSession('agy', size);
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  try {
    const mail = recordedMailbox(f.session, () => Math.max(Date.now(), f.session.lastChangeAt() + 2000));
    const tick = async () => {
      const delivery = mail.tick();
      await vi.advanceTimersByTimeAsync(3000);
      await delivery;
    };
    const id = mail.send();
    f.bytes(frame('agy'));
    await vi.advanceTimersByTimeAsync(5);
    f.session.nudgeState(f.session.lastChangeAt(), undefined, true);
    f.observed.write = data => f.bytes(data === '\r' ? frame('agy', '', '', true) : frame('agy', data));
    await tick();
    expect(f.writes).toEqual([expect.stringContaining(id), '\r']);
    const line = f.writes[0]!;
    if (outcome === 'redraw') {
      f.bytes(frame('agy', line));
      await tick();
      expect(f.writes).toEqual([line, '\r']);
      f.bytes(frame('agy', '', line));
    } else {
      await vi.advanceTimersByTimeAsync(31_000);
      await tick();
      if (outcome === 'receipt') f.bytes(frame('agy', 'planning', line));
      else {
        await vi.advanceTimersByTimeAsync(11 * 60_000);
        await tick();
        f.observed.write = () => f.bytes(frame('agy'));
        await f.session.writeBinary(Buffer.from('\r'));
      }
    }
    for (let i = 0; i < 3; i++) await tick();
    expect(f.writes).toEqual(outcome === 'empty' ? [line, '\r', '\r'] : [line, '\r']);
    expect(mail.mailbox.log()).toMatchObject([{ id, state: 'nudged' }]);
  } finally { vi.useRealTimers(); }
});

it.each(['repaint', 'viewer', 'text', 'navigate', 'edit', 'late viewer', 'late text', 'late navigation'] as const)(
  'recovers a wrapped Antigravity line after an approval interrupts its queued mail with %s', async mode => {
  const f = recordedSession('agy', size);
  f.bytes(frame('agy'));
  await f.session.snapshot();
  f.session.nudgeState(f.session.lastChangeAt(), undefined, true);
  // The scheduler captures Date.now when the mailbox is constructed.
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const mail = recordedMailbox(f.session, () => Math.max(Date.now(), f.session.lastChangeAt() + 2000));
  const sender = mail.mailbox.claim('Sender' + 'x'.repeat(15));
  const shorter = mail.mailbox.claim('Sender' + 'x'.repeat(14));
  const ids = [mail.send(sender.claimId), mail.send(sender.claimId), mail.send(shorter.claimId)];
  const pending = () => mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state;
  const wrapped = (line: string) => {
    const pieces = [line.slice(0, 118), line.slice(118, 236), line.slice(236)].filter(Boolean);
    const rows = ['  Done', rule, ...pieces.map((piece, index) => `${index ? '  ' : '> '}${piece}`),
      rule, '? for shortcuts', '  New status'];
    return '\x1b[2J\x1b[H' + rows.join('\r\n') +
      `\x1b[${pieces.length + 2};${pieces.at(-1)!.length + 3}H`;
  };
  let approval = true;
  f.observed.write = data => {
    if (data === '\r') {
      f.bytes(finished('agy', ''));
      f.session.noteInboxRead(ids);
    } else if (data === '\x15') f.bytes(finished('agy', ''));
    else f.bytes(approval ? frame('agy', '', '', true) : wrapped(data));
  };
  try {
    let scans = 0;
    const tick = async () => {
      scans++;
      let settled = false;
      const delivery = mail.tick().finally(() => { settled = true; });
      for (let i = 0; i < 50 && !settled; i++) await vi.advanceTimersByTimeAsync(500);
      if (!settled) throw new Error(`Mail scan ${scans} did not settle after 25 seconds; writes: ${f.writes.length}`);
      await delivery;
    };
    await tick();
    expect(f.writes).toHaveLength(1);
    expect(mail.audits.find(a => a.action === 'nudge-aborted')?.meta).toMatchObject({
      reason: 'cleanup-timeout', submitSent: false, typedChars: f.writes[0]!.length });
    expect(f.writes[0]!.length).toBe(168);
    expect(pending()).toBe('waiting');
    await vi.advanceTimersByTimeAsync(31_000);
    await tick();
    approval = false;
    const line = f.writes[0]!;
    const answer = mode === 'edit' ? 'x' : '\r';
    const write = f.observed.write.bind(f.observed);
    const navigation = mode === 'navigate' || mode === 'late navigation' ? ['\x1b[B'] : [];
    for (const key of navigation) {
      f.observed.write = () => f.bytes(frame('agy', '', '', true).replace('❯ 1.', '  1.').replace('  2.', '❯ 2.'));
      await f.session.writeBinary(Buffer.from(key));
      await vi.advanceTimersByTimeAsync(100);
    }
    f.observed.write = () => f.bytes(wrapped(line));
    if (mode === 'repaint') f.bytes(wrapped(line));
    else if (mode === 'text' || mode === 'late text') await f.session.write(answer, { humanInput: true });
    else await f.session.writeBinary(Buffer.from(answer));
    f.observed.write = write;
    const late = mode.startsWith('late');
    await vi.advanceTimersByTimeAsync(late || mode === 'edit' || mode === 'repaint' ? 35_000 : 25_000);
    for (let i = 0; i < 4; i++) await tick();
    if (mode === 'edit' || late) {
      expect(f.writes).toEqual([line, ...navigation, answer]);
      expect(pending()).toBe('waiting');
      expect(mail.mailbox.waitingNudges(f.session.id, 'typed').map(entry => entry.id)).toEqual(ids);
      return;
    }
    expect(f.writes).toEqual(mode === 'repaint' ? [line, '\x15', line, '\r'] : [line, ...navigation, answer, '\r']);
    expect(mail.mailbox.log().map(m => m.state)).toEqual(ids.map(() => 'nudged'));
    expect(pending()).toBe('nudged');
    const later = mail.send();
    f.observed.write = data => f.bytes(data === '\r' ? finished('agy', '') : finished('agy', data));
    for (let i = 0; i < 3; i++) await tick();
    expect(mail.mailbox.inbox(f.session.id, { markRead: false }).find(entry => entry.id === later)?.state).toBe('nudged');
    expect(f.writes.filter(write => write === line)).toHaveLength(mode === 'repaint' ? 2 : 1);
  } finally { vi.useRealTimers(); }
});

it.each(agents)('%s submits once and marks only the line seen in the queue', async agent => {
  const f = recordedSession(agent, size);
  const mail = recordedMailbox(f.session);
  const id = mail.send();
  const state = () => mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state;
  f.bytes(frame(agent));
  await f.session.snapshot();
  f.session.nudgeState(f.session.lastChangeAt());
  const key = agent === 'codex' ? '\t' : '\r';
  f.observed.write = data => f.bytes(data === key ? frame(agent, '', 'an earlier message') : frame(agent, data));
  // Keep the paste delay and its receipt deadline on the same test clock.
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const tick = async () => {
    const delivery = mail.tick();
    await vi.advanceTimersByTimeAsync(2500);
    await delivery;
  };
  try {
    await tick();
    expect(f.writes).toEqual([batch.line, key]);
    expect(state()).toBe('waiting');
    await tick();
    expect(f.writes).toEqual([batch.line, key]);
    f.bytes(frame(agent, '', batch.line));
    await tick();
    expect(state()).toBe('nudged');
    expect(mail.audits).toContainEqual({ action: 'nudge', meta: { messageIds: [id], count: 1, queued: true } });
  } finally { vi.useRealTimers(); }
});

it.each(agents)('%s holds a personal draft, a dialog and wake-up only delivery', async agent => {
  const f = recordedSession(agent, size);
  for (const screen of [frame(agent, 'personal draft'), frame(agent, '', '', true)]) {
    f.bytes(screen);
    await f.session.snapshot();
    f.session.nudgeState(0);
    await f.deliver();
    expect(f.writes).toEqual([]);
  }
  f.bytes(frame(agent));
  await f.session.snapshot();
  f.session.nudgeState(0);
  expect(f.session.nudgeState(Date.now(), 'skip').ready).toBe(false);
});

it('uses the queue hint while an answer streams without a work line', async () => {
  const f = recordedSession('codex', size);
  const streaming = (answer: string, draft = '', queued = '') =>
    frame('codex', draft, queued).replace('• Working (4s • esc to interrupt)', answer);
  f.bytes(streaming('• The first words'));
  await f.session.snapshot();
  f.session.nudgeState(Date.now() - 2000, undefined, true);
  f.bytes(streaming('• The first words of the answer'));
  await f.session.snapshot();
  expect(f.session.nudgeState(Date.now(), 'skip', true).ready).toBe(false);
  expect(f.session.nudgeState(Date.now(), undefined, true).ready).toBe(true);
  f.observed.write = data => {
    if (data === batch.line) {
      f.bytes(streaming('• Still answering', data).replace('  tab to queue message', '  ? for shortcuts'));
      // The paste window expires before the TUI paints the typed queue hint.
      setTimeout(() => f.bytes(streaming('• Still answering', data)), 1_400);
    } else if (data === '\t') f.bytes(streaming('• Still answering', '', batch.line));
  };
  expect(await runRecordedInput(() => f.session.deliverMailNudge(batch, Date.now)))
    .toMatchObject({ outcome: 'sent', queued: true });
  expect(f.writes).toEqual([batch.line, '\t']);
});

it.each(agents)('%s releases viewer input while a busy draft cannot be proved', async agent => {
  const f = recordedSession(agent, size);
  const mail = recordedMailbox(f.session);
  const id = mail.send();
  f.bytes(frame(agent));
  await f.session.snapshot();
  f.session.nudgeState(0, undefined, true);
  const renderer = f.session['renderer'];
  const flush = renderer.flush.bind(renderer);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let held = false, editor = '';
  const drain = vi.spyOn(renderer, 'flush').mockImplementation(async () => {
    if (held) await gate;
    await flush();
  });
  const reply = 'my own reply';
  let person: Promise<string> | undefined;
  f.observed.write = data => {
    editor = data === '\x15' ? '' : editor + data;
    f.bytes(frame(agent, editor));
    if (data === batch.line) {
      held = true;
      person = f.session.write(reply, { humanInput: true });
    }
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const delivery = mail.tick();
    await vi.advanceTimersByTimeAsync(agent === 'codex' ? 2100 : 650);
    expect.soft(f.writes).toEqual([batch.line, reply]);
    held = false;
    release();
    await vi.advanceTimersByTimeAsync(3000);
    await delivery;
    await person;
    expect(editor).toBe(batch.line + reply);
    expect(f.writes).toEqual([batch.line, reply]);
    expect(mail.mailbox.inbox(f.session.id, { markRead: false })).toMatchObject([{ id, state: 'waiting' }]);
    expect(mail.deliveryOutcomes).toEqual([]);
  } finally { held = false; release(); drain.mockRestore(); vi.useRealTimers(); }
});

it.each(agents)('%s releases person input and audits once when the editor stays unreadable', async agent => {
  const f = recordedSession(agent, size);
  const mail = recordedMailbox(f.session);
  const id = mail.send();
  f.bytes(frame(agent));
  await f.session.snapshot();
  f.session.nudgeState(0, undefined, true);
  const renderer = f.session['renderer'];
  const flush = renderer.flush.bind(renderer);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let held = false;
  const drain = vi.spyOn(renderer, 'flush').mockImplementation(() => held ? gate : flush());
  let person: Promise<string> | undefined;
  f.observed.write = data => {
    if (data !== batch.line) return;
    f.bytes(frame(agent, data + ' changed'));
    held = true;
    person = f.session.write('x', { humanInput: true });
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const delivery = mail.tick();
    await vi.advanceTimersByTimeAsync(6000);
    expect.soft(f.writes).toEqual([batch.line, 'x']);
    expect(mail.audits).toContainEqual({ action: 'nudge-held', meta: { reason: 'other-input-arrived',
      messageIds: [id], count: 1, acceptedChars: batch.line.length } });
    expect(mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state).toBe('waiting');
    await delivery;
    await person;
  } finally { held = false; release(); drain.mockRestore(); vi.useRealTimers(); }
});

it.each(agents)('%s clears its busy draft if delivery changes to wake-up only after the paste', async agent => {
  const f = recordedSession(agent, size);
  f.bytes(frame(agent));
  await f.session.snapshot();
  f.session.nudgeState(0, undefined, true);
  let queue = true;
  let person: Promise<void> | undefined;
  f.observed.write = data => {
    if (data !== batch.line) return;
    f.bytes(frame(agent, data));
    queue = false;
    person = f.session['renderer'].flush().then(() => f.session.writeBinary(Buffer.from('x')));
  };
  const result = await f.session.deliverMailNudge(batch, Date.now, undefined, undefined, () => queue);
  await person;
  expect(result.outcome).toBe('wait');
  expect(f.writes).toEqual([batch.line, '\x15', 'x']);
});

it('clears only the accepted prefix after an interrupted chunked busy paste', async () => {
  const f = recordedSession('codex', { cols: 1300, rows: 32 });
  f.bytes(frame('codex'));
  await f.session.snapshot();
  f.session.nudgeState(0, undefined, true);
  let person: Promise<void> | undefined;
  const line = 'x'.repeat(1200);
  f.observed.write = data => {
    if (data.length < 2) return;
    f.bytes(frame('codex', data));
    person = f.session['renderer'].flush().then(() => f.session.writeBinary(Buffer.from('z')));
  };
  const delivery = f.session.deliverMailNudge({ ...batch, line }, Date.now, () => { throw new Error('interrupted'); });
  await expect(delivery).rejects.toMatchObject({ typedChars: 1024 });
  await person;
  expect(f.writes).toEqual([line.slice(0, 1024), '\x15', 'z']);
});

it('clears the exact unsubmitted streaming draft before releasing input and retries waiting mail once', async () => {
  const f = recordedSession('codex', size);
  const mail = recordedMailbox(f.session);
  const id = mail.send();
  const state = () => mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state;
  const stream = (draft = '', queued = '') => frame('codex', draft, queued, false,
    [dim('  Worked for 2s • 11:22'), '› Another question'])
    .replace('• Working (4s • esc to interrupt)', '• Continuing the answer');
  f.bytes(stream());
  await f.session.snapshot();
  f.session.nudgeState(f.session.lastChangeAt(), undefined, true);
  const reply = 'my own reply';
  let editor = '';
  let person: Promise<string> | undefined;
  f.observed.write = data => {
    if (data === '\x15') editor = '';
    else editor += data;
    f.bytes(stream(editor).replace('  tab to queue message', '  ? for shortcuts'));
    if (data === batch.line) person = f.session['renderer'].flush().then(() => f.session.write(reply, { humanInput: true }));
  };
  await mail.tick();
  await person;
  expect(editor).toBe(reply);
  expect(f.writes).toEqual([batch.line, '\x15', reply]);
  expect(state()).toBe('waiting');
  // After the person's reply is submitted and the ordinary quiet period
  // expires, the same waiting ID may be delivered into a fresh editor.
  f.observed.write = () => f.bytes(stream());
  await f.session.write('\r');
  await f.session.snapshot();
  f.session.nudgeState(0, undefined, true);
  f.observed.write = data => {
    if (data === batch.line) f.bytes(stream(data));
    else f.bytes(frame('codex', '', 'an earlier message'));
  };
  await runRecordedInput(async () => {
    vi.setSystemTime(Date.now() + 12_000);
    await mail.tick();
    expect(f.writes).toEqual([batch.line, '\x15', reply, '\r', batch.line, '\t']);
    expect(state()).toBe('waiting');
    f.bytes(frame('codex').replace('• Working (4s • esc to interrupt)', dim('  Worked for 4s • 11:23')));
    await mail.tick();
    expect(state()).toBe('waiting');
    f.bytes(stream('', batch.line));
    await mail.tick();
    expect(state()).toBe('nudged');
    expect(mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [id], count: 1, queued: true } }]);
  });
});

function finished(agent: Agent, draft: string) {
  const body = frame(agent, draft);
  switch (agent) {
    case 'codex': return body.replace('• Working (4s • esc to interrupt)', dim('  Worked for 4s • 11:23'))
      .replace('  tab to queue message', '  ? for shortcuts');
    case 'agy': return body.replace('⣻  Working...', '  Done').replace('esc to cancel', draft ? '             ' : '? for shortcuts');
    case 'mimo': return body.replace('▣  Build · MiMo-Example', '▣  Build · MiMo-Example · 4s')
      .replace(mimoBusy, '12K/944K (1%)');
    case 'qoder': return body.replace(' ⠸ Generating... (esc to cancel, 4s)', '                                    ');
  }
}

it('audits continuing busy Antigravity mail every five minutes and delivers once idle', async () => {
  const f = recordedSession('agy', size);
  f.bytes(frame('agy'));
  await f.session.snapshot();
  const start = f.session.lastChangeAt() + 2000;
  let elapsed = 0;
  const mail = recordedMailbox(f.session, () => start + elapsed, { nudgeWhenBusy: 'hold' });
  const id = mail.send();
  const held = { action: 'nudge-held', meta: { reason: 'busy', messageIds: [id], count: 1 } };
  for (const [ms, count] of [[0, 1], [299_999, 1], [300_000, 2], [300_000, 2], [599_999, 2], [600_000, 3]] as const) {
    elapsed = ms;
    await mail.tick();
    expect(mail.audits).toEqual(Array(count).fill(held));
    expect(f.writes).toEqual([]);
    expect(mail.mailbox.inbox(f.session.id, { markRead: false })).toMatchObject([{ id, state: 'waiting' }]);
  }
  f.bytes(finished('agy', ''));
  await f.session.snapshot();
  f.observed.write = data => f.bytes(finished('agy', data === '\r' ? '' : data));
  await runRecordedInput(mail.tick);
  await mail.tick();
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })).toMatchObject([{ id, state: 'nudged' }]);
});

it.each(['codex', 'qoder', 'mimo'] as const)('%s reselects later mail at a settled idle composer after a missing queue receipt', async agent => {
  const key = agent === 'codex' ? '\t' : '\r';
  const f = recordedSession(agent, size);
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  try {
    const mail = recordedMailbox(f.session, Date.now);
    const first = mail.send();
    f.bytes(frame(agent));
    await vi.advanceTimersByTimeAsync(5);
    f.session.nudgeState(Date.now(), undefined, true);
    await vi.advanceTimersByTimeAsync(2000);
    f.observed.write = data => f.bytes(frame(agent, data === key ? '' : data));
    const posted = mail.tick();
    await vi.advanceTimersByTimeAsync(3000);
    await posted;
    expect(f.writes).toEqual([batch.line, key]);
    expect(mail.mailbox.log()[0]?.state).toBe('waiting');
    f.bytes(finished(agent, ''));
    await vi.advanceTimersByTimeAsync(5);
    f.session.nudgeState(Date.now(), undefined, true);
    await vi.advanceTimersByTimeAsync(2000);
    const next = mail.send();
    f.observed.write = data => f.bytes(finished(agent, data === '\r' ? '' : data));
    const retry = mail.tick();
    await vi.advanceTimersByTimeAsync(3000);
    await retry;
    expect(f.writes.slice(2)).toEqual([expect.stringContaining(next), '\r']);
    expect(mail.mailbox.log().map(m => [m.id, m.state])).toEqual([[first, 'nudged'], [next, 'nudged']]);
  } finally { vi.useRealTimers(); }
});

it('clears a retained Codex draft after Tab and observes its late receipt across person input', async () => {
  const f = recordedSession('codex', size);
  const mail = recordedMailbox(f.session);
  const id = mail.send();
  const state = () => mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state;
  const reply = 'my own reply';
  let editor = '';
  let person: Promise<string> | undefined;
  f.bytes(frame('codex'));
  await f.session.snapshot();
  f.session.nudgeState(0, undefined, true);
  f.observed.write = data => {
    if (data === '\t') {
      f.bytes(finished('codex', editor));
      person = f.session['renderer'].flush().then(() => f.session.write(reply, { humanInput: true }));
    } else if (data === batch.line) {
      editor += data;
      f.bytes(frame('codex', editor));
    } else {
      editor = data === '\x15' ? '' : editor + data;
      f.bytes(finished('codex', editor));
    }
  };
  await runRecordedInput(async () => {
    await mail.tick();
    await person;
    expect(editor).toBe(reply);
    expect(state()).toBe('waiting');
    f.bytes(frame('codex', editor, batch.line));
    await mail.tick();
  });
  expect(state()).toBe('nudged');
  expect(f.writes).toEqual([batch.line, '\t', '\x15', reply]);
  expect(mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [id], count: 1, queued: true } }]);
});

it.each(agents)('%s keeps mail separate from a reply typed as the turn finishes', async agent => {
  const f = recordedSession(agent, size);
  const mail = recordedMailbox(f.session);
  const id = mail.send();
  const reply = 'my own reply';
  const submitted: string[] = [];
  let editor = '';
  let person: Promise<string> | undefined;
  f.bytes(frame(agent).replace('• Working (4s • esc to interrupt)', '• Still answering'));
  await f.session.snapshot();
  f.session.nudgeState(0, undefined, true);
  f.observed.write = data => {
    if (data === '\r') { submitted.push(editor); editor = ''; }
    else if (data === '\x15') editor = '';
    else editor += data;
    if (data === batch.line) {
      f.bytes(finished(agent, editor));
      person = f.session['renderer'].flush().then(() => f.session.write(reply, { humanInput: true }));
    } else f.bytes(finished(agent, editor));
  };
  await mail.tick();
  await person;
  expect.soft(editor).toBe(reply);
  await f.session.write('\r');
  await mail.tick();
  expect(submitted).toEqual([reply]);
  expect(f.writes).toEqual([batch.line, '\x15', reply, '\r']);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })).toMatchObject([{ id, state: 'waiting' }]);
  expect(mail.deliveryOutcomes).toEqual([]);
});

it.each([
  ['a changed draft', () => finished('codex', batch.line + ' plus my text')],
  ['a partial echo', () => finished('codex', batch.line.slice(0, -1))],
  ['a trailing space', () => finished('codex', batch.line + ' ')],
  ['a cursor inside the line', () => finished('codex', batch.line) + '\x1b[1D'],
  ['a queue hint on different text', () => frame('codex', batch.line + 'x')],
] as const)('Codex preserves %s when releasing the input slot', async (_case, repaint) => {
  const f = recordedSession('codex', size);
  f.bytes(frame('codex'));
  await f.session.snapshot();
  f.session.nudgeState(0, undefined, true);
  f.observed.write = () => f.bytes(repaint());
  expect(await f.deliver()).toMatchObject({ outcome: 'wait' });
  expect(f.writes).toEqual([batch.line]);
});

it.each([
  ['completion trailer', [dim('  Worked for 1m 4s • 11:23')]],
  ['initial welcome', ['  >_ OpenAI Codex (v0.172.0)', '  /review - review any changes and find issues',
    '• Daybreak is on for new turns.', '       ⚠ weekly limit: 25% left · /status']],
] as const)('uses Enter for mail on the Codex %s', async (_name, idleRows) => {
  const f = recordedSession('codex', size);
  const idle = (draft = '') => frame('codex', draft, '', false, [...idleRows])
    .replace('• Working (4s • esc to interrupt)', '')
    .replace('  tab to queue message', '  ? for shortcuts');
  f.bytes(idle());
  await f.session.snapshot();
  f.session.nudgeState(0, undefined, true);
  f.observed.write = data => f.bytes(data === '\r' ? frame('codex') : idle(data));
  expect(await runRecordedInput(f.deliver)).toMatchObject({ outcome: 'sent', queued: false });
  expect(f.writes).toEqual([batch.line, '\r']);
});

it('keeps idle Codex mail waiting through an unrecognised repaint after Enter', async () => {
  const f = recordedSession('codex', size);
  const mail = recordedMailbox(f.session);
  mail.send();
  const idle = (draft = '') => frame('codex', draft)
    .replace('• Working (4s • esc to interrupt)', dim('  Worked for 4s • 11:23'))
    .replace('  tab to queue message', '  ? for shortcuts');
  f.bytes(idle());
  await f.session.snapshot();
  f.session.nudgeState(0, undefined, true);
  f.observed.write = data => f.bytes(data === '\r' ? '\x1b[2J\x1b[H' : idle(data));
  await runRecordedInput(mail.tick);
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state).toBe('waiting');
});

const enterAgents = ['qoder', 'agy', 'mimo'] as const;
it.each(enterAgents)('%s rechecks ownership and focus when a busy draft reaches the idle editor', async agent => {
  const f = recordedSession(agent, size);
  f.bytes(frame(agent));
  await f.session.snapshot();
  f.session.nudgeState(0, undefined, true);
  f.observed.write = () => f.bytes(finished(agent, batch.line) + '\x1b[1;1H');
  expect(await f.deliver()).toMatchObject({ outcome: 'wait' });
  f.bytes(finished(agent, batch.line + ' '));
  expect(await f.deliver()).toMatchObject({ outcome: 'wait' });
  expect(f.writes).toEqual([batch.line]);
});

it.each(enterAgents)('%s leaves the body unwritten while a menu owns the cursor', async agent => {
  const f = recordedSession(agent, size);
  f.bytes(frame(agent, '', '', false, ['Menu filter']) + '\x1b[1;6H');
  await f.session.snapshot();
  f.session.nudgeState(0);
  await f.deliver();
  expect(f.writes).toEqual([]);
});

it.each(enterAgents)('%s requires the cursor at the end of its exact busy draft before Enter', async agent => {
  const f = recordedSession(agent, size);
  const menu = ['Menu filter'];
  f.bytes(frame(agent, '', '', false, menu));
  await f.session.snapshot();
  f.session.nudgeState(0);
  f.observed.write = data => {
    if (data === batch.line) f.bytes(frame(agent, data, '', false, menu) + '\x1b[1;6H');
    if (data === '\r') f.bytes(frame(agent, '', batch.line));
  };
  await runRecordedInput(async () => {
    expect(await f.deliver()).toMatchObject({ outcome: 'wait' });
    expect(f.writes).toEqual([batch.line]);
    f.bytes(frame(agent, batch.line) + '\x1b[1D');
    expect(await f.deliver()).toMatchObject({ outcome: 'wait' });
    expect(f.writes).toEqual([batch.line]);
    f.bytes(frame(agent, batch.line));
    expect(await f.deliver()).toMatchObject({ outcome: 'sent', queued: true });
  });
  expect(f.writes).toEqual([batch.line, '\r']);
});

it.each(agents)('%s gives a question or approval priority before typing and before submit', async agent => {
  const f = recordedSession(agent, size);
  const approval: Record<Agent, string[]> = {
    codex: ['  Would you like to run the following command?', '› 1. Yes, proceed (y)', '  2. No (esc)', '  Press enter to confirm'],
    agy: [' Allow this command to run?', '  ❯ 1. Allow once', '    2. Reject and type something'],
    qoder: [' Permission Required', ' Allow this command to run?', '  ❯ 1. Allow once', '    2. Reject and type something'],
    mimo: ['  ┃  △ Permission required', '  ┃  $ echo example', '  ┃   Allow once   Reject'],
  };
  const modal = (draft = '') => frame(agent, draft, '', false, approval[agent]).replace('     ▣  Build · MiMo-Example', '');
  f.bytes(modal());
  await f.session.snapshot();
  expect(f.session.nudgeState(0, undefined, true)).toMatchObject({ ready: false, reason: 'prompt' });
  await f.deliver();
  expect(f.writes).toEqual([]);
  f.bytes(frame(agent));
  await f.session.snapshot();
  f.session.nudgeState(0, undefined, true);
  f.observed.write = data => f.bytes(modal(data));
  expect(await f.deliver()).toMatchObject({ outcome: 'wait' });
  expect(f.writes).toEqual([batch.line]);
});

it('holds a busy PTY in wake-up only mode and queues its waiting mail with Tab on reload', async () => {
  const messaging = { enabled: true, allow: ['parent-child'], nudgeIntervalMs: 1 };
  const home = makeTempHome('busy-mail-', { messaging: { ...messaging, nudgeWhenBusy: 'hold' } });
  const td = await startTestDaemon({ home, promptScanIntervalMs: 120_000 });
  try {
    const input = join(td.home, 'recipient.input');
    const claim = await api(td.port, td.token, '/messages/claims', { body: { name: 'sender' } });
    expect(claim.status).toBe(201);
    const headers = { 'x-shellpuppet-claim': String(claim.body.claimId), 'x-shellpuppet-claim-secret': String(claim.body.secret) };
    const started = await api(td.port, td.token, '/sessions', { headers, body: { ...size, command: process.execPath,
      args: [...nudgeExitArgs, join(repoRoot, 'test/fixtures/busy-queue.mjs'), input],
      label: 'recipient', agent: 'codex', shell: false, openViewer: false } });
    expect(started.status).toBe(200);
    const session = td.daemon['manager'].get(String(started.body['id']))!;
    const sent = await api(td.port, td.token, '/messages', { headers, body: { to: 'recipient', text: 'private mail' } });
    expect(sent.status).toBe(201);
    const state = () => td.daemon['mailbox'].inbox(session.id, { markRead: false })[0]?.state;
    await eventually(() => session.nudgeState(Date.now()).queued);
    await td.daemon['nudges'].tick();
    expect(state()).toBe('waiting');
    expect(existsSync(input)).toBe(false);
    writeFileSync(join(home, 'config.json'), JSON.stringify({ viewer: { launchMode: 'no-window' }, messaging }));
    const reloadedAt = Date.now();
    await eventually(() => td.daemon['reload']?.state.messaging.nudgeWhenBusy === 'queue',
      25_000, 50, 'busy-mail configuration to reload',
      () => ({ elapsedMs: Date.now() - reloadedAt, mode: td.daemon['reload']?.state.messaging.nudgeWhenBusy,
        status: td.daemon['reload']?.status }));
    await eventually(async () => {
      await td.daemon['nudges'].tick();
      return state() === 'nudged';
    }, 40_000, 50, 'waiting mail to queue after reload',
    () => ({ elapsedMs: Date.now() - reloadedAt, mail: state(),
      mode: td.daemon['reload']?.state.messaging.nudgeWhenBusy, status: td.daemon['reload']?.status,
      input: existsSync(input) ? readFileSync(input, 'utf8') : null }));
    // A late echo can cause the daemon to withdraw its own line before a later scan queues it.
    const attempts = readFileSync(input, 'utf8').split('\x15');
    expect(attempts.pop()).toBe(batch.line + '\t');
    for (const withdrawn of attempts) expect(withdrawn).toBe(batch.line);
  } finally { await stopNudgeFixtures(td); }
}, 120_000);
