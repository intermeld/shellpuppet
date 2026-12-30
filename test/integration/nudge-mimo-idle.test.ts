import { expect, it } from 'vitest';
import { NUDGE_QUIET_MS } from '../../src/core/nudge.js';
import { batch, recordedMailbox, recordedSession, runRecordedInput } from './recorded-nudge.js';

const hint = 'Explain how scrollback works';
const grey = (text: string) => '\x1b[38;2;128;128;128m' + text + '\x1b[0m';
const typed = (text: string) => '\x1b[38;2;238;238;238m' + text + '\x1b[0m';
const usage = '   12.4K/800K (2%) · $0.02  ';
const menu = ['  ┃  Questions', '  ┃', '  ┃  Select a colour', '  ┃', '  ┃  1. Red',
  '  ┃  2. Type your own answer', '  ┃', '  ┃  ↑↓ select  enter submit  esc dismiss'];

function frame(cols: number, rows: number, body: string[] = [], cursorX = 5, busy = false) {
  const wide = cols === 200;
  const edge = wide ? 153 : 78;
  const sidebar = (row: string, label: string) => wide ? row.padEnd(edge + 7) + label : row;
  const model = 'Build · MiMo-Example';
  const controls = wide ? [sidebar(usage + 'tab switch mode  ctrl+p settings    @ attach file  $ subagent  / commands', '• MiMoCode 0.1.18')] :
    [usage + 'tab       ctrl+p     @ attach   $     c   /',
      ' '.repeat(usage.length) + 'switch    settings   file       subagent  commands',
      '                   e        mode  s    t                c                    s'];
  if (busy) controls.splice(0, controls.length, '        🛸∙˙·  esc    12.4K/800K (2%) · $0.02   tab switch   ctrl+p',
    '                interrupt                         mode         settings');
  const inputs = body.length ? body : [grey(hint + (wide ? '  (Tab to accept)' : ''))];
  const bottom = ['     ▣  ' + model + (busy ? '     ▄' : ' · 2m 18s     ⎘ copy'), '',
    sidebar('  ┃', 'Project'), ...inputs.map(line => '  \x1b[38;2;251;129;71m┃\x1b[0m  ' + line),
    sidebar('  ┃', 'work/example'), '  ┃  ' + model + ' Local', '  ╹' + '▀'.repeat(edge - 3), ...controls, ''];
  const answer = Array.from({ length: rows - bottom.length }, (_, i) => '     Paragraph ' + String(i + 30));
  const editorY = answer.length + 2 + inputs.length;
  const panelRow = wide ? `\x1b[${editorY + 1};${edge + 8}HExample project` : '';
  return '\x1b[2J\x1b[H' + [...answer, ...bottom].join('\r\n') + panelRow + `\x1b[${editorY + 1};${cursorX + 1}H`;
}

it.each(['80x24', '200x70', 'back to 80x24'])('submits waiting mail once after a long answer at %s', async geometry => {
  const wide = geometry === '200x70';
  const cols = wide ? 200 : 80, rows = wide ? 70 : 24;
  const f = recordedSession('mimo', { cols: 80, rows: 24 });
  const mail = recordedMailbox(f.session);
  const id = mail.send();
  f.bytes(frame(80, 24));
  if (geometry !== '80x24') {
    await f.session.resize(200, 70);
    f.bytes(frame(200, 70));
    if (!wide) {
      await f.session.resize(80, 24);
      f.bytes(frame(80, 24));
    }
  }
  await f.session.snapshot();
  expect(f.session.nudgeState(f.session.lastChangeAt() + 2000, undefined, true)).toMatchObject({ ready: true, queued: false });
  f.observed.write = data => {
    if (data === '\r') return f.bytes(frame(cols, rows, [''], 5, !wide));
    const parts = cols === 80 ? data.split(/ (?=session_inbox)/u) : [data];
    f.bytes(frame(cols, rows, parts.map(typed), 5 + parts.at(-1)!.length));
  };
  await runRecordedInput(mail.tick);
  await mail.tick();
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })).toMatchObject([{ id, state: 'nudged' }]);
});

it('keeps busy controls, a question, a personal draft and an unfocused suggestion held', async () => {
  const f = recordedSession('mimo', { cols: 80, rows: 24 });
  const idle = frame(80, 24);
  for (const [caseIndex, screen] of [frame(80, 24, [''], 5, true), frame(80, 24, [typed(hint)]),
    frame(80, 24, [grey(hint) + typed('x')]), frame(80, 24, ['   '], 8),
    idle + '\x1b[1;1H',
    idle.replace('tab       ctrl+p', 'esc interrupt  ctrl+p'), idle + '\x1b[17;1H\x1b[J' + menu.join('\r\n')].entries()) {
    f.bytes(screen);
    await f.session.snapshot();
    await f.deliver();
    expect(f.writes, String(caseIndex)).toEqual([]);
  }
});

it('types once over MiMo padding at the first cell and waits for the exact notice before Enter', async () => {
  const f = recordedSession('mimo', { cols: 80, rows: 24 });
  const mail = recordedMailbox(f.session, undefined, { nudgeIntervalMs: 0 });
  const id = mail.send();
  f.bytes(frame(80, 24, [typed('   ')]));
  await f.session.snapshot();
  await mail.tick();
  expect(f.writes).toEqual([batch.line]);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })).toMatchObject([{ id, state: 'waiting' }]);

  f.observed.write = data => {
    if (data === '\r') f.bytes(frame(80, 24, [''], 5, true));
  };
  const parts = batch.line.split(/ (?=session_inbox)/u);
  f.bytes(frame(80, 24, parts.map(typed), 5 + parts.at(-1)!.length));
  await f.session.snapshot();
  await mail.tick();
  await mail.tick();
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [id], count: 1 } }]);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })).toMatchObject([{ id, state: 'nudged' }]);
});

