import type { IncomingMessage, ServerResponse } from 'node:http';
import { stripVTControlCharacters } from 'node:util';
import { expect, it, onTestFinished, vi } from 'vitest';
import { hermes } from '../../src/agents/hermes/index.js';
import { nudgeVerdict } from '../../src/core/nudge.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { decisionForReport } from '../../src/core/promptText.js';
import { hideReasoning, signatureFor } from '../../src/core/reasoning.js';
import { ScreenRenderer } from '../../src/core/renderer.js';
import { stringWidth } from '../../src/core/stringWidth.js';
import { Daemon } from '../../src/daemon/server.js';
import { NULL_LOGGER } from '../../src/core/types.js';
import { makeTempHome, removeTempHome } from '../integration/helpers.js';
import { frame } from '../integration/nudge-frame.js';
import { batch, recordedSession, runRecordedInput } from '../integration/recorded-nudge.js';

const reset = '\x1b[0m';
const border = '\x1b[0;38;2;205;127;50m';
const title = '\x1b[0;1;38;2;255;167;38m';
const command = '\x1b[0;3;38;2;184;134;11m';
const choice = '\x1b[0;38;2;184;134;11m';
const selected = '\x1b[0;1;38;2;255;215;0m';
const detail = '\x1b[0;1;38;2;255;248;220m';
const grey = '\x1b[0;38;2;139;134;130m';
const heading = '⚠️  Dangerous Command';
const once = ['Allow once', 'Deny'];
const all = [once[0]!, 'Allow for this session', 'Add to permanent allowlist', once[1]!];
const viewLabel = 'Show full command';
const request = "MCP tool 'make_note' on UNTRUSTED server 'example' wants to run.";
const args = [request, '', 'Arguments:', '{', '  "text": "tea 🍵"', '}'];
const explanation = ["Server 'example' is configured 'trust: untrusted'.", "Approve to run 'make_note' once, or deny to block it."];
const privateLine = '\x1b[2mSynthetic reasoning';
const paint = (rows: string[]) => rows.join(reset + '\r\n') + reset;

// _panel_box_width and _Panel use character counts for the preview, then
// pad by terminal cells. The examples below supply the already wrapped rows.
function panel(cols: number, label: string, preview: string[], inline = false, slash = false) {
  const longest = Math.max(Array.from(label).length, ...preview.map(row => Array.from(row).length));
  const width = Math.min(Math.max(longest + 4, slash ? 56 : 46), slash ? 84 : 74, cols - 6);
  const rule = '─'.repeat(width + 2);
  return {
    top: border + '╭' + (inline ? '─ ' + selected + label + border + ' ' + '─'.repeat(width - stringWidth(label) - 1) : rule) + '╮',
    bottom: border + '╰' + rule + '╯',
    blank: border + '│' + ' '.repeat(width + 2) + '│',
    row: (style: string, text: string) => border + '│ ' + style + text + ' '.repeat(width - stringWidth(text)) + border + ' │',
  };
}

function footer(cols: number, hint = '↑/↓ to select, Enter to confirm', icon = '⚠', seconds = 91,
  placeholder = '', classic = false) {
  const narrow = cols < 64;
  const status = grey + ' ☤ example · 1K · ⏱ 2s';
  const edge = grey + '─'.repeat(cols - 1);
  const caption = grey + '── ' + '\x1b[1;38;2;255;191;0m⠹ ' + reset + 'Working ' + grey + '─'.repeat(cols - 14);
  const input = command + icon + (narrow ? ' ' : ' ❯ ') + placeholder;
  return ['', ...(classic && !narrow ? [command + '  Working (3s)'] : []),
    command + '  ' + hint + (seconds < 0 ? '' : border + '  (' + seconds + 's)'),
    ...(classic ? [status, border + '─'.repeat(cols - 1)] : [caption]), input,
    ...(narrow ? [] : [classic ? border + '─'.repeat(cols - 1) : edge]), ...(classic ? [] : [status])];
}

