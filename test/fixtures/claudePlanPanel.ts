import type { StyledLine } from '../../src/core/renderer.js';
import type { NudgeView } from '../../src/agents/types.js';

/** Synthetic framed variants retained for earlier panel regressions. */
export function claudePanel(cols: 90 | 120 | 220,
  kind: 'plan' | 'hint-plan' | 'choice-plan' | 'diff' | 'file' | 'unknown' | 'preview' = 'plan',
  state: 'idle' | 'draft' | 'busy' = 'idle', draft = 'Person draft', hint = true, panelActivity = false,
  panelRows = 6, choices = true, titledEditor = false) {
  const rule = '─'.repeat(cols);
  const titleRule = ' review-title ';
  const editorTop = titledEditor ? '─'.repeat(cols - titleRule.length - 11) + titleRule + '─'.repeat(11) : rule;
  const title = kind === 'plan' ? 'Plan awaiting approval' : kind === 'diff' ? 'Diff viewer' :
    kind === 'file' ? 'File viewer' : kind === 'unknown' || kind === 'preview' ? 'Preview' : 'Review';
  const isPlan = kind === 'plan' || kind === 'hint-plan' || kind === 'choice-plan';
  const panelWidth = cols >= 110 ? (cols === 120 ? 44 : 70) : cols;
  const leftWidth = cols - panelWidth;
  const top = '┌' + '─'.repeat(panelWidth - 2) + '┐';
  const bottom = '└' + '─'.repeat(panelWidth - 2) + '┘';
  const inside = (text: string) => '│ ' + text.padEnd(panelWidth - 4) + ' │';
  const body = isPlan
    ? [title, ...Array<string>(panelRows - 6).fill(''),
      panelActivity ? '✻ Thinking… (3s)' : 'Do you want to proceed?',
      kind === 'hint-plan' || !choices ? '' : '❯ 1. Allow    2. Deny',
      kind === 'choice-plan' ? 'Esc to close' : kind === 'hint-plan' ? '→ to comment on plan · esc to close' :
        hint ? '→ to comment · esc to close' : 'Enter to approve']
    : [title, ...Array<string>(panelRows - 6).fill(''), 'plan.md', 'const plan = true',
      kind === 'unknown' ? 'Esc to close' : hint ? '→ to comment · esc to close' : 'Esc to close'];
  const panel = [top, ...body.map(inside), bottom];
  const turn = ['❯ make a plan', '● The answer is ready.', '  Answer continues.', '✻ Worked for 2s', '', ''];
  const transcript = cols >= 110
    ? panel.map((row, i) => (turn[i] ?? '').padEnd(leftWidth) + row)
    : [...(panelRows > 6 ? [] : turn.slice(0, 4)), ...panel];
  if (state === 'busy') transcript.unshift('✻ Thinking… (3s · ↓ 20 tokens)');
  const marker = state === 'draft' ? '❯\u00a0' + draft : titledEditor ? '❯' : '❯\u00a0';
  const rows = [...transcript, editorTop, marker, rule, '  ⏵⏵ auto mode on'];
  const styled: StyledLine[] = rows.map(text => ({ text, spans: [{ from: 0, to: text.length,
    fg: text === rule || text === editorTop ? '#888888' : null, bg: null, bold: false, dim: false,
    italic: false, inverse: false }] }));
  const cursor = { x: state === 'draft' ? marker.length : 2, y: rows.length - 3 };
  const view: NudgeView = { rows, styled, cursor, viewportRows: Math.max(24, rows.length), viewportCols: cols,
    ...(titledEditor && { untrimmedRow: (y: number) => y === cursor.y && state === 'idle'
      ? { ...styled[y]!, text: '❯\u00a0' } : styled[y] }) };
  const ansi = '\x1b[2J\x1b[H' + rows.map((row, i) =>
    `\x1b[${i + 1};1H\x1b[2K` + (row === rule || row === editorTop ?
      `\x1b[38;2;136;136;136m${row}\x1b[0m` : row)).join('') +
    `\x1b[${cursor.y + 1};${cursor.x + 1}H`;
  return { rows, styled, view, screen: rows.join('\n'), markerRow: cursor.y, ansi };
}

/** Synthetic focused Claude editor with the side space empty. */
export function claudePlain() {
  const cols = 120;
  const fixture = claudePanel(cols, 'diff');
  const rows = fixture.rows.map((row, index) => index < 6 ? row.slice(0, cols - 44).trimEnd() : row);
  const rule = '─'.repeat(cols);
  const ansi = '\x1b[2J\x1b[H' + rows.map((row, index) =>
    `\x1b[${index + 1};1H\x1b[2K` + (row === rule ? `\x1b[38;2;136;136;136m${row}\x1b[0m` : row)).join('') +
    `\x1b[${fixture.markerRow + 1};3H`;
  return { ansi };
}

