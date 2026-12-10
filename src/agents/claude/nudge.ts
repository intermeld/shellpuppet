import type { StyledLine } from '../../core/renderer.js';
import { bodyStyles, readingReadiness } from '../nudgeReading.js';
import type { NudgeReadiness, NudgeView } from '../types.js';
import { reading } from './reading.js';
import { framedComposerVisible } from '../input.js';

/** Claude Code draws the rules above and below its composer in this grey. */
const RULE_INK = '#888888';
const TITLED_RULE = /^─{10,} \S(?:.*\S)? ─{1,}$/u;

function ruleInk(line: StyledLine): boolean {
  return line.spans.length > 0 && line.spans.every(span => span.fg === RULE_INK && !span.dim);
}

export function composerVisible(view: NudgeView): boolean {
  return framedComposerVisible(reading, view, undefined, line => TITLED_RULE.test(line.text) && ruleInk(line));
}

/**
 * Claude Code's status line: a Claude model family and version, its effort when
 * shown, a ten-cell context bar and a percentage.
 */
const CLAUDE_MODEL_LINE = /^ {2}(?:Opus|Sonnet|Haiku|Mythos|Fable) \d+(?:\.\d+)?(?: \(1M context\))?(?: (?:low|medium|high|xhigh|max))? [█░]{10} \d{1,3}%$/u;

/** Claude Code's mode line under its status line, in its own wording. */
const CLAUDE_MODE_LINE = /^ {2}(?:(?:⏵⏵ (?:auto mode on|accept edits on|bypass permissions on)|⏸ plan mode on)(?: \(shift\+tab to cycle\))?(?: · (?:\d+ shells?|\d+ background tasks?|esc to interrupt|↓ to manage))*|\? for shortcuts)$/u;

/** Dim placeholder recorded on an idle Claude Code composer. */
const PLACEHOLDER = 'Try "write a test for <filepath>"';

function placeholderInk(line: StyledLine): boolean {
  const body = bodyStyles(line);
  return body.length > 0 && body.every((style) => style.dim);
}

export function activeUsageLimit(view: NudgeView): boolean {
  // Claude can restore a refused prompt to its editor while the active
  // usage-limit notice remains below it. A notice above the latest editor is
  // historical transcript and must not hold a later attempt.
  let editor = -1;
  for (let i = view.rows.length - 1; i >= 0; i--) {
    if (/^❯(?:[\u00a0 ]|$)/u.test(view.rows[i]!)) { editor = i; break; }
  }
  return editor >= 0 && view.rows.slice(editor + 1).some(row => /^\s*Usage limit reached\b/u.test(row));
}

export function readiness(view: NudgeView): NudgeReadiness {
  return readingReadiness(view, reading, {
    placeholder: PLACEHOLDER,
    placeholderInk,
    // Claude Code also offers a suggested next prompt in the same dim ink; typed text is never dim.
    anyHintInPlaceholderInk: true,
    // Enter during a running turn queues the line; the turn reads it at its next step.
    queueWhileBusy: true,
    clippedFooterOnWrappedDraft: true,
    wrappedRightMargin: 2,
    // Under the lower rule Claude Code paints exactly its model line, ending in its
    // context bar and percentage, then at most one mode line in its own wording.
    // Anything else there, a panel or a choice, blocks a queued nudge.
    queueFooter: (rows) => rows.length >= 1 && rows.length <= 2 &&
      CLAUDE_MODEL_LINE.test(rows[0]!.text.trimEnd()) &&
      (rows.length === 1 || CLAUDE_MODE_LINE.test(rows[1]!.text.trimEnd())),
    // The rule above the composer may carry the session's title in the same grey.
    ruleRows: [/^─{10,}$/u, TITLED_RULE],
    ruleInk,
  });
}
