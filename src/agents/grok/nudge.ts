import { stringWidth } from '../../core/stringWidth.js';
import { cursorTail, matchesWrappedDraft, onlyBlankRowsAfter, turnIsBusy } from '../nudgeReading.js';
import type { NudgeReadiness, NudgeView } from '../types.js';
import { reading } from './reading.js';

const STATUS = /^ {2}Grok .+ [█░]{4,} \d+%$/u;
/**
 * The newline hint. Grok names Alt+Enter alone or both keys
 * (`Shift+Enter/Alt+Enter`), depending on the terminal it detects.
 */
const NEWLINE = String.raw`(?:Shift\+Enter\/)?Alt\+Enter:newline`;
/** Key hints under an idle composer after a turn; a typed line adds Enter and newline hints. */
const IDLE_HINTS = new RegExp(String.raw`^ {2}(?:Enter:send {2}│ {2}${NEWLINE} {2}│ {2})?Shift\+Tab:mode {2}│ {2}Ctrl\+x:shortcuts$`, 'u');
/** The newer footer places the release channel after the idle shortcut hints. */
const UNIFIED_IDLE_HINTS = /^ {2}Shift\+Tab:mode(?: {2}│ {2}Ctrl\+;:queue)? {2}│ {2}Ctrl\+x:shortcuts {2,}\[unified\]$/u;
const UNIFIED_TYPED_HINTS = new RegExp(String.raw`^ {2}Enter:send {2}│ {2}${NEWLINE} {2}│ {2}Shift\+Tab:mode(?: {2}│ {2}Ctrl\+x:shortcuts)? {2,}\[unified\]$`, 'u');
const UNIFIED_WELCOME = /^ {10,}(?:Grok Build +\d+(?:\.\d+){2} +)?\[unified\]$/u;
const WELCOME_TIP = /^ {3}Tip: (?:Use @ to attach files like @[A-Za-z0-9._/-]+|Use @! for hidden or ignored files: @![A-Za-z0-9._/-]+|Use Shift\+Tab to cycle between modes like [A-Za-z]+(?: [A-Za-z]+)* mode|Press Ctrl\+O to toggle auto-approve mode)\.$/u;
const WELCOME_RESUME = /^ {3}Coming from another tool\? Press ctrl\+u to resume your session from moments ago$/u;
const WELCOME_INTRO = [
  /^Grok Build +\d+(?:\.\d+){2}$/u,
  /^Welcome\b.*\bGrok Build!?$/u,
  /^Check out\b.*\/changelog(?:\s+or(?:\s+https:\/\/\S+)?)?$/u,
  /^Resume session\s+ctrl\+r$/u,
  /^New worktree\s+ctrl\+w$/u,
  /^Changelog$/u,
  /^Quit\s+ctrl\+q$/u,
];

/** The welcome screen owns every nonblank row above its tip. */
function unifiedWelcomeRows(rows: readonly string[], composerAt: number): boolean {
  if (composerAt < 3 || (rows[composerAt - 2] ?? '').trim() !== '') return false;
  const hint = rows[composerAt - 3] ?? '';
  if (!WELCOME_TIP.test(hint) && !WELCOME_RESUME.test(hint)) return false;
  let panelWidth = 0;
  let inPanel = false;
  let closedPanel = false;
  let pathSeen = false;
  let introSeen = false;
  let urlExpected = false;
  for (const row of rows.slice(0, composerAt - 3)) {
    if (row.trim() === '') {
      if (urlExpected) return false;
      continue;
    }
    if (/^ {2}(?:[A-Za-z]:\\|\/)\S/u.test(row) && !pathSeen && !introSeen && !inPanel && !closedPanel) {
      pathSeen = true;
      continue;
    }
    if (/^ {3}╭─+╮$/u.test(row) && !introSeen && !inPanel && !closedPanel) {
      panelWidth = stringWidth(row);
      inPanel = true;
      continue;
    }
    if (/^ {3}╰─+╯$/u.test(row) && inPanel && stringWidth(row) === panelWidth) {
      inPanel = false;
      closedPanel = true;
      continue;
    }
    const panelRow = inPanel && stringWidth(row) === panelWidth ? /^ {3}│(.*)│$/u.exec(row) : null;
    const content = panelRow ? panelRow[1]!.trim() :
      !inPanel && !closedPanel && /^ {15}\S/u.test(row) ? row.trim() : null;
    if (content === null) return false;
    if (/^https:\/\/\S+$/u.test(content)) {
      if (!urlExpected) return false;
      urlExpected = false;
      introSeen = true;
      continue;
    }
    if (urlExpected || (content !== '' && !WELCOME_INTRO.some(pattern => pattern.test(content)))) return false;
    urlExpected = /^Check out\b.*\/changelog\s+or$/u.test(content);
    if (content !== '') introSeen = true;
  }
  return !inPanel && !urlExpected && (!closedPanel || introSeen);
}
/**
 * Key hints under an empty composer while a turn runs. With a line already
 * queued, Enter on the empty composer would send the queue at once, so the
 * hints say so; a typed line still queues (see TYPED_BUSY_HINTS).
 */
