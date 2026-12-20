import type { StyledLine } from '../../core/renderer.js';

export interface ClaudePanel {
  start: number;
  end: number;
  left: number;
  right: number;
  plan: boolean;
}

/** Recognise a framed panel from its geometry, heading and own controls. */
export function claudePanel(rows: readonly string[]): ClaudePanel | null {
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
        const heading = inner[0]?.trim() ?? '';
        const controls = inner.slice(-2).map(line => line.trim());
        const plan = /^Plan(?: awaiting approval)?$/iu.test(heading) &&
          controls.some(line => /^❯\s*1[.)]\s*(?:Allow|Approve|Proceed)\b.*\b2[.)]\s*(?:Deny|Reject|No)\b/iu.test(line));
        const viewer = /^(?:Diff viewer|File viewer|\/diff)(?:\b|$)/iu.test(heading);
        if (!plan && !viewer) break;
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