function approval({ cols = 120, rows = 32, label = heading, text = args, options = [...all, viewLabel],
  focus = 1, description = explanation, full = true, hint = '↑/↓ to select, Enter to confirm', seconds = 91,
  classic = false } = {}) {
  const box = panel(cols, label, [...text, ...description, ...options].map(line => line.slice(0, 60)));
  const choices = options.flatMap((option, i) => option.split('\n').map((part, line) =>
    box.row(i === focus ? selected : choice, (line ? '    ' : (i === focus ? '❯ ' : '  ') + (i + 1) + '. ') + part)));
  // Six rows reserved below. Drop both separators before shortening the
  // command. The optional description gets up to ten of the remaining rows.
  const shown = !full && options.includes(viewLabel) && text.length > 4
    ? [...text.slice(0, 3), '… (choose Show full command)'] : text;
  const available = rows - 6;
  const compact = 5 + shown.length + choices.length > available;
  const separator = compact ? [] : [box.blank];
  const room = Math.max(1, available - (compact ? 3 : 5) - choices.length);
  const body = shown.length > room ? [...shown.slice(0, Math.max(1, room - 1)),
    '… (command truncated \u2014 use /logs or /debug for full text)'] : shown;
  const left = Math.min(10, room - body.length - separator.length);
  const desc = left < 1 ? [] : description.length <= left ? description :
    [...description.slice(0, Math.max(1, left - 1)), '… (description truncated)'];
  return [privateLine, box.top, box.row(title, label), ...separator, ...body.map(line => box.row(command, line)),
    ...separator, ...choices, ...(desc.length ? [...separator, ...desc.map(line => box.row(detail, line))] : []),
    box.bottom, ...footer(cols, hint, '⚠', seconds, '', classic)];
}

async function read(drawing: string[], cols = 120) {
  const rows = drawing.length;
  const renderer = new ScreenRenderer({ agent: 'hermes', cols, rows });
  onTestFinished(() => renderer.dispose());
  await renderer.write(paint(drawing));
  const snapshot = renderer.snapshot();
  const styled = renderer.styledLines().lines;
  const prompt = detectPrompt(snapshot.screen, 'hermes', rows, renderer.promptStyles(snapshot.lines));
  const visible = hideReasoning(styled, signatureFor('hermes')!)!;
  const verdict = nudgeVerdict(hermes, { rows: styled.map(line => line.text), styled, viewportRows: rows,
    unchangedMs: 2000, cursor: renderer.cursor });
  return { prompt, visible, verdict, styled };
}

it.each([60, 63, 64, 80, 120, 200])('reads a connected request at %i columns and keeps the controls visible', async cols => {
  const text = ["MCP tool 'make_note' on server 'example' would take", 'this chat past its spend limit.'];
  const drawing = approval({ cols, text, options: once });
  const { prompt, visible, verdict, styled } = await read(drawing, cols);
  expect(prompt).toMatchObject({ question: [heading, ...text].join('\n'), options: once, selectedOption: 1,
    notice: { kind: 'permission' } });
  expect(verdict).toEqual({ ready: false, reason: 'prompt' });
  const screen = visible.lines.join('\n');
  for (const part of [heading, ...text, ...once, ...explanation, '(91s)', cols < 64 ? '⚠' : '⚠ ❯', '☤ example']) {
    expect(screen).toContain(part);
  }
  expect(screen).not.toMatch(/Synthetic reasoning|Working/u);
  const filtered = visible.rows.map((row, i) => visible.markers[i] ? { text: visible.lines[i]!, spans: [] } :
    styled[row]!);
  expect(detectPrompt(screen, 'hermes', drawing.length, filtered)?.options).toEqual(once);
});

it('lists a waiting request with the full argument block and follows focus without ageing it again', async () => {
  const f = recordedSession('hermes', { cols: 120, rows: 32 });
  const home = makeTempHome();
  onTestFinished(() => removeTempHome(home));
  let now = 1000;
  const daemon = new Daemon({ home, logger: NULL_LOGGER, monotonicNow: () => now });
  daemon['manager']['sessions'].set(f.session.id, f.session);
  const options = [...all, viewLabel];
  for (const focus of [4, 0]) {
    f.bytes('\x1b[2J\x1b[H' + paint(approval({ focus, seconds: 92 - now / 1000 })));
    const snapshot = await f.session.snapshot();
    daemon['updatePromptState'](f.session, f.session.answerablePrompt(snapshot.screen));
    const waiting = { question: [heading, ...args].join('\n'), options, selectedOption: focus, waitingMs: now - 1000 };
    expect(daemon['waitingSessions'](false, { list: true })).toMatchObject([waiting]);
    expect(daemon['listWithPrompts']()[0]?.waitingOnPrompt).toMatchObject(waiting);
    now += 1000;
  }
});

it('keeps the shortened preview distinct from the expanded decision and the description', async () => {
  const short = (await read(approval({ full: false, focus: 4 }))).prompt!;
  const expanded = (await read(approval())).prompt!;
  const changed = (await read(approval({ description: ['Changed scope'] }))).prompt!;
  expect(short).toMatchObject({ options: [...all, viewLabel], selectedOption: 4 });
  expect(short.question).toContain('… (choose Show full command)');
  expect(short.question).not.toContain('tea');
  expect(short.signature).not.toBe(expanded.signature);
  expect(decisionForReport(expanded.options)).not.toBe(decisionForReport(changed.options));
});

