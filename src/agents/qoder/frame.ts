import type { StyledLine } from '../../core/renderer.js';
import { matchingRuleInk } from '../structuralInput.js';

export const PLAIN_RULE = /^\s*[─━]{10,}$/u;
export const TITLED_RULE = /^─{10,} [^─\s][^─]* ─{3,}$/u;

export function ruleInk(line: StyledLine): boolean {
  return PLAIN_RULE.test(line.text) && frameInk()(line);
}

/** The terminal can reset part of a titled edge to default ink. All painted
 * rule cells on both edges must agree, independently of the title text. */
export function frameInk() {
  const sameRule = matchingRuleInk();
  return (line: StyledLine) => {
    const titled = TITLED_RULE.test(line.text);
    return (titled || line.spans.some(span => span.fg !== null && /[─━]/u.test(line.text.slice(span.from, span.to)))) &&
      sameRule(line, titled);
  };
}
