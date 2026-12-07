import { stripVTControlCharacters } from 'node:util';

/** Synthetic 89 × 29 OpenCode frame. Line breaks are the panel's own word wrapping. */
const title = ' ? Material sample display +';
const questionRows = [
  'We are putting together a set of material samples for a travelling exhibition.',
  'Each piece should fit inside the same small display case and be easy to handle',
  'during a visit. The first model will help us check the size of the case, the',
  'weight of the packed set and how clearly the edges can be seen against a plain',
  'background. Given the time available to prepare the pieces, which material',
  'should we use for the first sample?',
];
export const materialQuestion = questionRows.join(' ');
export const materialOptions = ['Birch plywood (Recommended)', 'Corrugated card', 'Ceramic tile', 'Type your own answer'] as const;
export const materialAnswered = [title, '', '  The material sample has been recorded.'].join('\n');

export function materialMenu(focused: readonly number[], layout: 'brief' | 'screenshot' = 'brief'): string[] {
  const body = '\x1b[38;2;255;255;255m';
  const grey = '\x1b[38;2;128;128;128m';
  const blue = '\x1b[38;2;118;153;254m';
  const bar = '  \x1b[48;2;20;20;20m\x1b[38;2;35;52;75m┃';
  // Paint the panel through column 87, leaving the two-cell right margin.
  const row = (content = '') => bar + content + ' '.repeat(84 - stripVTControlCharacters(content).length) + '\x1b[0m';
  const description = (text: string) => row('     ' + grey + text);
  const choice = (number: number) => row('  ' + (focused.includes(number) ? blue : grey) +
    String(number) + '. ' + (focused.includes(number) ? blue : body) + materialOptions[number - 1]!);

  return [
    title, '', ...(layout === 'brief' ? ['', ''] : []),
    row(), row('  ' + grey + 'Questions'), row(),
    ...questionRows.map(text => row('  ' + body + text)),
    row(),
    choice(1),
    description('Cut a sheet to the size of the case and leave a wide border around the'),
    description('sample. The pale surface makes pencil marks easy to see, and any changes can'),
    description('be made with the same tools used for the first cut.'),
    ...(layout === 'screenshot' ? [
      description('Keep an offcut for a second sample so the same shade of wood can be used'),
      description('on the other side of the display.'),
    ] : []),
    choice(2),
    description('Fold a strip around the rim to test how the sample sits in the display case'),
    description('before making the remaining pieces.'),
    ...(layout === 'screenshot' ? [description('Keep one edge free so the card can be lifted from the case.')] : []),
    choice(3),
    description('Use a small tile to judge the weight of a finished sample and to check'),
    ...(layout === 'brief' ? [
      description('whether the corners need extra padding. The smooth face can be marked with'),
      description('removable tape between fittings.'),
    ] : [description('whether the corners need extra padding.')]),
    choice(4),
    row(), row('  ' + body + '↑↓ ' + grey + 'select  ' + body + 'enter ' + grey + 'submit  ' + body + 'esc ' + grey + 'dismiss'), row(),
  ];
}
