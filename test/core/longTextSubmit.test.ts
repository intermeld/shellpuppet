import { afterEach, expect, it, vi } from 'vitest';
import { readGrokInput } from '../../src/agents/grok/nudge.js';
import { matchProseRows } from '../../src/agents/nudgeReading.js';
import { submitOutcome } from '../../src/core/session.js';
import { barFrame, colours, ink, mimoControls, question } from '../fixtures/opencodeMimoFrames.js';
import { grokBox, paragraphs, qoderBox, welcome } from '../fixtures/longTextFrames.js';
import { recordedSession, runRecordedInput } from '../integration/recorded-nudge.js';

type Agent = 'opencode' | 'mimo' | 'grok' | 'qoder';
const label = '[Pasted ~1 lines]';
const prose = (length: number) => ('Describe the garden in spring. ' +
  'Each bed contains a different mixture of herbs and flowers. '.repeat(length / 50 + 1)).slice(0, length - 1) + '.';

function box(agent: Agent, pieces = [''], marker = '>', cols = 80) {
  if (agent === 'opencode' || agent === 'mimo') {
    return barFrame(agent, { cols, body: pieces, after: ['  Extra status'] }).bytes;
  }
  const edge = ink('149;148;144', '─'.repeat(cols));
  const rule = '─'.repeat(cols - 6);
  const rows = agent === 'grok'
    ? ['  ┌' + rule + '┐', ...pieces.map((piece, i) =>
      (i ? '  │   ' : '  │ ' + marker + ' ') + piece.padEnd(cols - 9) + '│'), '  └' + rule + '┘']
    : [edge, ...pieces.map((piece, i) => (i ? '   ' : ' > ') + (piece ? ink('238;238;235', piece) :
      ink('149;149;143', '  Type your message or @path/to/file'))), edge];
  const x = (agent === 'grok' ? 6 : 3) + pieces.at(-1)!.length;
  return '\x1b[2J\x1b[H' + [...rows, '  Extra status'].join('\r\n') + '\x1b[' + (pieces.length + 1) + ';' + (x + 1) + 'H';
}

afterEach(() => { vi.restoreAllMocks(); });

async function launcher(agent: Agent, draft: string, before = box(agent), cols = 80, rows = 24) {
  const f = recordedSession(agent, { cols, rows, command: 'pwsh', shell: true });
  f.bytes('\x1b[?2004h' + before);
  await f.session['renderer'].flush();
  f.session['lastChange'] = Date.now() - 5_000;
  f.observed.write = data => f.bytes(data === '\r' ? before : draft);
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const submit = (body: string, tick?: (ms: number) => void | Promise<void>, submitMode: 'auto' | 'on' = 'auto') => {
    vi.spyOn(f.session, 'pauseSubmit').mockImplementation(ms => {
      now += ms;
      return Promise.resolve(tick?.(now));
    });
    return f.session.writeWithResult(body, { submitMode });
  };
  return { ...f, submit };
}

// A repaint during the wait exercises an earlier guard. Arrange the change
// only after the reader has returned its settled result to the writer.
function afterDraft(f: Awaited<ReturnType<typeof launcher>>, change: (guarded: boolean) => void) {
  const wait = f.session['waitForTypedDraft'].bind(f.session);
  const target = f.session as unknown as { waitForTypedDraft: typeof wait };
  vi.spyOn(target, 'waitForTypedDraft').mockImplementation(async (...args) => {
    const seen = await wait(...args);
    if (seen) change(typeof seen === 'object');
    return seen;
  });
}

for (const agent of ['opencode', 'mimo'] as const) {
  it.each([
    { body: prose(2100), shown: label, mode: 'auto' },
    { body: prose(3900) + '\r\n\nMore', shown: '[Pasted ~3 lines]', mode: 'on' },
  ] as const)(agent + ' submits a fresh line count once ($mode)', async ({ body, shown, mode }) => {
    const f = await launcher(agent, box(agent, [shown]));
    await f.submit(body, undefined, mode);
    expect(f.writes).toEqual(['\x1b[200~' + body + '\x1b[201~', '\r']);
  });

  it.each([0, 1, 2])(agent + ' checks the space after a label (%i)', async spaces => {
    const displayed = label + ' '.repeat(spaces);
    const f = await launcher(agent, box(agent, [displayed], '>', 120), box(agent, [''], '>', 120), 120, 34);
    await f.submit(prose(1200));
    expect(f.writes.filter(data => data === '\r')).toHaveLength(spaces <= 1 ? 1 : 0);
  });

  it.each([1, 2])(agent + ' checks uncoloured spaces up to the caret (%i)', async spaces => {
    const f = await launcher(agent, barFrame(agent, { cols: 80, body: label, x: 5 + spaces + label.length }).bytes);
    await f.submit(prose(1200));
    expect(f.writes.includes('\r')).toBe(spaces === 1);
  });

  it.each(['   ', '\t'])(agent + ' refuses extra whitespace beside the paste label (%#)', async suffix => {
    // The label ends at column 22. A tab moves to column 24.
    const f = await launcher(agent, barFrame(agent, { cols: 80, body: label + suffix,
      x: suffix === '\t' ? 24 : undefined }).bytes);
    await f.submit(prose(1200));
    expect(f.writes).not.toContain('\r');
  });

  it(agent + ' cannot prove a hidden tab by counting lines', async () => {
    const f = await launcher(agent, box(agent, [label]));
    await f.submit(prose(1200) + '\tExtra');
    expect(f.writes).not.toContain('\r');
  });

  it(agent + ' keeps the last typed space in visible prose', async () => {
    const body = prose(440) + ' ';
    const f = await launcher(agent, box(agent, wrap(body, 71)));
    await f.submit(body);
    expect(f.writes).toEqual([body, '\r']);
  });

  it(agent + ' recognises a centred paste with one space after the label', async () => {
    const draw = (body: string) => barFrame(agent, { cols: 120, indent: 23, end: 98, body,
      prior: Array<string>(16).fill(''), x: 26 + body.length + Number(!!body) }).bytes;
    const f = await launcher(agent, draw(label), draw(''), 120, 34);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000);
    f.observed.write = () => f.bytes(draw(label));
    await f.submit(prose(1200));
    expect(f.session['renderer'].cursor).toEqual({ x: 44, y: 17 });
    expect(f.writes.filter(write => write === '\r')).toHaveLength(1);
  });

  it.each([label + ' is a label.', 'Explain ' + label + ' here.', 'A note about ' + label])(
    agent + ' submits literal prose containing a label (%#)', async body => {
      const f = await launcher(agent, box(agent, [body]));
      await f.submit(body);
      expect(f.writes).toEqual([body, '\r']);
    });

  it.each([1, 3])(agent + ' withholds a literal line label followed by a space (%i)', async count => {
    const body = '[Pasted ~' + count + ' lines] ';
    const f = await launcher(agent, box(agent, [body]));
    await f.submit(body);
    expect(f.writes).toEqual([body]);
  });

  it(agent + ' ignores label text within a sentence in the transcript', async () => {
    const before = barFrame(agent, { cols: 80, prior: ['  ┃  An example ' + label + ' here.', ''] }).bytes;
    const f = await launcher(agent, box(agent, [label]), before);
    await f.submit(prose(1200));
    expect(f.writes.at(-1)).toBe('\r');
  });

  it(agent + ' refuses an earlier labelled user turn with a timestamp', async () => {
    const before = barFrame(agent, { cols: 80, prior: ['     > ' + label + '     10:02', ''] }).bytes;
    const f = await launcher(agent, box(agent, [label]), before);
    await f.submit(prose(1200));
    expect(f.writes).not.toContain('\r');
  });

  it.each([[label + ' notes'], ['notes ' + label], [label + label], [label, label], [label, 'notes'],
    ['[Pasted ~2 lines]'], ['[Pasted ~0 lines]'], ['[Pasted 1 lines]']])(
    agent + ' refuses a mixed or inaccurate paste label (%#)', async (...pieces) => {
      const f = await launcher(agent, box(agent, pieces));
      expect(submitOutcome(await f.submit(prose(2100)))).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
      expect(f.writes).not.toContain('\r');
    });

  it.each(['prior', 'occupied', 'caret', 'edit', 'question', 'click', 'unsettled', 'unframed'] as const)(
    agent + ' withholds Enter when the paste proof fails (%s)', async state => {
      const before = barFrame(agent, { cols: 80, body: state === 'occupied' ? label : '',
        prior: state === 'prior' ? ['  ┃', '  ┃  ' + label, '  ┃', ''] : undefined }).bytes;
      const draft = barFrame(agent, { cols: 80, body: state === 'edit' ? label + '!' : label,
        x: state === 'caret' ? 6 : undefined, after: state === 'question' ? question : undefined }).bytes;
      const f = await launcher(agent, draft, before);
      if (state === 'unsettled') f.session['lastChange'] = Date.now();
      if (state === 'unframed') f.bytes('\x1b[?2004l');
      let click: Promise<unknown> | undefined;
      await f.submit(prose(2100), ms => {
        if (ms !== 100) return;
        if (state === 'click') click = f.session.write('\x1b[<0;3;2M', { terminalReport: true });
      });
      await click;
      expect(f.writes).not.toContain('\r');
      if (state === 'occupied') expect(f.writes).toEqual([]);
    });

  it(agent + ' refuses a label if a click is already queued when typing starts', async () => {
    const f = await launcher(agent, box(agent, [label]));
    const pending = f.submit(prose(2100));
    const click = f.session.write('\x1b[<0;3;2M', { terminalReport: true });
    await Promise.all([pending, click]);
    expect(f.writes).not.toContain('\r');
  });
}

// These editors break at different words even at the same terminal width.
function wrap(body: string, width: number) {
  const rows: string[] = [];
  while (body.length > width) {
    const end = body.lastIndexOf(' ', width);
    if (end < 1) throw new Error('Expected a word break');
    rows.push(body.slice(0, end));
    body = body.slice(end + 1);
  }
  return [...rows, body];
}

it.each([
  { length: 142, rows: 2, busy: false, repaint: false, mode: 'on' },
  { length: 140, rows: 2, busy: true, repaint: false, mode: 'on' },
  { length: 264, rows: 4, busy: true, repaint: true, mode: 'on' },
  { length: 264, rows: 4, busy: true, repaint: true, mode: 'auto' },
] as const)('submits $length visible characters in OpenCode ($mode, busy $busy, repaint $repaint)', async ({ length, rows, busy, repaint, mode }) => {
  const body = prose(length);
  const pieces = wrap(body, 87);
  expect(pieces).toHaveLength(rows);
  const draw = (text: string[], tick = 0) => barFrame('opencode', {
    cols: 96, body: text, busy, prior: ['    Answer ' + tick, ''],
  }).bytes;
  const f = await launcher('opencode', draw(pieces), draw(['']), 96, 30);
  const result = await f.submit(body, ms => {
    if (f.writes.includes('\r')) return;
    if (ms === 50) expect(f.session.nudgeReadyWithLine(body)).toBe(true);
    if (repaint) f.bytes(draw(pieces, ms));
  }, mode);
  expect(submitOutcome(result).outcome).not.toBe('withheld');
  expect(f.writes).toEqual([body, '\r']);
});

