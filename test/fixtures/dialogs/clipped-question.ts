/** Synthetic 80 × 24 viewport with the remaining answers and controls below the screen. */
export function clippedQuestion(agent: string, focusedChoices: readonly number[] = [2]): string[] {
  const mimo = agent === 'mimo';
  const ink = (fg: string, text: string, bg = '20;20;20') => `\x1b[38;2;${fg};48;2;${bg}m${text}\x1b[0m`;
  const bar = '  ' + ink(mimo ? '129;140;248' : '35;52;75', '┃');
  const body = mimo ? '238;238;238' : '255;255;255';
  const grey = '128;128;128';
  const choice = (number: number, label: string) => {
    const prefix = String(number) + '. ';
    if (!focusedChoices.includes(number)) return bar + '  ' + ink(grey, prefix) + ink(body, label);
    const fill = mimo ? '30;30;30' : undefined;
    return bar + '  ' + ink(mimo ? '204;134;87' : '118;153;254', prefix, fill) +
      ink(mimo ? '255;138;60' : '118;153;254', label, fill);
  };
  const rows = [bar];
  if (!mimo) rows.push(bar + '  ' + ink(grey, 'Questions'), bar);
  rows.push(bar + '  ' + ink(body, 'Which route should we take?'), bar,
    choice(1, 'Canal'),
    bar + '     ' + ink(grey, 'Follow the water.'),
    choice(2, 'Hills'),
    bar + '     ' + ink(grey, 'Climb to the ridge.'));
  return [...Array<string>(24 - rows.length).fill(''), ...rows];
}
