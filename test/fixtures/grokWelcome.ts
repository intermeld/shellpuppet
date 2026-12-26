import { besidePanel } from './grokPanel.js';

interface EditorOptions {
  inset?: number;
  sendKeys?: boolean;
}

/** A made-up start page. At the narrowest size the menu loses its border. */
export function grokWelcome(cols: number, hint: string[] = [], draft = '',
  { folded, ...editor }: EditorOptions & { folded?: boolean } = {}) {
  const left = cols === 160 ? 40 : 0;
  const indent = cols === 129 ? 5 : 3;
  const pad = ' '.repeat(indent);
  const inner = cols - left - 2 * indent - 2;
  const menu = ['Open notebook', 'New sample', 'Leave'].map((label, i) =>
    label.padEnd(cols === 80 ? 43 : inner - 10) + 'ctrl+' + 'abc'[i]);
  const intro = ['Example build', 'Explore the sample workspace'];
  const panel = cols === 80 ? [...menu, '', ...intro].map(text => text && ' '.repeat(15) + text) :
    [pad + '╭' + '─'.repeat(inner) + '╮',
      ...['', ...intro, '', ...menu, ''].map(text => pad + '│' + ('  ' + text).padEnd(inner) + '│'),
      pad + '╰' + '─'.repeat(inner) + '╯'];
  const above = ['', '  /sample', '', ...panel.map(row => folded ? '' : row), '', '', ...hint.map(text => '   ' + text), ''];
  return grokEditor(cols, above, draft, editor);
}

export function grokEditor(cols: number, above: string[], draft = '',
  { inset = 0, sendKeys = !!draft }: EditorOptions = {}) {
  const left = cols === 160 ? 40 : 0;
  const width = cols - left - 2;
  const label = ' Grok sample · review ─┘';
  const channel = cols === 80 ? 'Grok Build  9.7.1 [unified]' : '[unified]';
  const footer = sendKeys ? '  Enter:send  │  Alt+Enter:newline  │  Shift+Tab:mode' :
    '  scratch v  Local v'.padEnd(width - channel.length) + channel;
  const input = draft.split('\n').map((line, index) =>
    ((index ? '  │   ' : '  │ > ') + line).padEnd(width - 1 - inset) + '│');
  const rows = besidePanel([...above, '  ┌' + '─'.repeat(width - 4) + '┐', ...input,
    '  └' + '─'.repeat(width - 3 - label.length) + label, '', footer, ''], left);
  const cursor = { x: left + 6 + draft.split('\n').at(-1)!.length, y: above.length + input.length };
  return { rows, cursor, viewportCols: cols, viewportRows: rows.length, unchangedMs: 2000 };
}
