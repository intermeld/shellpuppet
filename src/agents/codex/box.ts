import { isSlashDraft } from '../input.js';
import { bodyStyles } from '../nudgeReading.js';
import type { NudgeView } from '../types.js';
import { matchesRuledDraft, readCodexInput, ruledDraftAction } from './nudge.js';

export const pastePlaceholder = /^› (\[Pasted Content (?<chars>\d+(?:,\d{3})*) chars\])\s*$/u;

export function boxVisible(view: NudgeView): boolean {
  return readCodexInput(view).span !== undefined;
}

/** Match all the rows between the two rules, including the insertion point on the last row. */
export function matchBox(view: NudgeView, body: string, previous: ReadonlySet<string> | null): boolean | undefined {
  if (isSlashDraft(body)) return undefined;
  const proof = readCodexInput(view);
  if (!proof.span) return undefined;
  if (proof.span.trimmedContent) return false;
  const at = proof.span.marker.row;
  const end = proof.span.frame.bottom;
  const lines = view.styled!;
  const cursor = view.cursor;
  if (cursor?.y !== end - 1) return false;
  const input = lines.slice(at, end);
  const first = input[0]!;
  // An exact queued draft can take more text. Only an idle one can take Enter.
  const action = ruledDraftAction(view, proof.span.frame);
  if (!action || (!view.proveDraft && action !== 'idle')) return false;
  const ink = bodyStyles(first);
  if (ink.some(style => style.dim || style.inverse)) return false;
  const placeholder = pastePlaceholder.exec(first.text);
  if (placeholder) {
    const label = placeholder[1]!;
    if (input.length !== 1 || !previous || previous.has(label) || first.text !== '› ' + label || cursor.x !== first.text.length ||
      !ink.length || !ink.every(style => style.fg === 'p6') || /\p{Cc}/u.test(body.replace(/[\r\n]/gu, ''))) return false;
    const count = Number(placeholder.groups!['chars']!.replaceAll(',', ''));
    return count === Array.from(body).length || count === Array.from(body.replaceAll('\r\n', '\n')).length;
  }
  return matchesRuledDraft(input, body, view, at);
}
