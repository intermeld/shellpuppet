import type { StyledLine } from '../../core/renderer.js';
import { columnOffset, stringWidth } from '../../core/stringWidth.js';
import { claudeEditorTopRule } from './nudge.js';

export interface ClaudePanel {
  start: number;
  end: number;
  left: number;
  right: number;
  plan: boolean;
}

const VIEWER = /^(?:Diff viewer|File viewer|Preview|\/diff)(?:\b|$)/iu;
const START_CONTROL = /^\[\s*Start\s*\]/iu;
const START = /^\[\s*Start\s*\]\s+(?:enter to start · → to comment(?: · esc to close)?|type to comment(?: · ↑\/↓ to move)? · esc to go back|clear the prompt to comment)$/iu;
const HINT = /^→ to comment on plan · esc to close$/iu;
const CHOICES = /^❯\s*1[.)]\s*\S.*\b2[.)]\s*\S/iu;

/** A resize can clip the hint or wrap a complete Start row into the left half. */
export function claudePanelPart(row: string, width: number): boolean {
  const edge = /[┌╭└╰][─━]{8,}|│\s*(?:\[\s*Start\s*\]|✕\s*$)/iu.exec(row);
  return !!edge && (edge.index === 0 || stringWidth(row.slice(0, edge.index)) >= width / 2 ||
    START.test(row.slice(edge.index + 1).trim()));
}

function panelKind(lines: readonly string[], start = START): 'plan' | 'viewer' | null {
  const heading = lines.find(line => line && line !== '✕') ?? '';
  if (VIEWER.test(heading)) return 'viewer';
  if (heading === 'Plan awaiting approval' ||
      lines.slice(-3).some(line => start.test(line) || HINT.test(line) || CHOICES.test(line))) return 'plan';
  return null;
}

function editorAt(rows: readonly string[], first: number): { row: number; width: number } | undefined {
  for (let row = rows.length - 2; row > first; row--) {
    if (!/^❯(?:[ \u00a0]|$)/u.test(rows[row] ?? '')) continue;
    const top = rows[row - 1] ?? '';
    const bottom = rows[row + 1] ?? '';
    if (bottom && !rows.slice(row + 1).some(line => /^─{10,}$/u.test(line))) continue;
    if (claudeEditorTopRule(top)) return { row: row - 1, width: stringWidth(top) };
    if (/^─{10,}$/u.test(bottom)) return { row: row - 1, width: stringWidth(bottom) };
  }
}

function atColumn(row: string, column: number): string {
  return row.slice(columnOffset(row, column), columnOffset(row, column + 1));
}

/** Locate panel chrome within the current physical viewport. */
export function claudePanel(rows: readonly string[], viewportRows = Math.min(rows.length, 512),
  heldPlan = false): ClaudePanel | null {
  const first = Math.max(0, rows.length - viewportRows);
  const editor = editorAt(rows, first);
  if (!editor) return null;
  const { width } = editor;
  // Only blank spacing can separate the current panel from the editor.
  let end = editor.row - 1;
  while (end >= first && !rows[end]?.trim()) end--;
  if (end < editor.row - 3 || end < first + 3) return null;
  const bottom = rows[end]!.trimEnd();
  for (let left = Math.floor(width / 2); left < width - 20; left++) {
    const bar = (row: number) => atColumn(rows[row] ?? '', left) === '│';
    if (!bar(end)) continue;
    let start = end;
    // Bridge a single missing divider row during repaint.
    while (start > first && (bar(start - 1) || (start - 2 >= first && bar(start - 2)))) {
      const row = rows[--start]!;
      if (/^│\s*✕\s*$/u.test(row.slice(columnOffset(row, left)))) break;
    }
    if (end - start < 5) continue;
    const right = rows.slice(start, end + 1).map(line => line.slice(columnOffset(line, left + 1)).trim());
    // With the divider and close button in place, the hint can change as the editor fills.
    const hasClose = right[0] === '✕';
    const hasChrome = hasClose || right.slice(-3).some(line => START.test(line) || /esc to close/iu.test(line));
    const kind = hasChrome && panelKind(right, hasClose ? START_CONTROL : START);
    if (kind) return { start, end, left, right: width - 1, plan: kind === 'plan' };
  }
  const match = /[└╰][─━]{8,}[┘╯]$/u.exec(bottom);
  if (!match || stringWidth(bottom) !== width) return null;
  const left = stringWidth(bottom.slice(0, match.index));
  // An upper panel spans the editor. An indented quotation is not a sidebar.
  if (left > 0 && left < width / 2) return null;
  const right = width - 1;
  const inner: string[] = [];
  for (let start = end - 1; start >= first; start--) {
    const row = rows[start] ?? '';
    const top = /[┌╭][─━]{8,}(?:✕[─━]*)?[┐╮]\s*$/u.exec(row);
    if (top && stringWidth(row.slice(0, top.index)) === left && stringWidth(row.trimEnd()) === width) {
      const kind = panelKind(inner.reverse());
      return { start, end, left, right, plan: kind === 'plan' || (!kind && heldPlan && top[0].includes('✕')) };
    }
    if (atColumn(row, left) !== '│' || atColumn(row, right) !== '│') break;
    inner.push(row.slice(columnOffset(row, left + 1), columnOffset(row, right)).trim());
  }
  return null;
}

/** Claude can repaint a blank row right to the edge. The next row continues no text. */
export function clearWrapAfterBlank<T extends Pick<StyledLine, 'text' | 'wrapped' | 'confirmedWrap'>>(
  line: T, row: number, lines: readonly T[]): T {
  if ((line.wrapped || line.confirmedWrap) && row > 0 && !lines[row - 1]!.text.trim())
    return { ...line, wrapped: false, confirmedWrap: false };
  return line;
}

/** Keep transcript columns while removing ink from the current side panel. */
export function withoutClaudePanel(lines: readonly StyledLine[], viewportRows?: number): readonly StyledLine[] {
  const panel = claudePanel(lines.map(line => line.text), viewportRows);
  return lines.map((line, row) => {
    if (!panel || row < panel.start || row > panel.end) return clearWrapAfterBlank(line, row, lines);
    const text = line.text.slice(0, columnOffset(line.text, panel.left)).trimEnd();
    // A full-width panel repaint can mark this physical row as a wrap of the
    // panel row above. The left transcript starts at its own column zero.
    return { ...line, text, wrapped: false, confirmedWrap: false, spans: line.spans.flatMap(span =>
      span.from >= text.length ? [] : [{ ...span, to: Math.min(span.to, text.length) }]) };
  });
}
