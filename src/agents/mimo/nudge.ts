import { columnOffset, stringWidth } from '../../core/stringWidth.js';
import { barFrame, barHintInk, barObservation, readBarEditor, readBarInput, splitMimoControls } from '../barNudge.js';
import { matchesWrappedDraft } from '../nudgeReading.js';
import { idleHint, interruptVisible, withoutWelcomeArt } from './reading.js';
import type { NudgeReadiness, NudgeView } from '../types.js';
import type { StyledLine } from '../../core/renderer.js';

// ConPTY can retain isolated letters from the idle controls on this row.
const BUSY_START = /^ {3}[˙·∙🛸 ]+(?:e +)?esc\b/u;
const SHORTCUTS = / tab switch mode +ctrl\+p settings(?: +[ets])*$/u;
const SPLIT_KEYS = / tab switch +ctrl\+p$/u;
const SPLIT_CAPTIONS = /^ +interrupt +mode +settings$/u;

function colour(line: StyledLine, at: number) {
  return line.spans.find(span => span.from <= at && at < span.to)?.fg;
}

function inInk(line: StyledLine, from: number, to: number, ink: string): boolean {
  for (let i = from; i < to; i++) {
    if (line.text[i] !== ' ' && colour(line, i) !== ink) return false;
  }
  return true;
}

/** The usage display can change format. Only the shortcut pairs identify the toolbar. */
function controls(row: string, hint: string, line?: StyledLine, next?: StyledLine) {
  if (!line || !BUSY_START.test(row)) return;
  const split = SPLIT_KEYS.test(row);
  const esc = row.indexOf('esc');
  if (split) {
    if (!SPLIT_CAPTIONS.test(hint)) return;
  } else if (!SHORTCUTS.test(row) || !row.startsWith('esc interrupt ', esc)) return;
  const captions = split ? hint : row;
  const below = split ? next : line;
  if (!below) return;
  const tab = row.lastIndexOf('tab switch');
  const ctrl = row.lastIndexOf('ctrl+p');
  const interrupt = captions.indexOf('interrupt');
  const mode = captions.lastIndexOf('mode');
  const settings = captions.lastIndexOf('settings');
  // Styles use string offsets. Alignment uses terminal columns, including the moving sign.
  if (split && [esc, tab, ctrl].some((at, i) =>
    stringWidth(row.slice(0, at)) !== [interrupt, mode, settings][i])) return;
  const key = colour(line, esc);
  const caption = colour(below, interrupt);
  if (!key || !caption || key === caption || !inInk(line, esc, esc + 3, key) ||
      !inInk(below, interrupt, interrupt + 9, caption)) return;
  const start = split ? esc + 3 : interrupt + 9;
  const middle = row.slice(start, tab);
  // The original unmetered controls need only the two inks of the interrupt pair.
  if (!split && /^ +(?:s +)?$/u.test(middle)) return 'plain';
  if (!middle.startsWith(' ') || /[?？─-╿]/u.test(middle) || !inInk(line, start, tab, caption)) return;
  if (inInk(line, tab, tab + 3, key) && inInk(line, tab + 4, tab + 10, caption) &&
      inInk(below, mode, mode + 4, caption) && inInk(line, ctrl, ctrl + 6, key) &&
      inInk(below, settings, settings + 8, caption)) return 'verified';
}

export function composerBlock(rows: readonly string[]): string {
  const bar = barFrame({ rows }, 'mimo');
  if (!bar) return rows.join('\n');
  const left = bar.gutter.length - 1;
  return rows.slice(bar.foot - 4).map((row, i) => {
    if (i <= 4) return left > 2 ? row.slice(columnOffset(row, left), columnOffset(row, bar.end)).trimEnd() : row;
    const text = withoutWelcomeArt(row);
    return BUSY_START.test(text) && (SHORTCUTS.test(text) || SPLIT_KEYS.test(text)) ? text.slice(text.indexOf('esc')) : text;
  }).join('\n').trimEnd();
}

export function queuedLine(view: NudgeView, line: string): boolean {
  const bar = barFrame(view, 'mimo');
  if (!bar) return false;
  const content = (row: string) => row.replace(/\s+█?$/u, '');
  return view.rows.slice(0, bar.foot - 4).some((row, i) =>
    content(row) === bar.gutter + '  ' + line && content(view.rows[i + 1] ?? '') === bar.gutter + '   QUEUED');
}

export function inputProof(view: NudgeView) {
  return readBarInput(view, 'mimo');
}

/** The welcome screen animates outside the inset editor even while it is idle. */
export function idlePane(view: NudgeView): string | undefined {
  return paneKey(view, false);
}

export function paneKey(view: NudgeView, includeStatus: boolean): string | undefined {
  return welcomePane(view, includeStatus)?.key;
}