it('recognises compact chrome and a clipped top only while command and choices remain', async () => {
  const drawing = approval({ rows: 19, options: all }).slice(1);
  expect(drawing).toHaveLength(19);
  for (const start of [0, 1, 2]) {
    const { prompt, visible } = await read(drawing.slice(start));
    expect(prompt).toMatchObject({ options: all, selectedOption: 1 });
    expect(prompt?.notice).toEqual({ kind: 'permission', options: all });
    expect(prompt?.question).toContain('make_note');
    expect(visible.lines.join('\n')).toContain('tea 🍵');
  }
  expect((await read(drawing.slice(8))).prompt).toBeNull();
  const shortened = await read(approval({ rows: 17, options: all }).slice(1));
  expect(shortened.prompt?.question).toContain('command truncated');
});

const positions = [once, all, [...all, viewLabel]].flatMap(options =>
  options.map((_, focus) => ({ options, focus, count: options.length })));

it.each(positions)('keeps focus $focus of $count answers when a compact approval grows', async ({ options, focus }) => {
  const f = recipient();
  const expected = { question: heading + '\nmake_note', options, selectedOption: focus };
  for (const [cols, rows, expanded] of [[120, 36, false], [80, 10 + options.length, false],
    [120, 36, true], [120, 30, true]] as const) {
    await f.session.resize(cols, rows);
    const drawing = approval({ cols, rows, focus, options, text: ['make_note'], description: ['Write a note'] }).slice(1);
    // After growth the box stays at the top, with the controls at the foot of the viewport.
    if (expanded) drawing.splice(-6, 1, ...Array<string>(rows - drawing.length).fill(''), ' ');
    f.bytes('\x1b[2J\x1b[H' + paint(drawing));
    const snapshot = await f.session.snapshot();
    expect(f.session.answerablePrompt(snapshot.screen), cols + 'x' + rows).toMatchObject(expected);
    expect(f.session.nudgeState(f.session.lastChangeAt() + 10000)).toMatchObject({ ready: false, reason: 'prompt' });
    const { lines, firstVisible } = await f.session.styledScreen(400);
    const visible = hideReasoning(lines, signatureFor('hermes')!, firstVisible)!;
    const filtered = visible.rows.map((row, i) => visible.markers[i]
      ? { text: visible.lines[i]!, spans: [] } : lines[firstVisible + row]!);
    const screen = visible.lines.join('\n');
    expect(screen).not.toContain('Working');
    expect(detectPrompt(screen, 'hermes', rows, filtered), 'filtered ' + cols + 'x' + rows).toMatchObject(expected);
  }
});

// At the minimum command budget Hermes still draws the first command line
// and a truncation notice. The five controls take precedence over the box.
function shortApproval(rows: number, focus: number) {
  const drawing = approval({ cols: 80, rows, focus, text: ['make_note ' + 'a'.repeat(48), 'second', 'third'] });
  const controls = drawing.slice(-5);
  return [...drawing.slice(1, 1 + rows - controls.length), ...controls];
}

it.each([0, 1, 2, 3, 4])('reads choice %i when the controls cut off the bottom of an approval', async focus => {
  for (const rows of [14, 15]) {
    const drawing = shortApproval(rows, focus);
    const { prompt, visible, styled, verdict } = await read(drawing, 80);
    const expected = { options: [...all, viewLabel], selectedOption: focus, notice: { kind: 'permission' } };
    expect(prompt).toMatchObject(expected);
    expect(prompt?.question).toContain('command truncated');
    expect(verdict).toEqual({ ready: false, reason: 'prompt' });
    const screen = visible.lines.join('\n');
    expect(screen).toContain('make_note');
    expect(screen).not.toContain('Working');
    const filtered = visible.rows.map((row, i) => visible.markers[i] ? { text: visible.lines[i]!, spans: [] } : styled[row]!);
    expect(detectPrompt(screen, 'hermes', rows, filtered)).toMatchObject(expected);
  }
});