for (const [cols, rows] of [[110, 30], [80, 24]] as const) {
  const draw = (body: string, tick = 0) => barFrame('mimo', { cols, body: wrap(body, cols - 9),
    prior: ['    Answer ' + tick, ''], ...mimoControls(cols, undefined, tick) }).bytes;

  it.each([60, 140])('submits %i characters in busy MiMo with usage at ' + cols + ' columns', async length => {
    const body = prose(length);
    const f = await launcher('mimo', draw(body), draw(''), cols, rows);
    await f.submit(body, ms => {
      if (!f.writes.includes('\r')) f.bytes(draw(body, ms / 50));
    }, 'on');
    expect(f.writes).toEqual([body, '\r']);
  });

  it('does not append a second text to a busy MiMo draft at ' + cols + ' columns', async () => {
    const body = prose(140);
    const f = await launcher('mimo', draw(prose(60) + body), draw(prose(60)), cols, rows);
    const result = await f.submit(body, undefined, 'on');
    expect.soft(f.writes).toEqual([]);
    expect(result).toMatchObject({ submitted: false, writeWithheld: 'draft',
      message: 'The input box already contains another draft. No text was written.' });
  });
}

for (const agent of ['opencode', 'mimo'] as const) {
  for (const busy of [false, true]) {
    const state = agent + (busy ? ' busy' : ' idle');
    const line = 'Review the sample';
    const numbered = ['  ┃  Please fix these two things:', '  ┃', '  ┃  1. First thing', '  ┃  2. Second thing'];
    const answer = ['', '     Working on the first fix.', ''];
    const tool = ['  ┃  quoted output', '  ┃  △ note', '  ┃  a  b'];
    const permission = ['  ┃  △ Permission required', '  ┃   Allow once   Reject'];
    const quoted = ['  ┃  Explain this:', ...permission];
    const marked = ['  ┃  △ Share this note?', '  \x1b[36m┃\x1b[0m  Proceed    \x1b[46mCancel\x1b[0m'];
    const draw = (body: string, prior: string[]) => barFrame(agent, { cols: 80, busy, body, prior }).bytes;

    it.each([
      { name: 'list with reply', prior: [...numbered, ...answer] },
      { name: 'turn awaiting a reply', prior: [...numbered, ''] },
      { name: 'turn touching the top gutter', prior: numbered },
      { name: 'tool output', prior: [...tool, ''] },
      { name: 'quoted permission', prior: [...quoted, ''] },
      { name: 'quoted buttons', prior: [...marked, ''] },
      { name: 'quoted question', prior: [...question, ''] },
    ])(state + ' accepts a line below a previous $name', async ({ prior }) => {
      const f = await launcher(agent, draw(line, prior), draw('', prior));
      await f.submit(line, undefined, 'on');
      expect(f.writes).toEqual([line, '\r']);
    });

    it(state + ' does not type through a standalone permission request', async () => {
      const f = await launcher(agent, draw(line, []), draw('', [...permission, '']));
      await f.submit(line, undefined, 'on');
      expect(f.writes).toEqual([]);
    });

    it.each([
      { name: 'numbered turn and answer', next: [...numbered, ...answer], send: true },
      { name: 'tool drawing columns', next: tool, send: true },
      { name: 'unmarked columns', next: ['  ┃  △ Share this note?', '  ┃  Proceed    Cancel'], send: true },
      { name: 'scrolling tool', old: tool, next: tool.slice(1), send: true },
      { name: 'highlighted tool column', next: ['  ┃  summary', '  ┃  \x1b[7mused\x1b[0m    free'], send: true },
      { name: 'scrolled permission quote', old: quoted, next: permission, send: true },
      { name: 'moving old question', old: question, next: ['   Earlier', ...question], send: true },
      { name: 'partly scrolled quote', old: question, next: question.slice(1), send: true },
      { name: 'live question', next: question, send: false },
      { name: 'second copy of a question', old: question, next: [...question, '', ...question], send: false },
      { name: 'different question with the same keys', old: question,
        next: question.map(row => row.replace('notebook', 'garden')), send: false },
      { name: 'live permission', next: permission, send: false },
      { name: 'button controls', next: ['  ┃  △ Share this note?', '  ┃  Proceed    Cancel', '  ┃  ⇆ choose  enter confirm'], send: false },
      { name: 'permission after a quote', old: quoted, next: [...quoted, '', ...permission], send: false },
      { name: 'highlighted option', next: [...question.slice(0, 4), '  ┃  \x1b[45m2. Large\x1b[0m'], send: false },
      { name: 'newly marked choice', next: marked, send: false },
    ])(state + ' checks $name drawn during the wait', async ({ old = [], next, send }) => {
      const f = await launcher(agent, draw(line, [...old, '']), draw('', [...old, '']));
      let painted = false;
      await f.submit(line, ms => {
        if (ms !== 50) return;
        painted = true;
        f.bytes(draw(line, [...next, '']));
      }, 'on');
      expect(painted).toBe(true);
      expect(f.writes).toEqual(send ? [line, '\r'] : [line]);
    });

    it(state + ' keeps extra input above a blank line in the box', async () => {
      const f = await launcher(agent, barFrame(agent, { cols: 80, busy, prior: numbered,
        body: ['2. Second thing', '', line] }).bytes, draw('', numbered));
      await f.submit(line, undefined, 'on');
      expect(f.writes).toEqual([line]);
    });

    const side = (text: string, row = 2, column = 84) => '\x1b7\x1b[' + row + ';' + column + 'H\x1b[K' + text + '\x1b8';
    const picture = (body: string, prior = [...question, ''], cols = 120, end = 78) =>
      barFrame(agent, { cols, end, busy, body, prior }).bytes;

    it(state + ' ignores sidebar text and width beside a quoted question', async () => {
      const paint = (body: string) => picture(body) + side('SideA');
      for (const text of ['SideA', 'SideB', 'A longer sidebar', 'B', '\x1b[45mSideA\x1b[0m']) {
        const f = await launcher(agent, paint(line), paint(''), 120, 30);
        await f.submit(line, ms => {
          if (ms === 50 && text !== 'SideA') f.bytes(side(text));
        }, 'on');
        expect.soft(f.writes, text).toEqual([line, '\r']);
      }
    });

    it(state + ' ignores the first sidebar paint beside a turn touching the editor', async () => {
      const f = await launcher(agent, picture(line, numbered), picture('', numbered), 120, 30);
      await f.submit(line, ms => {
        if (ms === 50) f.bytes(numbered.map((_, i) => side('Project', i + 1)).join(''));
      }, 'on');
      expect(f.writes).toEqual([line, '\r']);
    });

    it.each(['text', 'selection'])(state + ' holds a changed %s left of a sidebar spanning the question divider', async change => {
      const f = await launcher(agent, picture(line), picture(''), 120, 30);
      await f.submit(line, ms => {
        if (ms !== 50) return;
        const next = [...question, ''];
        if (change === 'text') next[1] = '  ┃  Which garden?';
        else next[4] = '  ┃  \x1b[45m2. Large\x1b[0m';
        f.bytes(picture(line, next) + side('SideB') + side('Files', 3));
      }, 'on');
      expect(f.writes).toEqual([line]);
    });

    it(state + ' keeps a wide glyph starting in the last cell of a quote intact', async () => {
      const paint = (body: string, glyph: string) => picture(body) + side(glyph, 2, 78);
      for (const glyph of ['界', '林']) {
        const f = await launcher(agent, paint(line, '界'), paint('', '界'), 120, 30);
        await f.submit(line, ms => {
          if (ms === 50) f.bytes(paint(line, glyph) + side('Files'));
        }, 'on');
        expect.soft(f.writes, glyph).toEqual(glyph === '界' ? [line, '\r'] : [line]);
      }
    });

    it.each([true, false])(state + ' uses each picture’s own box edge after a resize (wider %s)', async wider => {
      const paint = (body: string) => picture(body) + side('SideA');
      const f = await launcher(agent, paint(line), paint(''), 120, 30);
      await f.submit(line, ms => {
        if (ms !== 50) return;
        const cols = wider ? 140 : 100;
        // Both agents apply the resize in the same turn as the redraw.
        void f.session.resize(cols, 30);
        // On expansion the same characters at column 84 are now inside the quote.
        f.bytes(picture(line, undefined, cols, wider ? 100 : 58) + side('SideA', 2, wider ? 84 : 64));
      }, 'on');
      expect(f.writes).toEqual(wider ? [line] : [line, '\r']);
    });

    it.each(['visible', 'folded', 'inside'])(state + ' checks the first sidebar paint (%s)', async kind => {
      const folded = kind === 'folded';
      const body = folded ? prose(1200) : line;
      const frame = (text: string) => barFrame(agent, { cols: 120, end: 78, busy, body: text }).bytes;
      const f = await launcher(agent, frame(folded ? label : line), frame(''), 120, 30);
      await f.submit(body, ms => {
        if (ms === 50) f.bytes('\x1b7\x1b[4;' + (kind === 'inside' ? 70 : 84) + 'HProject\x1b8');
      }, 'on');
      const typed = folded ? '\x1b[200~' + body + '\x1b[201~' : line;
      expect(f.writes).toEqual(kind === 'inside' || (folded && busy) ? [typed] : [typed, '\r']);
    });
  }

  it(agent + ' checks the running controls again after draining queued output', async () => {
    const line = 'Review the sample';
    const f = await launcher(agent, box(agent, [line]));
    const read = f.session['typedDraftVisible'].bind(f.session);
    const target = f.session as unknown as { typedDraftVisible: typeof read };
    let injected = false;
    afterDraft(f, () => {
      vi.spyOn(target, 'typedDraftVisible').mockImplementationOnce((...args) => {
        const proof = read(...args);
        f.bytes('\x1b7\x1b[8;1H\x1b[2K   esc interrupt\x1b8');
        injected = true;
        return proof;
      });
    });
    await f.submit(line, undefined, 'on');
    expect(injected).toBe(true);
    expect(f.writes).toEqual([line]);
  });

  it(agent + ' keeps the label when the sidebar changes on the same row', async () => {
    const draw = (body: string) => barFrame(agent, { cols: 120, end: 78, body }).bytes +
      '\x1b7\x1b[3;84HProject\x1b[4;84HFiles\x1b[5;84HFolder\x1b8';
    const f = await launcher(agent, draw(label), draw(''), 120, 30);
    afterDraft(f, () => f.bytes('\x1b7\x1b[4;84HNotes\x1b8'));
    await f.submit(prose(1200));
    expect(f.writes.at(-1)).toBe('\r');
  });

  it.each(['poll', 'final drain'])(agent + ' keeps a fresh paste label across a transcript repaint at %s', async when => {
    const body = prose(1200);
    const f = await launcher(agent, box(agent, [label]));
    const repaint = () => f.bytes('\x1b7\x1b[1;1HAnswer growing\x1b8');
    if (when === 'final drain') afterDraft(f, repaint);
    const result = await f.submit(body, ms => {
      if (when === 'poll' && ms === 50) repaint();
    });
    expect(submitOutcome(result)).toEqual({ outcome: 'submitted' });
    expect(f.writes).toEqual(['\x1b[200~' + body + '\x1b[201~', '\r']);
  });

  it(agent + ' ignores the clock and scroll bar while the same scrolled draft stays focused', async () => {
    const body = prose(620);
    const pieces = wrap(body, 71).slice(-5);
    const f = await launcher(agent, box(agent, pieces));
    const tick = (n: number) => f.bytes('\x1b7\x1b[1;80H█\x1b[14;1H' + n + ' seconds\x1b8');
    afterDraft(f, () => tick(200));
    await f.submit(body, tick);
    expect(f.writes).toEqual([body, '\r']);
  });

  it.each(['same text', 'edited', 'suggestion', 'missing edge', 'cursor', 'question', 'permission', 'menu', 'mode',
    'new wording', 'columns', 'buttons', 'bordered list'])(
    agent + ' rechecks a moving conversation box at the final drain (%s)', async change => {
      const body = prose(140);
      const pieces = wrap(body, 71);
      const f = await launcher(agent, box(agent, pieces));
      afterDraft(f, () => {
        const prior = ['    A growing answer', '    Another row', ''];
        if (change === 'question') prior.push(...question, '');
        if (change === 'permission') prior.push('  ┃  △ Permission required', '  ┃  Allow once    Reject', '');
        if (change === 'menu') prior.push('  ┃ /alpha   First', '  ┃ /beta    Second');
        if (change === 'new wording') prior.push(...question.slice(0, 5), '  ┃', '  ┃  ↑↓ choose   enter confirm');
        if (change === 'columns') prior.push('  ┃  △ Share this note?', '  ┃  Proceed    Cancel');
        if (change === 'buttons') prior.push('  ┃  △ Share this note?', '  ┃  \x1b[7mProceed\x1b[0m    Cancel');
        if (change === 'bordered list') prior.push('  ┃ /alpha   First    ┃', '  ┃ /beta    Second   ┃');
        if (['same text', 'new wording', 'columns', 'buttons', 'bordered list'].includes(change)) prior.push('    Unfamiliar status text', '');
        const moved = barFrame(agent, { cols: 80, prior,
          body: change === 'edited' ? [pieces[0]!, pieces[1]! + 'x'] : pieces,
          bodyInk: change === 'suggestion' ? colours.grey : undefined,
          mode: change === 'mode' ? 'Plan · Example' : undefined,
          x: change === 'cursor' ? 5 : undefined }).bytes;
        f.bytes(change === 'missing edge' ? moved.replace('╹', ' ') : moved);
      });
      await f.submit(body);
      expect(f.writes).toEqual(change === 'same text' || change === 'columns' ? [body, '\r'] : [body]);
    });

  it.each(['cursor', 'question', 'broken', 'other text', 'style'])(agent + ' notices a transient %s between paste polls', async change => {
    const draft = box(agent, [label]);
    const f = await launcher(agent, draft);
    await f.submit(prose(1200), async ms => {
      if (ms !== 50) return;
      const altered = barFrame(agent, { cols: 80, body: change === 'other text' ? 'Edited' : label,
        x: change === 'cursor' ? 5 : undefined, after: change === 'question' ? question : undefined,
        bodyInk: change === 'style' ? '120;210;180' : undefined }).bytes;
      f.bytes(change === 'broken' ? altered.replace('╹', ' ') : altered);
      await f.session['renderer'].flush();
      f.bytes(draft);
    });
    expect(f.writes).not.toContain('\r');
  });
}

