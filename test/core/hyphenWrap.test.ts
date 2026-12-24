import { expect, it } from 'vitest';
import { grok } from '../../src/agents/grok/index.js';
import { muse } from '../../src/agents/muse/index.js';
import { matchesWrappedDraft } from '../../src/agents/nudgeReading.js';
import { submitOutcome } from '../../src/core/session.js';
import { stringWidth } from '../../src/core/stringWidth.js';
import { besidePanel } from '../fixtures/grokPanel.js';
import { recordedSession } from '../integration/recorded-nudge.js';

type Agent = 'muse' | 'grok';

// The same line in the two 80-column editors. Keep the row ends independent
// of the code that predicts where the words will fit.
const start = 'Wrap test aaaaaaa\\bbbbbbb\\ccccccc\\ddddddd\\eeeeeee\\fffffff\\ggggggg';
const slash = 'aaaaaaa/bbbbbbb/ccccccc/ddddddd/eeeeeee/fffffff/ggggggg';
const under = 'aaaaaaa_bbbbbbb_ccccccc_ddddddd_eeeeeee_fffffff_ggggggg';
const dot = 'aaaaaaa.bbbbbbb.ccccccc.ddddddd.eeeeeee.fffffff.ggggggg';
const single = 'aaaaaaa-bbbbbbb-ccccccc-ddddddd-eeeeeee-fffffff-ggggggg';
const double = 'aaaaaa--bbbbbb--cccccc--dddddd--eeeeee--ffffff--gggggg';
const colon = 'aaaaaaa:bbbbbbb:ccccccc:ddddddd:eeeeeee:fffffff:ggggggg';
const comma = 'aaaaaaa,bbbbbbb,ccccccc,ddddddd,eeeeeee,fffffff,ggggggg';
const numbers = '1111111-2222222-3333333-4444444-5555555-6666666-7777777 end';
const line = [start, slash, under, dot, single, double, colon, comma, numbers].join(' ');
const screens = {
  muse: [start + ' aaaaaaa/', 'bbbbbbb/ccccccc/ddddddd/eeeeeee/fffffff/ggggggg', under,
    dot + ' aaaaaaa-bbbbbbb-', 'ccccccc-ddddddd-eeeeeee-fffffff-ggggggg aaaaaa--bbbbbb--cccccc--dddddd--',
    'eeeeee--ffffff--gggggg', colon, comma, numbers],
  grok: [start, slash, under, dot + ' aaaaaaa-', 'bbbbbbb-ccccccc-ddddddd-eeeeeee-fffffff-ggggggg',
    double, colon, comma + ' 1111111-', '2222222-3333333-4444444-5555555-6666666-7777777 end'],
};

function editor(agent: Agent, cols: number, pieces: string[]) {
  const voice = '── Voice input (Alt+V to start) '.padEnd(cols, '─');
  const rule = '─'.repeat(cols - 6);
  const rows = agent === 'muse'
    ? [voice, ...pieces.map((text, i) => (i ? '  ' : '❯ ') + text), '─'.repeat(cols)]
    : ['  ┌' + rule + '┐', ...pieces.map((text, i) =>
      (i ? '  │   ' : '  │ > ') + text + ' '.repeat(cols - 9 - stringWidth(text)) + '│'), '  └' + rule + '┘'];
  const cursor = { y: pieces.length, x: (agent === 'muse' ? 2 : 6) + stringWidth(pieces.at(-1)!) };
  return { rows, cursor, viewportCols: cols };
}

