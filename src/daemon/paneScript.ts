import { emoji, terminalWidths } from '../core/terminalWidth.js';

// Both the source tree and the build serve the pane as a classic script.
// Supply the compiled provider in the same response, before any pane opens.
export const panePrelude = `const installTerminalWidth = (${terminalWidths.toString()})(${JSON.stringify(emoji)});\n`;
