import xterm from '@xterm/headless';

interface WidthService {
  getStringCellWidth(text: string): number;
}

let widthService: WidthService | undefined;

/** Measure plain text in the same cells as the headless renderer. */
export function stringWidth(text: string): number {
  if (widthService === undefined) {
    // xterm 6 keeps its width helper on the terminal core. Plain row readers
    // can run without a live session, so obtain the service once on first use.
    const terminal = new xterm.Terminal({ cols: 2, rows: 1, scrollback: 0 });
    widthService = (terminal as unknown as { _core: { unicodeService: WidthService } })._core.unicodeService;
  }
  return widthService.getStringCellWidth(text);
}

/** String offset at a terminal column, keeping a wide cell and its marks together. */
export function columnOffset(text: string, column: number): number {
  if (stringWidth(text) <= column) return text.length;
  let cells = 0;
  let offset = 0;
  for (const glyph of text) {
    cells += stringWidth(glyph);
    if (cells > column) break;
    offset += glyph.length;
  }
  return offset;
}
