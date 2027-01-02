import type { DetectedPrompt } from '../../core/promptDetector.js';
import { reportRegion } from '../../core/promptText.js';
import type { StyledLine } from '../../core/renderer.js';
import type { PromptShape } from '../types.js';
import { consentFooter, content, hasPromptFooter, painted, panel } from './panel.js';

export { hasPromptFooter, incompleteMenu } from './panel.js';

// Only known, fixed labels can be copied to parent mail. Screen labels
// remain available in the waiting list for every recognised approval.
const permission = ['Allow once', 'Allow for this session', 'Add to permanent allowlist', 'Deny'];

function consent(rows: string[], styled: readonly StyledLine[]): DetectedPrompt | null {
  const end = rows.length - 1;
  const first = end - 6;
  if (rows[first] !== '  Help improve Hermes?' || rows[first + 1] !== '  Select by number, Enter to confirm.' ||
      rows[first + 2] !== '' || rows[first + 3] !== '  (○)  1. Share with Nous' ||
      rows[first + 4] !== '  (●)  2. No thanks' || rows[first + 5] !== '' ||
      styled[first]?.spans[0]?.fg !== 'p3' || !styled[end]?.spans[0]?.dim) return null;
  const options = ['Share with Nous', 'No thanks'];
  reportRegion(options, first, first + 4, 'hermes');
  return { question: 'Help improve Hermes?', options,
    selectedOption: 1, optionRows: [first + 3, first + 4], rows: [first, end],
    signature: rows.slice(first).join('\n'), basis: 'footer' };
}

type Panel = NonNullable<ReturnType<typeof panel>>;
const numbering = {
  approval: /^(❯ | {2})(\d)\. (\S.*)$/u,
  slash: /^(❯ | {2})\[(\d+)\] (\S.*)$/u,
  clarify: /^ {2}(❯ | {2})(\d)\. (\S.*)$/u,
  checkboxes: /^ {2}(❯ | {2})\[[ x]\] (\d)\. (\S.*)$/u,
};

function answers(lines: readonly StyledLine[], start: number, end: number, kind: keyof typeof numbering) {
  const options: string[] = [];
  const optionRows: number[] = [];
  let selectedOption: number | undefined;
  const indent = kind === 'clarify' || kind === 'checkboxes' ? '      ' : '    ';
  let i = start;
  while (i < end) {
    const line = lines[i]!;
    const text = content(line);
    if ((kind === 'clarify' || kind === 'checkboxes') && /^[·✓] /u.test(text)) break;
    const m = numbering[kind].exec(text);
    const selected = m ? m[1] === '❯ ' : selectedOption === options.length - 1;
    if (!painted(line, selected ? 'selected' : 'choice')) {
      if (m) return;
      break;
    }
    if (!m) {
      if (!options.length || !text.startsWith(indent)) return;
      options[options.length - 1] += ' ' + text.trim();
    } else {
      // The tenth quick-select key is zero. Further rows have no number.
      const number = options.length + 1;
      if (m[2] !== String(kind !== 'slash' && number === 10 ? 0 : number)) return;
      if (selected) {
        if (selectedOption !== undefined) return;
        selectedOption = options.length;
      }
      optionRows.push(i);
      options.push((kind === 'checkboxes' ? text.slice(4, 8) : '') + m[3]!);
    }
    i++;
  }
  if (options.length < 2 || selectedOption === undefined) return;
  return { options, optionRows, selectedOption, next: i };
}

