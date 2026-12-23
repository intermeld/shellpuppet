import { expect, it } from 'vitest';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { decisionAtNewWidth, decisionForReport, visibleDecision } from '../../src/core/promptText.js';
import { stringWidth } from '../../src/core/stringWidth.js';
import { actionBox } from '../../src/agents/grok/actionBox.js';

/**
 * Synthetic Grok permission panel. The key strip names the highlighted choice
 * (`2/3:select`), which is how the panel opens on "Yes, proceed". The activity
 * row above the box carries the timers, spinner and token count.
 */
function panel(marker: string, timer: string, tokens: string, command: string, index = 2): string {
  return [
    `   ${marker} Run sample checks… ${timer}          ${timer} ↓${tokens} [↓][stop]`,
    '  │',
    '  │  Auto-review cannot approve this action on its own',
    '  │  │ ' + command,
    '  │',
    '  │  1 (○) Always allow this folder',
    '  │  2 (•) Yes, proceed',
    '  │  3 (○) No, reject',
    '  │',
    `  ${String(index)}/3:select  │  Tab:next option  │  Ctrl+f:expand  │  Ctrl+c:cancel [unified]`,
  ].join('\n');
}

function decision(screen: string, agent = 'grok', cols?: number): string | undefined {
  const prompt = detectPrompt(screen, agent, undefined, undefined, true, undefined, cols);
  expect(prompt?.options).toHaveLength(3);
  return decisionForReport(prompt!.options);
}

it('keeps one Grok decision while the minute timer on the activity row ticks', () => {
  const before = decision(panel('♦', '2h17m', '175k', 'inspect sample'));
  expect(before).toBeDefined();
  expect(decision(panel('♦', '2h18m', '175k', 'inspect sample'))).toBe(before);
});

it('keeps an action approval waiting through extra status rows', () => {
  const rows = ['  │', '  │  > Run sample checks?', '  │  │ $ echo sample',
    '  │  y Yes, proceed', '  │',
    '  │  1 (○) Always allow this folder', '  │  2 (•) Yes, proceed',
    '  │  3 (○) No, reject', '  │',
    '  1 monitor', '  Another status item',
    '  2/3:select  │  y:Yes, proceed  │  Ctrl+f:expand', '  A footer notice'];
  expect(actionBox(rows)).not.toBeNull();
  expect(detectPrompt(rows.join('\n'), 'grok')?.notice).toEqual({ kind: 'permission' });
  expect(actionBox([...rows, '     > A newer request'])).toBeNull();
  expect(detectPrompt([...rows, '     > A newer request'].join('\n'), 'grok')).toBeNull();
});

it('keeps one Grok decision while the seconds timer on the activity row ticks', () => {
  const before = decision(panel('♦', '1m29s', '175k', 'inspect sample'));
  expect(before).toBeDefined();
  expect(decision(panel('♦', '1m34s', '175k', 'inspect sample'))).toBe(before);
});

it('keeps one Grok decision while the activity row token count changes', () => {
  const before = decision(panel('♦', '2h17m', '175k', 'inspect sample'));
  expect(before).toBeDefined();
  expect(decision(panel('♦', '2h17m', '176k', 'inspect sample'))).toBe(before);
});

it('keeps one Grok decision while the activity row spinner changes', () => {
  const before = decision(panel('♦', '1m29s', '175k', 'inspect sample'));
  expect(before).toBeDefined();
  expect(decision(panel('|', '1m29s', '175k', 'inspect sample'))).toBe(before);
  expect(decision(panel('-', '1m34s', '176k', 'inspect sample'))).toBe(before);
});

it('starts a new Grok decision when the command preview is replaced', () => {
  const before = decision(panel('♦', '2h17m', '175k', 'inspect sample'));
  expect(decision(panel('♦', '2h17m', '175k', 'remove sample'))).not.toBe(before);
});

it('keeps one Grok decision when the highlight and its footer index move', () => {
  const selected = panel('♦', '2h17m', '175k', 'inspect sample', 2);
  const moved = panel('♦', '2h17m', '175k', 'inspect sample', 3)
    .replace('2 (•)', '2 (○)')
    .replace('3 (○)', '3 (•)');
  expect(decision(moved)).toBe(decision(selected));
});