for (const agent of ['muse', 'grok'] as const) {
  const reader = { muse, grok }[agent].nudge!;
  const width = (cols: number) => cols - (agent === 'muse' ? 2 : 9);
  const read = (pieces: string[], expectedDraft: string, cols = 80) =>
    reader.readiness({ ...editor(agent, cols, pieces), expectedDraft });

  it(agent + ' recognises the complete 80-column screen only with the caret at the end', () => {
    const view = { ...editor(agent, 80, screens[agent]), expectedDraft: line };
    expect(reader.readiness(view)).toBe('ready');
    const { x, y } = view.cursor;
    for (const cursor of [{ x: x - 1, y }, { x: x + 1, y }, { x, y: y - 1 }]) {
      expect(reader.readiness({ ...view, cursor })).toBe('draft');
    }
  });

  it.each([40, 80, 200])(agent + ' counts wide cells and a combining accent at %i columns', cols => {
    const left = 'x'.repeat(width(cols) - 13) + ' 界界界界e\u0301-';
    const right = 'a.md';
    expect(read([left, right], left + right, cols)).toBe('ready');
    expect(read([left, right], left.replace('\u0301', '') + right, cols)).toBe('draft');
    expect(matchesWrappedDraft([left, right], left + right, width(cols))).toBe(false);
  });

  it(agent + ' allows for a reserved cell on the right when wrapping a file name', () => {
    const head = 'Reply only: ok. This line names the file D:\\work-area\\garden-';
    const middle = 'notes\\notes-';
    const tail = 'a.md and nothing needs to be read.';
    // Muse measures "a.md " as five cells. Grok measures up to the next hyphen.
    const pieces = agent === 'muse' ? [head + middle, tail] : [head, middle + tail];
    const cols = agent === 'muse' ? 80 : 82;
    expect(read(pieces, head + middle + tail, cols)).toBe('ready');
    expect(read(pieces, head + middle + tail, cols + 1)).toBe('draft');
    if (agent === 'muse') {
      // At 80 columns a separator after the hyphen is invisible. At 81
      // only the spaced version still moves "a.md " to the next row.
      const spaced = head + middle + ' ' + tail;
      expect(read(pieces, spaced, 80)).toBe('ready');
      expect(read(pieces, spaced, 81)).toBe('ready');
      expect(read(pieces, spaced, 82)).toBe('draft');
    }
  });

  const left = 'x'.repeat(width(80) - 10) + ' notes-';
  const right = 'amber.md';
  it(agent + ' rejects a change, omission or insertion on either side of the break', () => {
    expect(read([left, right], left + right)).toBe('ready');
    for (const change of ['z', '', '-z']) {
      expect(read([left.slice(0, -1) + change, right], left + right)).toBe('draft');
    }
    for (const change of ['z', '', 'za', ' a']) {
      expect(read([left, change + right.slice(1)], left + right)).toBe('draft');
    }
    expect(read([left, right + ' my edit'], left + right)).toBe('draft');
  });

  it(agent + ' preserves visible spaces and restores only a separator that overflows', () => {
    expect(read([left, right], left + ' ' + right)).toBe('ready');
    expect(read([left + '\u00a0', right], left + right)).toBe('draft');
    expect(read([left, right], left.replace(' ', '') + right)).toBe('draft');
    expect(read([left, right], left.replace(' ', '  ') + right)).toBe('draft');
    const shorter = left.slice(2);
    expect(read([shorter, 'a.md'], shorter + 'a.md')).toBe('draft');
    expect(read([shorter, 'a.md'], shorter + ' a.md')).toBe('ready');
    expect(read(['notes- a.md'], 'notes-a.md')).toBe('draft');
    expect(read(['notes-a.md'], 'notes- a.md')).toBe('draft');
  });

  it(agent + ' refuses a premature break and unmeasured punctuation', () => {
    expect(read([left, 'a-bbbbbbb'], left + 'a-bbbbbbb')).toBe('draft');
    expect(read([left, '-' + right], left + '-' + right)).toBe('draft');
    const marks = ['\\', '_', '.', ':', ','];
    if (agent === 'grok') marks.push('--', '_-');
    for (const mark of marks) {
      const head = left.slice(0, -1) + mark;
      expect(read([head, right], head + right)).toBe('draft');
    }
    expect(read([left, '2' + right], left + '2' + right)).toBe(agent === 'grok' ? 'ready' : 'draft');
  });

  it(agent + ' checks the next part of a web address, drive, option or date', () => {
    const check = (before: string, after: string, ready = true) => {
      const head = 'x'.repeat(width(80) - 4 - before.length) + ' ' + before;
      expect(read([head, after], head + after), before + after).toBe(ready ? 'ready' : 'draft');
    };
    check('https://', 'garden.example/notes');
    check('D:', '\\garden\\notes.md');
    check('--', 'label', agent === 'muse');
    check('2026-', '12-24', agent === 'grok');
    const option = 'x'.repeat(width(80) - 10) + ' --label';
    expect(read([option, 'garden'], option + ' garden')).toBe('ready');
  });

  it(agent + ' rejects breaks between pairs that stayed together on resize', () => {
    const pairs = [...'"#$%&\'()*+,-./:;<=>@[\\]^_{|}~'].map(mark => 'a' + mark);
    pairs.push('\\b', '/-', '/.', '//', '/2', ':/', ':b', '-"', '-.');
    if (agent === 'muse') pairs.push('-2');
    else pairs.push('--', '-(', '->', '-_');
    for (const pair of pairs) {
      const head = 'x'.repeat(width(80) - 10) + ' alpha' + pair[0];
      const tail = pair[1] + 'bravo';
      expect(read([head, tail], head + tail), pair).toBe('draft');
    }
  });

  it(agent + ' keeps the next part up to the question mark when it fits', () => {
    const head = left.slice(4);
    expect(read([head, 'abc?defgh'], head + 'abc?defgh')).toBe('draft');
    expect(read([head + 'abc?', 'defgh'], head + 'abc?defgh')).toBe('ready');
  });

  it(agent + ' reserves one cell on every row when breaking at hyphens', () => {
    const middle = 'q'.repeat(width(80) - 5) + '-';
    const text = left + 'ab-' + middle + right;
    expect(read([left + 'ab-', middle, right], text)).toBe('draft');
    expect(read([left, 'ab-' + middle, right], text)).toBe('ready');
  });

  it(agent + ' keeps full rows for oversized words and declines an oversized part after a hyphen', () => {
    const full = 'q'.repeat(width(80));
    expect(read([full, 'tail'], full + 'tail')).toBe('ready');
    expect(read([full.slice(2), 'qqtail'], full + 'tail')).toBe('draft');
    const text = 'notes-' + full + 'tail';
    expect(read([text.slice(0, full.length), text.slice(full.length)], text)).toBe('ready');
    expect(read(['notes-', full, 'tail'], text)).toBe('draft');
  });

  it.each(['', ' my edit'])(agent + ' sends one Enter only for the exact draft (suffix "%s")', async suffix => {
    const f = recordedSession(agent, { cols: 80, rows: 24 });
    const paint = (pieces: string[]) => {
      const { rows, cursor } = editor(agent, 80, pieces);
      f.bytes('\x1b[2J\x1b[H' + rows.join('\r\n') + '\x1b[' + (cursor.y + 1) + ';' + (cursor.x + 1) + 'H');
    };
    paint(['']);
    await f.session.snapshot();
    const draft = [...screens[agent]];
    draft[draft.length - 1] += suffix;
    f.observed.write = data => paint(data === '\r' ? [''] : draft);
    const result = await f.session.writeWithResult(line, { submitMode: 'on' });
    expect(submitOutcome(result)).toEqual(suffix ? { outcome: 'withheld', reason: 'line-not-seen' } : { outcome: 'submitted' });
    expect(f.writes).toEqual(suffix ? [line] : [line, '\r']);
  }, 10_000);
}

