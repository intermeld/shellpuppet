/**
 * ANSI stream → plain-text screen grid, via a headless terminal emulator.
 *
 * Wraps `@xterm/headless` so the rest of the system never touches xterm APIs
 * directly. One renderer per session; the daemon feeds it every byte the PTY
 * emits and reads back clean text for snapshots, waits and finds.
 *
 * No I/O and no logging: pure transformation.
 */

// DO NOT "simplify" this to `import { Terminal } from '@xterm/headless'`.
// The package is a CJS bundle whose named exports Node's CJS-ESM lexer cannot
// detect: under raw Node ESM the named import is `undefined` at runtime, even
// though the typings say otherwise, and Vitest's transform pipeline hides the
// breakage in tests. Verified on Node 22.22.2. The default import is the
// module object.
import xterm from '@xterm/headless';
import type { Terminal as XtermTerminal, IBufferLine, IBufferCell } from '@xterm/headless';
// Same CJS-bundle caveat as `@xterm/headless` above: default import, then destructure.
import serializeAddon from '@xterm/addon-serialize';
import type { SerializeAddon as XtermSerializeAddon } from '@xterm/addon-serialize';
import { DEFAULT_COLS, DEFAULT_ROWS, DEFAULT_SCROLLBACK } from './types.js';
import { WindowsShellEcho } from './windowsShellEcho.js';
import { installTerminalWidth } from './terminalWidth.js';
import type { CursorPosition } from './types.js';
import { markSelectedOption } from './selection.js';
import { detectPrompt } from './promptDetector.js';
import type { PromptCellRow } from './promptText.js';
import { promptShapesFor } from '../agents/index.js';
import { hasClippedQuestionShape } from '../agents/opencode/prompts.js';
import { hasPromptFooter } from '../agents/hermes/prompts.js';
import { hasActionBoxFooter } from '../agents/grok/actionBox.js';
import { grokPanel } from '../agents/grok/panel.js';
import { countdownStart } from '../agents/claude/prompts.js';

const { Terminal } = xterm;
const { SerializeAddon } = serializeAddon;

export const POWERSHELL_PROMPT = /^PS [^>]+>$/u;

/** Pinned xterm 6.0.0 keeps the parsed print operation and backing rows on its core. */
interface PrintCore {
  buffer: { x: number; y: number; ybase: number; lines: { get(index: number): object | undefined } };
  _inputHandler: { print: (this: PrintCore['_inputHandler'], data: Uint32Array, start: number, end: number) => void };
}

const CLEAR_AND_HOME = '\x1b[2J\x1b[H';