it('keeps a wrapped activity-row continuation out of the Grok decision', () => {
  const frame = (timer: string, tokens: string, command: string) => {
    const head = '    ♦ Run sample checks… ' + timer;
    const rows = [
      head,
      `          2h34m ↓${tokens} [↓][stop]`,
      '  │',
      '  │  Auto-review cannot approve this action on its own',
      '  │  │ ' + command,
      '  │',
      '  │  1 (○) Always allow this folder',
      '  │  2 (•) Yes, proceed',
      '  │  3 (○) No, reject',
      '  │',
      '  2/3:select  │  Tab:next option  │  Ctrl+f:expand  │  Ctrl+c:cancel [unified]',
    ];
    return { screen: rows.join('\n'), cols: stringWidth(head) };
  };
  const before = frame('2h17m', '175k', 'inspect sample');
  const held = decision(before.screen, 'grok', before.cols);
  expect(held).toBeDefined();
  const ticked = frame('2h18m', '176k', 'inspect sample');
  expect(decision(ticked.screen, 'grok', ticked.cols)).toBe(held);
  const replaced = frame('2h18m', '176k', 'remove sample');
  expect(decision(replaced.screen, 'grok', replaced.cols)).not.toBe(held);
});

it('still includes a ticking line above the same radios for another agent', () => {
  const before = decision(panel('♦', '2h17m', '175k', 'inspect sample'), 'generic');
  expect(decision(panel('♦', '2h18m', '175k', 'inspect sample'), 'generic')).not.toBe(before);
});

function blankEdgedDecision(seconds: number, command = 'Set-Content sample.txt', lastChoice = 'Yes, remember this choice') {
  const screen = [
    `   ♦ Checking sample files… ${seconds}s          4m${seconds}s ↓82k [↓][stop]`,
    '',
    '  │  >  Check the generated files',
    '  │  │ ' + command,
    '  │  … Ctrl+F to expand',
    '  │  Approval is required for this action.',
    '  │  2 (•) Yes, proceed',
    '  │  3 (○) No, reject',
    '  │    (○) ' + lastChoice,
    '',
    '  2/3:select  │  Tab:next option  │  Ctrl+f:expand  │  Ctrl+c:cancel [unified]',
  ].join('\n');
  const prompt = detectPrompt(screen, 'grok');
  const exact = decisionForReport(prompt!.options);
  expect(exact).toBeDefined();
  return exact;
}

it('keeps a blank-edged Grok box stable as the activity clock changes', () => {
  const before = blankEdgedDecision(13);
  for (const seconds of [18, 23, 28]) expect(blankEdgedDecision(seconds)).toBe(before);
  expect(blankEdgedDecision(28, 'Remove-Item sample.txt')).not.toBe(before);
  expect(blankEdgedDecision(28, 'Set-Content sample.txt', 'Always allow this command')).not.toBe(before);
});

const controls = ['  │  1 (○) Always allow', '  │  2 (•) Yes, proceed', '  │  3 (○) Cancel'];

it('recognises a Grok fold with a hint even when it replaces every command row', () => {
  const read = (cols: number, body: string[], action = 'e edit pattern') => {
    const screen = ['  │', '  │  >  Inspect files?', ...body.map(row => '  │  ' + row), '  │  ' + action,
      '  │', ...controls, '  │', '  2/3:select  │  e:edit pattern  │  Ctrl+f:expand'].join('\n');
    const prompt = detectPrompt(screen, 'grok', undefined, undefined, true, undefined, cols)!;
    return visibleDecision(prompt.options)!;
  };
  const full = read(120, ['│ inspect src > result.txt']);
  for (const gap of ['… +3 lines  Ctrl+F to expand', '… +2 lines     alt+x to expand',
    '… more rows than fit   F2 to expand', 'Ctrl+F to view command']) {
    const hidden = read(80, [gap]);
    expect(decisionAtNewWidth(hidden, full), gap).toBeDefined();
    expect(decisionAtNewWidth(hidden, read(83, ['… +5 lines'])), gap).toBeDefined();
    expect(decisionAtNewWidth(hidden, read(83, [gap], 'e change pattern'))).toBeUndefined();
    const split = read(83, ['│ inspect', gap, ': result.txt']);
    expect(decisionAtNewWidth(split, full), gap).toBeDefined();
    expect(decisionAtNewWidth(split, read(120, ['│ inspect src > other.txt']))).toBeUndefined();
  }
});

