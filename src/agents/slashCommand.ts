import type { AgentModule, NudgeView } from './types.js';

/** Only these editors can prove a slash command before and after Enter.
 * Paths, indented text and a bare slash keep their ordinary treatment. */
export function slashCommand(agent: string, body: string): string | undefined {
  if (!['muse', 'claude', 'codex', 'grok', 'hermes'].includes(agent)) return;
  return /^(\/[\w-]+(?:[.:][\w-]+)*)(?: +\S[^\r\n]*)?$/u.exec(body)?.[1];
}

/** Before the idle hint returns, a bare marker alone is ambiguous. Check
 * the focused Hermes frame or the unruled Codex input and its footer.
 * This evidence is only for a command we have just seen and submitted. */
export function clearedCommand(module: AgentModule, view: NudgeView): boolean {
  const { cursor, rows } = view;
  if (view.cursorHidden || cursor?.x !== 2) return false;
  const row = cursor.y;
  if (module.name === 'codex' && rows[row] === '›' && rows[row + 1] === '' &&
      rows[row + 2]?.trim() && rows.slice(row + 3).every(line => !line.trim())) {
    return module.input?.composerVisible?.(view) === true;
  }
  if (module.name !== 'hermes' || rows[row] !== '❯') return false;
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
