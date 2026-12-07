import type { StyledLine } from '../../core/renderer.js';
import { stringWidth } from '../../core/stringWidth.js';
import { bodyStyles, lastMatchingRow, readingReadiness } from '../nudgeReading.js';
import type { NudgeReadiness, NudgeView } from '../types.js';
import { reading } from './reading.js';

/** Grey placeholder on an idle Qoder composer. `? for shortcuts` is status above the frame. */
const PLACEHOLDER = 'Type your message or @path/to/file';
const SPINNER = /^ [⠀-⣿] .+ \(esc to cancel, [^()]+\)(?: +\? for shortcuts)?$/u;
const RULE = /^─{10,}$/u;
const STATUS = /^ \S.* Model · .*ctx [░█]+ \d+% · \S/u;

export function queuedLine(view: NudgeView, line: string): boolean {
  const at = view.rows.lastIndexOf('  Queued (press ↑ to edit):');
  if (at < 0) return false;
  for (let i = at + 1; view.rows[i]?.startsWith('    '); i++) {
    if (view.rows[i] === '    ' + line) return true;
  }
  return false;
}

function placeholderInk(line: StyledLine): boolean {
  const body = bodyStyles(line);
  return body.length > 0 && body.every((style) => style.fg === '#95958f');
}

export function readiness(view: NudgeView): NudgeReadiness {
  const rows = view.rows;
  const at = lastMatchingRow(rows, /^ > /u);
  const cursor = view.cursor;
  const draftAtEnd = view.expectedDraft !== undefined && rows[at] === ' > ' + view.expectedDraft &&
    cursor?.y === at && cursor.x === stringWidth(rows[at]);
  if (view.requireDraftEnd && !draftAtEnd) return 'draft';
  const upper = rows[at - 1] ?? '';
  const spinner = lastMatchingRow(rows, SPINNER);
  if (spinner >= 0 && !rows.slice(spinner + 1, at).some(row => row.startsWith(' > '))) {
    const firstRule = spinner + (rows[spinner + 1]?.startsWith('   └ Tip: ') ? 2 : 1);
    if (firstRule !== at - 3 || !RULE.test(rows[firstRule]!) ||
      !/^ (?:Default|Accept Edits|Plan|Auto) Shift\+Tab to \S/u.test(rows[at - 2] ?? '') ||
      !RULE.test(upper) || rows[at + 1] !== upper || !STATUS.test(rows[at + 2] ?? '') ||
      rows.slice(at + 3).some(row => row.trim())) return 'busy';
    // The two rules in the editor's own ink bound the input even when
    // full-width dividers mark the editor as wrapped.
    const ruled = [at - 1, at + 1].every(i => view.styled?.[i]?.spans.some(s =>
      s.from === 0 && s.to === upper.length && s.fg === '#959490'));
    if (!ruled || view.whenBusy === 'skip') return 'busy';
    const row = view.styled?.[at];
    if (!row || row.text !== rows[at] || cursor?.y !== at) return 'busy';
    if (view.expectedDraft !== undefined) return draftAtEnd ? 'ready' : 'busy';
    // Ordinary input removes the grey hint and its painted insertion cell.
    if (cursor.x === 3 && row.text === ' >   ' + PLACEHOLDER && placeholderInk(row) &&
      row.spans.some(s => s.from === 3 && s.to === 4 && s.bg === '#95958f')) return 'queue';
    return view.whenBusy === undefined ? 'busy' : 'draft';
  }
  return readingReadiness(view, reading, {
    placeholder: PLACEHOLDER,
    ruleRows: [/^\s*[─━]{10,}$/u],
    ruleInk: line => line.spans.length > 0 &&
      line.spans.every(span => span.fg === '#959490'),
    placeholderInk,
  });
}
