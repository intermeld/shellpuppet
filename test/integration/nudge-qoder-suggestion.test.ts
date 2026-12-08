import { expect, it, vi } from 'vitest';
import { batch, recordedMailbox, recordedSession } from './recorded-nudge.js';
import { eventually } from './helpers.js';

const size = { cols: 120, rows: 12 };
const hint = 'List the remaining colours';
const grey = '\x1b[38;2;149;149;143m';
const caret = '\x1b[38;2;0;0;0;48;2;149;149;143m';
const normal = '\x1b[38;2;238;238;235m';
const draftCaret = '\x1b[38;2;0;0;0;48;2;238;238;235m ';
const reset = '\x1b[0m';
const suggestion = (text: string) => caret + text[0] + reset + grey + text.slice(1) + reset;
const placeholder = caret + ' ' + reset + grey + ' Type your message or @path/to/file' + reset;

function frame(editor: string, column = 4, { hidden = false, busy = false, extra = '', cols = size.cols } = {}) {
  const rule = '\x1b[38;2;149;148;144m' + '─'.repeat(Math.min(110, cols)) + reset;
  return '\x1b[2J\x1b[H' + [
    ' ▪ Example reply.',
    busy ? ' ⠸ Generating... (esc to cancel, 4s)' : '     ? for shortcuts',
    rule, ' Default Shift+Tab to Accept Edits   Automatic binary update failed'.slice(0, cols),
    '─'.repeat(Math.min(93, cols - 14)) + ' colour quiz ─', ' > ' + editor, ...(extra ? [extra] : []),
    rule, ' Example Model · High · ctx ░░░░░░░░░░ 2% · quiz'.slice(0, cols),
  ].join('\r\n') + '\x1b[6;' + column + 'H' + (hidden ? '\x1b[?25l' : '\x1b[?25h');
}

it.each([
  ['suggestion with its painted caret and the hidden terminal cursor parked', frame(suggestion(hint), 120, { hidden: true }), true],
  ['suggestion under the visible terminal cursor', frame(grey + hint + reset), true],
  ['placeholder', frame(placeholder), true],
  ['typed draft', frame(normal + hint + reset), false],
  ['typed prefix followed by a suggestion', frame(normal + 'My ' + reset + grey + hint + reset), false],
  ['typed space within a suggestion', frame(suggestion('List') + normal + ' ' + reset + grey + 'colours' + reset), false],
  ['visible cursor elsewhere', frame(suggestion(hint), 12), false],
  ['hidden cursor without a painted caret', frame(grey + hint + reset, 120, { hidden: true }), false],
  ['personal draft on the next row', frame(suggestion(hint), 4, { extra: normal + 'my line' + reset }), false],
  ['running turn', frame(suggestion(hint), 4, { busy: true }), false],
] as const)('%s preserves the intended mailbox disposition', async (_name, screen, ready) => {
  const f = recordedSession('qoder', size);
  f.bytes(screen);
  await f.session.snapshot();
  const state = f.session.nudgeState(f.session.lastChangeAt() + 2000, undefined, true);
  expect(state.ready).toBe(ready);
  if (_name === 'running turn') expect(state.reason).toBe('busy');
  if (!ready) {
    await f.deliver();
    expect(f.writes).toEqual([]);
  }
});

it.each([['suggestion', suggestion(hint)], ['placeholder', placeholder]])(
  'submits just the nudge over the %s and marks the message nudged', async (_name, initial) => {
    const f = recordedSession('qoder', size);
    const mail = recordedMailbox(f.session);
    const id = mail.send();
    let draft = '';
    const submitted: string[] = [];
    f.bytes(frame(initial));
    await f.session.snapshot();
    f.observed.write = data => {
      if (data === '\r') {
        submitted.push(draft);
        draft = '';
        f.bytes(frame(placeholder));
      } else {
        draft += data;
        f.bytes(_name === 'suggestion' ? frame(normal + draft + draftCaret + reset,
          draft.length + 5, { hidden: true }) : frame(normal + draft + reset, draft.length + 4));
      }
    };
    await mail.tick();
    expect(f.writes[0]).toBe(batch.line);
    await eventually(async () => {
      await mail.tick();
      return mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state === 'nudged';
    });
    expect(submitted).toEqual([batch.line]);
    expect(f.writes).toEqual([batch.line, '\r']);
    expect(mail.audits).toContainEqual({ action: 'nudge', meta: { messageIds: [id], count: 1 } });
  },
);

