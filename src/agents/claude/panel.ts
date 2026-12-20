import type { StyledLine } from '../../core/renderer.js';
import { claudeEditorTopRule } from './nudge.js';

export interface ClaudePanel {
  start: number;
  end: number;
  left: number;
  right: number;
  plan: boolean;
}

/** Locate a side or upper panel from its complete, right-aligned border. */
export function claudePanel(rows: readonly string[]): ClaudePanel | null {
  const width = rows.reduce((longest, row) => Math.max(longest, row.length), 0);
  for (let start = 0; start < rows.length - 3; start++) {
    const top = /([┌╭])[─━]{8,}([┐╮])\s*$/u.exec(rows[start] ?? '');
    if (!top) continue;
    const left = top.index;
    const right = left + top[0].trimEnd().length - 1;
    const inner: string[] = [];
    for (let end = start + 1; end < rows.length; end++) {
      const row = rows[end] ?? '';
      if (row[left] === '└' || row[left] === '╰') {
        if (row[right] !== '┘' && row[right] !== '╯') break;
        const editorBelow = rows.some((line, index) => index > end && claudeEditorTopRule(line) &&
          /^❯(?:[ \u00a0]|$)/u.test(rows[index + 1] ?? ''));
        if (right !== width - 1 || (left === 0 && !editorBelow)) break;
        const heading = inner[0]?.trim() ?? '';
        const controls = inner.slice(-2).map(line => line.trim());
        const viewer = /^(?:Diff viewer|File viewer|\/diff)(?:\b|$)/iu.test(heading);
        const plan = !viewer && (/^Plan(?: awaiting approval)?$/iu.test(heading) ||
          controls.some(line => /^→ to comment on plan · esc to close$/iu.test(line) ||
            /^❯\s*1[.)]\s*\S.*\b2[.)]\s*\S/iu.test(line)));
        return { start, end, left, right, plan };
      }
      if (row[left] !== '│' || row[right] !== '│') break;
      inner.push(row.slice(left + 1, right));
    }
  }
  return null;
}

/** Keep the transcript columns and row positions while removing panel ink. */
export function withoutClaudePanel(lines: readonly StyledLine[]): readonly StyledLine[] {
  const panel = claudePanel(lines.map(line => line.text));
  if (!panel) return lines;
  return lines.map((line, row) => {
    if (row < panel.start || row > panel.end) return line;
    const text = line.text.slice(0, panel.left).trimEnd();
    return { ...line, text, spans: line.spans.flatMap(span =>
      span.from >= text.length ? [] : [{ ...span, to: Math.min(span.to, text.length) }]) };
  });
}
