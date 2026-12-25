import { normalise, reportRegion } from '../../core/promptText.js';
import { prompts as numbered, selectedOption } from '../qoder/prompts.js';
import { menuIsHistorical } from '../structuralInput.js';
import type { PromptLine, PromptShape } from '../types.js';
import type { DetectedPrompt } from '../../core/promptDetector.js';

const KEYS = /^ *↑\/↓ +Navigate +· +enter +Confirm\b/iu;
const CHOICE = /^( *)(> )?([^\s>].*)$/u;

/** The survey occupies the idle editor's place. The caller has already
 * ruled out a framed editor. Replies have a two-column indent, whereas
 * the survey and the shortcuts strip start at the left of the pane. */
export function feedbackSurvey(tail: readonly PromptLine[]): DetectedPrompt | null {
  const question = tail.at(-3), answers = tail.at(-2), strip = tail.at(-1);
  if (!question || !answers || !strip || !/^\? for shortcuts(?: {2,}\S.*)?$/u.test(strip.text) ||
      question.index + 1 !== answers.index || answers.index + 1 !== strip.index ||
      !/^[^\s>│┃].+\?$/u.test(question.text)) return null;
  const before = tail.at(-4);
  if (before?.index === question.index - 1 && !/^[─━]{10,}$/u.test(before.text)) return null;

  // Keep the displayed labels, including the skip key. Only a complete
  // group with one numbering style can own the row.
  const keys = [...answers.text.matchAll(/(?<!\S)(\d+)([.)]?) +(?=\S)/gu)];
  if (keys.length !== 4 || keys[0]!.index !== 0 ||
      !keys.every(key => key[2] === keys[0]![2]) ||
      !['1230', '0123'].includes(keys.map(key => key[1]).join(''))) return null;
  if (keys.some((key, i) => key.index + key[0].length === keys[i + 1]?.index)) return null;
  const options = keys.map((key, i) => answers.text.slice(key.index, keys[i + 1]?.index).trimEnd());
  reportRegion(options, question.index, answers.index, 'buttons', 'agy-survey');
  return { question: question.text, options, optionRows: options.map(() => answers.index),
    signature: JSON.stringify([question.text, ...options]), rows: [question.index, answers.index],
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
