import { stringWidth } from '../../src/core/stringWidth.js';

export type BarAgent = 'opencode' | 'mimo';

export const colours = { typed: '238;238;238', grey: '128;128;128', gutter: '251;129;71' };
export const ink = (colour: string, text: string) => `\x1b[38;2;${colour}m${text}\x1b[0m`;
export const completed = (agent: BarAgent) => agent === 'mimo'
  ? '     ▣  Build · MiMo-Local · 4s' : '     Build · Local · 4s';
export const question = ['  ┃', '  ┃  Which notebook?', '  ┃', '  ┃  1. Small', '  ┃  2. Large',
  '  ┃  3. Type your own answer', '  ┃', '  ┃  ↑↓ select  enter submit  esc dismiss'];

export interface BarOptions {
  cols?: number;
  end?: number;
  indent?: number;
  margin?: string[];
  starColumns?: number[];
  body?: string | string[];
  bodyInk?: string;
  x?: number;
  y?: number;
  busy?: boolean;
  footer?: string;
  after?: string[];
  prior?: string[];
  mode?: string;
  panel?: boolean;
}

/** Synthetic terminal frame with an independently placed insertion cursor. */
export function barFrame(agent: BarAgent, options: BarOptions = {}) {
  const cols = options.cols ?? 155;
  const end = options.end ?? cols - 2;
  const body = Array.isArray(options.body) ? options.body : [options.body ?? ''];
  const prior = options.prior ?? [completed(agent), ''];
  const indent = ' '.repeat(options.indent ?? 2);
  const gutter = indent + ink(colours.gutter, '┃');
  const inset = (text: string) => gutter + '  ' + ink(options.bodyInk ?? colours.typed, text);
  const key = (text: string) => ink(colours.typed, text);
  const caption = (text: string) => ink(colours.grey, text);
  const model = options.mode ?? (agent === 'mimo' ? 'Build · MiMo-Local' : 'Build · Local');
  const busyMimo = '   ·∙  ' + key('esc') + ' ' + caption('interrupt') + '  tab switch mode  ctrl+p settings';
  const busyStart = '   ⬝⬝⬝⬝⬝⬝⬝⬝ ';
  const busyOpenCode = busyStart + key('esc') + ' ' + caption('interrupt') +
    ' '.repeat(Math.max(0, end - busyStart.length - 'esc interrupt'.length - 'ctrl+p commands'.length)) +
    key('ctrl+p') + ' ' + caption('commands');
  const footer = options.footer ?? (options.busy ? agent === 'mimo' ? busyMimo : busyOpenCode
    : agent === 'mimo' ? '   2.1K/800K (1%) · $0.01  tab select mode  ctrl+p settings' : '  ~/notebook  ctrl+p commands');
  const panel = (text: string) => options.panel ? text.padEnd(end + 5) + 'Project' : text;
  const rows = [...prior, panel(gutter), ...body.map(inset), panel(gutter), inset(model),
    indent + ink(colours.gutter, '╹' + '▀'.repeat(end - indent.length - 1)), footer, ...(options.after ?? [])];
  options.margin?.forEach((left, i) => {
    const row = prior.length + i;
    rows[row] = left + rows[row]!.slice(stringWidth(left));
  });
  options.starColumns?.forEach((column, i) => {
    rows[prior.length + i] += `\x1b[${column + 1}G✦`;
  });
  const cursor = { x: options.x ?? indent.length + 3 + body.at(-1)!.length, y: options.y ?? prior.length + body.length };
  return { cols, cursor, bytes: '\x1b[2J\x1b[H' + rows.join('\r\n') +
    `\x1b[${cursor.y + 1};${cursor.x + 1}H` };
}

/** MiMo Code 0.1.18 draws the start box beside a moving illustration. */
export function mimoWelcome(cols: number, body: string | string[], x = 11): BarOptions {
  return { cols, indent: 8, end: cols - 8, prior: [], margin: [' ✦', '  界', '   ✧'],
    body, x, y: 1, mode: 'Build · MiMo-Local Xiaomi', footer: '   tab switch mode  ctrl+p settings' };
}

/** Busy conversation after the first answer. The narrow toolbar uses two rows. */
export function mimoControls(cols: number, usage = '13.1K/661K↓ (2%) · $0.00', tick = 0) {
  const key = (text: string) => ink(colours.typed, text);
  const caption = (text: string) => ink(colours.grey, text);
  const spinner = ('   ' + ' '.repeat(tick % 10) + '🛸∙˙·∙˙').padEnd(20);
  const start = spinner + key('esc');
  if (cols === 80) {
    const footer = start + '     ' + caption(usage) + '  ' + key('tab') + ' ' + caption('switch') + '  ' + key('ctrl+p');
    const second = ' '.repeat(20) + caption('interrupt') + ' '.repeat(stringWidth(usage) + 1) +
      caption('mode') + ' '.repeat(8) + caption('settings');
    return { footer, after: [second] };
  }
  const footer = start + ' ' + caption('interrupt') + ' '.repeat(9) + caption(usage) +
    '  ' + key('tab') + ' ' + caption('switch mode') + '  ' + key('ctrl+p') + ' ' + caption('settings');
  return { footer, after: [] };
}