it('keeps a cramped approval waiting without guessing missing answers or releasing input', async () => {
  // Four visible rows of a longer list must not supply the fixed four answers to parent mail.
  const partial = await read(shortApproval(13, 0), 80);
  expect(partial.prompt?.options).toEqual(all);
  expect(partial.prompt?.notice?.options).toBeUndefined();
  const home = makeTempHome();
  onTestFinished(() => removeTempHome(home));
  const daemon = new Daemon({ home, logger: NULL_LOGGER });
  const f = recordedSession('hermes', { cols: 80, rows: 13 });
  daemon['manager']['sessions'].set(f.session.id, f.session);
  for (const rows of [13, 10, 8, 6, 5]) {
    await f.session.resize(80, rows);
    f.bytes('\x1b[2J\x1b[H' + paint(shortApproval(rows, 4)));
    const snapshot = await f.session.snapshot();
    const prompt = f.session.answerablePrompt(snapshot.screen);
    daemon['updatePromptState'](f.session, prompt);
    expect(prompt?.options).toEqual([]);
    expect(prompt?.selectedOption).toBeUndefined();
    expect(daemon['waitingSessions'](true, { list: true })).toHaveLength(1);
    const { lines } = await f.session.styledScreen();
    const visible = hideReasoning(lines, signatureFor('hermes')!)!;
    const screen = visible.lines.join('\n');
    expect(screen).not.toMatch(/make_note|Allow once|Working/u);
    const filtered = visible.rows.map((row, i) => visible.markers[i] ? { text: visible.lines[i]!, spans: [] } : lines[row]!);
    expect(detectPrompt(screen, 'hermes', rows, filtered)?.options).toEqual([]);
    expect(await runRecordedInput(f.deliver)).toMatchObject({ outcome: 'wait', reason: 'prompt' });
    expect(await runRecordedInput(() => f.session.writeWithResult('Continue', { submitMode: 'auto' })))
      .toMatchObject({ writeWithheld: 'prompt-showing' });
    expect(f.writes).toEqual([]);
  }
});

it('accepts translated controls, a continued label and the classic status position', async () => {
  const options = ['Une fois', 'Pour cette session avec toutes les autorisations\nnécessaires au travail', 'Refuser'];
  for (const classic of [true, false]) {
    const { prompt, visible } = await read(approval({ classic, label: 'Autorisation', hint: 'Confirmer le choix', options,
      text: ['make_note', '  1. une ligne de texte'], description: [] }));
    expect(prompt).toMatchObject({ question: 'Autorisation\nmake_note\n  1. une ligne de texte',
      options: options.map(option => option.replace('\n', ' ')), selectedOption: 1, notice: { kind: 'permission' } });
    expect(prompt?.optionRows).toEqual([7, 8, 10]);
    expect(prompt?.notice?.options).toBeUndefined();
    expect(visible.lines.join('\n')).not.toContain('Working');
  }
});

it('rejects a copied command with missing paint or broken controls and holds partial drawings', async () => {
  const old = approval({ text: ['make_note'], options: all, description: ['Write a note'] });
  const interrupted = [...old.slice(0, -6), '', privateLine, '', ...old.slice(-6)];
  const gap = await read(interrupted);
  expect(gap.prompt).toBeNull();
  expect(gap.visible.lines.join('\n')).not.toMatch(/Synthetic reasoning|make_note/u);
  const clipped = shortApproval(14, 0);
  for (const copy of [clipped.map(stripVTControlCharacters), [privateLine, ...clipped],
    clipped.map(row => row.replace('╭─', '╭')), clipped.map(row => row.replace('(91s)', '(91)'))]) {
    expect((await read(copy, 80)).prompt).toBeNull();
  }
  for (const copy of [old.map(stripVTControlCharacters), old.map(line => '> ' + stripVTControlCharacters(line)),
    old.map(line => '\x1b[38;2;255;248;220m' + stripVTControlCharacters(line))]) {
    expect((await read(copy, 140)).prompt).toBeNull();
  }
  for (const row of [2, 8, 14, 15, 18]) {
    const changed = old.map((line, i) => i === row ? stripVTControlCharacters(line) : line);
    expect((await read(changed)).prompt, 'missing paint on row ' + row).toBeNull();
  }
  const live = approval();
  for (const edit of [
    (line: string) => line.replace('3. Add', '7. Add'),
    (line: string) => line.replace('❯ 2.', '  2.'),
    (line: string) => line.replace('  1. Allow', '❯ 1. Allow').replace(choice + '❯', selected + '❯'),
    (line: string) => line.replace('(91s)', '(91)'),
    (line: string) => line.replace('╰─', '╰'),
  ]) {
    const { prompt, verdict } = await read(live.map(edit));
    expect(prompt).toBeNull();
    expect(verdict.ready).toBe(false);
  }
  for (let end = 3; end < live.length; end++) {
    const partial = live.slice(0, end);
    expect(hermes.incompleteMenu?.(partial.map(stripVTControlCharacters)), 'cut at ' + end).toBe(true);
    const { prompt, verdict } = await read(partial);
    expect(prompt).toBeNull();
    expect(verdict.ready).toBe(false);
  }
});

