import type { AgentSignature } from '../core/reasoning.js';
import type { StyledLine } from '../core/renderer.js';
import type { NudgeView } from './types.js';

/** Slash drafts use the ordinary composer even when the slash follows whitespace. */
export function isSlashDraft(body: string): boolean {
  return body.trimStart().startsWith('/');
}

/** A framed input row can span several physical rows before the lower rule. */
export function framedComposerVisible(reading: AgentSignature, view: NudgeView, footer?: RegExp,
  titledRule?: (line: StyledLine) => boolean): boolean {
  if (!reading.composer.text || !reading.frame?.text) return false;
  const marker = new RegExp(reading.composer.text, 'u');
  const rule = new RegExp(reading.frame.text, 'u');
  const chrome = reading.chrome?.flatMap(test => test.text ? [new RegExp(test.text, 'u')] : []) ?? [];
  for (let i = view.rows.length - 1; i > 0; i--) {
    if (view.styled?.[i]?.wrapped || !marker.test(view.rows[i]! + ' ')) continue;
    const above = view.rows[i - 1]!;
    const styledAbove = view.styled?.[i - 1];
    if (!rule.test(above) && !chrome.some(test => test.test(above)) && !(styledAbove && titledRule?.(styledAbove))) return false;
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
