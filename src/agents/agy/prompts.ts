import { normalise, reportRegion } from '../../core/promptText.js';
import { prompts as numbered, selectedOption } from '../qoder/prompts.js';
import { menuIsHistorical } from '../structuralInput.js';
import type { PromptShape } from '../types.js';

const KEYS = /^ *↑\/↓ +Navigate +· +enter +Confirm\b/iu;
const CHOICE = /^( *)(> )?([^\s>].*)$/u;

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