it.each(['changed', 'cursor', 'hint', 'partial footer', 'torn frame', 'viewer'])(
  'protects a busy wrapped OpenCode draft against a %s', async change => {
    const body = prose(264);
    const pieces = wrap(body, 87);
    const empty = barFrame('opencode', { cols: 96, busy: true }).bytes;
    const draft = barFrame('opencode', { cols: 96, busy: true,
      body: change === 'changed' ? pieces.slice(1) : pieces, x: change === 'cursor' ? 6 : undefined,
      bodyInk: change === 'hint' ? colours.grey : undefined,
      footer: change === 'partial footer' ? '   ⬝⬝⬝⬝⬝⬝⬝⬝ esc interrupt' : undefined }).bytes;
    const f = await launcher('opencode', change === 'torn frame' ? draft.replace('╹', ' ') : draft, empty, 96, 30);
    let viewer: Promise<unknown> | undefined;
    await f.submit(body, ms => {
      if (ms === 100 && change === 'viewer') viewer = f.session.write('x', { humanInput: true });
    }, 'on');
    await viewer;
    expect(f.writes[0]).toBe(body);
    expect(f.writes).not.toContain('\r');
  });

it.each(['ok', 'hidden', 'missing', 'misplaced', 'wrong', 'caret', 'old', 'extra', 'other row', 'prior prose', 'occupied'])(
  'checks a Qoder character label in a ruled editor (%s)', async state => {
    const body = prose(1200);
    const count = '[Pasted Text: 1200 chars]';
    const header = state === 'old' ? [' > ' + count, ' ▪ An earlier reply'] :
      state === 'prior prose' ? [' > Explain ' + count + ' please', ' ▪ An earlier reply'] :
        [...Array<string>(10).fill(''), ink('149;148;144', '─'.repeat(120)), ' Edit Shift+Tab to Change'];
    const before = qoderBox(120, [state === 'occupied' ? 'Draft' : ''], { header });
    const pieces = state === 'extra' ? [count + ' more'] : state === 'other row' ? [count, 'more'] :
      [state === 'wrong' ? '[Pasted Text: 1201 chars]' : count];
    const f = await launcher('qoder', qoderBox(120, pieces, { x: state === 'caret' ? 4 : undefined,
      hidden: state === 'missing' || state === 'misplaced' ? state : state === 'hidden' }), before, 120, 34);
    await f.submit(body);
    expect(f.writes.filter(write => write === '\r')).toHaveLength(['ok', 'hidden', 'prior prose'].includes(state) ? 1 : 0);
    if (state === 'occupied') expect(f.writes).toEqual([]);
  });

it.each([
  { body: prose(1190) + '🌷'.repeat(10), count: 1210, send: true },
  { body: prose(1198) + '🌷🌷', count: 1200, send: false },
  { body: prose(500) + '\n' + prose(500) + '\n' + prose(500), count: 1502, send: true },
  { body: prose(1200) + '\r\nEnd', count: 1205, send: true },
  { body: prose(1200) + '\r\nEnd', count: 1204, send: false },
])('uses the UTF-16 length for a Qoder count of $count', async ({ body, count, send }) => {
  const f = await launcher('qoder', qoderBox(80, ['[Pasted Text: ' + count + ' chars]']), qoderBox(80, ['']));
  await f.submit(body, undefined, 'on');
  expect(f.writes.includes('\r')).toBe(send);
});

it.each(['opencode', 'mimo', 'qoder'] as const)('keeps a literal %s label on the visible draft path', async agent => {
  const body = agent === 'qoder' ? '[Pasted Text: 1200 chars]' : '[Pasted ~3 lines]';
  const draft = box(agent, [body]);
  const f = await launcher(agent, draft);
  f.observed.write = () => f.bytes(draft);
  await f.submit(body);
  expect(f.writes).toEqual([body, '\r', '\r']);
});

it.each(['ordinary', 'reset', 'mixed'])('checks the rule cells around a themed Qoder title (%s)', async state => {
  const body = prose(436);
  const frame = (pieces: string[]) => qoderBox(120, pieces, { title: true, theme: '40;60;90',
    mixed: state === 'mixed', reset: state === 'reset' });
  const f = await launcher('qoder', frame(wrap(body, 114)), frame(['']), 120, 34);
  await f.submit(body, undefined, 'on');
  expect(f.writes.includes('\r')).toBe(state !== 'mixed');
});

it.each(['grok', 'qoder'] as const)('preserves automatic multiline paste framing in %s', async agent => {
  const f = recordedSession(agent, { cols: 80, rows: 24, command: agent === 'qoder' ? 'qodercli' : agent, shell: true });
  f.bytes('\x1b[?2004h' + box(agent));
  await f.session.snapshot();
  const body = prose(1200) + '\nLast row';
  await f.session.writeWithResult(body, { submitMode: 'auto' });
  expect(f.writes).toEqual(['\x1b[200~' + body + '\x1b[201~\r']);
});

it.each(['grok', 'qoder'] as const)('retries the fully visible %s draft once', async agent => {
  const body = prose(436);
  const draft = box(agent, wrap(body, agent === 'grok' ? 71 : 74));
  const f = await launcher(agent, draft);
  f.observed.write = () => f.bytes(draft);
  const result = await f.submit(body);
  expect(f.writes).toEqual([body, '\r', '\r']);
  expect(result.submitRetried).toBe(true);
});