it('accepts a new shortcut label beside the focused input', async () => {
  const f = recordedSession('mimo', { cols: 80, rows: 24 });
  f.bytes(frame(80, 24).replace('switch    settings', 'select    settings'));
  await f.session.snapshot();
  expect(f.session.nudgeState(f.session.lastChangeAt() + 2000, undefined, true)).toMatchObject({ ready: true });
});

it('waits for the exact draft and withholds Enter if a menu takes focus after paste', async () => {
  const f = recordedSession('mimo', { cols: 200, rows: 70 });
  const idle = frame(200, 70);
  f.bytes(idle);
  await f.session.snapshot();
  // The suggestion remains painted through the normal submit delay.
  await f.deliver();
  expect(f.writes).toEqual([batch.line]);
  f.bytes(frame(200, 70, [typed(batch.line)], 5 + batch.line.length) +
    '\x1b[63;1H\x1b[J' + menu.join('\r\n'));
  await f.deliver();
  expect(f.writes).toEqual([batch.line]);
});

it.each([
  ['text', 'x'], ['bracketed paste', '\x1b[200~pasted text\x1b[201~'], ['Enter', '\r'],
  ['Escape', '\x1b'], ['Ctrl+C', '\x03'],
])('yields the idle mailbox draft to viewer %s before Enter', async (_name, first) => {
  const f = recordedSession('mimo', { cols: 200, rows: 70 });
  const mail = recordedMailbox(f.session);
  const id = mail.send();
  f.bytes(frame(200, 70));
  await f.session.snapshot();
  const viewer = [first, 'next'];
  const pending: Promise<void>[] = [];
  f.observed.write = data => {
    if (data === batch.line) {
      f.bytes(frame(200, 70, [typed(data)], 5 + data.length));
      for (const input of viewer) pending.push(f.session['renderer'].flush().then(() => f.session.writeBinary(Buffer.from(input))));
    } else if (data === '\r' || data === '\x15') f.bytes(frame(200, 70, ['']));
  };
  await mail.tick();
  await Promise.all(pending);
  await mail.tick();
  expect(f.writes).toEqual([batch.line, '\x15', ...viewer]);
  expect(mail.audits.some(row => row.action === 'nudge-submitted')).toBe(false);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })).toMatchObject([{ id, state: 'waiting' }]);
});

it('leaves a changed draft alone when a viewer edit is queued', async () => {
  const f = recordedSession('mimo', { cols: 200, rows: 70 });
  f.bytes(frame(200, 70));
  await f.session.snapshot();
  let viewer: Promise<string> | undefined;
  f.observed.write = data => {
    if (data === batch.line) {
      const edited = data + ' personal';
      f.bytes(frame(200, 70, [typed(edited)], 5 + edited.length));
      viewer = f.session.write('x', { humanInput: true });
    }
  };
  expect(await f.deliver()).toMatchObject({ outcome: 'wait' });
  await viewer;
  await f.deliver();
  expect(f.writes).toEqual([batch.line, 'x']);
});

it('keeps a terminal report and a later tool write in order after the mailbox Enter', async () => {
  const f = recordedSession('mimo', { cols: 200, rows: 70 });
  f.bytes(frame(200, 70));
  await f.session.snapshot();
  const report = '\x1b[<0;1;3M';
  const pending: Promise<unknown>[] = [];
  f.observed.write = data => {
    if (data === batch.line) {
      f.bytes(frame(200, 70, [typed(data)], 5 + data.length));
      pending.push(f.session.writeBinary(Buffer.from(report), { terminalReport: true }), f.session.write('next'));
    } else if (data === '\r') f.bytes(frame(200, 70, ['']));
  };
  expect(await runRecordedInput(f.deliver)).toMatchObject({ outcome: 'sent' });
  await Promise.all(pending);
  expect(f.writes).toEqual([batch.line, '\r', report, 'next']);
});

it('repeats the audit five minutes after each waiting message was last reported', async () => {
  const f = recordedSession('mimo', { cols: 80, rows: 24 });
  f.bytes('Unrecognised screen');
  await f.session.snapshot();
  let now = f.session.lastChangeAt();
  const mail = recordedMailbox(f.session, () => now);
  const first = mail.send();
  const held = (id: string, reason = 'input-box-not-found') => ({ action: 'nudge-held', meta: { reason, messageIds: [id], count: 1 } });
  await mail.tick();
  now += NUDGE_QUIET_MS - 1;
  await mail.tick();
  expect(mail.audits).toEqual([]);
  now++;
  await mail.tick();
  now += 299_999;
  const later = mail.send();
  await mail.tick();
  expect(mail.audits).toEqual([held(first), held(later)]);
  now++;
  await mail.tick();
  await mail.tick();
  expect(mail.audits).toEqual([held(first), held(later), held(first)]);
  mail.mailbox.markNudged([first]);
  now += 299_999;
  await mail.tick();
  expect(mail.audits.at(-1)).toEqual(held(later));
  f.bytes(frame(80, 24, [typed('personal')], 13));
  await f.session.snapshot();
  await mail.tick();
  expect(mail.audits.slice(3)).toEqual([held(later), held(later, 'draft')]);
});
