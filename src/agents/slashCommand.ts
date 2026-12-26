import type { AgentModule, NudgeView } from './types.js';
import { claudeEditorFrame } from './claude/nudge.js';
import { commandCompletion } from './hermes/frame.js';
import { commandList } from './muse/input.js';
import { lastMatchingRow } from './nudgeReading.js';

/** Only these editors can prove a slash command before and after Enter.
 * Paths, indented text and a bare slash keep their ordinary treatment. */
export function slashCommand(agent: string, body: string): string | undefined {
  // The bar editors close the list for arguments and paths. Keep the
  // ordinary caret and draft checks for those complete lines.
  if (agent === 'opencode' || agent === 'mimo') return /^\/[\w-]+(?:[.:][\w-]+)*$/u.test(body) ? body : undefined;
  if (!['muse', 'claude', 'codex', 'grok', 'hermes'].includes(agent)) return;
  return /^(\/[\w-]+(?:[.:][\w-]+)*)(?: +\S[^\r\n]*)?$/u.exec(body)?.[1];
}

/** Read a choice attached to the current input. Undefined means that no
 * list is visible. A list without one safe selection returns null. */
export function slashSelection(agent: string, view: NudgeView): string | null | undefined {
  const { rows, styled } = view;
  if (agent === 'muse') {
    const list = commandList(rows, styled, view.viewportCols);
    return list ? list.selected ?? null : undefined;
  }
  if (agent === 'hermes') {
    const footer = lastMatchingRow(rows, /^ ☤ /u);
    const line = styled?.[footer - 1];
    return line && commandCompletion(line);
  }
  if (agent === 'grok' && view.cursor) {
    // A second box with a slash choice below the focused input takes
    // precedence over the draft. Its disappearance cannot prove a match.
    const input = view.cursor.y;
    if (rows[input]?.startsWith('  │ > /') && rows.slice(input + 1).some(row => row.startsWith('  │ > /'))) return null;
    return;
  }
  let last: number;
  if (agent === 'claude') {
    const frame = claudeEditorFrame(rows, view.viewportCols);
    if (!frame) return;
    // Claude's pointer and unmarked commands align above the upper rule.
    last = frame.top - 1;
  } else if (agent === 'codex' && view.cursor) {
    // Unruled Codex leaves a blank line between its popup and the input.
    const input = view.cursor.y;
    if (!rows[input]?.startsWith('› /') || rows[input - 1] !== '') return;
    last = input - 2;
  } else return;
  let selected: string | undefined;
  for (let i = last; i >= 0; i--) {
    const row = /^([›> ] )(\/[\w.:-]+)(?: |$)/u.exec(rows[i]!);
    if (!row) break;
    const marked = agent === 'claude' ? row[1] === '> ' :
      row[1] === '› ' && styled?.[i]?.spans.some(s => s.inverse && s.from <= 2 && s.to >= 2 + row[2]!.length);
    if (!marked) continue;
    if (selected) return null;
    selected = row[2];
  }
  return selected;
}

/** Before the idle hint returns, a bare marker alone is ambiguous. Check
 * the focused frame or the unruled Codex input and its footer.
 * This evidence is only for a command we have just seen and submitted. */
export function clearedCommand(module: AgentModule, view: NudgeView): boolean {
  const { cursor, rows } = view;
  if (view.cursorHidden || cursor?.x !== 2) return false;
  const row = cursor.y;
  if (module.name === 'codex' && rows[row] === '›' && rows[row + 1] === '' &&
      rows[row + 2]?.trim() && rows.slice(row + 3).every(line => !line.trim())) {
    return module.input?.composerVisible?.(view) === true;
  }
  if ((module.name !== 'hermes' && module.name !== 'muse') || rows[row] !== '❯') return false;
  const span = module.nudge?.inputProof?.(view).span;
  return span?.marker.row === row && span.frame.bottom === row + 1 && !span.occupied;
}

/** A command can replace the editor with a panel. Require a new title
 * naming that command and the panel's own controls. Neither a transcript
 * mention nor the disappearance of the editor is sufficient. */
export function commandPanelOpened(command: string, before: string, after: string): boolean {
  const token = command.toLowerCase();
  const name = token.slice(1).replaceAll('-', ' ');
  const selection = /^(?:choose|select|switch) (?:a |the )?/u;
  const close = /\besc(?:ape)?(?: +(?:to +)?|: *)(?:close|dismiss|cancel|go back)\b/iu;
  const panel = (screen: string) => {
    const rows = screen.trim().split('\n');
    for (let i = 0; i < rows.length; i++) {
      const heading = rows[i]!.trim().replace(/^[│┃╭┌─━ ]+|[│┃╮┐─━ ]+$/gu, '').toLowerCase();
      if (heading !== token && heading.replace(selection, '') !== name) continue;
      const boxed = /^[│┃╭┌]/u.test(rows[i]!.trim());
      if (!boxed && i !== 0) continue;
      // A chooser may replace the whole editor, with no border or key hint.
      if (!boxed && selection.test(heading)) {
        let count = 0, marked = 0;
        for (let j = i + 1; j < rows.length; j++) {
          if (!/^(?:[⟩❯›>] | {2})[^\s/]/u.test(rows[j]!)) break;
          if (!rows[j]!.startsWith(' ')) marked++;
          count++;
        }
        if (count >= 2 && marked === 1 && count === rows.length - 1) return true;
      }
      if (!boxed) return rows.length > 1 && close.test(rows.at(-1)!);
      // A boxed title must belong to the same drawing as the dismiss key.
      if (!/^[╭┌]/u.test(rows[i]!.trim()) && !/^[╭┌][─━]+[╮┐]$/u.test(rows[i - 1]?.trim() ?? '')) continue;
      let controls = false;
      for (let j = i + 1; j < rows.length; j++) {
        const row = rows[j]!.trim();
        if (/^[╰└][─━]+[╯┘]$/u.test(row)) return controls;
        if (!/^[│┃].*[│┃]$/u.test(row)) break;
        if (close.test(row)) controls = true;
      }
    }
    return false;
  };
  return panel(after) && !panel(before);
}