for (const agent of ['opencode', 'mimo', 'grok', 'qoder'] as const) {
  // Each flower and face uses two UTF-16 units and occupies two columns.
  // The fixture can position the caret and the frame independently of xterm.
  const width = agent === 'qoder' ? 74 : agent === 'grok' ? 70 : 71;
  const short = prose(105) + ' 🌷 and 😀 bloom.';
  const long = prose(610) + ' ' + short;
  for (const [layout, body] of [['wrapped', short], ['scrolled', long]] as const) {
    it(agent + ' submits the ' + layout + ' emoji draft once and withholds Enter for a missing flower', async () => {
      expect(Array.from(short)).toHaveLength(120);
      for (const missing of [true, false]) {
        const pieces = wrap(missing ? body.replace('🌷', '') : body, width).slice(-5);
        const f = await launcher(agent, box(agent, pieces));
        const result = await f.submit(body);
        expect(f.writes).toEqual(missing ? [body] : [body, '\r']);
        if (missing) expect(submitOutcome(result)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
      }
    });
  }

  it(agent + ' checks the full emoji and the reported caret in a visible draft', async () => {
    // Reserve the two columns independently of the character count.
    const body = 'Try 👩‍👩‍👦 here';
    for (const columns of [6, 2]) {
      const f = await launcher(agent, box(agent, ['Try ' + 'x'.repeat(columns) + ' here'])
        .replace('x'.repeat(columns), '👩‍👩‍👦'));
      await f.submit(body);
      expect(f.writes).toEqual(columns === 2 ? [body, '\r'] : [body]);
    }
  });

  it(agent + ' does not infer the width of a joined emoji above a scrolled draft', async () => {
    const body = '👩‍👩‍👦 ' + 'a'.repeat(width - 9) + ' ' + prose(610);
    const f = await launcher(agent, box(agent, wrap(body, width).slice(-5)));
    expect(submitOutcome(await f.submit(body))).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
    expect(f.writes).toEqual([body]);
  });
}

it.each(['grok', 'opencode', 'mimo', 'qoder'] as const)('checks the predicted rows of %s without a scroll mark', async agent => {
  const body = prose(1200);
  const width = agent === 'grok' ? 70 : agent === 'qoder' ? 74 : 71;
  const tail = wrap(body, width).slice(-5);
  const f = await launcher(agent, box(agent, tail));
  await f.submit(body);
  expect(f.writes.filter(write => write === '\r')).toHaveLength(1);
});

it.each(['opencode', 'mimo', 'qoder', 'grok'] as const)('keeps a complete %s wrap across a viewer report', async agent => {
  const body = prose(436);
  const pieces = wrap(body, agent === 'qoder' ? 74 : 71);
  const f = await launcher(agent, box(agent, pieces));
  let click: Promise<unknown> | undefined;
  await f.submit(body, ms => {
    if (ms === 100) click = f.session.write('\x1b[<0;3;2M', { terminalReport: true });
  });
  await click;
  expect(f.writes.filter(write => write === '\r')).toHaveLength(1);
});

it.each(['ordinary', 'early break'])('keeps the Grok retry with a full last row at 120 by 24 (%s)', async layout => {
  const pieces = paragraphs([109, 110, 108, 110]);
  // A short word could fit on the preceding row. Both layouts leave the
  // insertion point in the margin immediately before the closing bar.
  if (layout === 'early break') pieces[3] = 'A ' + pieces[3]!.slice(2);
  const body = pieces.join(' ');
  const f = await launcher('grok', welcome(120, 24, pieces), welcome(120, 24, ['']), 120, 24);
  f.observed.write = () => f.bytes(welcome(120, 24, pieces));
  await f.submit(body);
  expect(f.session['renderer'].cursor).toEqual({ x: 116, y: 19 });
  expect(f.writes).toEqual([body, '\r', '\r']);
});

it('withholds a complete Grok draft with the hidden caret parked in the footer', async () => {
  const pieces = paragraphs([109, 110, 108, 110]);
  const body = pieces.join(' ');
  const draft = welcome(120, 24, pieces) + '\x1b[?25l\x1b[23;110H';
  const f = await launcher('grok', draft, welcome(120, 24, ['']), 120, 24);
  await f.submit(body);
  const view = f.session['nudgeView']();
  expect(view.cursor).toEqual({ x: 109, y: 22 });
  expect(view.cursorHidden).toBe(true);
  expect(readGrokInput(view).reason).toBe('cursor');
  expect(f.writes).toEqual([body]);
});

it.each(['clear', 'painting', 'absent', 'same draft', 'other draft', 'question', 'later input'])(
  'checks the OpenCode receipt after a fully visible 440 character message (%s)', async state => {
    const body = prose(440);
    const draw = (pieces: string[]) => barFrame('opencode', { cols: 120, body: pieces }).bytes;
    const start = (pieces: string[]) => barFrame('opencode', { cols: 120, indent: 23, end: 98,
      prior: Array<string>(14).fill(''), body: pieces }).bytes;
    const idle = draw(['']);
    const draft = start(wrap(body, 70));
    const f = await launcher('opencode', draft, start(['']), 120, 34);
    const repaint = '\x1b[2J\x1b[H';
    f.observed.write = data => f.bytes(data !== '\r' ? draft : state === 'clear' ? idle : repaint);
    let click: Promise<unknown> | undefined;
    const result = await f.submit(body, ms => {
      if (ms <= 450 || state === 'absent') return;
      if (state === 'later input' && !click) click = f.session.write('\x1b[<0;3;2M', { terminalReport: true });
      if (state === 'same draft') return f.bytes(draft);
      f.bytes(state === 'other draft' ? draw(['Another request']) : state === 'question' ?
        barFrame('opencode', { cols: 120, after: question }).bytes : idle);
    });
    await click;
    expect(f.writes.filter(write => write === '\r')).toHaveLength(1);
    expect(result.submitted).toBe(['clear', 'painting'].includes(state) ? true : undefined);
    expect(submitOutcome(result, true).outcome).toBe('unconfirmed');
  });

it.each(['exited', 'isKilled', 'programEnded'] as const)('discards a late OpenCode reading when %s', async ended => {
  const f = await launcher('opencode', box('opencode'));
  const session = f.session;
  const target = session as unknown as { waitForSubmitRepaint: (ms: number) => Promise<boolean> };
  const sample = vi.spyOn(target, 'waitForSubmitRepaint')
    .mockImplementationOnce(async () => {
      f.bytes('\x1b[2J\x1b[H');
      await session['renderer'].flush();
      return true;
    })
    .mockImplementationOnce(async () => {
      f.bytes(box('opencode'));
      await session['renderer'].flush();
      vi.spyOn(session, ended, 'get').mockReturnValue(true);
      return true;
    });
  const result = await session['checkTypedSubmission'](prose(440), '\r', session['writeQueueVersion'],
    'box', '', false, null);
  expect(sample).toHaveBeenCalledTimes(2);
  expect(result.submitted).toBeUndefined();
  expect(f.writes).toEqual([]);
});

it('checks the thirteen visible rows after the prompt marker in a tall Grok welcome editor', async () => {
  const pieces = paragraphs([114, 115, 117, 115, 117, 115, 117, 115, 117, 115, 117, 115, 117, 115, 117, 115, 117, 113]);
  const body = pieces.join(' ');
  expect(body).toHaveLength(2100);
  const draft = welcome(129, 34, pieces.slice(-13), '   ▃█████████');
  const f = await launcher('grok', draft, welcome(129, 34, ['']), 129, 34);
  f.observed.write = () => f.bytes(draft);
  await f.submit(body);
  expect(f.session['renderer'].cursor).toEqual({ x: 119, y: 29 });
  expect(f.writes.filter(write => write === '\r')).toHaveLength(1);
});

it.each(['track', 'tail', 'clipped turn', 'changed turn', 'new turn', 'wrong tail', 'cursor', 'no earlier turn', 'no ellipsis'])(
  'checks the ten-row Grok editor with a scroll thumb starting on row two (%s)', async state => {
    const pieces = paragraphs([102, 107, 100, 102, 107, 100, 102, 107, 100, 52]);
    const body = prose(211) + ' ' + pieces.join(' ');
    expect(body).toHaveLength(1200);
    const turn = paragraphs([95, 95, 96, 96, 54]).map((piece, i) => (i ? '       ' : '     > ') + piece);
    const closed = '     Worked for 3s';
    const before = grokBox(120, [''], { above: state === 'no earlier turn' ? [] : [...turn, '', '     A reply', closed, ''],
      below: ['', '  Shift+Tab:mode  │  [unified]'] });
    const preview = [turn[0]!, turn[1]!, turn[2]! + (state === 'no ellipsis' ? '' : ' …')];
    if (state === 'changed turn') preview[1] += 'x';
    if (state === 'new turn') preview[0] = '     > Another request';
    const above = state === 'track' ? [closed, ''] : state === 'tail' ? preview.slice(1) : [closed, '', ...preview];
    if (state === 'wrong tail') pieces[0] = 'X' + pieces[0]!.slice(1);
    const draft = grokBox(120, pieces, { bar: ' ▂████████', above });
    const f = await launcher('grok', draft + (state === 'cursor' ? '\x1b[19;110H' : ''), before, 120, 24);
    await f.submit(body);
    expect(f.writes.filter(write => write === '\r')).toHaveLength(['track', 'tail', 'clipped turn'].includes(state) ? 1 : 0);
  });

it.each(['same', 'blank rows', 'other text', 'new answer', 'absent summary', 'short preview', 'no send'])(
  'recognises a Grok request already shortened before the editor grew (%s)', async state => {
    const turn = paragraphs([95, 95, 96]).map((row, i) => (i ? '       ' : '     > ') + row);
    turn[0] += '     10:23 AM';
    turn[2] += ' …';
    const heading = ['', '  Sample workspace', '', ''];
    const before = grokBox(120, [''], { above: [...heading, '', '', ...turn, '', '', '     Some work', '',
      '     A reply', '', state === 'absent summary' ? '' : '     Worked for 2s', '', ''],
      below: ['  Sample model █░░ 5%', '  Shift+Tab:mode  │  [unified]'] });
    if (state === 'other text') turn[2] = '       Another request …';
    if (state === 'short preview') turn.splice(1, 2, turn[1]! + ' …');
    const above = [...heading, ...turn];
    if (state !== 'same') above.push('', state === 'new answer' ? '     New output' : '');
    const pieces = paragraphs([102, 107, 100, 102, 107, 100, 102, 107, 100, 52]);
    const body = prose(211) + ' ' + pieces.join(' ');
    const draft = grokBox(120, pieces, { bar: ' ▂████████', above,
      below: state === 'no send' ? ['  Sample █░░ 5%', '  Tab:options  │  Alt+Enter:line'] : undefined });
    const f = await launcher('grok', draft, before, 120, 24);
    await f.submit(body);
    expect(f.writes.filter(write => write === '\r')).toHaveLength(['same', 'blank rows'].includes(state) ? 1 : 0);
  });

it.each(['wrap', 'two spaces', 'painted', 'caret', 'hidden', 'misaligned', 'changed', 'question'])(
  'checks a short MiMo start draft over two rows of shortcuts (%s)', async state => {
    const first = paragraphs([54])[0]!;
    const gap = state === 'two spaces' || state === 'painted' ? '  ' : ' ';
    const body = first + gap + 'Done';
    const draw = (empty: boolean) => {
      const footer = ' '.repeat(9) + 'tab change modectrl+p         @ insert     $ examples /';
      const hint = ' '.repeat(state === 'misaligned' ? 23 : 24) + 'settings       item                    commands';
      const pieces = [first + (state === 'painted' ? gap : ''), state === 'changed' ? 'Gone' : 'Done'];
      return barFrame('mimo', { cols: 80, end: 72, indent: 8, prior: Array<string>(9).fill(''),
        body: empty ? [''] : pieces, x: empty ? 11 : state === 'caret' ? 14 : 15, footer,
        after: [hint, ...(!empty && state === 'question' ? question : ['        ● Tip Try a sample', '  Example'])] }).bytes;
    };
    const f = await launcher('mimo', draw(false) + (state === 'hidden' ? '\x1b[?25l' : ''), draw(true));
    await f.submit(body);
    expect(f.writes.includes('\r')).toBe(['wrap', 'two spaces', 'painted'].includes(state));
  });

function followSubmitClock() {
  const start = Date.now() + 2000;
  vi.spyOn(Date, 'now').mockImplementation(() => start + performance.now());
}

it.each(['grey', 'example', 'stars', 'painted', 'typed', 'status', 'extra space'])(
  'checks the MiMo start hint and both margins of a six-row wrap (%s)', async state => {
    const lines = paragraphs([69, 62, 69, 66, 67, 69, 32]);
    const body = lines.join(' ');
    const draw = (empty: boolean, moving = false) => {
      const prior = Array<string>(empty ? 16 : 14).fill('');
      const hint = state === 'example' ? 'Describe a sample project' : 'Type your message... (type / for commands)';
      const pieces = empty ? [hint] : lines.slice(-6).map((line, i) =>
        i < 5 && state === 'painted' ? line + ' ' : !i && state === 'extra space' ? line + '  ' : line);
      const after = Array<string>(34 - prior.length - pieces.length - 5).fill('');
      after[0] = state === 'status' && moving ? '  Select a command' : '  Sample status';
      if (state === 'stars' && moving) after[after.length - 1] = '   ✶';
      return barFrame('mimo', { cols: 120, end: 98, indent: 23, prior, body: pieces, after,
        margin: Array.from({ length: pieces.length + 4 }, (_, i) => ' '.repeat((i * 11 + Number(moving)) % 23) + '✧'),
        starColumns: Array.from({ length: pieces.length + 4 }, (_, i) => 98 + i + Number(moving)),
        bodyInk: empty && state !== 'typed' ? colours.grey : colours.typed,
        x: empty ? 26 : 58, footer: ' '.repeat(24) + 'tab switch mode  ctrl+p settings' }).bytes;
    };
    const f = await launcher('mimo', draw(false), draw(true), 120, 34);
    followSubmitClock();
    f.bytes(draw(true, true));
    await f.session.snapshot();
    await f.submit(body, () => {
      if (f.writes.length === 1) f.bytes(draw(false, true));
    });
    expect(f.writes.filter(write => write === '\r')).toHaveLength(['grey', 'example', 'stars', 'painted'].includes(state) ? 1 : 0);
    if (state === 'typed') expect(f.writes).toEqual([]);
  });

function startPage(pieces: string[], star = '✦', status = 'tab switch mode  ctrl+p settings') {
  const top = pieces.length === 1 ? 16 : 14;
  const prior = Array<string>(top).fill('');
  prior[9] = ' '.repeat(39) + 'Sample editor';
  prior[13] = ' '.repeat(24) + star;
  return barFrame('mimo', { cols: 120, end: 98, indent: 23, prior, body: pieces,
    x: 26 + pieces.at(-1)!.length + Number(pieces[0] === label),
    footer: ' '.repeat(24) + status, after: ['', ' '.repeat(50) + star, '', '  ● Tip Check a sample'] }).bytes;
}

function visibleGarden(mark: string) {
  return [
    'Reply only with ok. Sample 440. Row 1 of the old garden holds lavender and amber ' + mark + '. Row 2 of the quiet',
    'harbour holds copper and cedar. Row 3 of the narrow meadow holds barley and lavender. Row 4 of the sunny',
    'station holds slate and slate. Row 5 of the green kitchen holds cotton and willow ' + mark + '. Row 6 of the broad',
    'valley holds amber and pepper. Row 7 of the cold library holds willow and copper. Row 8 of the bright garden',
    'holds linen and end.',
  ];
}

it.each(['XY', '🌷'])('submits a visible five-row MiMo draft with %s after a reply', async mark => {
  const rows = visibleGarden(mark);
  const body = rows.join(' ');
  const draw = (body: string[]) => barFrame('mimo', { cols: 120, body }).bytes;
  const f = await launcher('mimo', draw(rows), draw(['']), 120, 34);
  await f.submit(body);
  expect(f.writes).toEqual([body, '\r']);
});

it('keeps the usual MiMo Enter retry when the fully visible draft remains', async () => {
  const rows = visibleGarden('XY');
  const body = rows.join(' ');
  const draft = box('mimo', rows, '>', 120);
  const f = await launcher('mimo', draft, box('mimo', [''], '>', 120), 120, 34);
  f.observed.write = () => f.bytes(draft);
  const segment = vi.spyOn(Intl.Segmenter.prototype, 'segment');
  const result = await f.submit(body);
  expect(f.writes).toEqual([body, '\r', '\r']);
  expect(result.submitRetried).toBe(true);
  // Both predictions at the usual width survive the retry.
  expect(segment.mock.calls.filter(([token]) => token === ' Sample')).toHaveLength(1);
  expect(segment.mock.calls.filter(([token]) => token === body)).toHaveLength(1);
});

it.each(['mimo', 'opencode'] as const)('can append to the accepted visible %s draft', async agent => {
  const rows = visibleGarden('XY');
  const body = rows.join(' ');
  const before = box(agent, [''], '>', 120);
  const f = await launcher(agent, box(agent, rows, '>', 120), before, 120, 34);
  await f.session.writeWithResult(body, { submitMode: 'off' });
  await f.session['renderer'].flush();
  const suffix = ' Then stop.';
  rows[rows.length - 1] += suffix;
  f.observed.write = data => f.bytes(data === '\r' ? before : box(agent, rows, '>', 120));
  await f.submit(suffix);
  expect(f.writes).toEqual([body, suffix, '\r']);
});

it.each(['mimo', 'opencode'] as const)('recognises an earlier visible %s draft for nudges and cleanup', async agent => {
  const rows = visibleGarden('XY');
  const body = rows.join(' ');
  const f = await launcher(agent, box(agent, rows, '>', 120), box(agent, [''], '>', 120), 120, 34);
  await f.session.writeWithResult(body, { submitMode: 'off' });
  await f.session['renderer'].flush();
  f.session.checkTypedDraft();
  expect(f.session['typedDraft']?.since).toBeDefined();
  expect(f.session.nudgeReadyWithLine(body)).toBe(true);
  f.session['clearTypedDraft'](body.replace('quiet', 'noisy'), false);
  expect(f.writes).toEqual([body]);
  f.session['clearTypedDraft'](body, false);
  expect(f.writes).toEqual([body, '\x15']);
});

for (const agent of ['mimo', 'opencode'] as const) {
  it.each(['retry', 'stale', 'edited'])(agent + ' checks the whole mail line before acting (%s)', async state => {
    const rows = visibleGarden('XY');
    const line = rows.join(' ');
    const f = recordedSession(agent, { cols: 120, rows: 34 });
    const empty = box(agent, [''], '>', 120);
    f.bytes(empty);
    await f.settle();
    if (state === 'edited') rows[2] = rows[2]!.replace('green', 'white');
    const draft = box(agent, rows, '>', 120);
    f.observed.write = key => f.bytes(key === '\x15' || f.writes.length === 3 ? empty : draft);
    const current = () => state === 'retry' || f.writes.length === 0;
    await runRecordedInput(() => f.session.deliverMailNudge({ line, ids: ['m1'], current },
      () => f.session.lastChangeAt() + 2000));
    expect(f.writes).toEqual(state === 'retry' ? [line, '\r', '\r'] : state === 'stale' ? [line, '\x15'] : [line]);
  });
}

const gardenTail = [
  'lavender and amber. Row 2 of the quiet harbour holds copper and cedar.',
  ' Row 3 of the narrow meadow holds barley and lavender. Row 4 of the',
  'sunny station holds slate and slate. Row 5 of the green kitchen holds',
  'cotton and willow. Row 6 of the broad valley holds amber and pepper.',
  'Row 7 of the cold library holds willow and copper. Row 8 of the',
  'bright garden holds linen and co end.',
];
const gardenBody = 'Reply only with ok. Sample 440. Row 1 of the old garden holds ' +
  gardenTail.map(row => row.trimStart()).join(' ');

it.each([
  ['and cedar.', ' Row'], ['and cedar,', ' Row'], ['X side-by-', 'side'],
  ['a /garden/', 'path'], ['a \\garden\\', 'path'], ['a [plants]', ' Row'],
  ['a (plants)', ' Row'], ['a {plants}', ' Row'],
])('counts the last cell of a MiMo piece ending in %s', async (end, next) => {
  const body = gardenBody.replace('and cedar. Row', end + next);
  const tail = [gardenTail[0]!.replace('and cedar.', end), gardenTail[1]!.replace(' Row', next), ...gardenTail.slice(2)];
  expect(body).toHaveLength(440);
  expect(tail.map(row => row.length)).toEqual([70, 67, 69, 68, 63, 37]);
  const f = await launcher('mimo', startPage(tail), startPage(['']), 120, 34);
  await f.submit(body);
  expect(f.writes).toEqual([body, '\r']);
});

it.each(['word', 'painted word', 'break', 'mixed'])('checks one OpenCode wrap throughout the tail (%s)', async state => {
  const words = wrap(gardenBody, 70).slice(-6);
  const mixed = [...gardenTail.slice(0, 4), gardenTail[4] + ' bright', 'garden holds linen and co end.'];
  const pieces = state === 'mixed' ? mixed : state === 'break' ? gardenTail :
    words.map((row, i) => state === 'painted word' && i < words.length - 1 ? row + ' ' : row);
  const draw = (body: string[]) => barFrame('opencode', { cols: 120, indent: 23, end: 98, body }).bytes;
  const f = await launcher('opencode', draw(pieces), draw(['']), 120, 34);
  await f.submit(gardenBody);
  expect(f.writes).toEqual(state === 'mixed' ? [gardenBody] : [gardenBody, '\r']);
});

it('withholds an earlier MiMo ending even when the word wrap only fits at the end', async () => {
  const visible = ['lavender ' + 'x'.repeat(55), ...['b', 'c', 'd', 'e'].map(letter => letter.repeat(65))];
  const body = ['k'.repeat(61), ...visible, 'q'.repeat(66), ...visible].join(' ');
  // The first lavender fits beside the k's only if its following space is free.
  expect(wrap(body, 70).slice(1, 6)).not.toEqual(visible);
  expect(wrap(body, 70).slice(-5)).toEqual(visible);
  const f = await launcher('mimo', startPage(visible), startPage(['']), 120, 34);
  await f.submit(body);
  expect(f.writes).toEqual([body]);
});

it('withholds a MiMo tail that a draft one row shorter would also show', async () => {
  const row = 'side-by-side ' + 'a'.repeat(51);
  const rows = Array<string>(7).fill(row);
  const shorter = rows.slice(1).join(' ');
  const body = rows.join(' ');
  expect(body.startsWith(shorter)).toBe(true);
  const f = await launcher('mimo', startPage(rows.slice(-6)), startPage(['']), 120, 34);
  await f.submit(body);
  expect(f.writes).toEqual([body]);
});

it('waits for the MiMo pane when only breaks after signs predict a hidden row', async () => {
  const rows = [...'abcdef'].map(letter => letter.repeat(56) + '-');
  const f = await launcher('mimo', startPage(rows.slice(1)), startPage(['']), 120, 34);
  followSubmitClock();
  f.bytes(startPage(['']));
  await f.session['renderer'].flush();
  let waited = false;
  await f.submit(rows.join(''), () => { if (!f.writes.length) waited = true; });
  expect(waited).toBe(true);
  expect(f.writes).toEqual([rows.join(''), '\r']);
});

it('predicts each MiMo layout once across repaints and the receipt', async () => {
  const draft = startPage(gardenTail);
  const f = await launcher('mimo', draft, startPage(['']), 120, 34);
  f.observed.write = () => f.bytes(draft);
  const segment = vi.spyOn(Intl.Segmenter.prototype, 'segment');
  await f.submit(gardenBody);
  expect(f.writes).toEqual([gardenBody, '\r']);
  expect(segment.mock.calls.filter(([token]) => token === ' Sample')).toHaveLength(1);
  expect(segment.mock.calls.filter(([token]) => token === gardenBody)).toHaveLength(1);
});

it('keeps both bar predictions by width without changing the other editors', () => {
  const cache = { body: gardenBody, widths: new Map() };
  const segment = vi.spyOn(Intl.Segmenter.prototype, 'segment');
  for (const width of [70, 71, 70, 71]) {
    expect(matchProseRows(gardenTail, gardenBody, width, undefined, width, cache, 'bar'))
      .toBe(width === 70 ? 'folded' : 'partial');
    expect(matchProseRows(gardenTail, gardenBody, width, undefined, width, cache)).toBe('partial');
  }
  expect(segment.mock.calls.filter(([token]) => token === ' Sample')).toHaveLength(2);
  expect(segment.mock.calls.filter(([token]) => token === gardenBody)).toHaveLength(2);
});

it('breaks bar text after punctuation and Unicode spaces, preserving each sign', () => {
  const signs = '-/\\.,;:!?()[]{}\u00a0\u00ad\u1680\u2010\u202f\u205f\u3000、。！，：？' +
    String.fromCodePoint(...Array.from({ length: 12 }, (_, i) => 0x2000 + i));
  for (const sign of signs) {
    const rows = [...'abcdef'].map(letter => letter.repeat(42) + sign);
    const body = rows.join('');
    expect(matchProseRows(rows.slice(1), body, 50, undefined, 50, undefined, 'bar')).toBe('folded');
    const changed = [rows[1]!.slice(0, -1), ...rows.slice(2)];
    expect(matchProseRows(changed, body, 50, undefined, 50, undefined, 'bar')).not.toBe('folded');
  }
});

it('moves a wide character down if the oversized piece still has only one cell free', () => {
  const tail = ['x'.repeat(49), '界/' + 'b'.repeat(46) + '/', ...[...'cde'].map(c => c.repeat(45) + '/')];
  const body = '.'.repeat(51) + tail.join('');
  expect(matchProseRows(tail, body, 50, undefined, 50, undefined, 'bar')).toBe('folded');
});

it.each(['label', 'wrapped', 'toolbar', 'different wrap', 'changed text'])(
  'checks the inset MiMo editor while stars move (%s)', async state => {
    const lines = paragraphs([69, 62, 69, 66, 67, 69, 32]);
    const body = state === 'label' ? prose(1200) : lines.join(' ');
    const pieces = state === 'label' ? [label] : state === 'different wrap' ? wrap(body, 66).slice(-6) : lines.slice(-6);
    const f = await launcher('mimo', startPage(pieces), startPage(['']), 120, 34);
    followSubmitClock();
    f.bytes(startPage([''], '✧'));
    await f.session.snapshot();
    f.observed.write = () => f.bytes(startPage(pieces));
    await f.submit(body, () => {
      if (f.writes.length === 1) f.bytes(startPage(state === 'changed text' ? [...pieces.slice(0, -1), 'change'] : pieces,
        '✶', state === 'toolbar' ? 'choose an option' : undefined));
    });
    if (state === 'label' || state === 'wrapped') {
      expect(f.session['renderer'].cursor).toEqual(state === 'label' ? { x: 44, y: 17 } : { x: 58, y: 20 });
      expect(f.writes.filter(write => write === '\r')).toHaveLength(1);
    } else expect(f.writes).not.toContain('\r');
  });

it.each(['idle', 'working'])('skips full MiMo screen reads on %s output', async state => {
  const frame = state === 'idle' ? startPage(['']) : barFrame('mimo', { cols: 120, busy: true }).bytes;
  const f = await launcher('mimo', frame, frame, 120, 34);
  const renderer = f.session['renderer'];
  const styled = vi.spyOn(renderer, 'styledLines');
  for (let i = 0; i < 12; i++) {
    f.bytes(frame);
    await renderer.flush();
  }
  expect(styled).not.toHaveBeenCalled();
  expect(f.session['submitPane']).toBeUndefined();
});

it('allows a calm MiMo label after a slow initial flush and a full quiet interval', async () => {
  const empty = startPage(['']);
  const f = await launcher('mimo', startPage([label]), empty, 120, 34);
  followSubmitClock();
  const renderer = f.session['renderer'];
  const flush = renderer.flush.bind(renderer);
  vi.spyOn(renderer, 'flush').mockImplementationOnce(async () => {
    await f.session['pauseSubmit'](1900);
    f.bytes(empty);
    await flush();
  });
  const body = prose(1200);
  let waited = false;
  await f.submit(body, ms => {
    if (!f.writes.length && ms > 2000) waited = true;
  }, 'on');
  expect(waited).toBe(true);
  expect(f.writes).toEqual(['\x1b[200~' + body + '\x1b[201~', '\r']);
});

it('keeps the original MiMo output deadline for later chunks after the quiet wait', async () => {
  const f = recordedSession('mimo', { cols: 120, rows: 34, command: 'pwsh', shell: true });
  const renderer = f.session['renderer'];
  f.bytes(startPage(['']));
  await renderer.flush();
  const body = prose(2400);
  const writtenAt: number[] = [];
  f.observed.write = () => {
    writtenAt.push(performance.now());
    if (writtenAt.length === 1) {
      vi.spyOn(renderer, 'hasPendingWrites', 'get').mockReturnValue(true);
      vi.spyOn(renderer, 'flush').mockReturnValue(new Promise<void>(() => {}));
    }
  };
  await runRecordedInput(() => {
    f.session['lastChange'] = Date.now();
    return f.session.writeWithResult(body, { submitMode: 'on' });
  });
  expect(f.writes.join('')).toBe(body);
  // One second of quiet, the rest of the original two seconds, then just the chunk delay.
  expect(writtenAt).toEqual([1000, 2000, 2008]);
});

it.each(['stars', 'before typing', 'toolbar', 'missing editor'])('checks MiMo repaints between two polls (%s)', async state => {
  const draft = startPage([label]);
  const f = await launcher('mimo', draft, startPage(['']), 120, 34);
  followSubmitClock();
  const paint = async (frame: string) => {
    f.bytes(frame);
    await f.session['renderer'].flush();
  };
  await paint(startPage([''], '✶'));
  const latest = f.session.lastChangeAt();
  let settled = false;
  let moved = false;
  await f.submit(prose(1200), async () => {
    if (!f.writes.length) {
      expect(f.session['submitPane']?.since).toBeGreaterThanOrEqual(latest);
      settled = true;
      if (state === 'before typing') {
        await paint(startPage(['Another draft']));
        expect(f.session.lastChangeAt()).toBeGreaterThan(latest);
        expect(f.session['pasteBaselineQuietMs']()).toBe(0);
      }
      await paint(startPage([''], '✧'));
    } else if (!moved) {
      moved = true;
      await paint(state === 'missing editor' ? '\x1b[2J\x1b[H' :
        startPage([label], '✶', state === 'toolbar' ? 'choose an option' : undefined));
      await paint(draft);
    }
  });
  expect(settled).toBe(true);
  expect(moved).toBe(true);
  expect(f.writes[0]).toBe('\x1b[200~' + prose(1200) + '\x1b[201~');
  expect(f.writes.includes('\r')).toBe(state === 'stars');
  expect(f.session['submitPane']).toBeUndefined();
});

it.each([
  [80, 'short'], [120, 'short'], [120, 'changing status'], [120, 'visible wrap'], [80, 'label'], [120, 'label'],
  [120, 'tail'], [120, 'unsettled tail'], [120, 'question'], [120, 'menu'], [120, 'second tip'],
] as const)('checks the animated MiMo welcome screen at %i columns (%s)', async (cols, state) => {
  const compact = cols === 80;
  const visible = state === 'short' || state === 'changing status' || state === 'visible wrap';
  const tail = state === 'tail' || state === 'unsettled tail';
  const lines = paragraphs([69, 62, 69, 66, 67, 69, 32]);
  const small = [paragraphs([54])[0]!, 'Ready'];
  const whole = state === 'visible wrap' ? lines.slice(-5) : compact ? small : [small.join(' ')];
  const body = visible ? whole.join(' ') : tail ? lines.join(' ') : prose(1200);
  const draft = visible ? whole : tail ? lines.slice(-6) : [label];
  let revision = 0;
  const draw = (pieces: string[], step: number) => {
    const dots = ['\u2800', '\u28ff', '\u2816', '\u28e0', '\u2809'][step]!;
    const tip = ' '.repeat(8 + step) + '● Tip ' + (step % 2 ? 'Try a new sample' : 'See how' + dots + 'plants grow');
    const after = compact ? [' '.repeat(24) + 'settings       item                    commands'] :
      ['', ' '.repeat(36 + step) + dots, '    ✧'];
    if (step === 4 && state === 'question') after.push(...question);
    else if (step === 4 && state === 'menu') after.push('   ● Select an option');
    else after.push(tip);
    // The illustration can cover a space in a row that still matters.
    after.push('  Sample' + (step % 2 ? dots : ' ') + 'status');
    if (state === 'changing status' || state === 'unsettled tail') after.push('  Revision ' + revision++);
    if (state === 'second tip') after.push('  ● Tip ' + (step === 4 ? 'Choose a file' : 'Open a file'));
    return barFrame('mimo', { cols, end: compact ? 72 : 98, indent: compact ? 8 : 23,
      prior: Array<string>(compact ? 8 : 12).fill(''), body: pieces, after,
      footer: compact ? ' '.repeat(9) + 'tab change modectrl+p         @ insert     $ examples /' :
        ' '.repeat(24) + 'tab switch mode  ctrl+p settings' }).bytes;
  };
  const empty = draw([''], 0);
  const f = await launcher('mimo', draw(draft, 2), empty, cols, compact ? 24 : 34);
  followSubmitClock();
  f.bytes(empty);
  await f.session['renderer'].flush();
  let waited = false;
  let checked = false;
  afterDraft(f, () => {
    checked = true;
    f.bytes(draw(draft, 4));
  });
  await f.submit(body, () => {
    if (!f.writes.length) {
      waited = true;
      f.bytes(draw([''], 1));
    } else if (f.writes.length === 1) f.bytes(draw(draft, 3));
  });
  const sent = visible || state === 'label' || state === 'tail';
  const typed = visible || tail ? body : '\x1b[200~' + body + '\x1b[201~';
  expect(f.writes).toEqual(sent ? [typed, '\r'] : [typed]);
  expect(waited).toBe(!visible);
  expect(checked).toBe(state !== 'unsettled tail');
  expect(f.session['submitPane']).toBeUndefined();
});

it.each(['tail', 'label', 'changed key', 'missing letter'])(
  'follows moving dots across the MiMo shortcuts until Enter (%s)', async state => {
    const lines = paragraphs([69, 62, 69, 66, 67, 69, 32]);
    const body = state === 'tail' ? lines.join(' ') : prose(1200);
    const pieces = state === 'tail' ? lines.slice(-6) : [label];
    const draw = (rows: string[], gap: string, key = 'ctrl+p settings') =>
      startPage(rows, '✦', 'tab switch mode  ' + key + gap + '    @ insert item  $ examples  / commands');
    const before = draw([''], '⠈');
    const f = await launcher('mimo', draw(pieces, ' ', 'ctrl+p⠖settings'), before, 120, 34);
    followSubmitClock();
    f.bytes(before);
    await f.session['renderer'].flush();
    let checked = false;
    afterDraft(f, () => {
      checked = true;
      const key = state === 'changed key' ? 'ctrl+k settings' :
        state === 'missing letter' ? 'ctrl+p sett⠖ngs' : 'ctrl+p settings';
      f.bytes(draw(pieces, '⠉', key));
    });
    await f.submit(body, () => {
      if (!f.writes.length) f.bytes(draw([''], '⠉'));
      else if (f.writes.length === 1) f.bytes(draw(pieces, '⠈'));
    });
    expect(checked).toBe(true);
    const typed = state === 'tail' ? body : '\x1b[200~' + body + '\x1b[201~';
    expect(f.writes).toEqual(state === 'tail' || state === 'label' ? [typed, '\r'] : [typed]);
  });

it('shares the MiMo wrap prediction between the initial wait and the scrolled echo', async () => {
  const body = 'a'.repeat(439) + 'z';
  const f = await launcher('mimo', startPage(body.match(/.{1,70}/gu)!.slice(-6)), startPage(['']), 120, 34);
  followSubmitClock();
  f.bytes(startPage([''], '✶'));
  await f.session['renderer'].flush();
  const segment = vi.spyOn(Intl.Segmenter.prototype, 'segment');
  let predictedBeforeTyping = false;
  await f.submit(body, () => {
    if (!f.writes.length) predictedBeforeTyping = segment.mock.calls.some(([token]) => token === body);
  });
  expect(predictedBeforeTyping).toBe(true);
  expect(f.writes).toEqual([body, '\r']);
  expect(segment.mock.calls.filter(([token]) => token === body)).toHaveLength(1);
});

it('ignores a MiMo render that finishes after a failed write', async () => {
  const f = await launcher('mimo', startPage([label]), startPage(['']), 120, 34);
  const renderer = f.session['renderer'];
  let finish!: () => void;
  const rendered = new Promise<void>(resolve => { finish = resolve; });
  f.observed.write = () => {
    vi.spyOn(renderer, 'write').mockReturnValueOnce(rendered);
    f.bytes(startPage([label]));
    throw new Error('Write failed');
  };
  await expect(f.submit(prose(1200))).rejects.toThrow('Write failed');
  const styled = vi.spyOn(renderer, 'styledLines');
  finish();
  await rendered;
  expect(styled).not.toHaveBeenCalled();
  expect(f.session['submitPane']).toBeUndefined();
});

it('stops following the MiMo pane when a draft prevents the write', async () => {
  const f = await launcher('mimo', startPage([label]), startPage(['Another draft']), 120, 34);
  const result = await f.submit(prose(1200));
  expect(result.writeWithheld).toBe('draft');
  expect(f.writes).toEqual([]);
  expect(f.session['submitPane']).toBeUndefined();
});

it.each(['viewer input', 'input failure', 'exit'])('stops following the MiMo pane after %s', async event => {
  const f = await launcher('mimo', startPage([label]), startPage(['']), 120, 34);
  let viewer: Promise<string> | undefined;
  f.observed.write = data => {
    if (data === '!') return;
    expect(f.session['submitPane']).toBeDefined();
    f.bytes(startPage([label]));
    if (event === 'viewer input') viewer = f.session.write('!', { humanInput: true });
    if (event === 'input failure') f.session['inputFailure'] = new Error('Broken pipe');
    if (event === 'exit') f.exit();
  };
  const result = f.submit(prose(1200), undefined, 'on');
  if (event === 'viewer input') {
    expect((await result).submitted).toBe(false);
    await viewer;
    expect(f.writes.at(-1)).toBe('!');
  } else await expect(result).rejects.toThrow(event === 'exit' ? /exited/u : /input pipe/u);
  await f.session['renderer'].flush();
  expect(f.writes).not.toContain('\r');
  expect(f.session['submitPane']).toBeUndefined();
  expect(f.session['proseWrap']).toBeUndefined();
});

it('ignores the first MiMo render callback while the next write owns the pane', async () => {
  const empty = startPage(['']);
  const f = await launcher('mimo', startPage([label]), empty, 120, 34);
  followSubmitClock();
  const renderer = f.session['renderer'];
  let release!: () => void;
  const late = new Promise<void>(resolve => { release = resolve; });
  f.observed.write = data => {
    if (data === 'First') {
      vi.spyOn(renderer, 'write').mockReturnValueOnce(late);
      f.bytes(empty);
    }
    f.bytes(data === '\r' ? empty : startPage([data === 'First' ? data : label]));
  };
  await f.submit('First');
  let checked = false;
  await f.submit(prose(1200), async () => {
    if (checked || f.writes.length !== 3) return;
    await renderer.flush();
    const revision = f.session['submitPane']!.revision;
    const styled = vi.spyOn(renderer, 'styledLines');
    release();
    await late;
    expect(styled).not.toHaveBeenCalled();
    expect(f.session['submitPane']!.revision).toBe(revision);
    checked = true;
  });
  expect(checked).toBe(true);
  expect(f.writes.filter(write => write === '\r')).toHaveLength(2);
});

it.each(['successive', 'queued'])('follows each of two %s MiMo writes separately', async order => {
  const f = await launcher('mimo', startPage([label]), startPage(['']), 120, 34);
  followSubmitClock();
  const panes = new Set<object>();
  f.observed.write = data => {
    const pane = f.session['submitPane'];
    if (data !== '\r' && pane) panes.add(pane);
    f.bytes(startPage([data === '\r' ? '' : data.includes('First') ? 'First' : label]));
  };
  const first = f.submit('First', () => {
    if (panes.size === 2 && f.writes.at(-1) !== '\r') f.bytes(startPage([label], '✧'));
  });
  if (order === 'successive') await first;
  const second = f.session.writeWithResult(prose(1200), { submitMode: 'auto' });
  await Promise.all([first, second]);
  expect(panes.size).toBe(2);
  expect(f.writes.filter(write => write === '\r')).toHaveLength(2);
  expect(f.session['submitPane']).toBeUndefined();
});

for (const [agent, length, width] of [['opencode', 451, 69], ['grok', 458, 65], ['qoder', 436, 76]] as const) {
  const body = prose(length);
  const rows = wrap(body, width);
  it(agent + ' submits every row of wrapped prose', async () => {
    const f = await launcher(agent, box(agent, rows));
    expect((await f.submit(body)).submitApplied).toBe(true);
    expect(f.writes).toEqual([body, '\r']);
  });

  it.each(['letter', 'space', 'prefix', 'extra row'])(
    agent + ' checks all wrapped rows for a changed %s', async change => {
      const edited = [...rows];
      if (change === 'letter') edited[2] = 'X' + edited[2]!.slice(1);
      if (change === 'space') edited[2] = edited[2]!.replace(' ', '  ');
      if (change === 'prefix') edited[0] = 'X' + edited[0]!.slice(1);
      if (change === 'extra row') edited.push('more');
      const f = await launcher(agent, box(agent, edited));
      await f.submit(body);
      expect(f.writes).toEqual([body]);
    });
}

it('keeps the same Qoder proof when the painted rules and text use a different palette', async () => {
  const body = prose(436);
  const themed = (rows?: string[]) => box('qoder', rows)
    .replaceAll('149;148;144', '40;60;90').replaceAll('238;238;235', '80;100;120');
  const f = await launcher('qoder', themed(wrap(body, 76)), themed());
  await f.submit(body);
  expect(f.writes).toEqual([body, '\r']);
});

it('counts visible characters and preserves spaces and hard breaks in the comparison', () => {
  const body = 'a'.repeat(400) + '🌷';
  expect(matchProseRows([body.slice(-201)], body, 220, 'above')).toBe('folded');
  expect(matchProseRows([body.slice(-200)], body, 220, 'above')).toBe('partial');
  expect(matchProseRows(['A longer', 'example'], 'A longer example', 10)).toBe(true);
  expect(matchProseRows(['A longer', 'example'], 'A longer  example', 10)).toBe(false);
  expect(matchProseRows(['A\tlonger', 'example'], 'A\tlonger example', 10)).toBe(false);
  expect(matchProseRows(['A longer', 'example'], 'A\nlonger A longer example', 10, 'above')).toBe(false);
  expect(matchProseRows(['A longer', 'example'], 'A longer\nexample', 10)).toBe(false);
  expect(matchProseRows(['A longer', 'example'], 'A longer\texample', 10)).toBe(false);
  expect(matchProseRows(['A longer', 'example'], 'A longer example', 30)).toBe(false);
  expect(matchProseRows(['A longer', 'example'], ' A longer example', 8, 'full')).toBe(false);
});

it('requires both five rows and 200 characters for an unmarked suffix', () => {
  const complete = paragraphs([40, 40, 40, 40, 40, 40]);
  const body = complete.join(' ');
  expect(matchProseRows(complete.slice(1), body, 40)).toBe('folded');
  expect(matchProseRows(complete.slice(1), body.slice(0, 1) + body.slice(9), 40)).toBe('folded');
  expect(matchProseRows(complete.slice(1), body.slice(0, 1) + body.slice(15), 40)).toBe('partial');
  const short = paragraphs([40, 40, 40, 40, 40, 39]);
  expect(matchProseRows(short.slice(1), short.join(' '), 40)).toBe('partial');
  const four = paragraphs([55, 55, 55, 55, 55]);
  expect(matchProseRows(four.slice(1), four.join(' '), 55)).toBe('partial');
});

it.each(['opencode', 'grok', 'qoder', 'mimo'] as const)(
  'shares one %s wrap between the unsent draft, the wait and the submit check', async agent => {
    const width = agent === 'grok' ? 70 : agent === 'qoder' ? 74 : 71;
    const body = prose(2000) + ' sunflower ' + prose(1989);
    const draft = box(agent, wrap(body, width).slice(-5));
    const f = await launcher(agent, draft);
    // Leave the echo on screen after Enter so the receipt has to read it too.
    f.observed.write = () => f.bytes(draft);
    const check = vi.spyOn(f.session, 'checkTypedDraft');
    const segment = vi.spyOn(Intl.Segmenter.prototype, 'segment');
    await f.submit(body);
    expect(check).toHaveBeenCalled();
    expect(f.writes.filter(write => write === '\r')).toHaveLength(1);
    expect(segment.mock.calls.filter(([token]) => token?.trim() === 'sunflower')).toHaveLength(1);
    expect(f.session['proseWrap']).toBeUndefined();
  });

it('predicts a long wrap once across repeated reads of the same draft', async () => {
  const body = 'a'.repeat(59_999) + 'z';
  const pieces = body.match(/.{1,71}/gu)!.slice(-5);
  const f = await launcher('opencode', box('opencode', pieces));
  const segment = vi.spyOn(Intl.Segmenter.prototype, 'segment');
  await f.submit(body);
  expect(f.writes.filter(write => write === '\r')).toHaveLength(1);
  expect(segment.mock.calls.filter(([token]) => token === body)).toHaveLength(1);
});

it('computes each width once while an ambiguous repeated draft stays withheld', async () => {
  const body = 'a'.repeat(60_000);
  const frame = (width: number) => barFrame('opencode', { cols: 80, end: width + 7,
    body: [...Array<string>(4).fill('a'.repeat(width)), 'a'.repeat(body.length % width)] }).bytes;
  const f = await launcher('opencode', frame(71));
  const segment = vi.spyOn(Intl.Segmenter.prototype, 'segment');
  const result = await f.submit(body, ms => {
    if (ms === 100) f.bytes(frame(70));
    if (ms === 200) f.bytes(frame(71));
  });
  expect(result.message).toContain('in the input box');
  expect(f.writes).not.toContain('\r');
  expect(segment.mock.calls.filter(([token]) => token === body)).toHaveLength(2);
});

it.each(['whole', 'cut', 'distinct ending'])('checks an ambiguous repeated sentence in MiMo (%s)', async state => {
  const sentence = 'Each green plant has a small leaf.';
  expect(sentence).toHaveLength(34);
  const repeat = (count: number) => Array<string>(count).fill(sentence).join(' ');
  const body = repeat(17) + (state === 'distinct ending' ? ' Finished.' : '');
  const lines = wrap(state === 'cut' ? repeat(9) : body, 70).slice(-5);
  expect(lines).toEqual(wrap(body, 70).slice(-5));
  const f = await launcher('mimo', startPage(lines), startPage(['']), 120, 34);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000);
  const result = await f.submit(body);
  if (state === 'distinct ending') expect(f.writes.at(-1)).toBe('\r');
  else {
    expect(result.message).toContain('in the input box');
    expect(f.writes).not.toContain('\r');
  }
});