it('reports a slash confirmation with bracketed choices as a question', async () => {
  const help = 'Type 1/2/3 or use ↑/↓ then Enter. ESC/Ctrl+C cancels.';
  const box = panel(120, 'Confirm action', ['Start again?', help], false, true);
  const labels = ['New \u2014 Start again', 'Cancel \u2014 Keep working'];
  const drawing = [box.top, box.row(title, 'Confirm action'), box.blank, box.row(detail, 'Start again?'), box.blank,
    box.row(selected, '❯ [1] ' + labels[0]), box.row(choice, '  [2] ' + labels[1]), box.blank,
    box.row(command, help), box.bottom,
    ...footer(120, 'type 1/2/3, or ↑/↓ to select, Enter to confirm', '⚠', 60, 'type 1/2/3, or use ↑/↓ then Enter')];
  for (const withDetail of [true, false]) {
    const { prompt, verdict } = await read(withDetail ? drawing : drawing.filter((_, i) => i !== 3));
    const question = withDetail ? 'Confirm action\nStart again?' : 'Confirm action';
    expect(prompt).toMatchObject({ question, options: labels, selectedOption: 0 });
    expect(prompt?.notice?.kind).not.toBe('permission');
    expect(verdict).toEqual({ ready: false, reason: 'prompt' });
  }
});

it('distinguishes checked answers from the moving focus in a clarification', async () => {
  const box = panel(120, 'Choose', ['Which items?'], true);
  const draw = async (focus: number, checked: boolean) => {
    const { prompt } = await read([box.top, box.row(detail, '1 question'), box.row(selected, '▸ Which items?'),
      ...['Tea', 'Milk', 'Other (type your answer)'].map((item, i) => box.row(i === focus ? selected : choice,
        '  ' + (focus === i ? '❯ ' : '  ') + (checked && i === 0 ? '[x] ' : '[ ] ') + (i + 1) + '. ' + item)),
      box.bottom, ...footer(120, '↑/↓ to select, Enter to lock, Tab next question', '?')]);
    expect(prompt?.selectedOption).toBe(focus);
    return prompt!;
  };
  const first = await draw(0, true);
  expect(first.options).toEqual(['[x] Tea', '[ ] Milk', '[ ] Other (type your answer)']);
  const identity = decisionForReport(first.options);
  expect(decisionForReport((await draw(1, true)).options)).toBe(identity);
  expect(decisionForReport((await draw(1, false)).options)).not.toBe(identity);
});

it('reads the active numbered clarification without relying on English or a time limit', async () => {
  const box = panel(120, 'Une précision', ['Quel format ?'], true);
  const drawing = [box.top, box.row(detail, '2 questions'), box.row(selected, '▸ Quel format ?'),
    box.row(choice, '    1. Texte'), box.row(selected, '  ❯ 2. Autre'), box.row(choice, '· Quel dossier ?'),
    box.bottom, ...footer(120, 'Choisir une réponse', '?', -1)];
  for (const selectedOption of [1, 0]) {
    const { prompt, visible } = await read(drawing);
    expect(prompt).toMatchObject({ question: 'Quel format ?', options: ['Texte', 'Autre'], selectedOption });
    expect(visible.lines.join('\n')).toContain('Quel dossier ?');
    drawing[3] = box.row(selected, '  ❯ 1. Texte');
    drawing[4] = box.row(choice, '    2. Autre');
  }
});

function recipient() {
  const f = recordedSession('hermes', { cols: 120, rows: 36 });
  Reflect.set(f.session, 'command', 'hermes');
  return f;
}

function editor(body: string, above: string[] = []) {
  const empty = frame('hermes', 120, 'word', body);
  if (!above.length) return empty;
  return empty.replace('\x1b[H', '\x1b[H' + paint(above) + '\r\n')
    // The final input row stops two rows above the bottom when the editor scrolls.
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[(\d+);(\d+)H$/u, (_, y: string, x: string) =>
      '\x1b[' + Math.min(34, above.length + Number(y)) + ';' + x + 'H');
}

it('withholds Enter when a panel starts painting over a draft, and ignores a plain copy in output', async () => {
  const partial = approval().slice(0, 7);
  for (const copy of [false, true]) {
    const f = recipient();
    f.bytes(editor(''));
    await f.settle();
    const above = copy ? partial.map(stripVTControlCharacters) : partial;
    f.observed.write = text => f.bytes(editor(text === '\r' ? '' : text, above));
    await runRecordedInput(() => f.session.writeWithResult('Continue', { submitMode: 'auto' }));
    expect(f.writes).toEqual(copy ? ['Continue', '\r'] : ['Continue']);
  }
});

