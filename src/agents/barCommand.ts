import type { StyledLine } from '../core/renderer.js';
import { columnOffset, stringWidth } from '../core/stringWidth.js';
import { barHintInk, readBarEditor } from './barNudge.js';
import type { NudgeView } from './types.js';

/** Reject gaps, inverse overlays and partial repaints within a colour run. */
function colour(line: StyledLine, start: number, end: number, field: 'bg' | 'fg'): string | undefined {
  let value: string | undefined;
  for (const span of line.spans) {
    if (span.to <= start || span.from >= end) continue;
    const ink = span[field];
    if (span.from > start || !ink || span.inverse || (value && ink !== value)) return;
    value = ink;
    start = span.to;
    if (start >= end) return value;
  }
}

interface Entry {
  label: string;
  command: string;
  fill: string;
  ink: string;
}

function selectedEntry(entries: Entry[], draft: string, ink: string, mimo: boolean) {
  // MiMo changes the name ink. OpenCode matches the active edge to the box.
  const marked = entries.filter(entry => mimo ? entry.ink !== ink : entry.ink === ink);
  if (marked.length !== 1) return;
  const selected = marked[0]!;
  if (selected.fill === draft) return;
  // Even with two rows the independent mark and the highlight must agree.
  // OpenCode can give the editor a separate background from the entire list.
  const others = entries.filter(entry => entry !== selected);
  if (others.some(entry => entry.fill === selected.fill || entry.fill !== others[0]!.fill ||
      (mimo && entry.fill !== draft))) return;
  return selected;
}

/** An old copy can veto a submit even if its cursor or list is missing. */
export function barCommandPresent(agent: string, view: NudgeView, body: string): boolean {
  const box = readBarEditor(view, agent, 'command');
  return !('reason' in box) && box.pieces[0] === body;
}

/** Direct typing only. The popup shares the left gutter with the box.
 * Return just the cells that must settle, excluding animated margins. */
export function barCommandList(agent: string, view: NudgeView, body: string) {
  if (!view.styled || view.viewerEchoPending) return;
  const box = readBarEditor(view, agent, 'command');
  if ('reason' in box || box.busy || box.trimmedContent || box.pieces[0] !== body) return;
  const { row, from } = box.editable[0]!;
  const offset = box.offsets[0]!;
  if (barHintInk(view, row, offset, body.length)) return;
  if (box.cursor?.y !== row || box.cursor.x !== from + stringWidth(body)) return;
  const input = view.styled[row]!;
  const mimo = agent === 'mimo';
  const draft = colour(input, offset, offset + body.length, 'bg');
  const ink = mimo ? colour(input, offset, offset + body.length, 'fg') : colour(input, offset - 3, offset - 2, 'fg');
  if (!draft || !ink) return;
  const entries: Entry[] = [];
  let i = box.top - 1;
  for (; i >= 0; i--) {
    const line = view.styled[i]!;
    const left = columnOffset(line.text, from - 3);
    const right = columnOffset(line.text, box.end - 1);
    if (line.text[left] !== '┃' && line.text[right] !== '┃') break;
    if (line.text[left] !== '┃' || line.text[right] !== '┃') return;
    const label = line.text.slice(left + 1, right);
    const command = /^ *(\/[\w.:-]+)(?= |$)/u.exec(label)?.[1];
    const fill = colour(line, left + 1, right, 'bg');
    if (!command || !fill) return;
    const start = mimo ? left + 1 + label.indexOf(command) : left;
    const mark = colour(line, start, start + (mimo ? command.length : 1), 'fg');
    if (!mark) return;
    entries.push({ label, command, fill, ink: mark });
  }
  // A list cut through the top of the viewport can hide a selection.
  if (i < 0 || !entries.length) return;
  // A gap between choices is an incomplete paint. Do not treat just
  // the bottom fragment as a one-entry list.
  for (; i >= 0; i--) {
    const row = view.rows[i]!;
    const above = row.slice(columnOffset(row, from - 3), columnOffset(row, box.end));
    if (!above.trim()) continue;
    if (/^┃ *\//u.test(above)) return;
    break;
  }
  const selected = selectedEntry(entries, draft, ink, mimo);
  if (selected?.command !== body) return;
  return { foot: box.foot, drawing: JSON.stringify([row, from, box.end, entries, draft, ink]) };
}
