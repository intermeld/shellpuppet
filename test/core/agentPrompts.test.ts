import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_MODULES } from '../../src/agents/index.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { ScreenRenderer, type StyledLine, type StyleSpan } from '../../src/core/renderer.js';
import { useDialogSignatures } from '../../src/core/dialogs.js';
import { markFilteredSelectedOption } from '../../src/core/selection.js';
import { clippedQuestion } from '../fixtures/dialogs/clipped-question.js';
import { materialAnswered, materialMenu, materialOptions, materialQuestion } from '../fixtures/dialogs/material-question.js';

const fixture = (name: string): string => fs.readFileSync(path.join(__dirname, '..', 'fixtures', name), 'utf8');

afterEach(() => { useDialogSignatures([]); });

describe('prompt shapes by resolved agent', () => {
  const fourAnswers = fixture('dialogs/four-answer-question.txt').trimEnd();
  it.each(['opencode', 'mimo'])('reads all four supplied answers and the custom answer for %s', agent => {
    const screen = agent === 'opencode' ? '  ┃\n  ┃  Questions\n' + fourAnswers : fourAnswers;
    expect(detectPrompt(screen, agent)).toMatchObject({
      question: 'Which compass point should the map show?',
      options: ['North', 'East', 'South', 'West', 'Type your own answer'],
    });
  });

  it('requires the question controls and consecutive numbers even for a long list', () => {
    for (const screen of [
      '# Questions\n' + fourAnswers.replaceAll('  ┃', '').replace('↑↓ select  enter submit  esc dismiss', ''),
      fourAnswers.replace('4. West', '7. West'),
      fourAnswers + '\n  ┃  A new draft\n  ╹▀▀▀▀▀▀▀▀',
    ]) expect(detectPrompt(screen, 'mimo')).toBeNull();
    expect(detectPrompt(fourAnswers + '\nThe survey is complete.', 'mimo')?.options).toHaveLength(5);
  });

  it.each(['opencode', 'mimo'])('runs %s menus and the shared generic detector', (agent) => {
    expect(detectPrompt(fixture('dialogs/mimo-question-menu.txt'), agent)?.options).toContain('Type your own answer');
    expect(detectPrompt(fixture('dialogs/opencode-permission-dialog.txt'), agent)?.question).toContain('Permission required');
    expect(detectPrompt('Continue? (y/n)', agent)?.question).toBe('Continue? (y/n)');
    expect(detectPrompt('Press enter to continue', agent)?.basis).toBe('frame');
  });

  it.each([...AGENT_MODULES.map(module => module.name), 'custom'])('runs every module shape for %s', (agent) => {
    for (const name of ['dialogs/mimo-question-menu.txt', 'dialogs/opencode-permission-dialog.txt', 'muse-live-129-menu.txt']) {
      expect(detectPrompt(fixture(name), agent), name).toEqual(detectPrompt(fixture(name)));
      expect(detectPrompt(fixture(name), agent), name).not.toBeNull();
    }
  });

  it('keeps configured dialogs available alongside every module', () => {
    useDialogSignatures([{ name: 'custom', title: '^Custom permission', choices: '^Accept {2,}Reject' }]);
    for (const module of AGENT_MODULES) {
      expect(detectPrompt('Custom permission\nAccept  Reject', module.name)?.options).toEqual(['Accept', 'Reject']);
    }
  });
});

