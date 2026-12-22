import type { StyledLine } from '../../core/renderer.js';

export const PLAIN_RULE = /^\s*[─━]{10,}$/u;
export const TITLED_RULE = /^─{10,} [^─\s][^─]* ─{3,}$/u;

export function ruleInk(line: StyledLine): boolean {
  return PLAIN_RULE.test(line.text) && line.spans.length > 0 &&
    line.spans.every(span => span.fg === '#959490');
}

/** Titles may have measured rule ink on one section and default ink on another. */
export function frameInk(line: StyledLine): boolean {
  return ruleInk(line) || (TITLED_RULE.test(line.text) && line.spans.every(span =>
    (span.fg === null && span.bg === null && !span.bold && !span.dim && !span.italic && !span.inverse) ||
    span.fg === '#959490'));
}
