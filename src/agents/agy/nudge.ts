import type { StyledLine } from '../../core/renderer.js';
import { stringWidth } from '../../core/stringWidth.js';
import { bodyStyles, matchesTerminalWrap, matchesWrappedDraft, onlyBlankRowsAfter, readingReadiness } from '../nudgeReading.js';
import type { NudgeReadiness, NudgeView } from '../types.js';
import { reading } from './reading.js';

const PLACEHOLDER = 'Auto mode: edits & safe commands auto-approved (shift+tab to cycle)';
const RULE = /^\s*[─━]{10,}/u;
const TASK_ROW = /^ {2}● \[(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\] cron \([^()\s]+(?: [^()\s]+)*\) running$/u;
const TASK_RULE = /^[─━]{10,}$/u;

function placeholderInk(line: StyledLine): boolean {
  const body = bodyStyles(line);
  return body.length > 0 && body.every((style) => style.fg === 'p8');
}

function matchesWrap(view: NudgeView, composer: number, bottom: number, expected: string): boolean {
  const rows = view.rows.slice(composer, bottom);
  if (!rows[0]!.startsWith('> ')) return false;
  const width = stringWidth(view.rows[composer - 1]!);
  const last = rows.length - 1;
  const tail = rows[last]!;
  const cursor = view.cursor!;
  const trailing = cursor.x - stringWidth(tail);
  if (trailing < 0 || cursor.x > width) return false;
  if (view.styled && matchesTerminalWrap(view.styled.slice(composer, bottom), expected, 2, cursor.x)) return true;
  if (!rows.slice(1, -1).every(row => row.startsWith('  '))) return false;
  if (trailing > 0) {
    const physical = view.untrimmedRow?.(cursor.y)?.text;
    // Plain views trim padding. The cursor bounds the spaces that belong to the draft.
    const toCursor = tail + ' '.repeat(trailing);
    if (view.untrimmedRow && (!physical?.startsWith(toCursor) || !/^ *$/u.test(physical.slice(tail.length)))) return false;
    rows[last] = toCursor;
  }
  if (!rows[last]!.startsWith('  ')) return false;
  const pieces = rows.map(row => row.slice(2));
  // A final separator after a full row moves the insertion point to the indent.
  if (pieces[last] === '') {
    return expected.endsWith(' ') && stringWidth(rows[last - 1]!) === width &&
      matchesWrappedDraft(pieces.slice(0, last), expected.slice(0, -1), width - 2);
  }
  return matchesWrappedDraft(pieces, expected, width - 2);
}

export function readiness(view: NudgeView): NudgeReadiness {
  let composer = -1;
  for (let i = view.rows.length - 1; i >= 0; i--) {
    if (/^>/u.test(view.rows[i] ?? '')) { composer = i; break; }
  }
  const upperRule = view.rows[composer - 1] ?? '';
  if (composer < 1 || !RULE.test(upperRule)) return 'unknown';
  // Both shared and separate dividers leave a task row immediately above a rule.
  for (let i = 0; i < composer - 1; i++) {
    if (TASK_ROW.test(view.rows[i]!) && TASK_RULE.test(view.rows[i + 1]!)) return 'unknown';
  }
  let bottom = composer + 1;
  if (view.expectedDraft !== undefined && view.cursor && view.cursor.y > composer &&
    RULE.test(view.rows[view.cursor.y + 1] ?? '')) bottom = view.cursor.y + 1;
  const lowerRule = view.rows[bottom] ?? '';
  if (!RULE.test(lowerRule)) return 'unknown';
  const multiRowDraft = bottom > composer + 1;
  // Only a cursor-anchored, exact multi-row draft can prove a wrapped prompt glyph.
  if (!multiRowDraft && view.styled?.[composer]?.wrapped) return 'unknown';
  let footerAt = bottom + 1;
  let taskCount = 0;
  while (TASK_ROW.test(view.rows[footerAt] ?? '')) {
    // Antigravity 1.5.25 groups adjacent cron rows above a single rule.
    do {
      taskCount++;
      footerAt++;
    } while (TASK_ROW.test(view.rows[footerAt] ?? ''));
    const divider = view.rows[footerAt] ?? '';
    if (!TASK_RULE.test(divider) || divider.length !== stringWidth(upperRule) ||
      divider.length !== stringWidth(lowerRule)) return 'unknown';
    footerAt++;
  }
  const footer = view.rows[footerAt] ?? '';
  if (taskCount > 0 && !footer.endsWith(` · ${taskCount} task(s) · /tasks`)) return 'unknown';
  const busyTaskFooter = taskCount > 0 && /^esc to cancel\s+auto · \S/u.test(footer);
  if ((!busyTaskFooter && !/^(?:\? for shortcuts\b|\s+auto · \S)/u.test(footer)) ||
    !onlyBlankRowsAfter(view.rows, footerAt)) return 'unknown';
  return readingReadiness(view, reading, {
    selectComposer: () => composer,
    // A scheduled turn can start while the mailbox line is still in the composer.
    draftBeforeBusy: true,
    placeholder: PLACEHOLDER,
    placeholderInk,
    ...(multiRowDraft && {
      matchesDraft: (_rows, expected) => matchesWrap(view, composer, bottom, expected),
    }),
  });
}