it.each(['opencode', 'mimo', 'qoder', 'grok'] as const)('requires a settled start for a scrolled %s draft', async agent => {
  const body = prose(1200);
  const width = agent === 'qoder' ? 74 : 71;
  const draft = agent === 'grok' ? grokBox(80, wrap(body, 65).slice(-5), { bar: '  ▄██' }) :
    box(agent, wrap(body, width).slice(-5));
  const f = await launcher(agent, draft);
  f.session['lastChange'] = Date.now();
  const result = await f.submit(body);
  expect(result.message).toContain('in the input box');
  expect(f.writes).not.toContain('\r');
});

it('checks all earlier breaks when the last word also appears in a longer row', () => {
  const repeated = paragraphs([50, 50, 50, 50]);
  const ending = 'Another sam';
  const rows = [...repeated, (ending + 'ple').padEnd(50, '.'), ...repeated, ending];
  expect(wrap(rows.join(' '), 50)).toEqual(rows);
  const visible = rows.slice(-5);
  for (const scroll of [undefined, 'above', 'full'] as const) {
    expect(matchProseRows(visible, rows.join(' '), 50, scroll)).toBe('partial');
  }
  rows[2] = 'X' + rows[2]!.slice(1);
  expect(matchProseRows(visible, rows.join(' '), 50)).toBe('folded');
});

