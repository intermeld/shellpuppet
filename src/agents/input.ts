import type { AgentSignature } from '../core/reasoning.js';
import type { NudgeView } from './types.js';

/** Slash drafts use the ordinary composer even when the slash follows whitespace. */
export function isSlashDraft(body: string): boolean {
  return body.trimStart().startsWith('/');
}

/** The prompt marker differs, but the paste label and its count are shared. */
export function countedPaste(marker: '›' | '❯'): RegExp {
  const prefix = marker === '›' ? '› ' : '❯[ \u00a0]';
  return new RegExp('^' + prefix + String.raw`(\[Pasted Content (?<chars>\d+(?:,\d{3})*) chars\])\s*$`, 'u');
}

/** A label can also be the whole of an earlier user turn. Ignore quoted examples in prose. */
const lineLabel = /(\[Pasted ~(?<lines>[1-9]\d*) lines\])/u;
export const linePaste = new RegExp('^' + lineLabel.source + ' ?$', 'u');
export const barPastePlaceholder = new RegExp('^(?: *┃  | {5}> )' + lineLabel.source +
  '(?: {2,}\\d{1,2}:\\d{2}(?: ?[AP]M)?)? *$', 'u');

function freshLabel(match: RegExpExecArray, body: string, previous: ReadonlySet<string> | null): boolean {
  return !!previous && !previous.has(match[1]!) && !/\p{Cc}/u.test(body.replace(/[\r\n]/gu, ''));
}

export function matchesLinePaste(match: RegExpExecArray, body: string, previous: ReadonlySet<string> | null): boolean {
  // The editor shows the label only after the closing paste marker, sent after the last character.
  return freshLabel(match, body, previous) && !!body.trim() &&
    Number(match.groups!['lines']) === body.split(/\r\n?|\n/u).length;
}

/** A count can describe a partial paste. Only a fresh label can prove progress. */
export function freshPasteCount(match: RegExpExecArray, body: string, previous: ReadonlySet<string> | null): number | false {
  if (!freshLabel(match, body, previous)) return false;
  return Number(match.groups!['chars']!.replaceAll(',', ''));
}

/** Codex can turn CRLF into LF. Muse counts both code points even during a paste. */
export function matchesCountedPaste(match: RegExpExecArray, body: string, previous: ReadonlySet<string> | null): boolean {
  const count = freshPasteCount(match, body, previous);
  return count === Array.from(body).length || count === Array.from(body.replaceAll('\r\n', '\n')).length;
}

/** A framed input row can span several physical rows before the lower rule. */
export function framedComposerVisible(reading: AgentSignature, view: NudgeView, footer?: RegExp): boolean {
  if (!reading.composer.text || !reading.frame?.text) return false;
  const marker = new RegExp(reading.composer.text, 'u');
  const rule = new RegExp(reading.frame.text, 'u');
  const chrome = reading.chrome?.flatMap(test => test.text ? [new RegExp(test.text, 'u')] : []) ?? [];
  for (let i = view.rows.length - 1; i > 0; i--) {
    if (view.styled?.[i]?.wrapped || !marker.test(view.rows[i]! + ' ')) continue;
    const above = view.rows[i - 1]!;
    if (!rule.test(above) && !chrome.some(test => test.test(above))) return false;
    const below = view.rows.findIndex((row, index) => index > i && rule.test(row));
    return below > i && view.cursor !== undefined && (view.cursor.y <= below ||
      (view.cursor.y === below + 1 && footer?.test(view.rows[below + 1] ?? '') === true));
  }
  return false;
}

/** A single line of typed text followed by its submitting key. */
export function submittingText(data: string, key = '\r'): boolean {
  if (!data.endsWith(key)) return false;
  const body = data.slice(0, -key.length);
  return !/[\r\n]/.test(body) &&
    Array.from(body).some((character) => character > ' ' && character !== '\x7f');
}