it.each(['mail', 'typed'])('accepts %s immediately below ordinary answers and a bronze note', async mode => {
  // cli_stream_mixin opens the full-width classic stream with a label and
  // closes it with a bold response rule. Modern replies use two short rules.
  const label = '☤ Hermes';
  const text = '\x1b[0;38;2;255;248;220mThe note is ready.';
  const gold = '\x1b[0;38;2;255;191;0m';
  const rule = gold + '─'.repeat(40);
  const classic = (accent: string) => ['', accent + '╭─' + label + '─'.repeat(117 - stringWidth(label)) + '╮',
    text, accent + '╰' + '─'.repeat(118) + '╯'];
  const note = panel(120, '', []);
  for (const above of [classic(selected), classic(border + '\x1b[1m'),
    ['', rule, gold + '\x1b[1m' + label, text, rule, '', '\x1b[2m─ 8.2s · 09:10 AM'],
    [note.top, note.row(border, 'just a quoted note'), note.bottom],
    [note.top, note.row(choice, '  1. First'), note.row(choice, '  2. Last'), note.bottom]]) {
    const f = recipient();
    f.bytes(editor('', above));
    await f.session.snapshot();
    expect(f.session.nudgeState(f.session.lastChangeAt() + 1500)).toMatchObject({ ready: true });
    f.observed.write = body => f.bytes(editor(body === '\r' ? '' : body, above));
    if (mode === 'mail') {
      const sent = await runRecordedInput(() => f.session.deliverMailNudge(batch, () => f.session.lastChangeAt() + 1500));
      expect(sent).toMatchObject({ outcome: 'sent', ids: batch.ids });
    } else {
      await runRecordedInput(() => f.session.writeWithResult('Continue', { submitMode: 'auto' }));
    }
    expect(f.writes).toEqual([mode === 'mail' ? batch.line : 'Continue', '\r']);
  }
});

function questionBox() {
  const drawing = approval({ description: [], options: once });
  return drawing.slice(1, drawing.findIndex(row => row.includes('╰')) + 1);
}

// Keep the arrival and completion times independent of the speed of xterm.
async function draw(f: ReturnType<typeof recipient>, above: string[], lag = 0, start = Date.now()) {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(start);
    f.bytes(editor('', above));
    vi.setSystemTime(start + lag);
    return await f.session.snapshot();
  } finally { vi.useRealTimers(); }
}

async function submitAt(f: ReturnType<typeof recipient>, mode: string, age: number, echo: string[]) {
  f.observed.write = body => f.bytes(editor(body === '\r' ? '' : body, echo));
  return runRecordedInput(async () => {
    vi.setSystemTime(f.session.lastChangeAt() + age);
    if (mode === 'mail') return f.session.deliverMailNudge(batch, Date.now);
    return f.session.writeWithResult('Continue', { submitMode: 'auto' });
  });
}

it.each(['mail', 'typed'])('lets %s use a settled panel for one echo only', async mode => {
  const box = questionBox();
  for (const above of [box, box.slice(0, 2), box.slice(-3)]) {
    const f = recipient();
    const snapshot = await draw(f, above);
    expect(f.session.answerablePrompt(snapshot.screen)).toBeNull();
    const changed = f.session.lastChangeAt();
    expect(f.session.nudgeReady(changed + 9999)).toBe(false);
    expect(f.session.nudgeReady(changed + 10000)).toBe(true);
    const result = await submitAt(f, mode, 10000, above);
    if (mode === 'mail') expect(result).toMatchObject({ outcome: 'sent' });
    expect(f.writes).toEqual([mode === 'mail' ? batch.line : 'Continue', '\r']);
    expect(f.session.nudgeReady(f.session.lastChangeAt() + 9999)).toBe(false);
  }
});

it.each(['typed', 'mail'])('keeps the ten-second %s hold across empty rows above the editor', async mode => {
  const above = [...questionBox(), '', '', ' ', ''];
  for (const age of [9999, 10000]) {
    const f = recipient();
    await draw(f, above);
    const ready = f.session.nudgeReady(f.session.lastChangeAt() + age);
    await submitAt(f, mode, age, above);
    expect(f.writes).toEqual(age < 10000 ? [] : [mode === 'mail' ? batch.line : 'Continue', '\r']);
    expect(ready).toBe(age === 10000);
  }
});

it.each(['typed', 'mail'])('starts the wait again for %s on an identical repaint', async mode => {
  const box = questionBox();
  for (const age of [100, 9999]) {
    const f = recipient();
    await draw(f, box);
    const first = f.session.lastChangeAt();
    expect(f.session.nudgeReady(first + 10000)).toBe(true);
    await draw(f, box, 0, first + 10001);
    const changed = f.session.lastChangeAt();
    expect(changed).toBeGreaterThan(first);
    const ready = f.session.nudgeReady(changed + age);
    await submitAt(f, mode, age, box);
    expect(f.writes).not.toContain('\r');
    if (mode === 'mail') expect(f.writes).toEqual([]);
    expect(ready).toBe(false);
    expect(f.session.nudgeReady(changed + 10000)).toBe(true);
  }
});

