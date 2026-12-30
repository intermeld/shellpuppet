import { expect, it } from 'vitest';
import { NUDGE_QUIET_MS } from '../../src/core/nudge.js';
import { batch, recordedMailbox, recordedSession, runRecordedInput } from './recorded-nudge.js';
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
  const rule = '\x1b[38;2;149;148;144m' + '─'.repeat(cols) + reset;
  const titleLabel = ' colour quiz ';
  const title = '─'.repeat(cols - titleLabel.length - 3) + titleLabel + '─'.repeat(3);
  return '\x1b[2J\x1b[H' + [
    ' ▪ Example reply.',
    busy ? ' ⠸ Generating... (esc to cancel, 4s)' : '     ? for shortcuts',
    rule, ' Default Shift+Tab to Accept Edits   Automatic binary update failed'.slice(0, cols),
    title, ' > ' + editor, ...(extra ? [extra] : []),
    rule, ' Example Model · High · ctx ░░░░░░░░░░ 2% · quiz'.slice(0, cols),
  ].join('\r\n') + '\x1b[6;' + column + 'H' + (hidden ? '\x1b[?25l' : '\x1b[?25h');
}

function idleSuggestion(text: string) {
  return frame(suggestion(text), size.cols, { hidden: true });
}

const unpainted = grey + '  Type your message or @path/to/file' + reset;
const defaultCaret = '\x1b[39;48;2;149;149;143m';
const placeholderFrames = [
  ['black caret, hidden cursor', placeholder, true],
  ['default-foreground caret, hidden cursor', placeholder.replace(caret, defaultCaret), true],
  ['unpainted caret, visible cursor', unpainted, false],
  ['black caret, visible cursor', placeholder, false],
] as const;

it('holds Qoder Enter while the typed mail has not appeared in the focused editor', async () => {
  const f = recordedSession('qoder', size);
  f.bytes(frame(placeholder));
  await f.session.snapshot();
  await f.deliver();
  expect(f.writes).toEqual([batch.line]);
});

it('holds scheduled Qoder Enter while the old suggestion still occupies the editor', async () => {
  const f = recordedSession('qoder', size);
  f.bytes(idleSuggestion(hint));
  await f.session.snapshot();
  expect(f.session.nudgeReadyWithLine('scheduled reminder', false, 'skip', ' > ' + hint)).toBe(false);
});

it('holds an unpainted placeholder while the terminal cursor is hidden away from it', async () => {
  const f = recordedSession('qoder', size);
  f.bytes(cursorFrame(unpainted, true));
  await f.session.snapshot();
  await f.deliver();
  expect(f.writes).toEqual([]);
});
function cursorFrame(editor: string, hidden: boolean, column = 4) {
  return frame(editor, column, { hidden }) + (hidden ? '\x1b[12;120H' : '');
}

it('reports a Qoder draft focused by its painted end caret', async () => {
  const f = recordedSession('qoder', size);
  f.bytes(cursorFrame(normal + 'My notes' + draftCaret + reset, true));
  await f.session.snapshot();
  expect(f.session.nudgeReadyWithLine('My notes')).toBe(true);
  expect(f.session.nudgeState(f.session.lastChangeAt() + 2000).reason).toBe('draft');
});

it('sends Qoder mail from a suggestion with one wide painted grapheme', async () => {
  const f = recordedSession('qoder', size);
  f.bytes(cursorFrame(suggestion('列出颜色'), true));
  await f.session.snapshot();
  f.observed.write = data => f.bytes(cursorFrame(data === '\r' ? placeholder : normal + data + draftCaret + reset, true));
  const result = await runRecordedInput(f.deliver);
  expect(f.writes, JSON.stringify(result)).toEqual([batch.line, '\r']);
});

it.each(placeholderFrames)('sends Enter after an exact draft replaces a %s', async (_label, editor, hidden) => {
  const f = recordedSession('qoder', size);
  f.bytes(cursorFrame(editor, hidden));
  await f.session.snapshot();
  f.observed.write = data => {
    if (data === batch.line) f.bytes(frame(normal + batch.line + (hidden ? draftCaret : '') + reset,
      batch.line.length + 4, { hidden }) + (hidden ? '\x1b[12;120H' : ''));
    else if (data === '\r') f.bytes(cursorFrame(editor, hidden));
  };
  const result = await runRecordedInput(f.deliver);
  expect(f.writes, JSON.stringify(result)).toEqual([batch.line, '\r']);
});