/** A short upper panel with the first step below the fold. */
export function claudeShortPlan(cols: 78 | 80 | 90, focus: 'editor' | 'panel', height = 24) {
  const rule = '─'.repeat(cols);
  const inside = (text: string) => '│  ' + text.padEnd(cols - 6) + '  │';
  const focused = focus === 'panel';
  const box = [
    '╭' + '─'.repeat(cols - 4) + '✕─╮',
    inside('Spring garden checklist'), inside(''),
    inside((focused ? '❯ ' : '') + 'Write a short note about the seedlings.'),
    inside('↓ 10 more'), inside(''),
    inside(focused ? '[ Start ]  type to comment · ↑/↓ to move · esc to go back' :
      '[ Start ]  enter to start · → to comment · esc to close'),
    '╰' + '─'.repeat(cols - 2) + '╯',
  ];
  const editor = ['', rule, '❯', rule, '  Mythos high', '  ⏵⏵ auto mode on'];
  const turn = ['❯ Plan a garden note.', '', '● Ready for review.', '✻ Worked for 3s · done 12:34'];
  const top = height - editor.length - box.length;
  const rows = [...turn, ...Array<string>(top - turn.length).fill(''), ...box, ...editor];
  const cursor = focused ? { x: 3, y: top + 3 } : { x: 2, y: height - 4 };
  return { cols, rows, cursor };
}

/** Invented text in the panel geometry observed in Claude Code 2.1.353. */
export function claudeLivePanel(cols: 90 | 120 | 220,
  state: 'open' | 'focused' | 'closed' | 'suggestion' | 'draft' = 'open', draft = 'Owned message') {
  const rule = '─'.repeat(cols);
  const transcript = [
    '❯ Draft a short plan for a garden note.', '',
    '● The garden note plan is ready for review.', '  It has three simple steps.',
    '✻ Worked for 3s · done 12:34', '',
  ];
  const panel = state !== 'closed' && state !== 'suggestion';
  const focused = state === 'focused';
  const left = cols === 120 ? 66 : 153;
  const panelText = [
    ' '.repeat(Math.max(0, cols - left - 3)) + '✕',
    '   Plan: garden note', '',
    `   ${focused ? '❯ ' : ''}1. Check the note is absent.`,
    '   2. Write the note.', '   3. Read it back.',
  ];
  const panelControl = `   [ Start ]  ${focused ? 'type to comment · esc to go back' :
    cols === 120 ? 'enter to start · → to comment' : 'enter to start · → to comment · esc to close'}`;
  const editorTop = cols === 220 ? 35 : 29;
  let rows: string[];
  if (panel && cols > 90) {
    rows = Array.from({ length: editorTop }, (_, i) =>
      (transcript[i] ?? '').padEnd(left) + '│' + (i === editorTop - 2 ? panelControl : panelText[i] ?? ''));
  } else if (panel) {
    const inside = (body: string) => '│  ' + body.padEnd(cols - 6) + '  │';
    rows = [...transcript, ...Array<string>(11).fill(''),
      '╭' + '─'.repeat(cols - 4) + '✕─╮',
      inside('Plan: garden note'), inside(''),
      inside(`${focused ? '❯ ' : ''}1. Check the note is absent.`),
      inside('2. Write the note.'), inside('3. Read it back.'),
      inside(''), inside(''), inside(''),
      inside(`[ Start ]  ${focused ? 'type to comment · esc to go back' : 'enter to start · → to comment · esc to close'}`),
      '╰' + '─'.repeat(cols - 2) + '╯', ''];
  } else rows = [...transcript, ...Array<string>(editorTop - transcript.length).fill('')];
  const marker = state === 'draft' ? '❯\u00a0' + draft : state === 'suggestion'
    ? '❯\u00a0Consider planting herbs next' : '❯';
  const markerRow = rows.length + 1;
  rows.push(rule, marker, rule, '  Mythos high',
    '  ⏵⏵ auto mode on' + (panel ? '' : ' · → for plan'));
  const styled: StyledLine[] = rows.map((row, y) => ({ text: row, spans: y === markerRow && state === 'suggestion'
    ? [{ from: 0, to: 2, fg: null, bg: null, bold: false, dim: false, italic: false, inverse: false },
      { from: 2, to: row.length, fg: null, bg: null, bold: false, dim: true, italic: false, inverse: false }]
    : [{ from: 0, to: row.length,
      fg: row === rule ? '#888888' : null, bg: null, bold: false,
      dim: false, italic: false, inverse: false }] }));
  const cursor = focused ? { x: cols === 90 ? 5 : left + 4, y: cols === 90 ? 20 : 3 }
    : { x: state === 'draft' ? marker.length : 2, y: markerRow };
  const view: NudgeView = { rows, styled, cursor, viewportRows: Math.max(34, rows.length), viewportCols: cols };
  const ansi = '\x1b[2J\x1b[H' + rows.map((row, i) =>
    `\x1b[${i + 1};1H\x1b[2K` + (row === rule ? `\x1b[38;2;136;136;136m${row}\x1b[0m` :
      i === markerRow && state === 'suggestion' ? `❯\u00a0\x1b[2m${row.slice(2)}\x1b[0m` : row)).join('') +
    `\x1b[${cursor.y + 1};${cursor.x + 1}H`;
  return { rows, styled, view, screen: rows.join('\n'), markerRow, ansi };
}
