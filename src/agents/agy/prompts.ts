import { normalise, reportRegion } from '../../core/promptText.js';
import { prompts as numbered, selectedOption } from '../qoder/prompts.js';
import { menuIsHistorical } from '../structuralInput.js';
import { busySincePrompt, TASK_RULE } from './nudge.js';
import type { PromptLine, PromptShape } from '../types.js';
import type { DetectedPrompt } from '../../core/promptDetector.js';

const KEYS = /^ *↑\/↓ +Navigate +· +enter +Confirm\b/iu;
const CHOICE = /^( *)(> )?([^\s>].*)$/u;

/** Consecutive keys with zero at either end. Keep each key with its displayed label. */
function surveyOptions(row: string): string[] | null {
  const markers = [...row.matchAll(/(?<!\S)(?:\[(\d+)\]|(\d+)([.)]?))(?= |$)/gu)];
  const first = markers[0];
  if (first?.index !== 0) return null;
  // The suffix is undefined for brackets, empty for bare numbers, or a dot or parenthesis.
  // In a labelled list a bare number inside a label belongs to it unless a column gap precedes it.
  const style = first[3];
  const keys = style === '' ? markers : markers.filter(key => key[3] !== '' || row[key.index - 2] === ' ');
  if (keys.length < 3) return null;
  const zeroFirst = (first[1] ?? first[2]) === '0';
  const options: string[] = [];
  for (const [i, key] of keys.entries()) {
    const expected = zeroFirst ? i : (i + 1) % keys.length;
    if (key[3] !== style || (key[1] ?? key[2]) !== String(expected)) return null;
    const option = row.slice(key.index, keys[i + 1]?.index).trimEnd();
    if (option === key[0]) return null;
    options.push(option);
  }
  return options;
}

/** A blank row ends a previous prompt, including any wrapped rows. A lower
 * rule closes an editor instead. A clipped draft can run into the question. */
function hasSurveyInput(lines: readonly PromptLine[], question: PromptLine): boolean {
  let draft: 'ruled' | 'unruled' | undefined;
  for (const [i, line] of lines.entries()) {
    const above = lines[i - 1];
    const adjacent = above?.index === line.index - 1;
    if (!adjacent) draft = undefined;
    if (line === question) return draft !== undefined;
    if (line.text === '>') return true;
    if (line.text.startsWith('> ')) {
      draft = adjacent && TASK_RULE.test(above.text) ? 'ruled' : 'unruled';
    } else if (TASK_RULE.test(line.text)) {
      if (draft === 'ruled') return true;
      draft = undefined;
    }
  }
  return false;
}

/** The survey replaces the idle editor. */
export function feedbackSurvey(lines: readonly PromptLine[]): DetectedPrompt | null {
  const question = lines.at(-3), answers = lines.at(-2), strip = lines.at(-1);
  if (!question || !answers || !strip || !/^\? for shortcuts(?: {2,}\S.*)?$/u.test(strip.text)) return null;
  const before = lines.at(-4);
  if (question.index - (before?.index ?? -1) > 2 || answers.index - question.index > 2 ||
      strip.index - answers.index > 2) return null;
  // A rule or the last row of an indented reply can touch the heading.
  if (before?.index === question.index - 1 && !TASK_RULE.test(before.text) && !/^ {2}\S/u.test(before.text)) return null;

  const heading = /^( {0,2})([^\s>│┃].+)$/u.exec(question.text);
  if (!heading || !/\?|:$/u.test(question.text) || !answers.text.startsWith(heading[1]!)) return null;
  const title = heading[2]!;
  const options = surveyOptions(answers.text.slice(heading[1]!.length));
  if (!options || hasSurveyInput(lines, question) || busySincePrompt(lines.map(line => line.text))) return null;

  reportRegion(options, question.index, answers.index, 'buttons', 'agy-survey');
  return { question: title, options, optionRows: options.map(() => answers.index),
    signature: JSON.stringify([title, ...options]), rows: [question.index, answers.index],
    basis: 'footer', notice: { kind: 'prompt', survey: true } };
}

/** The trust menu replaces the editor. Only the pointer moves between its two choices. */
const trust: PromptShape = {
  kind: 'menu', order: 1,
  detect: (raw, _lines, tail, _busy, _height, _styled, promptBelow) => {
    const strip = tail.filter(line => KEYS.test(line.text)).at(-1);
    if (!strip || menuIsHistorical(raw, strip.index) ||
      raw.slice(strip.index + 1).some(row => /^>(?: |$)/u.test(row) || selectedOption.test(row))) return null;
    const above = tail.filter(line => line.index < strip.index);
    const first = above.at(-2), second = above.at(-1);
    if (!first || !second || first.index + 1 !== second.index) return null;
    const a = CHOICE.exec(first.text), b = CHOICE.exec(second.text);
    if (!a || !b || a[2] === b[2] || first.text.length - a[3]!.length !== second.text.length - b[3]!.length) return null;
    const heading = above.slice(0, -2).reverse().find(line => line.text.endsWith('?'));
    // Only a newer question displaces the menu. A status row can follow its controls.
    if (!heading || (tail.at(-1) !== strip && promptBelow?.(strip.index))) return null;
    const question = normalise(heading.text);
    const options = [normalise(a[3]!), normalise(b[3]!)];
    reportRegion(options, heading.index, second.index, 'pointer');
    return { question, options, optionRows: [first.index, second.index], selectedOption: a[2] ? 0 : 1,
      signature: [question, ...options].join(' | '), rows: [heading.index, second.index], basis: 'footer' };
  },
};

export const prompts = [...numbered, trust];