it('does not ignore a control character in the hidden prefix of a Grok draft', async () => {
  const body = 'First\tpart ' + prose(458);
  const f = await launcher('grok', grokBox(80, wrap(body, 65).slice(-5), { bar: '  ▄██' }));
  await f.submit(body);
  expect(f.writes).not.toContain('\r');
});

it.each([458, 1200, 2100, 3900])('recognises a Grok scroll bar for %i characters', async length => {
  const body = prose(length);
  const tail = wrap(body, 65).slice(-5);
  const draft = grokBox(80, tail, { bar: '  ▄██' });
  const f = await launcher('grok', draft);
  f.observed.write = () => f.bytes(draft);
  await f.submit(body);
  expect(f.writes.filter(write => write === '\r')).toHaveLength(1);
  expect(f.session.nudgeReadyWithLine(body)).toBe(false);
});

it('does not retry Enter when a fully visible Grok draft scrolls after the first key', async () => {
  const body = prose(458);
  const rows = wrap(body, 71);
  const f = await launcher('grok', box('grok', rows));
  f.observed.write = data => f.bytes(data === '\r' ? grokBox(80, wrap(body, 65).slice(-5), { bar: ' ▄███' }) : box('grok', rows));
  const result = await f.submit(body);
  expect(f.writes).toEqual([body, '\r']);
  expect(result.submitRetried).toBe(false);
  expect(submitOutcome(result)).toEqual({ outcome: 'unconfirmed' });
});