export function welcomePane(view: NudgeView, includeStatus: boolean) {
  const { span, busy } = inputProof(view);
  if (!span || busy || span.marker.column <= 5) return undefined;
  const { from, to } = span.editable[0]!;
  const crop = (row: string) => row.slice(columnOffset(row, from - 3), columnOffset(row, to)).trimEnd();
  const rows = view.rows.slice(span.frame.top, span.frame.bottom + 1).map(crop);
  rows.push(withoutWelcomeArt(crop(view.rows[span.frame.bottom + 1] ?? '')));
  // The welcome illustration can extend below the toolbar. Keep any other
  // status text, including a new question, in the direct paste check.
  if (includeStatus) {
    const status = view.rows.slice(span.frame.bottom + 2).map(withoutWelcomeArt);
    // Only the first content after the shortcut block can be the rotating
    // tip. Preserve the continuation of a split toolbar and all later rows.
    const split = splitMimoControls(view, span.frame.bottom, from - 3, to);
    const tip = status.findIndex((row, i) => (i > 0 || !split) && row !== '');
    if (tip >= 0 && /^ +● Tip \S/u.test(status[tip]!)) status[tip] = '● Tip';
    // The renderer drops trailing empty rows. The illustration can bring them back.
    while (status.at(-1) === '') status.pop();
    rows.push(...status);
  }
  return { key: JSON.stringify([span.frame.top, rows, span.cursor]), width: to - from - 2, height: span.editable.length };
}

/** Remember only the grey suggestion in the focused editor before a direct write. */
export function suggestionBeforeEdit(view: NudgeView): string | undefined {
  const editor = readBarEditor(view, 'mimo');
  if (!('reason' in editor) && !editor.busy && !view.viewerEchoPending) return editor.suggestion;
}

/** Read the inset input rows between the two empty gutter rows. */
export function readiness(view: NudgeView): NudgeReadiness {
  const editor = readBarEditor(view, 'mimo');
  if ('reason' in editor) return 'unknown';
  const { cursor, editable, foot: frame, pieces, offsets } = editor;
  const { from: start, to: bodyLimit, row: first } = editable[0]!;
  const crop = (row: string) => withoutWelcomeArt(row.slice(0, columnOffset(row, bodyLimit)));
  const footer = crop(view.rows[frame + 1] ?? '');
  const hint = crop(view.rows[frame + 2] ?? '');
  // Either half of a split toolbar can arrive first. Never read it as idle.
  const busy = editor.busy || BUSY_START.test(footer) || SPLIT_CAPTIONS.test(hint);
  if (footer.endsWith('ctrl+p commands')) return 'unknown';
  if (!cursor) {
    if (!barObservation(view)) return 'unknown';
    if (busy || interruptVisible([view.rows[0]!])) return 'busy';
    // Without focus the shortcuts and their continuation must identify the last editor.
    const last = frame + (/^\s+e\s+s\s+settings\s+s\s*$/u.test(hint) ? 2 : 1);
    if (!/tab \S+ mode *ctrl\+p/u.test(footer) || view.rows.slice(last + 1).some(row => withoutWelcomeArt(row))) return 'unknown';
  }
  if (busy && (view.exactEmpty || view.whenBusy === 'skip')) return 'busy';
  const expected = view.expectedDraft;
  if (busy) {
    const toolbar = controls(footer, hint, view.styled?.[frame + 1], view.styled?.[frame + 2]);
    if (expected !== undefined && !toolbar) return 'busy';
    // A focused draft blocks another write even before the toolbar finishes painting.
    // Keep the old empty queue policy and require a cleared box to acknowledge mail.
    const checkingDraft = editor.occupied && (view.proveDraft || view.reminderDisplacement);
    if (expected === undefined && toolbar !== 'plain' && !checkingDraft) {
      const empty = editable.length === 1 && !editor.occupied && cursor?.x === start;
      return SPLIT_KEYS.test(footer) && !empty ? 'unknown' : 'busy';
    }
  }
  const draftAtEnd = cursor?.y === first + pieces.length - 1 && cursor.x === start + stringWidth(pieces.at(-1)!);
  if ((view.requireDraftEnd || (cursor && expected !== undefined)) && !draftAtEnd) return 'draft';
  if (expected !== undefined) {
    const width = bodyLimit - start;
    const matches = (size: number) => matchesWrappedDraft(pieces, expected, size, size, 'painted-words', view.proseWrap);
    if (!pieces.some((piece, i) => barHintInk(view, first + i, offsets[i]!, piece.length)) &&
        (matches(width - 2) || matches(width))) return 'ready';
    return busy ? 'busy' : 'draft';
  }
  const body = pieces[0]!;
  if (pieces.length === 1 && body === '' && cursor?.x === start) return busy ? 'queue' : 'ready';
  // A blank box or a suggestion can hold mail without proving a personal draft.
  if (view.proveDraft && (editor.suggestion || pieces.every(piece => piece === '') ||
      (pieces.length === 1 && idleHint(view.styled?.[first], offsets[0]!, body)))) return 'unknown';
  if (view.reminderDisplacement && busy &&
    pieces.every((piece, i) => !piece || idleHint(view.styled?.[first + i], offsets[i]!, piece))) return 'busy';
  if (busy) return view.whenBusy === undefined ? 'busy' : 'draft';
  if (cursor) return editor.suggestion ? 'ready' : 'draft';
  return pieces.length === 1 && idleHint(view.styled?.[first], offsets[0]!, body, false) ? 'ready' : 'draft';
}