/** Only printing, CRLF and rendition changes advance through a fresh drawing. */
function isForwardOutput(data: string): boolean {
  // eslint-disable-next-line no-control-regex -- reject terminal controls other than CRLF and SGR
  return !/[\x00-\x1f\x7f-\x9f]/u.test(data.replace(/\r\n|\x1b\[[\d;:]*m/gu, ''));
}

export interface RendererOptions {
  agent?: string;
  cols?: number;
  rows?: number;
  scrollback?: number;
  onFault?: (error: unknown) => void;
}

export interface SerializeOptions {
  /** Scrollback lines to carry, from the bottom; all of them when omitted. */
  scrollback?: number;
}

/**
 * How a run of characters is drawn. Colours are `null` for the terminal's
 * default, `p<n>` for palette entry n, or `#rrggbb` for a true colour.
 */
export interface CellStyle {
  /** Retained on physical rows for input-focus checks. */
  underline?: true;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  inverse: boolean;
  fg: string | null;
  bg: string | null;
}

/** A run of `text.slice(from, to)` drawn in one style. */
export interface StyleSpan extends CellStyle {
  from: number;
  to: number;
}

/**
 * One line as text and the styles it was drawn in. `text` is the same string
 * a snapshot gives for that line; `spans` cover it from start to end.
 */
export interface StyledLine {
  text: string;
  spans: StyleSpan[];
  /** xterm says this row continues the physical row above it. */
  wrapped?: boolean;
  /** The wrap belongs to the current drawing of the viewport. */
  confirmedWrap?: boolean;
  /** Spaces trimmed from a row that continues onto the next physical row. */
  wrapPadding?: number;
}

/** The rendered viewport plus cursor state (screen-level, not session-level). */
export interface RenderedScreen {
  promptRows: readonly PromptCellRow[];
  cols: number;
  rows: number;
  cursor: CursorPosition;
  /** Viewport lines, right-trimmed, with trailing blank lines removed. */
  lines: string[];
  /** `lines` joined with `\n`. */
  screen: string;
}

export class ScreenRenderer {
  private readonly agent: string;
  private term: XtermTerminal;
  private serializer: XtermSerializeAddon;
  /** Last set or reset for each mouse encoding mode, in dispatch order. */
  private readonly mouseEncodings = new Map<number, 'h' | 'l'>();
  /** Chain of pending writes, so `flush()` can await parser completion. */
  private pending: Promise<void> = Promise.resolve();
  private readonly foregroundReflows: (() => void)[] = [];
  private pendingCount = 0;
  private windowsShellEcho?: WindowsShellEcho;
  /** Optional diagnostics for a rejected input echo. Rows are absolute buffer indices. */
  declare private echoMismatch?: (comparison: string, row: number, expected: string, found: string) => void;
  private readonly rowPaints = new WeakMap<object, number>();
  private forwardOutput = true;
  private erasedDisplay = false;
  private closed = false;
  private disposal: Promise<void> | undefined;
  private width: number;
  private height: number;
  private readonly onFault: (error: unknown) => void;

  constructor(options: RendererOptions = {}) {
    this.onFault = options.onFault ?? (() => undefined);
    this.agent = options.agent ?? 'generic';
    this.term = new Terminal({
      cols: options.cols ?? DEFAULT_COLS,
      rows: options.rows ?? DEFAULT_ROWS,
      scrollback: options.scrollback ?? DEFAULT_SCROLLBACK,
      allowProposedApi: true,
    });
    installTerminalWidth(this.term);
    this.serializer = new SerializeAddon();
    this.term.loadAddon(this.serializer);
    this.term.parser.registerCsiHandler({ final: 'J' }, params => {
      if (params[0] === 2) this.erasedDisplay = true;
      return false;
    });
    for (const final of ['h', 'l'] as const) {
      this.term.parser.registerCsiHandler({ prefix: '?', final }, params => {
        for (const mode of params) {
          // xterm supplies primary parameters as numbers and subparameters as arrays.
          if (mode !== 1005 && mode !== 1006 && mode !== 1015 && mode !== 1016) continue;
          // Setting 1006 or 1016 selects the encoding. Resetting either selects
          // the default, so reasserting a mode must move it to the end of replay.
          this.mouseEncodings.delete(mode);
          this.mouseEncodings.set(mode, final);
        }
        return false;
      });
    }
    this.term.parser.registerEscHandler({ final: 'c' }, () => {
      this.mouseEncodings.clear();
      return false;
    });
    this.width = this.term.cols;
    this.height = this.term.rows;
  }

  get cols(): number {
    return this.width;
  }

  get rows(): number {
    return this.height;
  }

  get cursor(): CursorPosition {
    if (this.closed) return { x: 0, y: 0 };
    const buffer = this.term.buffer.active;
    return { x: buffer.cursorX, y: buffer.cursorY };
  }

  /**
   * Feed PTY output into the emulator. xterm parses asynchronously; the
   * returned promise resolves once this chunk has been applied. Streaming
   * callers may ignore it, but anything about to read the screen must `flush()`.
   */
  write(data: string, paintRevision?: number, onPrint?: (row: number, from: number, to: number) => void): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (paintRevision === undefined && !onPrint) return this.enqueue(data);
    // Put the observer around exactly these bytes, even if earlier output is
    // still in xterm's queue or the parser splits a control sequence across writes.
    let finish: (() => void) | undefined;
    const begin = () => { finish = this.observePrintedRows(paintRevision, onPrint); };
    if (this.hasPendingWrites) void this.enqueue('', begin);
    else begin();
    return this.enqueue(data, () => finish?.());
  }

  private get printCore(): PrintCore | undefined {
    return (this.term as unknown as { _core?: PrintCore })._core;
  }

  /** xterm's refresh range can include untouched rows between the spinner and
   * cursor. Its print handler runs only for decoded text, including spaces. */
  private observePrintedRows(revision?: number, onPrint?: (row: number, from: number, to: number) => void): (() => void) | undefined {
    const core = this.printCore;
    const handler = core?._inputHandler;
    if (!core || typeof handler?.print !== 'function' || typeof core.buffer?.lines?.get !== 'function') return;
    const print = handler.print;
    handler.print = (data, start, end) => {
      const buffer = core.buffer;
      const { x, y, ybase } = buffer;
      const initial = buffer.lines.get(ybase + y);
      print.call(handler, data, start, end);
      if (start >= end) return;
      const last = buffer.y;
      // With wrapping disabled xterm can discard a wide glyph at the margin.
      if (x >= this.term.cols - 1 && buffer.x === this.term.cols - 1 && !this.term.modes.wraparoundMode) return;
      // Printing advances along consecutive rows. A pending wrap can skip the
      // initial row. After a scroll only the final destination is certain.
      let first = last;
      if (y < last && ybase === buffer.ybase && initial === buffer.lines.get(ybase + y)) {
        first = x >= this.term.cols - 1 ? y + 1 : y;
      }
      for (let i = first; i <= last; i++) {
        onPrint?.(i, i === y ? x : 0, i === last ? buffer.x : this.term.cols);
        if (revision === undefined) continue;
        const row = buffer.lines.get(buffer.ybase + i);
        if (row) this.rowPaints.set(row, revision);
      }
    };
    return () => { handler.print = print; };
  }

  /** Look up the current backing lines so a scroll cannot attribute a paint to
   * the row that subsequently occupies the same viewport coordinates. */
  regionPaintedAfter(first: number, bottom: number, revision: number): boolean {
    const buffer = this.printCore?.buffer;
    if (this.closed || typeof buffer?.lines?.get !== 'function') return false;
    for (let y = first; y < bottom; y++) {
      const row = buffer.lines.get(buffer.ybase + y);
      if (row && (this.rowPaints.get(row) ?? 0) > revision) return true;
    }
    return false;
  }

  /** Include markers and resizes in the drain, not just PTY bytes. */
  private enqueue(data: string, applied: () => void = () => undefined): Promise<void> {
    this.pendingCount++;
    const written = new Promise<void>((resolve) => {
      this.term.write(data, () => {
        if (data) {
          // An addressed overwrite can preserve isWrapped on either side of
          // the cursor. Certify only forward print, CRLF and colour changes
          // from a fresh display. Require xterm to have parsed the erase.
          const fresh = this.erasedDisplay && data.startsWith(CLEAR_AND_HOME);
          this.forwardOutput = fresh ? isForwardOutput(data.slice(CLEAR_AND_HOME.length)) :
            this.forwardOutput && isForwardOutput(data);
          this.erasedDisplay = false;
        }
        this.pendingCount--;
        applied();
        resolve();
      });
    });
    this.pending = this.pending.then(() => written);
    return written;
  }

  /** Resolves once every write issued so far has been parsed. */
  flush(): Promise<void> {
    return this.pending;
  }

  get hasPendingWrites(): boolean { return this.pendingCount > 0; }

  /** Track text echoed at the original input caret, including partial echoes and soft wraps. */
  trackInputEcho(body: string, powerShell = false, windowsConsole = false): { prompt: string; read: () => 'partial' | 'suggestion' | 'complete' | 'changed' } | undefined {
    const buffer = this.term.buffer.active;
    if (buffer.type !== 'normal') return undefined;
    const { baseY, cursorX, cursorY } = buffer;
    const caretRow = baseY + cursorY;
    let start = caretRow;
    const cols = this.term.cols;
    let row = buffer.getLine(start);
    if (!row || row.translateToString(true, cursorX).trim()) return undefined;
    let prompt = row.translateToString(false, 0, cursorX);
    while (row.isWrapped) {
      if (!powerShell || start === baseY) return undefined;
      start--;
      row = buffer.getLine(start);
      if (!row) return undefined;
      prompt = row.translateToString(false) + prompt;
    }
    // A continuation ending in '>' can also belong to an agent draft. Require
    // the whole default PowerShell prompt, and keep its first row in the proof.
    if (start < caretRow && !POWERSHELL_PROMPT.test(prompt.trimEnd())) return undefined;
    const rows = this.plainViewport();
    if (!prompt.trim() || rows.slice(cursorY + 1).some(row => row.trim())) return undefined;
    let redraw: ReturnType<WindowsShellEcho['track']> | undefined;
    if (windowsConsole && powerShell) {
      this.windowsShellEcho ??= new WindowsShellEcho(this.term);
      const defaultPrompt = prompt.endsWith('> ') && POWERSHELL_PROMPT.test(prompt.trimEnd());
      redraw = this.windowsShellEcho.track(buffer, caretRow, cursorX, cols, prompt, body, defaultPrompt);
    }
    return { prompt, read: () => {
      const current = this.term.buffer.active;
      const end = current.baseY + current.cursorY;
      if (current.type !== 'normal' || cols !== this.term.cols || current.baseY < baseY ||
        start < current.baseY || end < start) {
        this.echoMismatch?.('buffer, columns, base and caret', end,
          `normal, ${cols}, ${baseY}..${start}, >= ${start}`, `${current.type}, ${this.term.cols}, ${current.baseY}, ${end}`);
        return 'changed';
      }
      const paint = redraw?.();
      const prefix = paint?.prompt ?? prompt;
      const expected = prefix + body;
      // A PowerShell prediction can soft-wrap past the caret. Include its
      // continuation rows in the comparison, even after it is erased.
      let last = end;
      if (powerShell) while (current.getLine(last + 1)?.isWrapped) last++;
      // Check the whole previous echo while the caret is inside a redraw.
      // Even a match across all the soft wraps can only justify waiting.
      const inputRedraw = paint?.inputRedraw === true;
      const comparisonEnd = inputRedraw ? last : end;
      const comparisonCol = inputRedraw ? cols : current.cursorX;
      // A handoff can leave the shell echo intact and paint a menu beside it.
      for (let y = current.baseY; y < current.baseY + this.term.rows; y++) {
        if (y >= start && y <= last) continue;
        const line = current.getLine(y);
        const previous = rows[y - baseY] ?? '';
        const text = line?.translateToString(true) ?? '';
        if (text === previous) continue;
        // A CRLF erasure removes the soft-wrap flag. Only plain padding
        // on a previously empty row below the input can be that erasure.
        if (!powerShell || y <= last || previous !== '' || !line || !/^ +$/u.test(text)) {
          this.echoMismatch?.('outside the echo', y, previous, text);
          return 'changed';
        }
        const cell = current.getNullCell();
        for (let x = 0; x < line.length; x++) {
          if (!line.getCell(x, cell)?.isAttributeDefault()) {
            this.echoMismatch?.(`styled padding at column ${x}`, y, previous, text);
            return 'changed';
          }
        }
      }
      let offset = 0;
      let repaint: 'suggestion' | 'partial' | undefined;
      for (let y = start; y <= last; y++) {
        const row = current.getLine(y);
        if (!row || (y > start && y <= caretRow && !row.isWrapped)) {
          this.echoMismatch?.(row ? 'lost prompt wrap' : 'missing row', y, expected.slice(offset, offset + cols),
            row?.translateToString(true) ?? '');
          return 'changed';
        }
        if (y === end && paint?.positioningCol !== undefined) {
          // A PTY chunk may end between cursor addressing and printing the
          // delimiter. Only wait while the original head is still intact.
          const head = row.translateToString(false, 0, paint.positioningCol);
          if (prefix.slice(offset) === head) return 'partial';
          this.echoMismatch?.('prompt head', y, prefix.slice(offset), head);
          return 'changed';
        }
        if (repaint || y > comparisonEnd) {
          if (/^ *$/u.test(row.translateToString(true))) continue;
          const continuesPrediction = repaint !== undefined || (y === end + 1 && current.cursorX === cols);
          const tail = this.styledRow(row, current.getNullCell(), true, undefined);
          if (row.isWrapped && continuesPrediction && tail.spans.length && tail.spans.every(span => span.dim && span.italic)) {
            repaint = 'suggestion';
            continue;
          }
          this.echoMismatch?.('unexpected continuation', y, '', tail.text);
          return 'changed';
        }
        const atEnd = y === comparisonEnd;
        // ConPTY can leave the space after '>' unpainted. Preserve that cell
        // when checking the empty prompt, just as we did at the anchor.
        const emptyPrompt = inputRedraw && atEnd && y === caretRow && !row.translateToString(true, cursorX);
        const piece = emptyPrompt ? row.translateToString(false, 0, cursorX) :
          row.translateToString(inputRedraw && atEnd, 0, atEnd ? comparisonCol : cols);
        if (powerShell && y >= caretRow && offset + piece.length >= prefix.length) {
          // PSReadLine paints a history suggestion in dim italics, then clears
          // it with spaces. The caret can still be at the end of either paint.
          const line = this.styledRow(row, current.getNullCell(), true, undefined);
          const tail = line.spans.at(-1);
          const suggestion = tail?.dim && tail.italic;
          const ink = suggestion ? line.text.slice(0, tail.from) : line.text;
          if (offset + ink.length >= prefix.length && expected.startsWith(ink, offset)) {
            if (suggestion || !expected.startsWith(piece, offset)) {
              repaint = suggestion ? 'suggestion' : 'partial';
              continue;
            }
          }
        }
        if (!expected.startsWith(piece, offset)) {
          this.echoMismatch?.('echo prefix', y, expected.slice(offset, offset + piece.length), piece);
          return 'changed';
        }
        offset += piece.length;
        if (y === end && !inputRedraw) {
          // PowerShell can paint the whole line before moving its caret to the end.
          const afterCaret = row.translateToString(true, current.cursorX);
          if (afterCaret.trim() && afterCaret !== expected.slice(offset)) {
            this.echoMismatch?.('after caret', y, expected.slice(offset), afterCaret);
            return 'changed';
          }
        }
      }
      if (repaint) return repaint;
      if (offset < prefix.length) {
        this.echoMismatch?.('caret before input', end, prefix, expected.slice(0, offset));
        return 'changed';
      }
      if (inputRedraw || paint?.provisional) return 'partial';
      return offset === expected.length ? 'complete' : 'partial';
    } };
  }

  resize(cols: number, rows: number): void {
    if (this.closed) return;
    this.width = cols;
    this.height = rows;
    const resize = (): void => {
      if (this.closed) return;
      try {
        const narrowed = cols < this.term.cols;
        // A narrower grid reflows a clean Muse drawing before Muse repaints.
        // Keep its soft breaks for the permission comparison. An addressed
        // overwrite still invalidates the evidence on either side of the resize.
        this.forwardOutput &&= this.agent === 'muse' && narrowed;
        this.term.resize(cols, rows);
        this.fitEmptyAlternateBuffer();
        this.repairViewport();
        if (narrowed) this.trimNarrowedRows(cols);
        for (const reflow of this.foregroundReflows) reflow();
      } catch (error) {
        this.onFault(error);
      }
    };
    // Preserve the order of output, geometry and the next replay marker.
    if (this.pendingCount === 0) resize();
    else void this.enqueue('', resize);
  }

  /** Includes geometry changes parsed from the program's terminal output. */
  onResize(listener: () => void): void {
    this.term.onResize(listener);
  }

  /** Only the live bundled console opts in. Replay and check terminals stay silent. */
  onConptyReply(send: (reply: string) => void): void {
    this.term.options.windowOptions = { getWinSizeChars: true };
    this.term.parser.registerCsiHandler({ prefix: '=', final: 'c' }, params => {
      // xterm has no tertiary device attributes (DA3).
      if (params[0] === 0) send('\x1bP!|00000000\x1b\\');
      return true;
    });
    // Headless xterm emits only parser replies here. Preserve the system
    // console's device identity and the page field of its extended CPR.
    this.term.onData(reply => {
      if (reply === '\x1b[?1;2c') send('\x1b[?61;6;7;21;22;23;24;28;32;42c');
      else if (reply === '\x1b[>0;276;0c') send('\x1b[>0;10;1c');
      else if (reply.startsWith('\x1b[?') && reply.endsWith('R')) send(reply.slice(0, -1) + ';1R');
      else send(reply);
    });
  }

  /**
   * A conservative ink hint from xterm's already parsed colour operations.
   * It never proves a screen shape. Once absent ink is checked, ordinary
   * output needs no viewport reads until a relevant colour or reflow occurs.
   */
  watchForeground(colours: readonly string[]): { readonly possible: boolean; checkAbsent(): void } {
    let active = false;
    let possible = false;
    const unknown = () => { active = true; possible = true; return false; };
    this.foregroundReflows.push(() => { possible = true; });
    this.term.buffer.onBufferChange(unknown);
    this.term.parser.registerEscHandler({ final: '8' }, unknown);
    this.term.parser.registerCsiHandler({ final: 'u' }, unknown);
    this.term.parser.registerEscHandler({ final: 'c' }, () => { active = false; possible = true; return false; });
    this.term.parser.registerCsiHandler({ final: 'm' }, params => {
      for (let i = 0; i < params.length; i++) {
        const param = params[i]!;
        const code = Array.isArray(param) ? param[0] : param;
        if (code === 0 || code === 39) active = false;
        else if (code !== undefined && ((code >= 30 && code <= 37) || (code >= 90 && code <= 97))) {
          active = colours.includes(`p${code >= 90 ? code - 82 : code - 30}`);
        } else if (code === 38 || code === 48 || code === 58) {
          // Both semicolon parameters and colon subparameters come from
          // xterm, including any split byte sequences and colour-space slot.
          const values = Array.isArray(param) ? param : params.slice(i, i + (params[i + 1] === 2 ? 5 : 3));
          if (!Array.isArray(param)) i += values.length - 1;
          if (code !== 38) continue;
          let colour: string | null = null;
          if (values[1] === 5 && typeof values[2] === 'number' && values[2] >= 0 && values[2] <= 255) colour = `p${values[2]}`;
          if (values[1] === 2 && (values.length === 5 || (values.length === 6 && (values[2] === 0 || values[2] === -1)))) {
            const rgb = values.slice(-3);
            if (rgb.every(value => typeof value === 'number' && value >= 0 && value <= 255)) {
              colour = '#' + rgb.map(value => (value as number).toString(16).padStart(2, '0')).join('');
            }
          }
          // An unfamiliar colour operation cannot establish absence.
          active = colour === null || colours.includes(colour);
        }
        possible ||= active;
      }
      return false;
    });
    return {
      get possible() { return possible; },
      checkAbsent: () => {
        if (!active) possible = this.hasForeground(Array.from({ length: this.rows }, (_, row) => row), colours);
      },
    };
  }

  /** xterm 6.0.0 can scroll into spare rows left by shrinking an empty alternate screen. */
  private fitEmptyAlternateBuffer(): void {
    type Lines = { length?: unknown; maxLength?: unknown };
    const term = this.term as unknown as { _core?: { buffers?: { alt?: { lines?: Lines } } } };
    try {
      const lines = term._core?.buffers?.alt?.lines;
      if (lines?.length === 0 && typeof lines.maxLength === 'number' && lines.maxLength > this.term.rows) {
        lines.maxLength = this.term.rows;
      }
    } catch {
      // A different xterm may expose a read-only capacity or reject private access.
      // The public viewport check still runs after this optional adjustment.
    }
  }

  /** xterm 6.0.0 may recycle visible rows without allocating their backing lines. */
  private repairViewport(): void {
    const active = this.term.buffer.active;
    if (active.length >= active.baseY + this.term.rows &&
        active.length > active.baseY + active.cursorY) return;
    const buffer = (this.term as unknown as { _core: {
      buffer: { lines: { length: number; push: (line: unknown) => void };
        ybase: number; getBlankLine: () => unknown };
    } })._core.buffer;
    const missing = Math.max(0, buffer.ybase + this.term.rows - buffer.lines.length);
    for (let i = 0; i < missing; i++) {
      const before = buffer.lines.length;
      buffer.lines.push(buffer.getBlankLine());
      if (buffer.lines.length <= before) break;
    }
    if (active.length < active.baseY + this.term.rows ||
        active.length <= active.baseY + active.cursorY) {
      throw new Error('xterm viewport repair failed');
    }
  }

  /**
   * xterm 6.0.0 cuts rows to a narrower grid only when it reflows them, and
   * it never reflows the alternate screen that full-screen programs use. Cells
   * past the new right edge would stay in every read and in the replay bytes,
   * which a viewer of the real width then wraps. Cut them here, with a wide
   * character split by the edge blanked. Same pinned release as the repair
   * above; if a private field is missing, rows stay as xterm left them rather
   * than failing inside its parser callback.
   */
  private trimNarrowedRows(cols: number): void {
    type Buffer = { lines?: { length?: unknown; get?: unknown } | null; getNullCell?: unknown };
    const buffers = (this.term as unknown as { _core?: { buffers?: { normal?: Buffer; alt?: Buffer } } })._core?.buffers;
    for (const buffer of [buffers?.normal, buffers?.alt]) {
      // This reads xterm's private interface. A buffer whose line list cannot be read is
      // left as it is rather than ending the session; the public viewport repair still runs.
      try {
        this.trimBuffer(buffer, cols);
      } catch {
        continue;
      }
    }
  }

  private trimBuffer(buffer: { lines?: { length?: unknown; get?: unknown } | null; getNullCell?: unknown } | undefined,
    cols: number): void {
    type Line = { length?: unknown; resize?: unknown; getWidth?: unknown; setCell?: unknown };
    const lines = buffer?.lines;
    if (lines === undefined || lines === null || typeof lines.length !== 'number' || typeof lines.get !== 'function' ||
        typeof buffer?.getNullCell !== 'function') return;
    const blank: unknown = (buffer.getNullCell as () => unknown).call(buffer);
    for (let i = 0; i < lines.length; i++) {
      const line = (lines.get as (index: number) => Line | undefined).call(lines, i);
      // Cut a row only with every method the cut needs, so a split wide
      // character is never left behind.
      if (line === undefined || typeof line.length !== 'number' || line.length <= cols ||
          typeof line.resize !== 'function' || typeof line.getWidth !== 'function' ||
          typeof line.setCell !== 'function') continue;
      if (cols > 0 && (line.getWidth as (index: number) => number).call(line, cols - 1) === 2) {
        (line.setCell as (index: number, cell: unknown) => void).call(line, cols - 1, blank);
      }
      (line.resize as (cols: number, fill: unknown) => boolean).call(line, cols, blank);
    }
  }

  /**
   * The terminal as bytes that rebuild it in a fresh terminal of the same
   * size: buffer contents with their attributes, wrapped lines, the alternate
   * screen when active, the cursor position and the DEC modes. Resolves once
   * every byte queued BEFORE the call has been parsed, and includes nothing
   * queued after it: the write queue is FIFO and the marker takes its place in
   * it. Cursor visibility is not part of xterm's serialisation; Session adds
   * it from its own mode scan.
   */
  serialize(options: SerializeOptions = {}): Promise<string> {
    if (this.closed) return Promise.resolve('');
    return new Promise((resolve) => {
      void this.enqueue('', () => {
        if (this.closed) { resolve(''); return; }
        resolve(this.serializeBuffer(options.scrollback));
      });
    });
  }

  /** Called inside the FIFO marker so the buffer and modes describe the same frame. */
  private serializeBuffer(scrollback?: number): string {
    let state = this.serializer.serialize({ scrollback });
    for (const [mode, final] of this.mouseEncodings) {
      state += `\x1b[?${String(mode)}${final}`;
    }
    return state;
  }

  /** Read styled rows and replay bytes at the same parser boundary. */
  async capture(options: { above: number; scrollback: number }): Promise<{
    view: { lines: StyledLine[]; firstVisible: number };
    state: string;
    cols: number;
    rows: number;
  }> {
    const empty = { view: { lines: [], firstVisible: 0 }, state: '', cols: this.width, rows: this.height };
    if (this.closed) return empty;
    const captured = await new Promise<{
      view: { lines: StyledLine[]; firstVisible: number };
      state: string;
      cols: number;
      rows: number;
      eraseColumns: number[];
    }>((resolve) => {
      void this.enqueue('', () => {
        if (this.closed) { resolve({ ...empty, eraseColumns: [] }); return; }
        const view = this.styledLines({ above: options.above });
        const state = this.serializeBuffer(options.scrollback);
        const visible = view.lines.slice(view.firstVisible);
        const buffer = this.term.buffer.active;
        const cell = buffer.getNullCell();
        const eraseColumns = visible.map((row, y) => {
          const line = buffer.getLine(buffer.baseY + y);
          if (!line || row.text.length === 0) return 1;
          let length = 0;
          for (let x = 0; x < line.length; x++) {
            line.getCell(x, cell);
            if (cell.getWidth() === 0) continue;
            length += (cell.getChars() || ' ').length;
            if (length >= row.text.length) return Math.min(x + cell.getWidth() + 1, this.term.cols);
          }
          return Math.min(line.length + 1, this.term.cols);
        });
        resolve({ view, state, cols: this.term.cols, rows: this.term.rows, eraseColumns });
      });
    });
    if (this.closed) return empty;
    // The serialiser can leave a placeholder character behind when a wrapped
    // row was deleted. Check its replay before handing the bytes to Chromium.
    // Erasing only an extra suffix preserves the rest of the row, including
    // its attributes; any other disagreement stays for the daemon's backstop.
    const replay = new ScreenRenderer({ cols: captured.cols, rows: captured.rows,
      scrollback: options.scrollback });
    let state = captured.state;
    try {
      await replay.write('\x1bc\x1b[3J' + state);
      const expected = captured.view.lines.slice(captured.view.firstVisible);
      const actual = replay.styledLines().lines;
      const repairs: string[] = [];
      for (let row = 0; row < Math.max(expected.length, actual.length); row++) {
        const source = expected[row]?.text ?? '';
        const shown = actual[row]?.text ?? '';
        if (shown !== source && shown.startsWith(source)) {
          const column = captured.eraseColumns[row] ?? 1;
          const line = replay.term.buffer.active.getLine(replay.term.buffer.active.baseY + row);
          // A combining mark can extend the last source cell without using a
          // new column. Only erase when every cell before the erase is intact.
          if (line?.translateToString(false, 0, column - 1) === source) {
            repairs.push(`\x1b[${String(row + 1)};${String(column)}H\x1b[K`);
          }
        }
      }
      if (repairs.length > 0) {
        const repaired = state + '\x1b7\x1b[?6l' + repairs.join('') + '\x1b8';
        const check = new ScreenRenderer({ cols: captured.cols, rows: captured.rows,
          scrollback: options.scrollback });
        try {
          await check.write('\x1bc\x1b[3J' + repaired);
          const checked = check.styledLines().lines;
          if (checked.length === expected.length && checked.every((line, row) => line.text === expected[row]?.text)) {
            state = repaired;
          }
        } finally {
          await check.dispose();
        }
      }
    } finally {
      await replay.dispose();
    }
    return { view: captured.view, state, cols: captured.cols, rows: captured.rows };
  }

  /** Viewport text without prompt detection or styled row materialisation. */
  plainViewport(options: { joinWrapped?: boolean; skipClipped?: boolean } = {}): string[] {
    const buffer = this.term.buffer.active;
    if (options.joinWrapped) {
      const lines: string[] = [];
      let clipped = options.skipClipped === true;
      for (let i = 0; i < this.term.rows; i++) {
        const line = buffer.getLine(buffer.baseY + i);
        // The leading continuation changes length as a native redraw scrolls
        // the viewport. It cannot identify a change to the live bottom block.
        if (clipped && line?.isWrapped) continue;
        clipped = false;
        const text = line?.translateToString(!buffer.getLine(buffer.baseY + i + 1)?.isWrapped) ?? '';
        if (line?.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
        else lines.push(text);
      }
      return lines;
    }
    return Array.from({ length: this.term.rows }, (_, i) =>
      buffer.getLine(buffer.baseY + i)?.translateToString(true) ?? '');
  }

  /** Logical viewport rows with just the framing columns styled. No history. */
  framedViewport(columns: readonly number[]): StyledLine[] {
    const buffer = this.term.buffer.active;
    const cell = buffer.getNullCell();
    const rows: StyledLine[] = [];
    for (let y = 0; y < this.rows; y++) {
      const line = buffer.getLine(buffer.baseY + y);
      // A clipped continuation has no known framing origin. Its text cannot
      // establish ownership; validation retains the bounded history check.
      if (line?.isWrapped && rows.length === 0) continue;
      const text = line?.translateToString(!buffer.getLine(buffer.baseY + y + 1)?.isWrapped) ?? '';
      if (line?.isWrapped) { rows[rows.length - 1]!.text += text; continue; }
      const spans: StyleSpan[] = [];
      for (const column of columns) {
        if (line?.getCell(column, cell) && column < text.length) spans.push({ ...styleOf(cell), from: column, to: column + 1 });
      }
      rows.push({ text, spans });
    }
    return rows;
  }

  /** Probe only the marked viewport rows; no style objects or history scan. */
  hasForeground(rows: readonly number[], colours: readonly string[]): boolean {
    const buffer = this.term.buffer.active;
    const cell = buffer.getNullCell();
    for (const row of rows) {
      const line = buffer.getLine(buffer.baseY + row);
      if (line === undefined) continue;
      for (let x = 0; x < line.length; x++) {
        line.getCell(x, cell);
        if (!cell.getChars().trim()) continue;
        const fg = colourOf(cell.isFgDefault(), cell.isFgRGB(), cell.getFgColor());
        if (fg !== null && colours.includes(fg)) return true;
      }
    }
    return false;
  }

  /** Cell styles and soft wraps for menus whose text alone is ambiguous. */
  promptStyles(lines: readonly string[]): StyledLine[] | undefined {
    if (this.agent === 'grok') lines = grokPanel(lines)?.rows ?? lines;
    return hasClippedQuestionShape(lines, this.rows) || hasActionBoxFooter(lines) || hasPromptFooter(lines, this.agent) ||
      (this.agent === 'claude' && lines.some(line => countdownStart.test(line)))
      ? this.styledLines().lines : undefined;
  }

  private markMenu(lines: StyledLine[], prompt: ReturnType<typeof detectPrompt>): string[] {
    const panel = this.agent === 'grok' && prompt?.optionRows && grokPanel(lines.map(line => line.text));
    return markSelectedOption(lines, prompt, panel ? lines.map(panel.styled) : lines);
  }

  /** Xterm trims unused cells while preserving written spaces, including at a soft wrap. */
  promptRows(): PromptCellRow[] {
    if (this.closed) return [];
    const buffer = this.term.buffer.active;
    return Array.from({ length: this.rows }, (_, y) => {
      const line = buffer.getLine(buffer.baseY + y);
      const wrapped = line?.isWrapped === true;
      return { text: line?.translateToString(true) ?? '', wrapped,
        ...(wrapped && y > 0 && this.forwardOutput && !this.pendingCount ? { confirmedWrap: true } : {}) };
    });
  }

  /** Render the visible viewport (the bottom page when scrolled fully down). */
  snapshot(observe = true): RenderedScreen {
    if (this.closed) return { cols: this.width, rows: this.height,
      cursor: { x: 0, y: 0 }, lines: [], screen: '', promptRows: [] };
    const promptRows = this.promptRows();
    const lines = promptRows.map(row => row.text);
    while (lines.length > 0 && lines[lines.length - 1]?.trim() === '') {
      lines.pop();
    }
    // Muse's staged menus use their visible text to identify the question;
    // marking the selected option still needs the styled rows.
    const styled = this.promptStyles(lines);
    const prompt = detectPrompt(lines.join('\n'), this.agent, this.term.rows, styled, observe, () => promptRows, this.term.cols);
    const styledHeading = promptShapesFor(this.agent).some(shape => shape.kind === 'rows' && shape.styledHeading !== undefined && lines.some(line => shape.styledHeading!.test(line)));
    const marked = prompt?.optionRows === undefined && !styledHeading
      ? lines
      : this.markMenu(styled ?? this.styledLines().lines, prompt).slice(0, lines.length);
    return {
      cols: this.term.cols,
      rows: this.term.rows,
      cursor: this.cursor,
      lines: marked,
      screen: marked.join('\n'),
      promptRows,
    };
  }

  /**
   * The last `count` lines of everything written, scrollback included
   * (design §3: `terminal_snapshot`'s `lastLines`). Agent CLIs scroll long
   * output straight past the viewport; without this an agent hits a wall the
   * moment output exceeds one screen.
   *
   * Trailing blank lines (the unused bottom of the viewport) are dropped, then
   * the last `count` remaining lines are returned in order. Interior blank
   * lines are preserved.
   */
  lastLines(count: number): string[] {
    if (this.closed) return [];
    if (count <= 0) return [];
    const buffer = this.term.buffer.active;
    let end = buffer.length - 1;
    // Walk past the blank tail. Everything above it is content territory.
    while (end >= 0) {
      const line = buffer.getLine(end);
      if (line && line.translateToString(true).trim() !== '') break;
      end--;
    }
    const start = Math.max(0, end - count + 1);
    const lines: string[] = [];
    for (let i = start; i <= end; i++) {
      const line = buffer.getLine(i);
      lines.push(line ? line.translateToString(true) : '');
    }
    const styled = this.styledLines({ last: Math.max(count, 20) }).lines;
    return this.markMenu(styled, detectPrompt(styled.map(line => line.text).join('\n'), this.agent, undefined, styled)).slice(-lines.length);
  }

  /**
   * Lines with the styles they were drawn in, for the readers that tell
   * parts of an agent's screen apart by how they look as well as by what
   * they say (`reasoning.ts`). By default the viewport, with `above` lines of
   * scrollback over it as context; `firstVisible` is where the viewport
   * starts among them. With `last`, the last `last` lines of everything
   * written, scrollback included, as `lastLines` takes them. Text matches
   * the screen text before selection annotations are added for text readers.
   */
  styledLines(options: { above?: number; last?: number; extendWrapped?: boolean } = {}): { lines: StyledLine[]; firstVisible: number } {
    if (this.closed) return { lines: [], firstVisible: 0 };
    const buffer = this.term.buffer.active;
    let start: number;
    let end: number;
    let firstVisible = 0;
    if (options.last === undefined) {
      end = buffer.baseY + this.term.rows - 1;
      start = Math.max(0, buffer.baseY - Math.max(0, options.above ?? 0));
    } else {
      end = buffer.length - 1;
      while (end >= 0) {
        const line = buffer.getLine(end);
        if (line && line.translateToString(true).trim() !== '') break;
        end--;
      }
      start = Math.max(0, end - options.last + 1);
    }
    // A read can begin in the middle of a soft-wrapped logical line. Include
    // its parent as context so the reasoning filter can classify the visible
    // continuation. The walk stops at the finite buffer boundary.
    if (options.extendWrapped !== false && (options.above !== undefined || options.last !== undefined)) {
      while (start > 0 && buffer.getLine(start)?.isWrapped) start--;
    }
    if (options.last === undefined) firstVisible = buffer.baseY - start;
    const lines: StyledLine[] = [];
    const cell = buffer.getNullCell();
    for (let y = start; y <= end; y++) {
      const line = buffer.getLine(y);
      if (!line) {
        lines.push({ text: '', spans: [] });
        continue;
      }
      const styled = this.styledRow(line, cell, true, buffer.getLine(y + 1));
      if (styled.wrapped && y > buffer.baseY && this.forwardOutput && !this.pendingCount) styled.confirmedWrap = true;
      lines.push(styled);
    }
    if (options.last === undefined) {
      while (lines.length > firstVisible && lines[lines.length - 1]?.text.trim() === '') lines.pop();
    }
    return { lines, firstVisible };
  }

  /** Read one physical input row, including the ink of spaces beyond its last visible glyph. */
  untrimmedRow(y: number, includeUnderline = false): StyledLine | undefined {
    if (this.closed || y < 0 || y >= this.rows) return undefined;
    const buffer = this.term.buffer.active;
    const line = buffer.getLine(buffer.baseY + y);
    return line && this.styledRow(line, buffer.getNullCell(), false, undefined, includeUnderline);
  }

  private styledRow(line: IBufferLine, cell: IBufferCell, trim: boolean, next: IBufferLine | undefined, includeUnderline = false): StyledLine {
    // Text readers discard right padding. Find that boundary before
    // extracting attributes, so a bounded context full of short rows does
    // not allocate styles for thousands of cells it immediately discards.
    // Keep the untrimmed length for soft-wrap padding, including wide and
    // combined characters whose string offsets differ from cell columns.
    const text = line.translateToString(false);
    const trimmed = trim ? text.replace(/\s+$/, '') : text;
    let offset = 0;
    const spans: StyleSpan[] = [];
    for (let x = 0; x < line.length && offset < trimmed.length; x++) {
      line.getCell(x, cell);
      // The second half of a wide character holds nothing of its own.
      if (cell.getWidth() === 0) continue;
      const chars = cell.getChars() || ' ';
      const style = styleOf(cell);
      if (includeUnderline && cell.isUnderline()) style.underline = true;
      const last = spans[spans.length - 1];
      const to = Math.min(offset + chars.length, trimmed.length);
      if (last !== undefined && sameStyle(last, style)) last.to = to;
      else spans.push({ ...style, from: offset, to });
      offset += chars.length;
    }
    let wrapPadding = next?.isWrapped ? text.length - trimmed.length : 0;
    // Xterm leaves an empty cell when a double-width character cannot fit
    // at the right edge. Only written spaces separate words at that wrap.
    if (wrapPadding && next?.getCell(0, cell)?.getWidth() === 2 &&
        line.getCell(line.length - 1, cell)?.getChars() === '') wrapPadding--;
    return { text: trimmed, spans,
      ...(line.isWrapped ? { wrapped: true } : {}),
      ...(wrapPadding ? { wrapPadding } : {}) };
  }

  /**
   * Close access now and wait up to one second for release. A slower queue
   * remains detached and releases its terminal only when parsing completes.
   */
  dispose(): Promise<void> {
    if (this.disposal !== undefined) return this.disposal;
    this.closed = true;
    if (this.pendingCount === 0) {
      this.term.dispose();
      this.disposal = Promise.resolve();
    } else {
      // A timeout must never clear buffers beneath xterm's parser timer.
      // Close the public surface immediately, and detach after at most one
      // second. The finite queue retains its terminal until it drains, then
      // releases it. No private xterm fields or exception handlers are needed.
      const drained = this.pending.then(() => { this.term.dispose(); });
      this.disposal = new Promise((resolve) => {
        const timer = setTimeout(resolve, 1_000);
        void drained.then(() => { clearTimeout(timer); resolve(); });
      });
    }
    return this.disposal;
  }
}

type BufferCell = ReturnType<XtermTerminal['buffer']['active']['getNullCell']>;

function colourOf(isDefault: boolean, isRgb: boolean, value: number): string | null {
  if (isDefault) return null;
  if (isRgb) return `#${value.toString(16).padStart(6, '0')}`;
  return `p${String(value)}`;
}

function styleOf(cell: BufferCell): CellStyle {
  return {
    bold: cell.isBold() !== 0,
    dim: cell.isDim() !== 0,
    italic: cell.isItalic() !== 0,
    inverse: cell.isInverse() !== 0,
    fg: colourOf(cell.isFgDefault(), cell.isFgRGB(), cell.getFgColor()),
    bg: colourOf(cell.isBgDefault(), cell.isBgRGB(), cell.getBgColor()),
  };
}

function sameStyle(a: CellStyle, b: CellStyle): boolean {
  return (
    a.bold === b.bold &&
    a.dim === b.dim &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.inverse === b.inverse &&
    a.fg === b.fg &&
    a.bg === b.bg
  );
}
