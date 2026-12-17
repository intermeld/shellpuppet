import type { IBuffer, Terminal } from '@xterm/headless';

type Address = { row: number; col: number; sequence: number };

/** Observe ConPTY's cursor-addressed PSReadLine redraw without consuming any VT. */
export class WindowsShellEcho {
  private sequence = 0;
  private address?: Address;
  private beforeColour?: Address;
  private delimiter?: Address;

  constructor(term: Terminal) {
    term.parser.registerCsiHandler({ final: 'H' }, ([row, col]) => {
      this.sequence++;
      this.address = typeof row === 'number' && typeof col === 'number' && row > 0 && col > 0
        ? { row: term.buffer.active.baseY + row - 1, col: col - 1, sequence: this.sequence } : undefined;
      this.beforeColour = this.address;
      return false;
    });
    term.parser.registerCsiHandler({ final: 'm' }, () => {
      const at = this.beforeColour;
      this.beforeColour = undefined;
      const buffer = term.buffer.active;
      // PSReadLine positions the cursor, prints its delimiter, then colours the input.
      if (at && buffer.baseY + buffer.cursorY === at.row && buffer.cursorX === at.col + 2 &&
        buffer.getLine(at.row)?.translateToString(false, at.col, at.col + 2) === '> ') this.delimiter = at;
      return false;
    });
  }

  track(buffer: IBuffer, row: number, col: number, cols: number, prompt: string, body: string) {
    const since = this.sequence;
    const addressed = (at: Address | undefined, y: number, x: number) =>
      at !== undefined && at.sequence > since && at.row === y && at.col === x;
    const pathCell = col === cols && cols >= 3 ? buffer.getLine(row)?.getCell(cols - 3) : undefined;
    const pathChar = pathCell?.getWidth() === 1 ? pathCell.getChars() : '';
    let marginNewline = false;
    for (let y = buffer.baseY; col < cols && y < row; y++) {
      if (!buffer.getLine(y + 1)?.isWrapped && buffer.getLine(y)?.getCell(cols - 1)?.getChars()) {
        marginNewline = true;
        break;
      }
    }
    const nextWasEmpty = buffer.getLine(row + 1)?.translateToString(true) === '';
    const positioning = (y: number, x: number) => addressed(this.address, y, x) &&
      buffer.baseY + buffer.cursorY === y && buffer.cursorX >= x && buffer.cursorX <= x + 2;
    return () => {
      const line = buffer.getLine(row);
      if (!line) return undefined;
      if (col >= 2 && col < cols && buffer.cursorX === col && positioning(row, col - 2) &&
        (line.translateToString(true, col) || buffer.getLine(row + 1)?.isWrapped)) {
        // ConPTY can deliver the delimiter before PSReadLine repaints the
        // input, leaving the earlier echo visible after the caret.
        return { prompt, delimiterRedraw: true };
      }
      if (pathChar) {
        // At the right edge the native cursor is clamped to the last cell.
        // Only the final path cell and the delimiter can be repainted here.
        const head = prompt.slice(0, -2 - pathChar.length);
        if (positioning(row, cols - 3)) return { prompt: head, positioningCol: cols - 3 };
        if (addressed(this.delimiter, row, cols - 3) && line.translateToString(false, cols - 3, cols - 1) === '> ') {
          return { prompt: head + '> ' };
        }
      }
      if (col === cols && addressed(this.address, row, cols - 1)) {
        // ConPTY can paint the first letter over the trailing blank before
        // the addressed delimiter arrives. This frame cannot authorise Enter.
        return { prompt: prompt.slice(0, -1), provisional: true };
      }
      if (marginNewline && nextWasEmpty && col >= 2) {
        // A previous right-margin newline can put ConPTY one row below xterm.
        // Keep the entire original prompt and any echoed prefix on its row.
        // The new row must have been empty at the anchor and contain only
        // indentation before the addressed delimiter.
        const next = buffer.getLine(row + 1);
        const prefix = line.translateToString(true, col).replace(/ +$/u, '');
        if (next && !next.isWrapped && body.startsWith(prefix)) {
          const head = prompt + line.translateToString(false, col) + ' '.repeat(col - 2);
          if (positioning(row + 1, col - 2)) return { prompt: head, positioningCol: col - 2 };
          if (addressed(this.delimiter, row + 1, col - 2) && next.translateToString(false, 0, col) === ' '.repeat(col - 2) + '> ') {
            return { prompt: head + '> ' };
          }
        }
      }
      return undefined;
    };
  }
}