it('withholds Enter until the nudge appears in typed ink, even when the suggestion spells the nudge', async () => {
  const f = recordedSession('qoder', size);
  f.bytes(frame(suggestion(batch.line)));
  await f.session.snapshot();
  await f.deliver();
  expect(f.writes).toEqual([batch.line]);
  f.bytes(frame(placeholder));
  await f.session.snapshot();
  await f.deliver();
  expect(f.writes).toEqual([batch.line]);
  f.bytes(frame(normal + batch.line + reset, batch.line.length + 4));
  f.observed.write = () => f.bytes(frame(placeholder));
  await f.expectSent();
  expect(f.writes).toEqual([batch.line, '\r']);
});

const narrow = { cols: 44, rows: 16 };
const head = 'Describe the ceramic pieces beside the';
const middle = 'window and list their colours before';
const tail = 'choosing a location';
const hintRow = (text: string) => grey + text + reset;
const typedRow = (text: string) => normal + text + reset;

function wrappedFrame(first: string, rest: string[]) {
  return frame(first, narrow.cols, { hidden: true, cols: narrow.cols,
    extra: rest.map(line => '   ' + line).join('\r\n') });
}

it.each([{ count: 2, rest: [hintRow(middle)] }, { count: 3, rest: [hintRow(middle), hintRow(tail)] }])(
  'replaces all $count rows of a suggestion and submits the complete nudge', async ({ rest }) => {
    const f = recordedSession('qoder', narrow);
    const mail = recordedMailbox(f.session);
    const id = mail.send();
    f.bytes(wrappedFrame(suggestion(head), rest));
    await f.session.snapshot();
    let editor: string[] = [head, middle, ...(rest.length === 2 ? [tail] : [])];
    const submitted: string[] = [];
    f.observed.write = data => {
      if (data === '\r') {
        submitted.push(editor.join(' '));
        f.bytes(wrappedFrame(caret + ' ' + reset + grey + ' Type your message' + reset, [hintRow(' or @path/to/file')]));
      } else {
        editor = [''];
        for (const word of data.split(' ')) {
          const index = editor.length - 1;
          const next = [editor[index], word].filter(Boolean).join(' ');
          if (next.length > narrow.cols - 6) editor.push(word);
          else editor[index] = next;
        }
        const painted = editor.map(typedRow);
        painted[painted.length - 1] += draftCaret + reset;
        f.bytes(wrappedFrame(painted[0]!, painted.slice(1)));
      }
    };
    await mail.tick();
    expect(f.writes[0]).toBe(batch.line);
    await eventually(async () => {
      await mail.tick();
      return mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state === 'nudged';
    });
    expect(f.writes).toEqual([batch.line, '\r']);
    expect(submitted).toEqual([batch.line]);
    expect(mail.audits).toContainEqual({ action: 'nudge', meta: { messageIds: [id], count: 1 } });
  },
);

it.each([
  ['typed continuation', suggestion(head), [hintRow(middle), typedRow(tail)]],
  ['wrapped human draft', typedRow(head), [typedRow(middle), typedRow(tail)]],
  ['typed prefix and wrapped suggestion', typedRow('My ') + hintRow(head.slice(3)), [hintRow(middle)]],
] as const)('holds a %s across composer rows', async (_name, first, rest) => {
  const f = recordedSession('qoder', narrow);
  f.bytes(wrappedFrame(first, [...rest]));
  await f.session.snapshot();
  expect(f.session.nudgeState(f.session.lastChangeAt() + 2000, undefined, true).ready).toBe(false);
  await f.deliver();
  expect(f.writes).toEqual([]);
});

it.each(['m', '\x1b', '\x03'])('passes the viewer key %j through during the paste delay', async key => {
  const f = recordedSession('qoder', size);
  f.bytes(frame(suggestion(hint)));
  await f.session.snapshot();
  let person: Promise<string> | undefined;
  f.observed.write = data => {
    if (data === batch.line) person = f.session.write(key, { humanInput: true });
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const delivery = f.deliver();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.writes).toEqual([batch.line, key]);
    await person;
    await vi.advanceTimersByTimeAsync(1000);
    await delivery;
  } finally { vi.useRealTimers(); }
  f.bytes(frame(normal + batch.line + reset, batch.line.length + 4));
  await f.session.snapshot();
  await f.deliver();
  expect(f.writes).toEqual([batch.line, key]);
});

it('passes Escape through a scheduled paste and abandons its Enter', async () => {
  const f = recordedSession('qoder', size);
  const mail = recordedMailbox(f.session);
  f.bytes(frame(suggestion(hint)));
  await f.session.snapshot();
  f.observed.write = data => {
    if (data === 'scheduled reminder') void f.session.write('\x1b', { humanInput: true });
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const delivery = mail.due();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.writes).toEqual(['scheduled reminder', '\x1b']);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await delivery).toMatchObject({ outcome: 'aborted', reason: 'other-input-arrived' });
  } finally { vi.useRealTimers(); }
  expect(f.writes).toEqual(['scheduled reminder', '\x1b']);
});
