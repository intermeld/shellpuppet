import type { StyledLine } from '../../core/renderer.js';

export interface ClaudePanel {
  start: number;
  end: number;
  left: number;
  right: number;
  plan: boolean;
}

/** Recognise a framed panel from its geometry and controls, not transcript words alone. */
export function claudePanel(rows: readonly string[]): ClaudePanel | null {
  for (let start = 0; start < rows.length - 3; start++) {
    const top = /([┌╭])[─━]{8,}([┐╮])\s*$/u.exec(rows[start] ?? '');
    if (!top) continue;
    const left = top.index;
    const right = left + top[0].trimEnd().length - 1;
    const inner: string[] = [];
    for (let end = start + 1; end < Math.min(rows.length, start + 30); end++) {
      const row = rows[end] ?? '';
      if (row[left] === '└' || row[left] === '╰') {
        if (row[right] !== '┘' && row[right] !== '╯') break;
        const body = inner.join('\n');
        const hint = /→ to comment · esc to close/iu.test(body);
        const plan = /\bplan\b/iu.test(body) &&
          (hint || /\b(?:approve|approval|proceed|allow)\b/iu.test(body));
        if (!plan && !/\b(?:diff|file)\b/iu.test(body)) break;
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
