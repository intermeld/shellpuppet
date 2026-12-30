import type { IUnicodeHandling, IUnicodeVersionProvider } from '@xterm/headless';

interface WidthService {
  _activeProvider: IUnicodeVersionProvider;
  charProperties(code: number, preceding: number): number;
  getStringCellWidth(text: string): number;
}

// Node and the browser may have different Unicode releases. Resolve the emoji
// properties once on the daemon and send just those code points with the pane.
function emojiTable() {
  const wide: number[] = [];
  const text: number[] = [];
  const modifierBases: number[] = [];
  for (const [first, last] of [[0x23, 0x3299], [0x1f000, 0x1ffff]] as const) {
    for (let code = first; code <= last; code++) {
      const char = String.fromCodePoint(code);
      if (!/\p{Emoji}/u.test(char)) continue;
      if (/\p{Emoji_Presentation}/u.test(char)) wide.push(code);
      else text.push(code);
      if (/\p{Emoji_Modifier_Base}/u.test(char)) modifierBases.push(code);
    }
  }
  return { wide, text, modifierBases };
}

/** Self-contained so the same compiled function can run in the classic pane script. */
export function terminalWidths(table: ReturnType<typeof emojiTable>) {
  // xterm packs the join flag in bit 0, width in bits 1 and 2 and provider
  // state above them. Store ready-to-return properties for ordinary cells.
  const widthMask = 6;
  const pictograph = 8;
  const modifierBase = 16;
  const tone = 32;
  const regional = 64;
  const joinNext = 128;

  function build(builtin: IUnicodeVersionProvider): IUnicodeVersionProvider {
    // All overrides fit in planes 0 and 1. Keep xterm's lookup for higher
    // planes, including supplementary ideographs and variation selectors.
    const properties = new Uint8Array(0x20000);
    for (let code = 0; code < properties.length; code++) properties[code] = builtin.wcwidth(code) << 1;

    // Assigned Unicode 16 East Asian W/F ranges missing from xterm 6.
    for (const [first, last] of [
      [0x2630, 0x2637], [0x268a, 0x268f], [0xa960, 0xa97c],
      [0x16fe0, 0x16fe4], [0x16ff0, 0x16ff1], [0x17000, 0x187f7], [0x18800, 0x18cd5], [0x18cff, 0x18d08],
      [0x1aff0, 0x1aff3], [0x1aff5, 0x1affb], [0x1affd, 0x1affe], [0x1b000, 0x1b122], [0x1b132, 0x1b132],
      [0x1b150, 0x1b152], [0x1b155, 0x1b155], [0x1b164, 0x1b167], [0x1b170, 0x1b2fb],
      [0x1d300, 0x1d356], [0x1d360, 0x1d376], [0x1f200, 0x1f202], [0x1f210, 0x1f23b],
      [0x1f240, 0x1f248], [0x1f260, 0x1f265],
    ] as const) properties.fill(2 << 1, first, last + 1);

    for (const code of table.wide) properties[code] = pictograph | (2 << 1);
    // Digits, * and # can take a keycap but cannot start a pictographic join.
    for (const code of table.text) if (code > 0x39) properties[code]! |= pictograph;
    for (const code of table.modifierBases) properties[code]! |= modifierBase;
    properties.fill(regional | (2 << 1), 0x1f1e6, 0x1f200);
    properties.fill(tone | (2 << 1), 0x1f3fb, 0x1f400);

    function wcwidth(code: number) {
      if (code >= properties.length) return builtin.wcwidth(code);
      return ((properties[code]! & widthMask) >> 1) as 0 | 1 | 2;
    }

    function charProperties(code: number, preceding: number): number {
      const info = code < properties.length ? properties[code]! : builtin.wcwidth(code) << 1;
      // Plain one-column cells (including box drawing) never join.
      if (info === 2) return info;
      const previousWidth = preceding & widthMask;
      if (!info) {
        // xterm advances one cell for an isolated printable mark. With a
        // base, selectors and keycap marks join without changing its width.
        if (!previousWidth) return code >= 0xa0 ? 1 << 1 : 0;
        if (code === 0x200d) return (preceding & pictograph ? joinNext : 0) | previousWidth | 1;
        return preceding | 1;
      }
      if ((info & regional) && (preceding & regional)) return (2 << 1) | 1;
      if ((info & tone) && (preceding & modifierBase)) return pictograph | (2 << 1) | 1;
      if ((info & pictograph) && (preceding & joinNext)) {
        // xterm subtracts the old width on a join, even across writes.
        return (info & ~widthMask) | Math.max(previousWidth, info & widthMask) | 1;
      }
      return info;
    }

    return { version: 'shellpuppet', wcwidth, charProperties };
  }

  let provider: IUnicodeVersionProvider | undefined;
  return function install(term: { unicode: IUnicodeHandling }): WidthService {
    // xterm 6 exposes registration but no public lookup of the original table.
    const service = (term as unknown as { _core: { unicodeService: WidthService } })._core.unicodeService;
    provider ??= build(service._activeProvider);
    term.unicode.register(provider);
    term.unicode.activeVersion = provider.version;
    return service;
  };
}

export const emoji = emojiTable();
export const installTerminalWidth = terminalWidths(emoji);