// Consecutive rows from the synthetic resize captures, without editor chrome.
it('counts the space after kilo]lima in Muse at 75 columns', () => {
  const rows = ['alpha!bravo charlie?delta echo|foxtrot golf}hotel india)juliet',
    'kilo]lima mike>november oscar=papa quebec&romeo sierra+tango'];
  const view = editor('muse', 75, rows);
  const expectedDraft = rows.join(' ');
  expect(muse.nudge!.readiness({ ...view, expectedDraft })).toBe('ready');
  expect(muse.nudge!.readiness({ ...view, expectedDraft: rows.join('') })).toBe('draft');
  expect(muse.nudge!.readiness({ ...view, expectedDraft, mailbox: true })).toBe('draft');
  expect(muse.nudge!.readiness({ ...view, expectedDraft, mailbox: true, mailBodyUncontested: true })).toBe('ready');
});

it('lets a hyphen fill the last Muse cell at 63 columns', () => {
  const rows = ['xray[yankee] zulu{alpha} bravo(charlie) delta…echo foxtrot/-',
    'golf hotel?/india juliet-9kilo lima-9-mike november/-/oscar',
    'papa!!quebec romeo:-sierra tango;-uniform end'];
  const expectedDraft = rows[0]! + rows.slice(1).join(' ');
  expect(muse.nudge!.readiness({ ...editor('muse', 63, rows), expectedDraft })).toBe('ready');
});