describe('Antigravity feedback survey', () => {
  const question = 'How did the map look?';
  const choices = '1. Clear   2. Too small   3. Hard to read   0. Pass';
  const footer = '? for shortcuts                    auto · Example · high';
  const frame = [question, choices, footer];
  const rule = '─'.repeat(80);
  const editor = [rule, '> ', rule];
  const read = (rows: string[], agent = 'agy') => detectPrompt(rows.join('\n'), agent, 24);
  const heading = 'Could you follow the trail? Rate the signs:';
  const options = ['[1] Very clear', '[2] Patchy', '[3] Hard to see', '[0] Pass'];
  const answers = options.join('  ');
  const survey = [heading, answers, footer];
  const indented = ['  ' + heading, '  ' + answers] as const;
  const earlier = [rule, '> Plot a route', '', '  Route plotted.', ''];

  it.each([
    { layout: 'together', rows: survey },
    { layout: 'below a reply', rows: ['  Finished.', '', ...survey] },
    { layout: 'two blank rows below a reply', rows: ['  Finished.', '', '', ...survey] },
    { layout: 'low on an empty screen', rows: [...Array<string>(20).fill(''), ...survey] },
    { layout: 'directly below a reply', rows: ['  Finished.', heading, '', answers, footer] },
    { layout: 'above a blank', rows: ['  Finished.', '', heading, answers, '', footer] },
    { layout: 'with a gap between', rows: ['  Finished.', '', heading, '', answers, footer] },
    { layout: 'with all three gaps', rows: ['  Finished.', '', heading, '', answers, '', footer] },
    { layout: 'below a rule', rows: ['  Finished.', rule, ...survey] },
    { layout: 'one space in', rows: [' ' + heading, ' ' + answers, footer] },
    { layout: 'two spaces in', rows: ['  Finished.', '', ...indented, footer] },
    { layout: 'two spaces in with gaps', rows: [indented[0], '', indented[1], '', footer] },
    { layout: 'after one prompt', rows: [...earlier, ...survey] },
    { layout: 'after three prompts', rows: [...earlier, ...earlier, ...earlier, ...survey] },
    { layout: 'after a wrapped prompt', rows: [rule, '> Plot a', '  route', '', '  Done.', '', ...survey] },
    { layout: 'after just the prompt', rows: [rule, '> Plot a route', '', ...survey] },
    { layout: 'after a distant prompt', rows: [...earlier, ...Array<string>(20).fill('  Details'), '', ...survey] },
    { layout: 'after a prompt and a later rule', rows: [...earlier, rule, ...indented, footer] },
    { layout: 'after old activity', rows: ['⣻  Drawing...', ...earlier, ...survey] },
  ])('reads bracketed survey rows $layout', ({ rows }) => {
    const first = rows.findIndex(row => row.trim() === heading);
    const last = rows.findIndex(row => row.trim() === answers);
    expect(read([...rows, ''])).toMatchObject({ question: heading, options, rows: [first, last],
      optionRows: options.map(() => last), basis: 'footer', notice: { kind: 'prompt', survey: true } });
  });

  it.each([
    ['Rate the scale:', ['[0] Later', '[1] Large', '[2] Small']],
    ['Which crossing?', ['[1] Gate 1', '[2] Gate 2', '[0] Neither']],
    ['Lost? Choose a landmark', ['1. Oak', '2. Pond', '0. Neither']],
    ['Which path?', ['0) None', '1) East', '2) West', '3) North', '4) South']],
    ['Which guide?', ['1 Red', '2 Green', '3 Blue', '4 White', '0 None']],
  ] as const)('reads a variable number of choices for "%s"', (title, labels) => {
    expect(read([title, labels.join('  '), footer])).toMatchObject({ question: title, options: labels });
  });

  it('also accepts indentation and a blank before the strip with dotted numbers', () => {
    expect(read(['  ' + question, '  ' + choices, footer])?.question).toBe(question);
    expect(read([question, choices, '', footer])?.question).toBe(question);
  });

  it('reads four answers on the same physical row without relying on their wording', () => {
    expect(read(['  Finished.', '', ...frame, ''])).toMatchObject({ question,
      options: ['1. Clear', '2. Too small', '3. Hard to read', '0. Pass'], optionRows: [3, 3, 3, 3], rows: [2, 3] });
    expect(read(['Would another route help?', '0) Later  1) East  2) North  3) South', '? for shortcuts'])?.options)
      .toEqual(['0) Later', '1) East', '2) North', '3) South']);
    expect(read([question, '1 Clear 2 Small 3 Faint 0 Pass', footer])?.options)
      .toEqual(['1 Clear', '2 Small', '3 Faint', '0 Pass']);
  });

  it('rejects replies, history and drafts with an editor anywhere on screen', () => {
    for (const rows of [
      [...earlier, heading, answers, '', ...editor, footer],
      [...earlier, rule, '> ' + heading, '  ' + answers, rule, footer],
      [...earlier, rule, '> Draft', '  continued', rule, '', ...survey],
      [...earlier, rule, '> Draft', ...indented, footer],
      ['> Draft', '  continued', ...indented, footer],
      [...editor, footer], ['  Quoted below', ...indented, footer, ...editor, footer],
      [heading, answers, '', ...editor, footer], ['  An example', ...indented, ...editor, footer],
      [rule, '> ' + heading, '  ' + answers, rule, footer],
      [rule, '> Draft', ...indented, footer, rule, footer],
      [...editor, '', ...indented, footer], [...editor, '● Running', '', ...survey],
      [rule, '> Draft', rule, '● Running', '', ...survey],
      [...editor, ...Array<string>(24).fill('  Reply'), '', ...survey],
      [...frame, '  Continuing the reply'], [...frame, ...editor, footer],
      [rule, '> ' + question, '  ' + choices, rule, footer], [...editor, '', ...frame],
    ]) expect(read(rows), rows.join('\n')).toBeNull();
  });

  it('rejects busy screens even with a shortcuts strip', () => {
    expect(read(['⣻  Drawing...', ...Array<string>(20).fill('  Reply'), '', ...frame])).toBeNull();
    for (const busy of ['⣻  Drawing...', 'esc to cancel', '  Press up to edit queued messages']) {
      expect(read([busy, '', ...frame]), busy).toBeNull();
      expect(read([busy, '', ...survey]), busy).toBeNull();
      expect(read([...earlier, busy, '', ...survey]), busy).toBeNull();
    }
  });

  it('requires matching indents, a single heading and a final shortcuts strip with at most one blank per internal gap', () => {
    for (const rows of [
      ['Example below', ...frame], [heading, '', '', answers, footer],
      [heading, answers, '', '', footer], [...indented, '', '', footer], [...indented, '  Reply', footer],
      [' ' + heading, answers, footer], [heading, '  ' + answers, footer],
      ['   ' + heading, '   ' + answers, footer], ['A list of trails', answers, footer],
      [heading, 'More text', answers, footer], [heading, answers], [heading, answers, 'esc to cancel'],
      [...survey, '  More text'], [question, choices], [question, choices, 'esc to cancel'],
    ]) expect(read(rows), rows.join('\n')).toBeNull();
  });

  it('rejects incomplete or inconsistent numbering', () => {
    for (const rows of [
      [question, choices.replace('0.', '4.'), footer], [question, choices.replace('2.', '1.'), footer],
      [question, choices.replace('Too small', ''), footer], [question, choices.replace('2.', '2)'), footer],
      [question, choices + '  4. More', footer], [heading, '[1] Oak  [0] None', footer],
      [heading, '[1] Oak  [0] None  [2] Pond', footer], [heading, '[1] Oak  [3] Pond  [0] None', footer],
      [heading, answers.replace('[0]', '[4]'), footer], [heading, answers.replace('[2]', '2.'), footer],
      [heading, answers.replace('[3]', '3'), footer],
      [heading, answers.replace('Patchy', ''), footer], [heading, answers.replace('Pass', ''), footer],
      [heading, answers + '  [4]', footer],
    ]) expect(read(rows), rows.join('\n')).toBeNull();
  });

  it.each([...AGENT_MODULES.map(module => module.name).filter(name => name !== 'agy'), 'custom'])(
    'leaves the same rows alone for %s', agent => {
      expect(read(frame, agent)).toBeNull();
      expect(read(survey, agent)).toBeNull();
      expect(read([...indented, footer], agent)).toBeNull();
    });
});