function approval(lines: readonly StyledLine[], box: Panel) {
  const { first, top, bottom, placeholder } = box;
  let i = first;
  const question: string[] = [];
  // In a clipped viewport use only the rows still on screen. The first
  // surviving command must still have its own ink and both painted sides.
  const titled = painted(lines[i]!, 'strong');
  if (top >= 0 && !titled) return;
  if (titled) question.push(content(lines[i++]!));
  const separated = i < bottom && !content(lines[i]!);
  if (separated) i++;
  const start = i;
  // Details in slash confirmations are bold and can be absent. Approval
  // commands are italic, even when a line looks like a numbered choice.
  while (i < bottom && (!content(lines[i]!) || painted(lines[i]!, 'command') ||
    (painted(lines[i]!, 'strong') && !painted(lines[i]!, 'selected')))) i++;
  if (i === bottom) return;
  const slash = numbering.slash.test(content(lines[i]!));
  const separator = i > start && !content(lines[i - 1]!);
  if (titled && separated !== separator) return;
  const text = lines.slice(start, separator ? i - 1 : i);
  if (!slash && !text.some(row => content(row))) return;
  if (text.some(row => content(row) && !painted(row, slash ? 'strong' : 'command'))) return;
  question.push(...text.map(content));
  const kind = slash ? 'slash' : 'approval';
  const choices = answers(lines, i, bottom, kind);
  if (!choices) return;
  i = choices.next;
  if (slash) {
    if (!titled || !separated || i !== bottom - 2 || content(lines[i]!) || !painted(lines[i + 1]!, 'command')) return;
  } else {
    if (placeholder) return;
    if (i < bottom && separator) {
      if (content(lines[i]!)) return;
      i++;
      if (i === bottom) return;
    }
    for (; i < bottom; i++) {
      if (content(lines[i]!) && (!painted(lines[i]!, 'strong') || painted(lines[i]!, 'selected'))) return;
    }
  }
  return { kind, question: question.join('\n'), choices };
}

function clarification(lines: readonly StyledLine[], { first, bottom, placeholder }: Panel) {
  if (placeholder || !painted(lines[first]!, 'strong')) return;
  let i = first + 1;
  // Only the active question is expanded. A batch can also contain
  // completed answers and pending questions either side of it.
  while (i < bottom && !content(lines[i]!).startsWith('▸ ')) i++;
  if (i === bottom || !painted(lines[i]!, 'selected')) return;
  let question = content(lines[i++]!).slice(2);
  while (i < bottom && /^ {2}\S/u.test(content(lines[i]!)) && !content(lines[i]!).startsWith('  ❯ ') &&
      painted(lines[i]!, 'selected')) question += ' ' + content(lines[i++]!).trim();
  if (i === bottom) return;
  const choices = answers(lines, i, bottom, numbering.checkboxes.test(content(lines[i]!)) ? 'checkboxes' : 'clarify');
  if (!choices || !question) return;
  for (let j = choices.next; j < bottom; j++) {
    const row = content(lines[j]!);
    if (!/^[·✓] /u.test(row) && !(j > choices.next && row.startsWith('  '))) return;
  }
  return { kind: 'clarify', question, choices };
}

export function activePrompt(raw: readonly string[], styled?: readonly StyledLine[]): DetectedPrompt | null {
  if (!hasPromptFooter(raw) || !styled || raw.length !== styled.length) return null;
  const rows = raw.map(row => row.trimEnd());
  if (rows.at(-1) === consentFooter) return consent(rows, styled);
  const box = panel(styled);
  if (!box || rows.some((row, i) => i >= box.top && row !== styled[i]!.text)) return null;
  const result = box.first < box.bottom && (box.clarify ? clarification(styled, box) : approval(styled, box));
  if (!result) {
    // A short screen can lose the selected row or the entire box. Only
    // claim the verified controls, never expose an unproved command.
    if (!box.clipped || (box.first < box.bottom && !painted(styled[box.first]!, 'strong'))) return null;
    return { question: 'Hermes is waiting for an answer. Enlarge the terminal to see the question.',
      options: [], rows: [box.hint, box.hint], signature: 'hermes-clipped-question', basis: 'footer' };
  }
  const { question, kind, choices: { options, optionRows, selectedOption, next } } = result;
  // Only the approval widget has an italic command followed by dotted
  // choices. Its title and all its labels are localised. The hint counts
  // down independently of the decision and the input caption can animate.
  reportRegion(options, box.first, box.bottom - 1, 'hermes');
  const fixed = !box.clipped && options.length === permission.length && permission.every((label, i) => options[i] === label);
  return { question, options, optionRows, selectedOption, rows: [Math.max(0, box.top), box.end],
    ...(kind === 'approval' ? { notice: { kind: 'permission' as const, ...(fixed ? { options: permission } : {}) } } : {}),
    signature: JSON.stringify([question, styled.slice(next, box.bottom).map(content), options]), basis: 'frame' };
}

export const prompts: PromptShape[] = [
  { kind: 'menu', order: 1, detect: (raw, _lines, _tail, _busy, _height, styled) => activePrompt(raw, styled) },
];