it.each(['typed', 'mail'])('holds %s at a stalled question above the old editor', async mode => {
  const partial = approval().slice(1, 5);
  for (const age of [2000, 9999]) {
    const f = recipient();
    f.bytes(editor('', partial));
    await f.session.snapshot();
    const ready = f.session.nudgeReady(f.session.lastChangeAt() + age);
    await submitAt(f, mode, age, partial);
    expect(f.writes).not.toContain('\r');
    if (mode === 'mail') expect(f.writes).toEqual([]);
    expect(ready).toBe(false);
  }
});

it.each(['typed', 'mail'])('withholds %s Enter if the settled panel changes during the echo', async mode => {
  const box = questionBox();
  for (const echo of [[], box.map(line => line.replace('tea', 'ice')), box.map(line => line.replace(title, detail))]) {
    const f = recipient();
    await draw(f, box);
    const result = await submitAt(f, mode, 10000, echo);
    expect(f.writes).toEqual([mode === 'mail' ? batch.line : 'Continue']);
    if (mode === 'typed') expect(result).toMatchObject({ writeWithheld: 'prompt-showing' });
  }
});

it.each(['typed', 'mail'])('starts the %s panel wait when an eleven-second draw finishes', async mode => {
  const f = recipient();
  const box = questionBox();
  const start = Date.now();
  await draw(f, box, 11000, start);
  expect(f.session.lastChangeAt()).toBe(start);
  const drawn = start + 11000;
  const readiness = [0, 9999, 10000].map(age => f.session.nudgeReady(drawn + age));
  await submitAt(f, mode, 11000, box);
  expect(f.writes).toEqual([]);
  expect(readiness).toEqual([false, false, true]);
});

it.each(['typed', 'mail'])('checks the surviving panel rows as a long %s draft scrolls', async mode => {
  const box = questionBox();
  const line = 'word '.repeat(700);
  for (const change of ['none', 'text', 'style']) {
    const f = recipient();
    await draw(f, box);
    let draft = '';
    let screen = '';
    const echo = box.map(row => change === 'text' ? row.replace('Deny', 'Stop') :
      change === 'style' ? row.replace(selected, detail) : row);
    f.observed.write = chunk => {
      if (chunk === '\r') {
        screen = f.session.getScreen(false);
        f.bytes(editor('', box));
        return;
      }
      draft += chunk;
      f.bytes(editor(draft, draft === line ? echo : box));
    };
    const result = await runRecordedInput(async () => {
      vi.setSystemTime(f.session.lastChangeAt() + 10000);
      if (mode === 'mail') return f.session.deliverMailNudge({ ...batch, line }, Date.now);
      return f.session.writeWithResult(line, { submitMode: 'auto' });
    });
    screen ||= (await f.session.snapshot()).screen;
    expect(screen).not.toContain('Dangerous Command');
    expect(screen).toContain(change === 'text' ? 'Stop' : 'Deny');
    expect(f.writes.join('')).toBe(line + (change === 'none' ? '\r' : ''));
    if (mode === 'typed' && change !== 'none') expect(result).toMatchObject({ writeWithheld: 'prompt-showing' });
  }
});

it.each(['typed', 'mail'])('waits through an incomplete %s editor then checks the restored panel', async mode => {
  const box = questionBox();
  for (const changed of [false, true]) {
    const f = recipient();
    await draw(f, box);
    const line = mode === 'mail' ? batch.line : 'Continue';
    const echo = changed ? box.map(row => row.replace('Deny', 'Stop')) : box;
    f.observed.write = chunk => f.bytes(chunk === '\r' ? editor('', box) : '\x1b[2J\x1b[Hpartial frame');
    // Restore the editor immediately after the first read of the incomplete frame.
    const renderer = f.session['renderer'];
    const read = renderer.styledLines.bind(renderer);
    let restored = false;
    vi.spyOn(renderer, 'styledLines').mockImplementation(options => {
      const view = read(options);
      if (!restored && view.lines[0]?.text === 'partial frame') {
        restored = true;
        queueMicrotask(() => f.bytes(editor(line, echo)));
      }
      return view;
    });
    const result = await runRecordedInput(async () => {
      vi.setSystemTime(f.session.lastChangeAt() + 10000);
      if (mode === 'mail') return f.session.deliverMailNudge(batch, Date.now);
      return f.session.writeWithResult(line, { submitMode: 'auto' });
    });
    expect(restored).toBe(true);
    expect(f.writes).toEqual(changed ? [line] : [line, '\r']);
    if (mode === 'typed' && changed) expect(result).toMatchObject({ writeWithheld: 'prompt-showing' });
  }
});

it('checks a plain typed chunk without extracting styles from the viewport', async () => {
  const f = recipient();
  f.bytes(editor(''));
  await f.session.snapshot();
  const styles = vi.spyOn(f.session['renderer'], 'styledLines');
  expect(f.session['questionAllowsText']('Continue')).toBe(true);
  expect(styles).not.toHaveBeenCalled();
});