describe('permission buttons', () => {
  const buttons = ['Allow once', 'Always allow', 'Reject'];
  it.each([0, 1, 2, -1, -2])('marks only a single fully highlighted button (selection %i)', async selection => {
    const renderer = new ScreenRenderer({ cols: 80, rows: 24, agent: 'opencode' });
    const accent = '\x1b[48;2;35;52;75m';
    const panel = '\x1b[48;2;32;32;32m';
    const painted = buttons.map((label, i) => (i === selection || selection === -2 ? accent : panel) + label + panel);
    try {
      await renderer.write('  ┃  △ Permission required\r\n  ┃  Read a file\r\n' +
        '  \x1b[38;2;35;52;75m┃\x1b[39m' + panel + '   ' + painted.join('   ') + '    ⇆ select  enter confirm\x1b[0m');
      const screen = renderer.snapshot().screen;
      const plain = renderer.styledLines().lines;
      const prompt = detectPrompt(screen)!;
      expect(prompt.options).toEqual(buttons);
      expect(prompt.signature).toBe(detectPrompt(plain.map(line => line.text).join('\n'))?.signature);
      expect(prompt.selectedOption).toBe(selection >= 0 ? selection : undefined);
      expect(screen.includes('⟦SP:selected⟧')).toBe(selection >= 0);
      if (selection >= 0) expect(screen).toContain('⟦SP:selected⟧ ' + buttons[selection]);
      expect(markFilteredSelectedOption(plain.map(line => line.text), plain).join('\n')).toBe(screen);
    } finally { await renderer.dispose(); }
  });
});

