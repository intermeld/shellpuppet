import { stringWidth } from '../../src/core/stringWidth.js';

// Claude paints a submitted user prompt on a filled row above the editor.
export function claudeTurn(body: string) {
  return '\x1b[48;2;55;55;55m❯ ' + body + '\x1b[0m';
}

export const modules = ['claude', 'codex', 'agy', 'mimo', 'qoder', 'muse', 'grok', 'opencode', 'hermes'] as const;
export type Module = typeof modules[number];
export type Paint = 'soft' | 'hard' | 'word' | 'terminal';
const grey = '\x1b[38;2;139;134;130m';
const reset = '\x1b[0m';

export function layout(agent: Module, cols: number, paint: Paint) {
  switch (agent) {
    case 'hermes': return { first: '❯ ', indent: '', end: cols - Number(paint !== 'soft') };
    case 'mimo': return { first: '  ┃  ', indent: '  ┃  ', end: cols - (paint === 'hard' ? 2 : 4) };
    case 'opencode': return { first: '  ┃  ', indent: '  ┃  ', end: cols - 4 };
    case 'grok': return { first: '  │ > ', indent: '  │   ', end: cols - (paint === 'hard' ? 1 : 2) };
    case 'qoder': return { first: ' > ', indent: '   ', end: cols - 3 };
    case 'codex': return { first: '› ', indent: '  ', end: cols - 1 };
    case 'agy': return { first: '> ', indent: '  ', end: cols };
    default: return { first: '❯ ', indent: '  ', end: cols };
  }
}

// Paint cells independently of the reader. Soft paints fill the viewport and
// let the terminal advance. Hard paints explicitly move to the following row.
export function frame(agent: Module, cols: number, paint: Paint, body: string, submitted?: string): string {
  const layoutRow = layout(agent, cols, paint);
  const first = layoutRow.first;
  // Qoder pads both sides of the input even when the terminal advances the row.
  const bareWrap = paint === 'terminal' && agent !== 'qoder';
  const indent = bareWrap ? '' : layoutRow.indent;
  const end = bareWrap ? cols : layoutRow.end;
  const input = [first];
  const add = (glyph: string) => {
    if (stringWidth(input.at(-1)!) + stringWidth(glyph) > end) input.push(indent);
    input[input.length - 1] += glyph;
  };
  for (const token of body.match(/ *[^ ]+| +$/gu) ?? []) {
    const word = token.trimStart();
    if (paint === 'word' && word && word !== token && stringWidth(input.at(-1)! + token) > end) {
      input.push(indent);
      for (const glyph of word) add(glyph);
    } else {
      for (const glyph of token) add(glyph);
    }
  }
  const x = stringWidth(input.at(-1)!);
  const rule = '─'.repeat(cols);
  let above: string[] = [rule];
  let below: string[] = [rule];
  const plain = [...input];
  if (agent === 'claude') {
    above = ['\x1b[38;2;136;136;136m' + rule + reset];
    below = [...above];
    if (submitted) above.unshift(claudeTurn(submitted), '');
  } else if (agent === 'muse') {
    const voice = '── Voice input (Alt+V to start) ';
    const ink = '\x1b[2;38;2;103;108;116m';
    above = [ink + voice + '─'.repeat(cols - stringWidth(voice)) + reset];
    below = [ink + rule + reset];
  } else if (agent === 'grok') {
    above = ['  ┌' + '─'.repeat(cols - 4) + '┐'];
    below = ['  └' + '─'.repeat(cols - 4) + '┘', '  Grok example █░░░ 2%', '  Shift+Tab:mode  │  Ctrl+x:shortcuts'];
    for (let i = 0; i < input.length; i++) input[i] += ' '.repeat(cols - 1 - stringWidth(input[i]!)) + '│';
  } else if (agent === 'hermes') {
    above = [grey + '─'.repeat(cols - 1) + reset];
    below = [...above, '\x1b[38;2;192;192;192m ☤ \x1b[1;38;2;255;215;0mm' + reset +
      ' · ctx -- · \x1b[38;2;138;122;74m[░░░░░░░░░░]' + reset + ' -- · 1s · ⏲ 0s · x  / commands · @ files · ! shell'];
    input[0] = '\x1b[38;2;255;248;220m❯ ' + reset + (body ? input[0]!.slice(2) : '\x1b[3;38;2;136;136;136mAsk anything…' + reset);
  } else if (agent === 'mimo' || agent === 'opencode') {
    above = ['  ┃'];
    below = ['  ┃', '  ┃  Build · ' + (agent === 'mimo' ? 'MiMo-example' : 'Example'), '  ╹' + '▀'.repeat(cols - 5),
      agent === 'mimo' ? '   tab switch mode' : '  ~/example  shift+tab agents  ctrl+p commands'];
  } else if (agent === 'codex') {
    // Busy delivery also requires evidence that this editor follows a finished turn.
    above = ['\x1b[2m  Worked for 1s • 00:00' + reset];
    below = ['', '  GPT-example high · Context 99% left · weekly 90% left'];
    if (!body) input[0] += '\x1b[2mAsk Codex to do anything' + reset;
  } else if (agent === 'qoder') {
    const edge = '\x1b[38;2;149;148;144m' + rule + reset;
    above = [' Auto Mode Shift+Tab to Don\'t Ask', edge];
    below = [edge, ' Example Model · ctx ░░░░░░░░░░ 2% · C:\\work'];
    const marker = ' \x1b[38;2;251;191;36m> ' + reset;
    const hint = '\x1b[38;2;0;0;0;48;2;149;149;143m ' + reset +
      '\x1b[38;2;149;149;143m Type your message or @path/to/file' + reset;
    input[0] = marker + (body ? '\x1b[38;2;238;238;235m' + input[0]!.slice(3) : hint);
    if (body) input[input.length - 1] += '\x1b[38;2;0;0;0;48;2;238;238;235m ' + reset;
  } else if (agent === 'agy') below.push('? for shortcuts');
  const editor = input.map((row, i) => {
    if (i === input.length - 1) return row;
    if (bareWrap) return row;
    if (paint === 'hard' || paint === 'word') return row + '\r\n';
    if (agent === 'hermes' || agent === 'grok') return row;
    return row + ' '.repeat(cols - stringWidth(plain[i]!));
  }).join('');
  const paintedEditor = agent === 'muse' ? '\x1b[38;2;204;211;219m' + editor + reset : editor;
  return '\x1b[2J\x1b[H' + [...above, paintedEditor, ...below].join('\r\n') +
    `\x1b[${above.length + input.length};${Math.min(cols, x + 1)}H`;
}
