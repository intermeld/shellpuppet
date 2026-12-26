import { describe, expect, it } from 'vitest';
import { grok } from '../../src/agents/grok/index.js';
import { nudgeVerdict } from '../../src/core/nudge.js';
import { grokEditor, grokWelcome } from '../fixtures/grokWelcome.js';

const unknown = { ready: false, reason: 'input-box-not-found' };
const hint = ['Try the sample. What will you build?'];

function shortcutBox(inner: number) {
  const edge = '─'.repeat(inner);
  const labels = ['Keyboard shortcuts', 'Save the note   ctrl+s', 'Open the note   ctrl+o'];
  return ['  /sample', '', '     ╭' + edge + '╮',
    ...labels.map(text => '     │' + ('  ' + text).padEnd(inner) + '│'),
    '     ╰' + edge + '╯', '', '   Ask a follow-up.', ''];
}

// Only the 129-column welcome has the five-space answer indent.
describe.each([
  [129, 'unknown'],
  [100, 'ready'],
  [80, 'ready'],
  [160, 'ready'],
] as const)('Grok welcome at %i columns', (cols, unrecognisedPanel) => {
  it.each([
    { name: 'no hint', text: [] },
    { name: 'an unfamiliar hint', text: hint },
    { name: 'a wrapped hint', text: ['Working elsewhere? Use any shortcut shown in the panel to open', 'a project'] },
    { name: 'a question on the second row', text: ['Explore the sample.', 'Ready to start?'] },
  ])('recognises the idle editor with $name', ({ text }) => {
    const screen = grokWelcome(cols, text);
    expect(nudgeVerdict(grok, screen)).toEqual({ ready: true });
    expect(nudgeVerdict(grok, { ...screen, unchangedMs: 0 })).toEqual({ ready: false, reason: 'quiet' });
  });

  it.each([
    { name: 'two sentences', text: ['Tip: Start small. Experiment freely.'] },
    { name: 'a question', text: ['Tip: Looking for an example?'] },
    { name: 'a colon', text: ['Tip: Try these shortcuts:'] },
    { name: 'a wrapped tip', text: ['Tip: Find more ways to organise the workspace in the', 'following examples:'] },
  ])('can confirm the line it was ready to type with $name', ({ text }) => {
    const empty = grokWelcome(cols, text);
    expect(grok.nudge!.readiness(empty)).toBe('ready');
    for (const folded of [false, true]) {
      for (const [sendKeys, inset] of [[false, 0], [true, 0], [true, 1]] as const) {
        // Leave two cells outside the frame and one for the right bar.
        const full = 'x'.repeat(cols - empty.cursor.x - 3 - inset);
        for (const body of ['Check this', full + '\nend']) {
          const draft = grokWelcome(cols, text, body, { folded, sendKeys, inset });
          const expectedDraft = body.replace('\n', '');
          expect(grok.nudge!.readiness(draft)).toBe('draft');
          expect(grok.nudge!.readiness({ ...draft, expectedDraft })).toBe('ready');
          expect(grok.nudge!.readiness({ ...draft, expectedDraft: expectedDraft + '!' })).toBe('draft');
        }
      }
    }
    expect(grok.nudge!.readiness(grokWelcome(cols, text, '', { folded: true }))).toBe('ready');
  });

  it('holds a five-space answer box sized to its shortcut labels', () => {
    const above = shortcutBox(26);
    expect(grok.nudge!.readiness(grokEditor(cols, above))).toBe('unknown');
    const draft = grokEditor(cols, above, 'reply');
    expect(grok.nudge!.readiness({ ...draft, expectedDraft: 'reply' })).toBe('unknown');
  });

  it.each([false, true])('holds the hidden cursor and placeholder with menu marker %s', marked => {
    const view = grokWelcome(cols, hint);
    const placeholder = 'Type a message…';
    const rows = view.rows.map(row => row.replace('│ > ' + ' '.repeat(placeholder.length), '│ > ' + placeholder)
      .replace('  Open notebook', marked ? '❯ Open notebook' : '  Open notebook'));
    expect(rows[view.cursor.y]).toContain(placeholder);
    expect(nudgeVerdict(grok, { ...view, rows, cursorHidden: true })).toEqual(unknown);
  });

  it('requires a visible caret in the editor, away from the menu', () => {
    const view = grokWelcome(cols, hint);
    const menu = view.rows.findIndex(row => row.includes('Open notebook'));
    expect(nudgeVerdict(grok, { ...view, cursor: undefined })).toEqual(unknown);
    expect(nudgeVerdict(grok, { ...view, cursorHidden: true })).toEqual(unknown);
    expect(nudgeVerdict(grok, { ...view, cursor: { x: view.cursor.x, y: menu } })).toEqual(unknown);
  });

  it('uses a menu pointer as contrary evidence for the five-space exception', () => {
    const view = grokWelcome(cols, hint);
    const rows = view.rows.map(row => row.replace('  Open notebook', '❯ Open notebook'));
    expect(grok.nudge!.readiness({ ...view, rows })).toBe(unrecognisedPanel);
  });

  it('preserves the previous result for a highlighted label with a visible input caret', () => {
    const view = grokWelcome(cols, hint);
    for (const inverse of [true, false]) {
      const styled = view.rows.map(text => {
        const selected = text.includes('Open notebook');
        return { text, spans: [{ from: 0, to: text.length, fg: 'p4', bg: selected && !inverse ? 'p3' : 'p6',
          bold: false, dim: false, italic: false, inverse: selected && inverse }] };
      });
      expect(grok.nudge!.readiness({ ...view, styled })).toBe(unrecognisedPanel);
    }
  });

  it('accepts a uniform theme and rejects a mismatched viewport', () => {
    const view = grokWelcome(cols, ['/example opens the sample project.']);
    const styled = view.rows.map(text => ({ text, spans: [{ from: 0, to: text.length, fg: 'p2', bg: 'p1',
      bold: false, dim: false, italic: false, inverse: false }] }));
    expect(nudgeVerdict(grok, { ...view, styled })).toEqual({ ready: true });
    styled[view.cursor.y]!.text = 'a different frame';
    expect(nudgeVerdict(grok, { ...view, styled })).toEqual({ ready: false, reason: 'no-viewport' });
  });

  it.each(['unsent', 'first\nsecond', '\ncontinuation', 'first\n'])('keeps the draft %j', draft => {
    expect(nudgeVerdict(grok, grokWelcome(cols, hint, draft))).toEqual({ ready: false, reason: 'draft' });
  });

  it('confirms only the expected text at its end caret after the footer changes', () => {
    const view = grokWelcome(cols, hint, 'Send this', { inset: 1 });
    expect(nudgeVerdict(grok, { ...view, expectedDraft: 'Send this' })).toEqual({ ready: true });
    expect(nudgeVerdict(grok, { ...view, expectedDraft: 'Other' })).toEqual({ ready: false, reason: 'draft' });
    const cursor = { ...view.cursor, x: view.cursor.x - 1 };
    expect(nudgeVerdict(grok, { ...view, cursor, expectedDraft: 'Send this' })).toEqual({ ready: false, reason: 'draft' });
  });

  it('keeps the old result for extra rows, slash lists and unmarked resume lists', () => {
    for (const lines of [['Proceed? [y/n]'], ['/open Open', '/close Close'], ['One', 'Two', 'Three'],
      ['Resume a session', 'Notebook A    10:00', 'Notebook B    11:00']]) {
      expect(grok.nudge!.readiness(grokWelcome(cols, lines))).toBe(unrecognisedPanel);
    }
  });

  it('preserves idle, queue, busy and typed queue decisions when the footer changes', () => {
    const screen = (footer: string, draft = '') => {
      const view = grokWelcome(cols, hint, draft);
      const rows = view.rows.map(row => row.replace(/ {2}(?:scratch v|Enter:send).*/u, footer));
      return { ...view, rows, composerUnchangedMs: 2000 };
    };
    for (const footer of ['', '  Alternate footer', '  Shift+Tab:mode  │  Ctrl+x:shortcuts']) {
      expect(grok.nudge!.readiness(screen(footer))).toBe(unrecognisedPanel);
    }
    const cancel = screen('  Shift+Tab:mode  │  Ctrl+c:cancel');
    expect(grok.nudge!.readiness(cancel)).toBe('queue');
    expect(nudgeVerdict(grok, cancel)).toEqual({ ready: true, queued: true });
    expect(grok.nudge!.readiness({ ...cancel, whenBusy: 'skip' })).toBe('busy');
    const queue = screen('  Enter:queue  │  Ctrl+c:cancel', 'Send this');
    expect(grok.nudge!.readiness(queue)).toBe('unknown');
    expect(grok.nudge!.readiness({ ...queue, whenBusy: 'queue' })).toBe('draft');
    expect(grok.nudge!.readiness({ ...queue, expectedDraft: 'Send this' })).toBe('ready');
    expect(grok.nudge!.readiness(grokWelcome(cols, ['/ Working… 3s']))).toBe('busy');
  });

  it.each([
    ['a shortcut', ['      copy  ctrl+c']],
    ['a table', ['      │ Label │ Value │', '      │ A     │ 12    │']],
    ['a box', ['      ╭──────────╮', '      │ sample   │', '      ╰──────────╯']],
    ['a tree', ['      ├─ src', '      │  └─ sample.ts', '      └─ test']],
    ['indented code', ['      function sample() {', '        return 42', '      }']],
  ] as const)('keeps the original reading with %s and no closing summary', (_, lines) => {
    for (const prefix of [[], ['  /sample']]) {
      const above = [...prefix, ...lines, ''];
      expect(grok.nudge!.readiness(grokEditor(cols, above))).toBe('ready');
      const draft = grokEditor(cols, above, 'reply');
      expect(grok.nudge!.readiness(draft)).toBe('draft');
      expect(grok.nudge!.readiness({ ...draft, expectedDraft: 'reply' })).toBe('ready');
      for (const unfinished of ['     > A request', '     An unfinished answer']) {
        const view = grokEditor(cols, [unfinished, ...above], 'reply');
        expect(grok.nudge!.readiness(grokEditor(cols, [unfinished, ...above]))).toBe('unknown');
        expect(grok.nudge!.readiness({ ...view, expectedDraft: 'reply' })).toBe('unknown');
      }
    }
  });
});