describe('fitting blue OpenCode question panel', () => {
  const cases = [[2, 'brief'], [1, 'brief'], [4, 'brief'], [2, 'screenshot']] as const;
  it.each(cases)('reports the wrapped question with focus on option %i (%s)', async (focus, layout) => {
    const renderer = new ScreenRenderer({ cols: 89, rows: 29, agent: 'opencode' });
    try {
      await renderer.write(materialMenu([focus], layout).join('\r\n'));
      const screen = renderer.snapshot();
      expect(screen.lines).toHaveLength(29);
      expect(screen.lines[0]).toBe(' ? Material sample display +');
      expect(screen.lines.at(-1)?.trimEnd()).toBe('  ┃');
      const prompt = detectPrompt(screen.screen, 'opencode', screen.rows, renderer.promptStyles(screen.lines));
      expect(prompt).toMatchObject({ basis: 'footer', question: materialQuestion, options: materialOptions });
      expect(prompt?.selectedOption).toBe(focus - 1);
    } finally { await renderer.dispose(); }
  });

  it.each([
    { state: 'no focus', frame: materialMenu([]) },
    { state: 'two focused choices', frame: materialMenu([1, 2]) },
    { state: 'only a focused label', frame: materialMenu([]).map(row =>
      row.replace('Corrugated card', '\x1b[38;2;118;153;254mCorrugated card')) },
    { state: 'an unexpected ink on another label', frame: materialMenu([2]).map(row =>
      row.replace('Ceramic tile', '\x1b[38;2;128;128;128mCeramic tile')) },
    { state: 'only a blue description', frame: materialMenu([]).map(row =>
      row.replace('before making', '\x1b[38;2;118;153;254mbefore making')) },
  ])('keeps the fitting menu waiting with $state and no selected index', async ({ frame }) => {
    const renderer = new ScreenRenderer({ cols: 89, rows: 29, agent: 'opencode' });
    try {
      await renderer.write(frame.join('\r\n'));
      const screen = renderer.snapshot();
      const prompt = detectPrompt(screen.screen, 'opencode', screen.rows, renderer.promptStyles(screen.lines));
      expect(prompt?.options).toEqual(materialOptions);
      expect(prompt).not.toHaveProperty('selectedOption');
    } finally { await renderer.dispose(); }
  });

  it('clears the prompt when the answered screen replaces the menu', async () => {
    const renderer = new ScreenRenderer({ cols: 89, rows: 29, agent: 'opencode' });
    try {
      await renderer.write(materialMenu([2]).join('\r\n'));
      const before = renderer.snapshot();
      expect(detectPrompt(before.screen, 'opencode', before.rows, renderer.promptStyles(before.lines))?.options).toEqual(materialOptions);
      await renderer.write('\x1b[2J\x1b[H' + materialAnswered.replaceAll('\n', '\r\n'));
      const after = renderer.snapshot();
      expect(after.screen).toBe(materialAnswered);
      expect(detectPrompt(after.screen, 'opencode', after.rows, renderer.promptStyles(after.lines))).toBeNull();
    } finally { await renderer.dispose(); }
  });

  const blue = '\x1b[38;2;118;153;254m';
  const white = '\x1b[38;2;255;255;255m';
  const grey = '\x1b[38;2;128;128;128m';
  it.each([
    { state: 'focused label continues in body ink', first: [white + 'with a smooth face'], second: [], selected: undefined },
    { state: 'another label continues in focus ink', first: [], second: [blue + 'with a folded edge'], selected: undefined },
    { state: 'all label rows match', first: [blue + 'with a smooth face', blue + 'and rounded edges'],
      second: [white + 'with a folded edge'], selected: 0 },
    { state: 'part of a continuation is repainted', first: [blue + 'with a smooth ' + white + 'face'], second: [], selected: undefined },
    { state: 'continuation has no panel styling', first: ['\x1b[0mwith a smooth face'], second: [], selected: undefined },
    { state: 'label ink follows a grey description', first: [grey + 'Inspect the sample.', blue + 'Check its edges.'], second: [], selected: undefined },
  ])('checks wrapped option labels when $state', async ({ first, second, selected }) => {
    const continuation = (text: string) => '  \x1b[48;2;20;20;20m\x1b[38;2;35;52;75m┃     ' + text + '\x1b[0m';
    const frame = materialMenu([1]).flatMap(row => {
      if (row.includes(materialOptions[0])) return [row, ...first.map(continuation)];
      if (row.includes(materialOptions[1])) return [row, ...second.map(continuation)];
      return [row];
    });
    const renderer = new ScreenRenderer({ cols: 89, rows: frame.length, agent: 'opencode' });
    try {
      await renderer.write(frame.join('\r\n'));
      const screen = renderer.snapshot();
      const prompt = detectPrompt(screen.screen, 'opencode', screen.rows, renderer.promptStyles(screen.lines));
      expect(prompt?.basis).toBe('footer');
      expect(prompt?.selectedOption).toBe(selected);
    } finally { await renderer.dispose(); }
  });
});