it('reserves the padded footer probe for Hermes', () => {
  const other = new ScreenRenderer({ agent: 'generic', cols: 120, rows: 24 });
  const reader = new ScreenRenderer({ agent: 'hermes', cols: 120, rows: 24 });
  onTestFinished(async () => { await other.dispose(); await reader.dispose(); });
  for (const rows of [['  Choice [default 2]:   '], ['⚠ ❯  ', 'rule', 'status'], ['? ❯  ', 'rule', 'status']]) {
    expect(other.promptStyles(rows)).toBeUndefined();
    expect(other.promptStyles(rows.map(row => row.trimEnd()))).toBeDefined();
    expect(reader.promptStyles(rows)).toBeDefined();
  }
});

it.each(['snapshot', 'find'])('keeps a clipped approval in a filtered %s with 400 lines of context', async action => {
  const drawing = approval({ options: all });
  const clipped = drawing.slice(4);
  const f = recordedSession('hermes', { cols: 120, rows: clipped.length });
  const home = makeTempHome();
  onTestFinished(() => removeTempHome(home));
  const daemon = new Daemon({ home, logger: NULL_LOGGER });
  daemon['manager']['sessions'].set(f.session.id, f.session);
  const context = Array<string>(400).fill(privateLine);
  for (const before of [context, [...context, drawing[4]!], [...context, ...drawing.slice(1, 4)]]) {
    f.bytes(paint([...before, ...clipped]));
    const view = await f.session.styledScreen(400);
    expect(view.firstVisible).toBe(400);
    expect(view.lines[view.firstVisible]?.text).toContain('make_note');
    const path = '/sessions/' + f.session.id + '/' + action + '?hideReasoning=true&pattern=make_note';
    const response = { writeHead: vi.fn(), end: vi.fn<(body: string) => void>() };
    await daemon['handleClientRequest']({ method: 'GET', headers: {} } as IncomingMessage,
      response as unknown as ServerResponse, new URL(path, 'http://localhost'), ['sessions', f.session.id, action], 'client');
    expect(response.writeHead).toHaveBeenCalledWith(200, expect.anything());
    const result = JSON.parse(response.end.mock.calls[0]![0]) as { screen: string; matches: { line: number }[] };
    if (action === 'find') {
      expect(result.matches[0]?.line).toBe(1);
    } else {
      expect(result.screen).toContain('make_note');
      expect(result.screen).toContain('Allow once');
      expect(result.screen).toContain('⚠ ❯');
      expect(result.screen).not.toMatch(/Synthetic reasoning|Working/u);
    }
  }
});

it('never appends Enter to an approval shortcut or types prose into an unfinished request', async () => {
  for (const text of ['1', 'Deny', 'Continue the report']) {
    const f = recipient();
    const drawing = approval({ text: ['make_note'], options: all, description: ['Write a note'] });
    f.bytes(paint(text === 'Continue the report' ? drawing.slice(0, -1) : drawing));
    await f.session.snapshot();
    await runRecordedInput(() => f.session.writeWithResult(text, { submitMode: 'auto' }));
    expect(f.writes).toEqual([]);
  }
});

it.each(['typed', 'mail'])('holds %s input when a request appears and ignores the same box above an editor', async mode => {
  const f = recipient();
  const send = (target: ReturnType<typeof recipient>) => mode === 'mail' ? runRecordedInput(target.deliver) :
    runRecordedInput(() => target.session.writeWithResult('Continue the report', { submitMode: 'auto' }));
  const live = paint(approval());
  f.bytes(live);
  await f.session.snapshot();
  const held = await send(f);
  expect(f.writes).toEqual([]);
  expect(held).toMatchObject(mode === 'mail' ? { outcome: 'wait', reason: 'prompt' } : { writeWithheld: 'prompt-showing' });

  f.bytes(editor(''));
  await f.settle();
  f.observed.write = () => f.bytes('\x1b[2J\x1b[H' + live);
  await send(f);
  expect(f.writes).toEqual([mode === 'mail' ? batch.line : 'Continue the report']);

  const next = recipient();
  const history = (body: string) => editor(body, approval());
  next.bytes(history(''));
  const snapshot = await next.session.snapshot();
  expect(next.session.answerablePrompt(snapshot.screen)).toBeNull();
  expect(next.session.nudgeState(next.session.lastChangeAt() + 2000)).toMatchObject({ ready: true });
  await next.settle();
  next.observed.write = body => next.bytes(history(body === '\r' ? '' : body));
  await send(next);
  expect(next.writes).toEqual([mode === 'mail' ? batch.line : 'Continue the report', '\r']);
});