it.each([
  ...placeholderFrames.map(([name, editor, hidden]) => ({ name, initial: cursorFrame(editor, hidden), editor, hidden })),
  { name: 'suggestion clearing to an unpainted caret', initial: idleSuggestion(hint), editor: unpainted, hidden: false },
])('confirms and audits an ordinary placeholder after Enter for $name', async ({ initial, editor, hidden }) => {
  const f = recordedSession('qoder', size);
  const mail = recordedMailbox(f.session);
  const id = mail.send();
  f.bytes(initial);
  await f.session.snapshot();
  f.observed.write = data => f.bytes(data === '\r' ? cursorFrame(editor, hidden) :
    cursorFrame(normal + batch.line + (hidden ? draftCaret : '') + reset, hidden, batch.line.length + 4));
  await runRecordedInput(mail.tick);
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state).toBe('nudged');
  const meta = { messageIds: [id], count: 1 };
  expect(mail.audits).toContainEqual({ action: 'nudge-typed', meta });
  expect(mail.audits).toContainEqual({ action: 'nudge-submitted', meta });
  expect(mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta }]);
});

it.each([
  ['suggestion with its painted caret and the hidden terminal cursor parked', idleSuggestion(hint), true],
  ['suggestion under the visible terminal cursor', frame(grey + hint + reset), false],
  ['placeholder', frame(placeholder), true],
  ['typed draft', frame(normal + hint + reset), false],
  ['typed prefix followed by a suggestion', frame(normal + 'My ' + reset + grey + hint + reset), false],
  ['typed space within a suggestion', frame(suggestion('List') + normal + ' ' + reset + grey + 'colours' + reset, size.cols, { hidden: true }), false],
  ['visible cursor elsewhere', frame(suggestion(hint), 12), false],
  ['hidden cursor without a painted caret', frame(grey + hint + reset, 120, { hidden: true }), false],
  ['personal draft on the next row', frame(suggestion(hint), size.cols, { hidden: true, extra: normal + 'my line' + reset }), false],
  ['running turn', frame(suggestion(hint), size.cols, { hidden: true, busy: true }), false],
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
    f.bytes(_name === 'suggestion' ? idleSuggestion(hint) : frame(initial));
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

it.each([
  ['placeholder', false], ['placeholder', true], ['suggestion', false], ['suggestion', true],
  ['suggestion spelling the body', true], ['scheduled suggestion', true],
] as const)('withholds Enter and preserves viewer input without a repaint over a %s (viewer Enter: %s)', async (kind, viewerEnter) => {
  const f = recordedSession('qoder', size);
  const mail = recordedMailbox(f.session);
  const scheduled = kind === 'scheduled suggestion';
  const body = scheduled ? 'scheduled reminder' : batch.line;
  const id = scheduled ? undefined : mail.send();
  f.bytes(kind === 'placeholder' ? frame(placeholder) : idleSuggestion(kind === 'suggestion spelling the body' ? body : hint));
  await f.session.snapshot();
  const keys = viewerEnter ? ['m', '\r'] : ['m'];
  const people: Promise<string>[] = [];
  const submitted: string[] = [];
  let editor = '';
  // The PTY accepts every byte into the editor but emits no output, even after Enter.
  f.observed.write = data => {
    if (data === '\r') {
      submitted.push(editor);
      editor = '';
    } else {
      editor += data;
      if (data === body) {
        for (const key of keys) people.push(f.session.write(key, { humanInput: true }));
      }
    }
  };
  const delivery = scheduled ? await mail.due() : await mail.tick();
  await Promise.all(people);
  expect(f.writes).toEqual([body, ...keys]);
  expect(submitted).toEqual(viewerEnter ? [body + 'm'] : []);
  expect(editor).toBe(viewerEnter ? '' : body + 'm');
  if (scheduled) {
    expect(delivery).toMatchObject({ outcome: 'aborted', reason: 'other-input-arrived' });
    expect(mail.audits).toEqual([]);
  } else {
    expect(mail.mailbox.inbox(f.session.id, { markRead: false })).toMatchObject([{ id, state: 'waiting' }]);
    expect(mail.audits).toContainEqual({ action: 'nudge-expired', meta: { messageIds: [id], count: 1, reason: 'other-input-arrived' } });
    expect(mail.deliveryOutcomes).toEqual([]);
  }
});

it.each(['placeholder', 'suggestion'])('records an unconfirmed nudge when the typed draft persists over a %s', async kind => {
  const f = recordedSession('qoder', size);
  const mail = recordedMailbox(f.session);
  const id = mail.send();
  f.bytes(kind === 'placeholder' ? frame(placeholder) : idleSuggestion(hint));
  await f.session.snapshot();
  f.observed.write = data => {
    if (data === batch.line) f.bytes(frame(normal + batch.line + reset, batch.line.length + 4));
  };
  // A slow confirmation drain can defer the retry or its audit to the next scan.
  await eventually(async () => {
    await mail.tick();
    return mail.audits.some(entry => entry.action === 'nudge-unconfirmed');
  });
  expect(f.writes).toEqual([batch.line, '\r', '\r']);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })).toMatchObject([{ id, state: 'waiting' }]);
  const meta = { messageIds: [id], count: 1 };
  expect(mail.audits).toContainEqual({ action: 'nudge-retried', meta });
  expect(mail.deliveryOutcomes).toEqual([{ action: 'nudge-unconfirmed', meta }]);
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

it.each([
  ['ordinary placeholder to a focused suggestion', frame(placeholder), idleSuggestion(hint)],
  ['suggestion to a different focused suggestion', idleSuggestion(hint), idleSuggestion(hint + ' now')],
  ['wrapped suggestion to a changed continuation', wrappedFrame(suggestion(head), [hintRow(middle)]),
    wrappedFrame(suggestion(head), [hintRow(tail)])],
  ['ordinary placeholder to a wrapped placeholder', frame(placeholder),
    wrappedFrame(caret + ' ' + reset + hintRow(' Type your message'), [hintRow(' or @path/to/file')])],
  ['suggestion to a wrapped placeholder', idleSuggestion(hint),
    wrappedFrame(caret + ' ' + reset + hintRow(' Type your message'), [hintRow(' or @path/to/file')])],
])('holds Enter through a repaint from %s', async (_name, initial, next) => {
  const dimensions = _name === 'wrapped suggestion to a changed continuation' ? narrow : size;
  const f = recordedSession('qoder', dimensions);
  const parked = `\x1b[${dimensions.rows};${dimensions.cols}H\x1b[?25l`;
  f.bytes(initial + parked);
  await f.session.snapshot();
  f.observed.write = data => { if (data === batch.line) f.bytes(next + parked); };
  await f.deliver();
  expect(f.writes).toEqual([batch.line]);
});

it.each([{ count: 2, rest: [hintRow(middle)] }, { count: 3, rest: [hintRow(middle), hintRow(tail)] }])(
  'replaces all $count rows of a suggestion and submits the complete nudge', async ({ rest }) => {
    const f = recordedSession('qoder', narrow);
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
    await runRecordedInput(async () => {
      const mail = recordedMailbox(f.session);
      const id = mail.send();
      await mail.tick();
      expect(f.writes).toEqual([batch.line, '\r']);
      // The next single-row repaint confirms the submit.
      expect(mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state).toBe('waiting');
      f.bytes(frame(placeholder, 4, { cols: narrow.cols }));
      await f.session.snapshot();
      await mail.tick();
      expect(mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state).toBe('nudged');
      expect(mail.audits).toContainEqual({ action: 'nudge', meta: { messageIds: [id], count: 1 } });
    });
    expect(f.writes).toEqual([batch.line, '\r']);
    expect(submitted).toEqual([batch.line]);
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

it.each(['mail over a placeholder', 'mail over a suggestion', 'schedule over a suggestion'])(
  'clears the exact echoed body before viewer keys for %s', async path => {
    const f = recordedSession('qoder', size);
    const mail = recordedMailbox(f.session);
    const isPlaceholder = path === 'mail over a placeholder';
    const scheduled = path === 'schedule over a suggestion';
    const body = scheduled ? 'scheduled reminder' : batch.line;
    f.bytes(isPlaceholder ? frame(placeholder) : idleSuggestion(hint));
    await f.session.snapshot();
    const keys = ['m', '\r', '\x1b', '\x03'];
    const people: Promise<string>[] = [];
    const submitted: string[] = [];
    let editor = '';
    f.observed.write = data => {
      if (data === body) {
        editor = body;
        f.bytes(isPlaceholder ? frame(normal + body + reset, body.length + 4) :
          frame(normal + body + draftCaret + reset, size.cols, { hidden: true }));
        for (const key of keys) people.push(f.session['renderer'].flush().then(() => f.session.write(key, { humanInput: true })));
      } else if (data === '\x15') {
        editor = '';
      } else if (data === '\r') {
        submitted.push(editor);
        editor = '';
        f.bytes(frame(placeholder));
      } else {
        editor += data;
      }
    };
    const delivery = scheduled ? await mail.due() : await f.deliver();
    await Promise.all(people);
    expect(people).toHaveLength(keys.length);
    expect(f.writes).toEqual([body, '\x15', ...keys]);
    expect(submitted).toEqual(['m']);
    expect(delivery).toMatchObject({ outcome: scheduled ? 'aborted' : 'wait', reason: 'other-input-arrived' });
  },
);

const fieldCaret = '\x1b[38;2;0;0;0;48;2;238;238;235m';

it.each([
  ['placeholder', 'suggestion', suggestion(hint), '', false],
  ['suggestion', 'suggestion', suggestion(hint), '', false],
  ['placeholder', 'placeholder', placeholder, '', false],
  ['suggestion', 'placeholder', placeholder, '', false],
  ['suggestion', 'wrapped suggestion', suggestion(head), '   ' + hintRow(middle), false],
  ['suggestion', 'wrapped placeholder', caret + ' ' + reset + hintRow(' Type your message'), '    ' + hintRow('or @path/to/file'), false],
] as const)('rechecks a %s paste when a %s lingers beside a focused field', async (initial, _hint, editor, extra, enter) => {
  const f = recordedSession('qoder', size);
  f.bytes(initial === 'placeholder' ? frame(placeholder) : idleSuggestion(hint));
  await f.session.snapshot();
  const nameField = ' Session name: ' + fieldCaret + 'A' + reset + 'da\r\n';
  f.observed.write = data => {
    if (data === batch.line) f.bytes(frame(editor, size.cols, { hidden: true, extra })
      .replace(' ▪ Example reply.', nameField + ' ▪ Example reply.') + '\x1b[12;120H');
  };
  await f.deliver();
  expect(f.writes).toEqual(enter ? [batch.line, '\r'] : [batch.line]);
});

it.each([
  ['single caret', '', true],
  ['second caret in the name field', ' Session name: ' + fieldCaret + 'A' + reset + 'da\r\n', false],
  ['underlined name field', ' Session name: \x1b[4mAda' + reset + '\r\n', false],
  ['highlighted choice', ' Select: \x1b[7mContinue' + reset + '\r\n', false],
  ['numbered menu', ' ❯ 1. Continue\r\n   2. Cancel\r\n', false],
] as const)('checks the entire viewport for focus: %s', async (_name, field, ready) => {
  const f = recordedSession('qoder', size);
  f.bytes(idleSuggestion(hint).replace(' ▪ Example reply.', field + ' ▪ Example reply.') + '\x1b[12;120H\x1b[?25l');
  await f.session.snapshot();
  let now = f.session.lastChangeAt() + NUDGE_QUIET_MS;
  const mail = recordedMailbox(f.session, () => now);
  const id = mail.send();
  const state = f.session.nudgeState(now, undefined, true);
  expect(state.ready).toBe(ready);
  await mail.tick();
  expect(f.writes).toEqual(ready ? [batch.line] : []);
  if (_name === 'numbered menu') {
    expect(state.reason).toBe('prompt');
  } else if (!ready) {
    expect(state.reason).toBe('input-box-not-found');
    now += NUDGE_QUIET_MS;
    await mail.tick();
    await mail.tick();
    expect(mail.audits).toEqual([{ action: 'nudge-held', meta: { reason: 'input-box-not-found', messageIds: [id], count: 1 } }]);
  }
});

it.each(['placeholder', 'suggestion'])('uses the ordinary submit decision after pasting over a %s', async kind => {
  const f = recordedSession('qoder', size);
  f.bytes(kind === 'placeholder' ? frame(placeholder) : idleSuggestion(hint));
  await f.session.snapshot();
  f.observed.write = data => f.bytes(data === '\r' ? frame(placeholder) :
    frame(normal + batch.line + reset, batch.line.length + 4)
      .replace(' ▪ Example reply.', ' Session name: ' + fieldCaret + 'A' + reset + 'da'));
  expect(await runRecordedInput(f.deliver)).toMatchObject({ outcome: 'sent' });
  expect(f.writes).toEqual([batch.line, '\r']);
});

it.each([
  ['caret on a trailing space beyond the footer', '\x1b[11;110H' + fieldCaret + ' ' + reset + '\x1b[12;120H'],
  ['terminal cursor on a blank row above the bottom', '\x1b[11;120H'],
  ['terminal cursor at the first letter', '\x1b[6;4H'],
  ['visible terminal cursor with a painted caret', '\x1b[6;4H\x1b[?25h'],
])('records a hold for a %s', async (_name, overlay) => {
  const f = recordedSession('qoder', size);
  f.bytes(idleSuggestion(hint) + overlay);
  await f.session.snapshot();
  let now = f.session.lastChangeAt() + NUDGE_QUIET_MS;
  const mail = recordedMailbox(f.session, () => now);
  const id = mail.send();
  await mail.tick();
  now += NUDGE_QUIET_MS;
  await mail.tick();
  expect(f.writes).toEqual([]);
  expect(mail.audits).toEqual([{ action: 'nudge-held', meta: { reason: 'input-box-not-found', messageIds: [id], count: 1 } }]);
});