const BUSY_HINTS = /^ {2}(?:Enter:send now {2}│ {2})?Shift\+Tab:mode {2}│ {2}Ctrl\+c:cancel(?: {2}│ {2}Ctrl\+b:send to bg)?(?: {2}│ {2}Ctrl\+;:queue)? {2}│ {2}Ctrl\+x:shortcuts$/u;
/** Key hints with text in the composer while a turn runs: Enter queues the line. */
const TYPED_BUSY_HINTS = new RegExp(String.raw`^ {2}Enter:queue {2}│ {2}${NEWLINE} {2}│ {2}Shift\+Tab:mode {2}│ {2}Ctrl\+c:cancel {2}│ {2}Ctrl\+Enter:send now {2}│ {2}Ctrl\+x:shortcuts$`, 'u');

export function readiness(view: NudgeView): NudgeReadiness {
  if (view.styled !== undefined && (view.styled.length !== view.rows.length ||
    view.styled.some((line, index) => line.text !== view.rows[index]))) return 'unknown';
  let at = -1;
  for (let i = view.rows.length - 1; i >= 0; i--) {
    if (/^ {2}│ > /u.test(view.rows[i] ?? '')) { at = i; break; }
  }
  const top = view.rows[at - 1] ?? '';
  let edge = at + 1;
  while (view.rows[edge]?.startsWith('  │   ')) edge++;
  const bottom = view.rows[edge] ?? '';
  if (at < 1 || !((/^ {2}╭─/u.test(top) && /^ {2}╰─/u.test(bottom)) ||
    (/^ {2}┌─/u.test(top) && /^ {2}└─/u.test(bottom)))) return 'unknown';
  // ConPTY can retain full-width padding on these footer rows. The frame
  // above owns the rows; only right padding is removed, never body cells.
  const status = (view.rows[edge + 1] ?? '').trimEnd();
  const hints = (view.rows[edge + 2] ?? '').trimEnd();
  const right = stringWidth(view.rows[at]!.trimEnd()) - 1;
  const afterTurn = STATUS.test(status) && IDLE_HINTS.test(hints);
  // During a turn the empty composer keeps the status row and shows the turn's
  // key hints. A typed line under those hints is queued by Enter.
  const busyEmpty = STATUS.test(status) && BUSY_HINTS.test(hints);
  const busyTyped = STATUS.test(status) && TYPED_BUSY_HINTS.test(hints);
  if (busyTyped && view.whenBusy !== undefined && view.expectedDraft === undefined) return 'draft';
  if ((busyEmpty || busyTyped) && view.expectedDraft !== undefined && view.whenBusy === 'skip') return 'busy';
  // Before the first turn the status and key hints are replaced by a blank
  // row and a right-aligned build channel. A rotating hint line above the frame
  // (a tip, or an offer to resume another program's session) identifies this
  // layout; all three rows must be in the live bottom block.
  const welcomeTip = view.rows.slice(Math.max(0, at - 5), at - 1).some((row) => /^ {3}\S/u.test(row));
  const stable = /^ {10,}\[stable\]$/u;
  const welcome = status === '' && stable.test(hints) && welcomeTip;
  // The unified-channel layout has no status row. Its last visible transcript
  // row must close the turn, or the welcome tip must have no transcript.
  const beforeFrame = view.rows.slice(0, at - 1);
  const lastContent = beforeFrame.filter(row => row.trim() !== '').at(-1) ?? '';
  const completedTurn = /^ {5}Worked for \d+(?:\.\d+)?(?:ms|s|m|h)(?: \d+(?:\.\d+)?s)?$/u.test(lastContent);
  const welcomeScreen = unifiedWelcomeRows(view.rows, at);
  const lines = view.styled ?? view.rows.map(text => ({ text, spans: [] }));
  const busy = turnIsBusy(lines, reading, at);
  // Grok may leave two columns after its frame. The earlier synthetic full-width
  // frame is also valid, but a frame from a narrower viewport is not.
  const unifiedFrame = /^ {2}┌─+┐$/u.test(top) && /^ {2}└─+ (?:Grok|Auto)\b.+ ─┘$/u.test(bottom) &&
    (view.viewportCols === right + 1 || view.viewportCols === right + 3) &&
    stringWidth(top) === right + 1 && stringWidth(bottom) === right + 1 &&
    view.cursorHidden !== true && view.cursor !== undefined &&
    view.cursor.y >= at && view.cursor.y < edge && view.cursor.x >= 6 && view.cursor.x < right;
  const unified = status === '' && stringWidth(hints) === right + 1 && unifiedFrame &&
    ((welcomeScreen && UNIFIED_WELCOME.test(hints)) || ((completedTurn || busy) && UNIFIED_IDLE_HINTS.test(hints)) ||
      (view.expectedDraft !== undefined && view.expectedDraft !== '' && (completedTurn || welcomeScreen) &&
        UNIFIED_TYPED_HINTS.test(hints)));
  // Before the first turn, typing replaces the welcome build channel with
  // send keys. The status row is still blank and padded to the full width.
  const welcomeTyped = view.expectedDraft !== undefined && status === '' && IDLE_HINTS.test(hints) &&
    /\bGrok\b/u.test(bottom) && view.cursor?.y === edge - 1 && view.cursor.x >= 6 && view.cursor.x <= right;
  if ((!afterTurn && !welcome && !unified && !welcomeTyped && !busyEmpty && !(busyTyped && view.expectedDraft !== undefined)) ||
    !onlyBlankRowsAfter(view.rows, edge + 2)) return 'unknown';
  // The typed welcome composer's right bar can sit one cell inside the top corner.
  const topRight = stringWidth(top.trimEnd()) - 1;
  if (right !== topRight && !(welcomeTyped && right === topRight - 1)) return 'unknown';
  const pieces: string[] = [];
  for (let y = at; y < edge; y++) {
    const row = view.rows[y]!.trimEnd();
    if (!row.endsWith('│') || stringWidth(row) !== right + 1 || right <= 6) return 'unknown';
    const body = row.slice(6, -1).trimEnd();
    const column = view.cursor?.y === y ? view.cursor.x - 6 : undefined;
    pieces.push(y === edge - 1 ? cursorTail(body, column) : body);
  }
  const occupied = pieces.length !== 1 || pieces[0] !== '';
  if (busy && occupied && view.whenBusy && view.expectedDraft === undefined) return 'draft';
  if (busy && (view.whenBusy === 'skip' || !(busyEmpty || busyTyped))) return 'busy';
  if (view.expectedDraft !== undefined) {
    const width = right - 6;
    const exact = matchesWrappedDraft(pieces, view.expectedDraft, width) ||
      matchesWrappedDraft(pieces, view.expectedDraft, width - 1);
    return exact ? 'ready' : 'draft';
  }
  if (occupied) return busy ? 'busy' : 'draft';
  return busy || busyEmpty ? 'queue' : 'ready';
}
