import xterm from '@xterm/headless';
import { installTerminalWidth } from './terminalWidth.js';

let widthService: ReturnType<typeof installTerminalWidth> | undefined;

function service() {
  if (widthService === undefined) {
    // Plain row readers can run without a live session.
    const terminal = new xterm.Terminal({ cols: 2, rows: 1, scrollback: 0, allowProposedApi: true });
    widthService = installTerminalWidth(terminal);
  }
  return widthService;
}

/** Measure plain text in the same cells as the headless renderer. */
export function stringWidth(text: string): number {
  return service().getStringCellWidth(text);
}

/** String offset at a terminal column, keeping a wide cell and its marks together. */
export function columnOffset(text: string, column: number): number {
  const unicode = service();
  let cells = 0;
  let preceding = 0;
  let start = 0;
  let offset = 0;
  for (const glyph of text) {
    const info = unicode.charProperties(glyph.codePointAt(0)!, preceding);
    // A joined pictograph can widen a cell already counted at the cut.
    if (info & 1) cells -= (preceding >> 1) & 3;
    else start = offset;
    cells += (info >> 1) & 3;
    if (cells > column) return start;
    preceding = info;
    offset += glyph.length;
  }
  return offset;
}