describe('clipped OpenCode question panels', () => {
  it.each([
    { state: 'with no focused choice', focused: [] },
    { state: 'with two focused choices during a repaint', focused: [1, 2] },
  ])('rejects a clipped panel $state', async ({ focused }) => {
    for (const layout of ['opencode', 'mimo']) {
      const renderer = new ScreenRenderer({ cols: 80, rows: 24, agent: layout });
      try {
        await renderer.write(clippedQuestion(layout, focused).join('\r\n'));
        const screen = renderer.snapshot();
        const styles = renderer.promptStyles(screen.lines);
        for (const agent of ['opencode', 'mimo', 'generic', 'codex']) {
          expect.soft(detectPrompt(screen.screen, agent, screen.rows, styles), `${layout} frame, ${agent} reader`).toBeNull();
        }
      } finally { await renderer.dispose(); }
    }
  });

  it.each(['opencode', 'mimo'])('reads the current %s panel when descriptions push the controls below the viewport', async agent => {
    const renderer = new ScreenRenderer({ cols: 80, rows: 24, agent });
    try {
      await renderer.write(clippedQuestion(agent).join('\r\n'));
      const screen = renderer.snapshot();
      const styles = renderer.promptStyles(screen.lines);
      expect(detectPrompt(screen.screen, agent, screen.rows, styles)).toMatchObject({
        question: 'Which route should we take?', options: ['Canal', 'Hills'],
      });
      expect(detectPrompt(screen.screen, agent, screen.rows)).toBeNull();
      expect(detectPrompt(screen.screen, agent, screen.rows + 1, styles)).toBeNull();
    } finally { await renderer.dispose(); }
  });

  const clipped = fixture('dialogs/opencode-question-clipped.txt').trimEnd();
  const rows = clipped.split('\n');
  const question = 'Which release plan should the team use for the next iteration? Consider the schedule, available people and support work before making a choice. The options below describe three ways to organise the next set of tasks so the team can begin.';

  // Colours measured from the live ANSI capture and the OpenCode composer capture.
  function styledFrame(frame: string[], composer = false): StyledLine[] {
    const header = frame.findIndex(row => /^ *┃ {2}Questions\s*$/u.test(row));
    return frame.map((raw, index) => {
      const text = raw.trimEnd();
      const spans: StyleSpan[] = [];
      const add = (from: number, to: number, fg: string, bg: string) => {
        if (to > from) spans.push({ from, to, fg, bg, bold: false, dim: false, italic: false, inverse: false });
      };
      if (!/^ {2}┃/u.test(text)) return { text, spans };
      add(0, 2, '#ffffff', '#0a0a0a');
      if (composer || index < header - 1) {
        add(2, text.length, '#5c9cf5', '#0a0a0a');
      } else {
        add(2, Math.min(3, text.length), '#fab283', '#141414');
        const description = /^ {2}┃ {5}\S/u.test(text);
        const option = /^ {2}┃ {2}[1-4]\. /u.test(text);
        add(3, Math.min(description ? 8 : 5, text.length), '#fab283', '#141414');
        if (index === header || description) add(description ? 8 : 5, text.length, '#808080', '#141414');
        else if (option && !/^ {2}┃ {2}1\./u.test(text)) {
          add(5, Math.min(8, text.length), '#808080', '#141414');
          add(8, text.length, '#eeeeee', '#141414');
        } else add(5, text.length, option ? '#fab283' : '#eeeeee', '#141414');
      }
      return { text, spans };
    });
  }

  const detectStyled = (frame: string[], agent = 'opencode') =>
    detectPrompt(frame.join('\n'), agent, frame.length, styledFrame(frame));

  it.each(['opencode', 'mimo'])('keeps a live panel below ordinary transcript at 80x24 for %s', async (agent) => {
    const renderer = new ScreenRenderer({ cols: 80, rows: 24, agent });
    try {
      await renderer.write(fixture('dialogs/opencode-question-live-transcript.ansi'));
      const screen = renderer.snapshot();
      expect(screen.screen.split('\n')).toHaveLength(24);
      expect(screen.screen.split('\n')[0]).toMatch(/^ \? \S/u);
      const prompt = detectPrompt(screen.screen, agent, screen.rows, renderer.styledLines().lines);
      expect(prompt?.options).toHaveLength(3);
      expect(prompt?.optionRows).toEqual([12, 18, 21]);
      expect(prompt?.rows).toEqual([3, 23]);
      expect(prompt?.basis).toBe('frame');
      expect(prompt?.selectedOption).toBeUndefined();
      expect(renderer.styledLines().lines.map((line) => [line.wrapped ?? false, line.wrapPadding ?? 0])).toEqual([
        ...Array.from({ length: 18 }, () => [false, 0]),
        [false, 50], [true, 6], [true, 9], [true, 49], [true, 7], [true, 0],
      ]);
    } finally {
      await renderer.dispose();
    }
  });

  it.each(['  ┃  Earlier answer', '  ┃  Ready · model'])('detects a live panel below %s at 80x24 and 100x60', async (earlier) => {
    const source = new ScreenRenderer({ cols: 80, rows: 24, agent: 'opencode' });
    try {
      await source.write(fixture('dialogs/opencode-question-live-transcript.ansi'));
      const liveRows = source.snapshot().screen.split('\n');
      for (const [cols, height] of [[80, 24], [100, 60]] as const) {
        const renderer = new ScreenRenderer({ cols, rows: height, agent: 'opencode' });
        try {
          const panel = [...Array<string>(height - liveRows.length).fill(''), ...liveRows];
          panel[height - liveRows.length] = earlier;
          await renderer.write(panel.join('\r\n'));
          const screen = renderer.snapshot();
          expect(screen.screen.split('\n')).toHaveLength(height);
          for (const agent of ['opencode', 'mimo']) {
            const prompt = detectPrompt(screen.screen, agent, screen.rows, styledFrame(screen.screen.split('\n')));
            expect(prompt?.options).toHaveLength(3);
            expect(prompt?.optionRows).toEqual([height - 12, height - 6, height - 3]);
            expect(prompt?.rows).toEqual([height - 21, height - 1]);
            expect(prompt?.basis).toBe('frame');
          }
        } finally {
          await renderer.dispose();
        }
      }
    } finally {
      await source.dispose();
    }
  });

  it.each(['opencode', 'mimo'])('reports the visible choices at 80x24 for %s', (agent) => {
    expect(rows).toHaveLength(24);
    const prompt = detectStyled(rows, agent);
    expect(prompt?.question).toBe(question);
    expect(prompt?.options).toEqual(['Keep the current plan', 'Reorder the work', 'Split the work']);
    expect(prompt?.optionRows).toEqual([12, 18, 21]);
    expect(prompt?.rows).toEqual([3, 23]);
    expect(prompt?.basis).toBe('frame');
    expect(prompt?.selectedOption).toBeUndefined();
  });

  it('does not claim an unstyled panel through the renderer', async () => {
    const renderer = new ScreenRenderer({ cols: 80, rows: 24, agent: 'opencode' });
    try {
      await renderer.write(rows.join('\r\n'));
      const screen = renderer.snapshot();
      expect(detectPrompt(screen.screen, 'opencode', screen.rows, renderer.styledLines().lines)).toBeNull();
    } finally {
      await renderer.dispose();
    }
  });

  it('reports only fully visible labels when clipped within an option', () => {
    const screen = ['', '', ...rows.slice(0, 21), '  ┃  3. Split the wo'].join('\n');
    expect(screen.split('\n')).toHaveLength(24);
    const prompt = detectStyled(screen.split('\n'));
    expect(prompt?.options).toEqual(['Keep the current plan', 'Reorder the work', 'Split the wo']);
    expect(prompt?.rows[1]).toBe(23);
  });

  it('reports two choices when the viewport ends just after them', () => {
    const screen = [
      ...Array<string>(17).fill(''),
      '  ┃', '  ┃  Questions', '  ┃', '  ┃  Which plan should we use?', '  ┃',
      '  ┃  1. Keep the plan', '  ┃  2. Change the plan',
    ].join('\n');
    expect(screen.split('\n')).toHaveLength(24);
    expect(detectStyled(screen.split('\n'))?.options).toEqual(['Keep the plan', 'Change the plan']);
  });

  it.each([[80, 24], [100, 60]] as const)('accepts question content beginning with > at %ix%i', (cols, height) => {
    const frame = [...Array<string>(height - rows.length).fill(''), ...rows];
    frame[height - rows.length + 5] = '  ┃  > Which plan should we use?';
    const prompt = detectStyled(frame);
    expect(prompt?.question).toContain('> Which plan should we use?');
    expect(prompt?.options).toHaveLength(3);
    expect(frame.every(row => row.length <= cols)).toBe(true);
  });

  it('keeps a visible selected row but does not guess from a clipped description', () => {
    expect(detectPrompt(clipped.replace('  ┃  2. Reorder', '⟦SP:selected⟧   ┃  2. Reorder'), 'opencode', 24, styledFrame(rows))?.selectedOption).toBe(1);
    const descriptionMarked = detectPrompt(clipped.replace('  ┃     Confirm the groups', '⟦SP:selected⟧   ┃     Confirm the groups'), 'opencode', 24, styledFrame(rows));
    expect(descriptionMarked?.options).toHaveLength(3);
    expect(descriptionMarked?.selectedOption).toBeUndefined();
  });

  it('keeps a fitting 100x60 question menu detected', async () => {
    const fitting = [...rows, '  ┃  4. Type your own answer', '  ┃',
      '  ┃  ↑↓ select  enter submit  esc dismiss', '  ctrl+p commands'].join('\n');
    const renderer = new ScreenRenderer({ cols: 100, rows: 60, agent: 'opencode' });
    try {
      await renderer.write(fitting.replaceAll('\n', '\r\n'));
      const screen = renderer.snapshot();
      expect([screen.cols, screen.rows]).toEqual([100, 60]);
      expect(detectPrompt(screen.screen)?.options).toEqual([
        'Keep the current plan', 'Reorder the work', 'Split the work', 'Type your own answer',
      ]);
      expect(detectPrompt(screen.screen)?.basis).toBe('footer');
    } finally {
      await renderer.dispose();
    }
  });

  it('rejects headings and numbered lists in transcript, file output and a typed draft', () => {
    const list = 'Questions\n1. Keep the plan\n2. Change the plan';
    expect(detectPrompt(`Completed turn\n${list}\n  ╹▀▀▀▀▀▀▀▀`)).toBeNull();
    expect(detectPrompt(`$ cat plan.txt\n${list}`)).toBeNull();
    expect(detectPrompt(`  ┃  ${list.replaceAll('\n', '\n  ┃  ')}\n  ╹▀▀▀▀▀▀▀▀\n  ctrl+p commands`)).toBeNull();
  });

  it('rejects an answered panel and one above a later turn', () => {
    expect(detectPrompt(`${clipped}\n  ╹▀▀▀▀▀▀▀▀\n  ctrl+p commands`)).toBeNull();
    expect(detectPrompt(`${clipped}\n  ┃  Finished answering.\n  ┃  New turn output`)).toBeNull();
  });

  it('rejects panel-shaped text in a later transcript turn', () => {
    const transcript = [...rows];
    transcript[0] = '$ cat saved-output.txt';
    expect(detectPrompt(transcript.join('\n'), 'opencode', 24, styledFrame(transcript, true))).toBeNull();
  });

  it.each([
    '   esc interrupt',
    '     ▣  Building · model',
  ])('rejects active chrome above a clipped panel: %s', (chrome) => {
    const active = [...rows];
    active[0] = chrome;
    expect(detectStyled(active)).toBeNull();
    expect(detectStyled(active, 'mimo')).toBeNull();
  });

  it.each(['opencode', 'mimo'])('rejects one choice and a bare header for %s', (agent) => {
    const oneChoice = [
      ...Array<string>(18).fill(''), '  ┃', '  ┃  Questions', '  ┃',
      '  ┃  Which plan?', '  ┃', '  ┃  1. Keep the plan',
    ].join('\n');
    const bareHeader = [...Array<string>(23).fill(''), '  ┃  Questions'].join('\n');
    expect(detectPrompt(oneChoice, agent, 24)).toBeNull();
    expect(detectPrompt(bareHeader, agent, 24)).toBeNull();
  });

  it.each([80, 100])('requires the physical bottom row at %ix24 or taller', async (cols) => {
    const height = cols === 80 ? 24 : 60;
    const renderer = new ScreenRenderer({ cols, rows: height, agent: 'opencode' });
    try {
      await renderer.write(rows.slice(0, 19).join('\r\n'));
      const screen = renderer.snapshot();
      expect(screen.rows).toBe(height);
      expect(screen.screen.split('\n')).toHaveLength(19);
      expect(detectPrompt(screen.screen, 'opencode', screen.rows)).toBeNull();
      expect(screen.lines.some(line => line.includes('⟦SP:selected⟧'))).toBe(false);
    } finally {
      await renderer.dispose();
    }
  });

  it.each([24, 60])('rejects busy gutter content and a full-height draft at 80x%i', async (height) => {
    const busyRenderer = new ScreenRenderer({ cols: 80, rows: height, agent: 'mimo' });
    const draftRenderer = new ScreenRenderer({ cols: 80, rows: height, agent: 'opencode' });
    try {
      const panel = [...Array<string>(height - rows.length).fill(''), ...rows];
      panel[height - rows.length] = '   ⠇ Thinking';
      await busyRenderer.write(panel.join('\r\n'));
      const busyScreen = busyRenderer.snapshot();
      expect(detectPrompt(busyScreen.screen, 'mimo', busyScreen.rows)).toBeNull();

      const draft = [...Array<string>(height - rows.length).fill(''), ...rows];
      draft[height - rows.length] = '  ┃  Draft text';
      await draftRenderer.write(draft.join('\r\n'));
      const draftScreen = draftRenderer.snapshot();
      expect(detectPrompt(draftScreen.screen, 'opencode', draftScreen.rows,
        styledFrame(draftScreen.screen.split('\n'), true))).toBeNull();
    } finally {
      await busyRenderer.dispose();
      await draftRenderer.dispose();
    }
  });
});