describe('Evidence against lifting the five-space refusal', () => {
  const cols = 129;
  it.each([[1, 'unknown'], [2, 'ready'], [3, 'ready'], [4, 'ready'], [5, 'unknown']] as const)(
    'compares a right gap of %i with the three cells on the left', (gap, result) => {
      const above = shortcutBox(cols - 2 - gap - 5 - 2);
      expect(grok.nudge!.readiness(grokEditor(cols, above))).toBe(result);
      const draft = grokEditor(cols, above, 'reply');
      expect(grok.nudge!.readiness({ ...draft, expectedDraft: 'reply' })).toBe(result);
    });

  it.each([
    ['a question', ['  │  > Confirm this change?']],
    ['an approval', ['  │  > Run this action?', '  │  1 (•) Allow', '  │  2 (○) Deny', '  1/2:select  │  Tab:next option']],
    ['a chooser', ['   ❯ Open', '     Close']],
    ['slash commands', ['   /help     Show help', '   /exit     Leave']],
    ['a request', ['     > Answer this']],
    ['an unfinished answer', ['     More to come']],
    ['an incomplete panel', ['     ╭──────────────╮']],
  ] as const)('holds %s above a focused box', (_, extra) => {
    const view = grokWelcome(cols, hint);
    const rows = [...view.rows];
    rows.splice(view.cursor.y - 2, 0, ...extra);
    const cursor = { ...view.cursor, y: view.cursor.y + extra.length };
    expect(nudgeVerdict(grok, { ...view, rows, cursor, viewportRows: rows.length })).toEqual(unknown);
  });

  it('requires the whole panel and the input marker', () => {
    const view = grokWelcome(cols, hint);
    for (const part of ['╭', '╰', 'Open notebook', '│ > ']) {
      const rows = view.rows.map(row => row.includes(part) ? row.slice(1) : row);
      expect(nudgeVerdict(grok, { ...view, rows }), part).toEqual(unknown);
    }
  });

  it('retains the prompt reason for a permission question replacing the input', () => {
    const view = grokWelcome(cols, hint);
    const rows = [...view.rows.slice(0, view.cursor.y - 1), '  │  > Allow the change?',
      '  │  1 (•) Allow', '  │  2 (○) Deny', '  │', '  1/2:select  │  Tab:next option'];
    expect(nudgeVerdict(grok, { ...view, rows })).toEqual({ ready: false, reason: 'prompt' });
  });

  it('holds either of two complete input boxes', () => {
    const view = grokWelcome(cols, hint);
    const rows = [...view.rows, ...view.rows.slice(view.cursor.y - 1)];
    for (const y of [view.cursor.y, view.rows.length + 1]) {
      expect(nudgeVerdict(grok, { ...view, rows, cursor: { x: 6, y }, viewportRows: rows.length })).toEqual(unknown);
    }
  });

  it('requires the footer under the frame and no later controls', () => {
    const view = grokWelcome(cols, hint);
    const frame = view.rows.slice(0, -2);
    for (const rows of [frame, [...frame, '  Choose a project'], [...view.rows, '  /exit   Leave'],
      [...frame, view.rows.at(-2)!.slice(1)], [...frame, '  Enter:select'.padEnd(cols - 11) + '[unified]'],
      [...frame, '  Enter:select  │  Esc:cancel'.padEnd(cols - 11) + '[unified]']]) {
      expect(nudgeVerdict(grok, { ...view, rows })).toEqual(unknown);
    }
  });
});

it('keeps an ordinary five-space box in an unfinished answer out of the welcome panel', () => {
  const view = grokWelcome(129, hint);
  const rows = view.rows.map(row => row.replace(/ctrl\+[abc]/u, '      '));
  expect(nudgeVerdict(grok, { ...view, rows })).toEqual(unknown);
});

it('keeps a narrow frame in a wide viewport held without a full-height divider', () => {
  const pane = grokWelcome(120, hint);
  expect(nudgeVerdict(grok, { ...pane, viewportCols: 160 })).toEqual(unknown);
  expect(nudgeVerdict(grok, pane)).toEqual({ ready: true });
});