it.each(['gutter', 'border'])('accepts a shorter Grok viewport with an upwards marker in the %s', async location => {
  const body = prose(458);
  const tail = wrap(body, 65).slice(-3);
  const f = await launcher('grok', location === 'gutter' ? box('grok', tail, '↑') :
    box('grok', tail).replace('──┐', '↑─┐'));
  await f.submit(body);
  expect(f.writes).toEqual([body, '\r']);
});

it.each(['grok', 'opencode', 'mimo', 'qoder'] as const)('explains a matching tail without evidence of scrolling in %s', async agent => {
  const body = prose(458);
  const f = await launcher(agent, box(agent, wrap(body, 65).slice(-4)));
  const result = await f.submit(body);
  expect(f.writes).toEqual([body]);
  expect(submitOutcome(result)).toEqual({ outcome: 'withheld', reason: 'line-not-seen' });
  expect(result.message).toMatch(/in the input box.*Enter was not sent/u);
});

it('refuses a lone short row even with a scroll marker', async () => {
  const body = prose(458);
  const f = await launcher('grok', box('grok', [body.slice(-44)], '↑'));
  expect((await f.submit(body)).message).toMatch(/in the input box.*Enter was not sent/u);
  expect(f.writes).toEqual([body]);
});

it.each(['opencode', 'mimo', 'qoder', 'grok'] as const)('withholds Enter if %s repaints after settling', async agent => {
  const body = prose(2100);
  const draft = agent === 'grok' ? grokBox(80, wrap(body, 65).slice(-5), { bar: '  ▄██' }) :
    box(agent, [agent === 'qoder' ? '[Pasted Text: 2100 chars]' : label]);
  const f = await launcher(agent, draft);
  let settled = false;
  let rechecked = false;
  afterDraft(f, guarded => {
    settled = guarded;
    const read = f.session['typedDraftVisible'].bind(f.session);
    vi.spyOn(f.session as unknown as { typedDraftVisible: typeof read }, 'typedDraftVisible')
      .mockImplementationOnce((...args) => { rechecked = true; return read(...args); });
    f.bytes(draft);
  });
  await f.submit(body);
  expect(settled).toBe(true);
  expect(rechecked).toBe(false);
  expect(f.writes).not.toContain('\r');
});