it('recognises adjacent URL, arrow and ellipsis breaks in Muse at 90 columns', () => {
  const rows = ['whiskey-.xray yankee-(zulu) alpha/(bravo) charlie-"delta" echo:/foxtrot https://',
    'golf.example \\\\hotel\\india {juliet}kilo lima|9mike november||oscar papa&&quebec romeo-',
    '>sierra tango=>uniform victor<whiskey xray[yankee] zulu{alpha} bravo(charlie) delta…',
    'echo foxtrot/-golf hotel?/india juliet-9kilo lima-9-mike november/-/oscar papa!!quebec'];
  expect(muse.nudge!.readiness({ ...editor('muse', 90, rows), expectedDraft: rows.join('') })).toBe('ready');
});

it('recognises successive drive colons in Grok at 60 columns', () => {
  const rows = ['uniform`victor .\\whiskey\\xray ..\\yankee\\zulu D:',
    '\\alpha\\bravo (D:\\charlie) "D:\\delta\\echo" =D:',
    '\\foxtrot golf:$hotel india.$juliet kilo/$lima'];
  expect(grok.nudge!.readiness({ ...editor('grok', 60, rows), expectedDraft: rows.join('') })).toBe('ready');
});

it('recognises a web address and a double bar in Grok at 72 columns', () => {
  const rows = ['alpha/(bravo) charlie-"delta" echo:/foxtrot https://',
    'golf.example \\\\hotel\\india {juliet}kilo lima|9mike november||',
    'oscar papa&&quebec romeo->sierra tango=>uniform victor<whiskey'];
  expect(grok.nudge!.readiness({ ...editor('grok', 72, rows), expectedDraft: rows.join('') })).toBe('ready');
});

it('checks Grok at 150 columns beside the panel, including the empty caret row and dropped ellipsis', () => {
  const rows = ['tango=>uniform victor<whiskey xray[yankee] zulu{alpha} bravo(charlie) deltaecho foxtrot/-golf',
    'hotel?/india juliet-9kilo lima-9-mike november/-/oscar papa!!quebec romeo:-sierra tango;-uniform end'];
  const check = (pieces: string[], expectedDraft: string) => {
    const view = editor('grok', 110, [...pieces, '']);
    return grok.nudge!.readiness({ rows: besidePanel(view.rows, 40), viewportCols: 150,
      cursor: { x: view.cursor.x + 40, y: view.cursor.y }, expectedDraft });
  };
  const shown = rows.join(' ');
  expect(check(rows, shown.replace('deltaecho', 'delta…echo'))).toBe('draft');
  expect(check(rows, shown)).toBe('ready');
  const shorter = [rows[0]!, rows[1]!.slice(0, -1)];
  expect(check(shorter, shorter.join(' '))).toBe('draft');
});