it.each([
  ['a continuation at the top', ['  │  : target.txt', '  │  e edit pattern', '  │']],
  ['a cropped title', ['  │  │ inspect target.txt', '  │']],
  ['an unmarked first row', ['target.txt', '  │  │ compare totals', '  │']],
])('keeps changing status outside a Grok box with %s', (_name, body) => {
  const frame = (time: number) => [...body, ...controls, '  │', '  Waiting ' + time + 's',
    '  2/3:select  │  e:edit pattern  │  Ctrl+f:expand', '  Elapsed ' + time + 's'].join('\n');
  const first = decision(frame(5));
  expect(decision(frame(10))).toBe(first);
  expect(decision(frame(15).replace('target.txt', 'other.txt'))).not.toBe(first);
});

it('keeps thinking above the opening bar out of a Grok question', () => {
  const frame = (time: number) => ['  │  ♦ Thinking…', '  │', '  │  Checking for ' + time + 's', '  │',
    '  │  >  Allow the checks?', '  │  │ inspect target.txt', '  │', ...controls, '  │', '  2/3:select'].join('\n');
  expect(decision(frame(10))).toBe(decision(frame(5)));
  expect(decision(frame(10).replace('target.txt', 'other.txt'))).not.toBe(decision(frame(5)));
});

it('keeps a changing command above a second question-shaped Grok operand', () => {
  const frame = ['  │', '  │  >  Allow this command?', '  │  │ inspect target.txt', '  │',
    '  │  >  redirect here?', '  │', ...controls, '  │', '  2/3:select'].join('\n');
  expect(decision(frame.replace('target.txt', 'other.txt'))).not.toBe(decision(frame));
});

it('keeps the Grok clock out when even the preceding output fills the margin', () => {
  const frame = (time: number) => ['  │  ♦ Thinking…', '  │  Earlier output', '   ♦ Checking… ' + time + 's',
    '  │', '  │  │ inspect sample.txt', '  │', ...controls, '  │', '  2/3:select']
    .map(row => row.padEnd(112)).join('\n');
  expect(decision(frame(5), 'grok', 112)).toBe(decision(frame(10), 'grok', 112));
});

it('keeps the whole Grok command across a blank row inside the box', () => {
  const frame = ['  │  >  Run checks?', '  │  │ inspect first', '', '  │  │ inspect second', '  │',
    ...controls, '  │', '  2/3:select'].join('\n');
  expect(decision(frame.replace('first', 'third'))).not.toBe(decision(frame));
});

it('matches a clipped Grok continuation only against an agreeing command ending', () => {
  const read = (cols: number, command: string) => {
    const frame = [command, '  │  e edit pattern', '  │', ...controls, '  │',
      '  2/3:select  │  e:edit pattern  │  Ctrl+f:expand'].join('\n');
    return visibleDecision(detectPrompt(frame, 'grok', 24, undefined, true, undefined, cols)!.options)!;
  };
  const before = read(80, '  │  : --report target');
  for (const text of ['  │  : --report target', '  │  : inspect --report target', '  │  │ inspect --report target']) {
    expect(decisionAtNewWidth(before, read(120, text))).toBeDefined();
  }
  expect(decisionAtNewWidth(before, read(120, '  │  │ inspect --report other'))).toBeUndefined();
});

it('keeps the visible part of a clipped Grok choice and excludes the status below the box', () => {
  const read = (time: number, tail = 'folder') => {
    const frame = [tail, ...controls.slice(1), '  │', '  Waiting ' + time + 's', '  2/3:select'];
    const prompt = detectPrompt(frame.join('\n'), 'grok', frame.length)!;
    expect(prompt.options).toHaveLength(2);
    return visibleDecision(prompt.options)!;
  };
  const first = read(5);
  expect(read(10).exact).toBe(first.exact);
  expect(read(10, 'file').exact).not.toBe(first.exact);
  expect(read(10, '   ♦ Checking… 10s').exact).toBe(read(5, '   ♦ Checking… 5s').exact);
  expect(decisionAtNewWidth(first, read(10))).toBeUndefined();
});