it('checks the revision again when a paste repaints after the last read', async () => {
  const draft = box('opencode', [label]);
  const f = await launcher('opencode', draft);
  let repainted = false;
  afterDraft(f, () => {
    const read = f.session['typedDraftVisible'].bind(f.session);
    vi.spyOn(f.session as unknown as { typedDraftVisible: typeof read }, 'typedDraftVisible')
      .mockImplementationOnce((...args) => {
        const result = read(...args);
        repainted = result === 'folded';
        f.bytes(draft);
        return result;
      });
  });
  await f.submit(prose(1200));
  expect(repainted).toBe(true);
  expect(f.writes).not.toContain('\r');
});

it.each(['first', 'middle', 'last', 'changed', 'occupied'] as const)(
  'requires an unedited Grok tail in a previously empty box (%s)', async change => {
    const body = prose(458);
    const tail = wrap(body, 65).slice(-5);
    const edited = tail.map((row, i) => i === (change === 'first' ? 0 : change === 'last' ? 4 : 2)
      ? 'X' + row.slice(1) : row);
    const draw = (lines: string[]) => grokBox(80, lines, { bar: '  ▄██' });
    const f = await launcher('grok', draw(change === 'changed' ? tail : edited),
      change === 'occupied' ? box('grok', ['My draft']) : undefined);
    await f.submit(body, ms => {
      if (change === 'changed' && ms === 100) f.bytes(draw(edited));
    });
    expect(f.writes).toEqual(change === 'occupied' ? [] : [body]);
  });

it.each(['  ▄██████████', '▄████████████', '█████████████', '    ███  ████', '    ███      '])(
  'checks the rightmost scroll track on thirteen Grok rows at 129 by 34 (%#)', async bar => {
    const body = prose(2100);
    const tail = wrap(body, 117).slice(-13);
    const f = await launcher('grok', grokBox(129, tail, { bar }), box('grok', [''], '>', 129), 129, 34);
    await f.submit(body);
    expect(f.writes.includes('\r')).toBe(bar.startsWith('  ▄'));
  });

it('does not infer scrolling from five rows at height 24', async () => {
  const body = prose(2100);
  const f = await launcher('grok', grokBox(80, wrap(body, 57).slice(-5)));
  expect((await f.submit(body)).message).toContain('Enter was not sent');
  expect(f.writes).not.toContain('\r');
});

it.each(['opencode', 'mimo', 'qoder', 'grok'] as const)('ignores a late identical repaint of a visible %s wrap', async agent => {
  const body = prose(436);
  const pieces = wrap(body, agent === 'qoder' ? 74 : 71);
  const draft = box(agent, pieces);
  const f = await launcher(agent, draft);
  let ordinary = false;
  afterDraft(f, guarded => {
    ordinary = !guarded;
    f.bytes(draft);
  });
  await f.submit(body);
  expect(ordinary).toBe(true);
  expect(f.writes).toEqual([body, '\r']);
});

it.each(['opencode', 'mimo', 'qoder', 'grok'] as const)('does not count an unknown row towards full height in %s', async agent => {
  const body = prose(2100);
  const count = 24 - (agent === 'qoder' || agent === 'grok' ? 3 : 5);
  const tail = wrap(body, 58).slice(-count);
  const footer = '  Additional information';
  const draft = agent === 'qoder' ? qoderBox(80, tail, { header: [], footer }) :
    agent === 'grok' ? grokBox(80, tail, { above: [], below: [footer] }) :
      barFrame(agent, { cols: 80, body: tail, prior: [], footer }).bytes;
  const f = await launcher(agent, draft);
  expect((await f.submit(body)).message).toContain('in the input box');
  expect(f.writes).not.toContain('\r');
});

it.each([
  ['', '  Sample'.padEnd(69) + '[unified]', ''],
  ['  Sample █░░ 5%', '  Tab:options  │  Alt+Enter:line'],
  ['  Shift+Tab:mode  │  More controls'],
])('recognises a compact Grok footer below the closing edge (%#)', async (...below) => {
  const body = prose(2100);
  const pieces = wrap(body, 58).slice(-(24 - below.length - 2));
  const draft = grokBox(80, pieces, { above: [], below });
  const f = await launcher('grok', draft);
  await f.submit(body);
  expect(f.writes.at(-1)).toBe('\r');
});

for (const layout of ['blank bottom', 'new captions', 'space above', 'short'] as const) {
  it.each(['opencode', 'mimo', 'grok', 'qoder'] as const)(
    'checks the full %s frame with ' + layout, async agent => {
      const body = prose(2100);
      const above = layout === 'space above' ? [''] : [];
      const blank = layout === 'blank bottom' ? 1 : layout === 'short' ? 8 : 0;
      const count = 24 - (agent === 'qoder' ? 3 : agent === 'grok' ? 4 : 5) - blank - above.length;
      const tail = wrap(body, 58).slice(-count);
      const changed = layout === 'new captions';
      const draft = agent === 'qoder' ? qoderBox(80, tail, { header: above,
        footer: changed ? ' Sample · usage ░░░░ 6% · editor' : undefined }) :
        agent === 'grok' ? grokBox(80, tail, { above,
          below: changed ? ['  Sample █░░ 5%', '  Tab:options  │  Alt+Enter:line'] : undefined }) :
          barFrame(agent, { cols: 80, body: tail, prior: above, footer: changed ?
            (agent === 'mimo' ? '   tab cycle mode  ctrl+k options' : '  Example  ctrl+p actions') : undefined }).bytes;
      const f = await launcher(agent, draft);
      await f.submit(body);
      expect(f.writes.includes('\r')).toBe(changed || layout === 'blank bottom');
    });
}

for (const [cols, rows] of [[60, 24], [120, 34], [200, 60], [120, 60]] as const) {
  it.each(['opencode', 'mimo', 'grok', 'qoder'] as const)(
    'checks the full %s box and its footer at ' + cols + ' by ' + rows, async agent => {
      const body = prose(cols * (rows + 2));
      const count = rows - (agent === 'qoder' ? 3 : agent === 'grok' ? 4 : 5);
      const tail = wrap(body, cols - 12).slice(-count);
      const draft = agent === 'qoder' ? qoderBox(cols, tail, { header: [] }) :
        agent === 'grok' ? grokBox(cols, tail, { above: [] }) :
          barFrame(agent, { cols, body: tail, prior: [], footer: agent === 'mimo' ?
            '   tab select mode  ctrl+p settings' : '  Example  ctrl+p commands' }).bytes;
      const f = await launcher(agent, draft, box(agent, [''], '>', cols), cols, rows);
      await f.submit(body);
      expect(f.writes.at(-1)).toBe('\r');
    });
}
