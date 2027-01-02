/**
 * Permission-prompt detection over rendered screen text. An agent CLI
 * stuck on a permission prompt should raise an alert instead of waiting for
 * the next manual snapshot, because a prompt only serviced when a human or
 * manager happens to look costs tens of idle minutes per prompt.
 *
 * This is a HEURISTIC over untrusted screen content. It decides only whether
 * the screen LOOKS LIKE it is waiting on a human choice; it never decides the
 * answer. False negatives cost what the status quo already costs (a wait for
 * the next snapshot); false positives cost one spurious notification. Both
 * are acceptable, so the patterns favour the shapes real agent CLIs draw.
 *
 * Calibrated against real screens from three CLIs (the fixtures are
 * verbatim): Qoder (`❯` marker, tight option blocks), Codex (`›`/`>` markers,
 * LONG WRAPPED option text between numbered rows and `Press enter to
 * confirm or esc to cancel` footers) and Grok (radio rows `1 (○)` / `2 (•)`
 * inside a `│` box border, NO dot after the number; its folder-trust question
 * puts each option's key after it, `Yes, proceed   y`). It also reads
 * pointer-only choosers with unnumbered rows (inquirer.js, and Claude Code's
 * own folder-trust prompt), letter-keyed menus, `(Y)es/(N)o` and bracketed
 * letter lists, and the steps `@clack/prompts` draws for the scaffolding
 * wizards of create-vite, `sv create` and others: a select, a multi-select or
 * a confirm under a `◆` headline, or `▲` while the step shows a validation
 * error. MiMo Code's folder-trust question is a clack select too. Several rules
 * keep out FALSE positives: a numbered findings list an agent printed above
 * its composer, under a line that happens to end in a question mark; and a
 * message Claude Code echoes into its transcript or holds in its composer,
 * whose `❯` and aligned lines look like a pointer chooser under a question
 * from an earlier message. Qoder's composer, identified by its surrounding
 * chrome, is excluded from chooser blocks, and keyboard hints cannot supply
 * their question.
 *
 * A permission dialog drawn with its choices as one row of buttons
 * (OpenCode, MiMo Code) is recognised by its signature (`dialogs.ts`),
 * which config can extend. Their numbered question menu is recognised by
 * its fixed controls and custom-answer choice here.
 */

import type { StyledLine } from './renderer.js';
import { stringWidth } from './stringWidth.js';
import { dialogDetectionPending, dialogPrompt } from './dialogs.js';
import { AGENT_MODULES, moduleFor, promptShapesFor, MuseMenuSettler } from '../agents/index.js';
import { completedBeforeEditor, composerSpan as claudeComposerSpan } from '../agents/claude/nudge.js';
import { promptCommandList } from '../agents/muse/input.js';
import { afterMuseApproval } from '../agents/muse/prompts.js';
import { barComposerGeometry } from '../agents/barNudge.js';
import { quotedBarPermission } from '../agents/opencode/prompts.js';
import { grokPanel, grokView } from '../agents/grok/panel.js';
import { readFrameGeometry } from '../agents/structuralInput.js';
import { reading as qoderReading } from '../agents/qoder/reading.js';
import { feedbackSurvey } from '../agents/agy/prompts.js';
import { answeredChooser, numberedReply } from '../agents/claude/prompts.js';
import { claudePanel, clearWrapAfterBlank, withoutClaudePanel } from '../agents/claude/panel.js';
import type { AgentModule, NudgeView, PromptRows } from '../agents/types.js';
import { logicalPromptRows, identifyPermissionPreview, identifyVisibleDecision, reportRegion, normalise, radioLabel, SELECTED_OPTION_MARKER, type PromptCellRow, type ReadPromptRows } from './promptText.js';
export { SELECTED_OPTION_MARKER };
export { MUSE_MENU_SETTLE_MS } from '../agents/index.js';

/** Compatibility entry point; session readers obtain their settler from the module. */
export class MusePromptSettler extends MuseMenuSettler {
  detect(screen: string, now = Date.now(), styled?: readonly StyledLine[]): DetectedPrompt | null {
    return this.settle(detectPrompt(screen, 'muse', undefined, styled), screen, now, styled);
  }
}

export interface DetectedPrompt {
  /** Fixed notice fields supplied only by the recognising module. */
  notice?: { kind: 'permission' | 'prompt'; options?: readonly string[]; survey?: true };
  /** Best-effort headline for the prompt (e.g. "Permission Required"). */
  question: string;
  /** The visible options, in screen order, markers stripped. */
  options: string[];
  /** Index into `options` when cell styling uniquely selects one row. */
  selectedOption?: number;
  /** Raw screen row for each option. Buttons can share a row. */
  optionRows?: number[];
  /**
   * Stable identity for the prompt as currently drawn: the same prompt
   * redrawn (cursor blink, spinner elsewhere) keeps its signature, so a
   * stall timer can accumulate across scans without resetting.
   */
  signature: string;
  /**
   * The first and last raw line of the screen the prompt's own drawing
   * occupies: its question when one is found, its options, and what is
   * drawn between them. For Grok's older radio box, whose command is plain
   * bar text above the options, the span also takes that command when a
   * bare bar closes it off from the lines above. A reader that puts parts
   * of a screen aside (`reasoning.ts` hides reasoning) leaves these lines
   * alone: a filter must never hide a question. A wait result does not
   * carry this.
   */
  rows: [number, number];
  /**
   * Why the screen was called live. `question` means the only signal was a
   * question-shaped line with nothing drawn below the options. The reasoning
   * filter leaves such a span unclaimed when every row of it sits inside a
   * reasoning block that began above the question. A wait result does not
   * carry this.
   */
  basis: 'marker' | 'footer' | 'question' | 'frame';
}

/**
 * A letter-keyed row: `[Y] Yes`, `(a) Apply the change`,
 * optionally pointed. The capture is the key, used to keep a block to rows
 * with DISTINCT keys, because a markdown checkbox list repeats `[x]`.
 */
const LETTER_ROW = /^\s*(?:│\s*)?(?:[❯›]\s*|>\s*)?[[(]([a-z])[\])]\s+\S/i;
/**
 * A step headline as `@clack/prompts` draws it: the step glyph, two spaces,
 * the message. Only a step still waiting matches: `◆`, or `▲` while it shows
 * a validation error. Clack redraws a step `◇` once it is answered and `■`
 * once it is cancelled, and its log lines reuse the step glyphs
 * (`◆  Project created`), so a headline counts only with choice rows under it.
 * A step with no message of its own is the glyph alone: MiMo Code asks its
 * folder-trust question in a message it logs above such a step.
 */
const CLACK_HEADLINE = /^[◆▲](?: {2}(\S.*))?$/;
/**
 * A choice row in the `│` gutter clack draws down the left of a step. A
 * select draws radios (`●` for the selected option, `○` for the rest), a
 * confirm draws both radios on one row (`● Yes / ○ No`) and a multi-select
 * draws checkboxes (`◼` checked, `◻` not). The focused checkbox differs only
 * in colour, which screen text does not carry.
 */
const CLACK_ROW = /^│ {2}[●○◻◼] \S/;
/** A line in clack's gutter: a choice row, wrapped text, a footer or the bare bar. */
const CLACK_GUTTER = /^│(?: |$)/;
/** The line that closes a clack step, which may carry a validation message. */
const CLACK_BAR_END = /^└(?: |$)/;
/**
 * The rest of a validation message, on the lines under the `└` that carries
 * it: clack indents them three spaces, to line up with the message. An input
 * box is not one, whatever its indent: neither its pointer (`❯ Ask
 * anything`) nor its border.
 */
const VALIDATION_REST = /^ {3}[^\s❯›>─-╿]/;
/**
 * Classic single-line confirmations: `Continue? (y/n)`, `Proceed [y/N]:`
 * and the spelled-out `(Y)es/(N)o` / `[Y]es / [N]o` forms.
 */
const YES_NO_TAIL =
  /(\(y\/n\)|\[y\/n\]|\(yes\/no\)|\(y\)es\s*[/,|]?\s*\(n\)o|\[y\]es\s*[/,|]?\s*\[n\]o)\s*:?\s*$/i;
/**
 * A bracketed letter list ending the line: `[y,n,q,a,d,e,?]?` as git's
 * hunk staging draws it, `(y/N/a)`. Only a list that offers both y and n
 * counts (see `isYesNo`): `(a/b)` in prose is a ratio, not a question.
 */
const LETTER_LIST_TAIL = /[[(]\s*([a-z?](?:\s*[/,|]\s*[a-z?])+)\s*[\])]\s*[?:]?\s*$/i;
/** Horizontal rules and box-drawing rows (U+2500 to U+257F) carry no text content. */
const RULE_LINE = /^[\s─-╿-]*$/;
/** A keyboard hint is chrome, even when it sits directly below a question. */
const KEY_HELP_HINT = /^\s*(?:press\s+)?\?\s+(?:for|to show)\s+(?:shortcuts|help|keybindings)\s*$/i;
const QODER_COMPOSER = new RegExp(qoderReading.composer.text!);
const QODER_MODE = /\bAuto Mode\b.*\bShift\+Tab\b|\bShift\+Tab to Accept Edits\b/i;
const QODER_STATUS = /\bModel\s*·\s*ctx\b/i;
/**
 * How far up from the bottom of the screen a live prompt can plausibly sit.
 * Codex's wrapped option text plus footers span a dozen lines on their own,
 * so this is generous. The busy veto below the block does the real work of
 * rejecting scrollback.
 */
const TAIL_WINDOW = 20;
/**
 * How many non-rule lines above the option block the question search may
 * inspect. Codex separates its `Would you like to run…?` headline from the
 * options with the full command text, so one line is not enough; the search
 * still only ACCEPTS question-shaped lines, so a bigger budget cannot
 * misattribute ordinary transcript text.
 */
const QUESTION_SEARCH_BUDGET = 8;
interface Line {
  text: string;
  /** Index into the screen's raw lines, blank ones included. */
  index: number;
}

interface Row {
  line: Line;
  /** The option as the consumer sees it: markers stripped, whitespace normalised. */
  option: string;
}

interface Block {
  rows: Row[];
  /** How the rows were found; decides what else must frame them. */
  kind: 'numbered' | 'letter' | 'key-hint' | 'pointer';
}

function contentLines(raw: string[]): Line[] {
  return raw
    .map((text, index) => ({ text: text.trimEnd(), index }))
    .filter((line) => line.text.trim() !== '');
}

function stripMarkers(text: string): string {
  return normalise(text.replace(/^[\s│❯›>]+/, ''));
}

/** A single-line confirmation tail. See YES_NO_TAIL and LETTER_LIST_TAIL. */
function isYesNo(text: string): boolean {
  if (YES_NO_TAIL.test(text)) return true;
  const list = LETTER_LIST_TAIL.exec(text);
  if (list === null) return false;
  const letters = (list[1] ?? '').toLowerCase().split(/[\s/,|]+/);
  return letters.includes('y') && letters.includes('n');
}

/**
 * Decide whether the screen is showing a prompt that waits on a human.
 * Returns null when the screen looks busy or shows no prompt shape.
 */
export function detectPrompt(screen: string, agent = 'generic', viewportRows?: number, styled?: readonly StyledLine[], observe = true,
  readCells?: () => readonly PromptCellRow[] | undefined, cols?: number, purpose: 'report' | 'submit' = 'report'): DetectedPrompt | null {
  let original = screen.split('\n');
  const panel = agent === 'grok' ? grokPanel(original) : undefined;
  if (panel) {
    original = panel.rows;
    styled = styled?.map(panel.styled);
    const read = readCells;
    if (read) readCells = () => read()?.map(panel.cell);
    if (cols !== undefined) cols -= panel.width;
  }
  if (agent === 'claude') {
    const panel = claudePanel(original);
    if (panel?.plan) return { question: 'Plan awaiting approval',
      options: ['Approve plan (Enter)', 'Comment (→)', 'Close (Esc)'],
      notice: { kind: 'permission' }, signature: 'claude-plan-panel',
      rows: [panel.start, panel.end], basis: 'frame' };
    if (panel) {
      const masked = withoutClaudePanel((styled ?? original.map(text => ({ text, spans: [] }))));
      return detectPrompt(masked.map(line => line.text).join('\n'), agent, viewportRows, masked, observe, undefined, cols, purpose);
    }
    styled = styled?.map(clearWrapAfterBlank);
    const read = readCells;
    if (read) readCells = () => read()?.map((line, row, lines) => {
      const logical = clearWrapAfterBlank(line, row, lines);
      return line.confirmedWrap && logical !== line ? { ...logical, afterBlankWrap: true } : logical;
    });
  }
  const plain = original.map(line => line.replace(/^⟦SP:selected⟧ /u, ''));
  let captured: readonly PromptCellRow[] | undefined;
  const cellsForPrompt = () => captured ??= readCells?.();
  const readRows: ReadPromptRows = (rows, first, last) => logicalPromptRows(rows, first, last, styled, cellsForPrompt());
  const prompt = detectPlainPrompt(original, agent, viewportRows, styled, observe, purpose, readRows, cols,
    agent === 'muse' && !styled ? cellsForPrompt() : undefined);
  // Compare the physical prompt region before any answering normalisation.
  if (prompt) {
    const cells = cellsForPrompt();
    const module = moduleFor(agent);
    const preview = module?.permissionPreview?.(plain, prompt, cells, cols);
    if (preview) {
      prompt.notice ??= { kind: 'permission' };
      identifyPermissionPreview(prompt.options, preview);
    }
    const countdown = module?.permissionCountdown?.(original, prompt, readRows, styled, cols);
    identifyVisibleDecision(prompt, original, styled, cells, agent, countdown, cols, !!panel);
  }
  if (prompt?.optionRows === undefined) return prompt;
  const selected = prompt.optionRows.flatMap((row, index) =>
    original[row]?.startsWith(SELECTED_OPTION_MARKER) ? [index] : []);
  return selected.length === 1 ? { ...prompt, selectedOption: selected[0] } : prompt;
}

/** A marked chooser above a running composer can still own the next input. */
export function hasNudgePrompt(rows: readonly string[], module: AgentModule, viewportRows: number,
  styled?: readonly StyledLine[], cols?: number, editor?: NudgeView): boolean {
  if (module.name === 'grok') {
    ({ rows, styled, viewportCols: cols } = grokView({ rows, styled, viewportCols: cols }));
  }
  if (module.name === 'claude') {
    const panel = claudePanel(rows);
    if (panel?.plan) return true;
    if (panel) {
      styled = withoutClaudePanel(styled ?? rows.map(text => ({ text, spans: [] })));
      rows = styled.map(line => line.text);
    } else styled = styled?.map(clearWrapAfterBlank);
  }
  const prompt = detectPlainPrompt(rows, module.name, viewportRows, styled, true,
    module.nudge?.queuedLine ? 'queue' : 'submit', undefined, cols);
  return prompt !== null && !(editor?.barBefore && quotedBarPermission(prompt, editor)) &&
    !(module.name === 'claude' && editor && supersededClaudeMenu(prompt, editor));
}

/** An older list can win the chooser search. Check below it for a newer question too. */
export function supersededClaudeMenu(prompt: DetectedPrompt, view: NudgeView, startingEdit = false): boolean {
  if (!prompt.optionRows) return false;
  const end = completedBeforeEditor(view, startingEdit);
  return end !== undefined && prompt.rows[1] < end && !detectPlainPrompt(view.rows.slice(end), 'claude',
    view.viewportRows, view.styled?.slice(end).map(clearWrapAfterBlank), false, 'queue', undefined, view.viewportCols);
}

// Reporting can recognise history from the drawing alone. Submission
// still requires the focused editor and echo checks in supersededClaudeMenu.
type PromptPurpose = 'report' | 'submit' | 'queue';

function detectPlainPrompt(screen: readonly string[], agent: string, viewportRows: number | undefined,
  styled: readonly StyledLine[] | undefined, observe: boolean, purpose: PromptPurpose,
  readRows?: ReadPromptRows, cols?: number, cells?: readonly PromptCellRow[]): DetectedPrompt | null {
  const raw = screen.map(line => line.replace(/^⟦SP:selected⟧ /, ''));
  // A filtered view can have different row numbers from the terminal.
  const source = styled ?? cells;
  const wrapped = agent === 'muse' && source && raw.every((row, i) => row.trimEnd() === source[i]?.text.trimEnd())
    ? new Set(source.flatMap((row, i) => row.wrapped ? [i] : [])) : undefined;
  // An earlier Antigravity prompt and a later rule can look like one editor.
  // Check the survey before masking the rows between them.
  if (agent === 'agy') {
    const survey = feedbackSurvey(contentLines(raw));
    if (survey) return survey;
  }
  const bar = agent === 'opencode' || agent === 'mimo' ? barComposerGeometry(raw, styled, agent) : undefined;
  const list = agent === 'muse' ? promptCommandList(raw, viewportRows, cols, styled) : undefined;
  const ownedComposer: [number, number] | undefined = bar ? [bar.first, bar.last] :
    list ? [Math.min(list.first, list.start), Math.max(list.first, list.end - 1)] :
    agent === 'claude' ? claudeComposerSpan(raw, cols) :
    moduleFor(agent)?.readingRules?.composerSpan?.(raw);
  if (bar) {
    raw.fill('  ┃', bar.first, bar.last + 1);
  } else if (list) {
    // Choices can precede the input. Keep its marker and both rules in place.
    raw[list.first] = '❯';
    raw.fill('  …', list.start, list.end);
  } else if (ownedComposer) {
    const [first, last] = ownedComposer;
    // Retain the input marker, occupied rows and coordinates for menus and
    // dialogs drawn around the editor. The person's text cannot supply a
    // question, option or control to any of the shared shapes.
    raw[first] = agent === 'claude' ? '❯' : agent === 'agy' ? '>' : '  │ >';
    for (let row = first + 1; row <= last; row++) {
      if (raw[row]!.trim()) raw[row] = '  …';
    }
  }
  const lines = contentLines(raw);
  if (lines.length === 0) return null;
  // A pasted draft must not consume the window used to find a chooser
  // above its editor. The other readers still have the full drawing and its
  // original row coordinates, including the editor rules and footer.
  const tail = (ownedComposer
    ? lines.filter(line => line.index < ownedComposer[0] || line.index > ownedComposer[1])
    : lines).slice(-TAIL_WINDOW);
  const framedAgent = agent === 'codex' ? 'codex' : 'qoder';
  const framedSpans = agent === 'codex' || agent === 'qoder' || agent === 'generic'
    ? ruledComposerSpans(raw, framedAgent, cols, styled) : [];
  const composerSpans = framedSpans.length ? framedSpans :
    (agent === 'codex' || ((agent === 'qoder' || agent === 'generic') && ruledComposerCandidate(raw, framedAgent)))
      ? [] : legacyQoderComposerSpans(raw, agent === 'qoder');
  if (ownedComposer) composerSpans.push(ownedComposer);

  const shapes = promptShapesFor(agent);
  const rows = shapes.filter((shape): shape is PromptRows => shape.kind === 'rows');
  const busy = (text: string): boolean => rows.some(shape => shape.busy?.test(text));
  for (const shape of shapes) {
    if (shape.kind !== 'menu') continue;
    const prompt = shape.detect(raw, lines, tail, busy, viewportRows, styled, row => detectPlainPrompt(
      raw.slice(row + 1), agent, viewportRows, styled?.slice(row + 1), false, purpose, undefined, cols,
    ) !== null, wrapped);
    if (prompt !== null) return prompt;
  }

  // A dialog a program draws on its own screen, recognised by its signature
  // (`dialogs.ts`): the most specific test there is, so it goes first.
  const dialog = dialogPrompt(raw, undefined, undefined, agent, observe, readRows);
  if (dialog !== null) return dialog;
  if (moduleFor(agent)?.incompleteMenu?.(raw)) return null;

  // A clack step draws its own frame, and the frame alone says whether the
  // step is waiting.
  const clack = clackPrompt(tail, raw, rows, busy);
  if (clack !== null) return clack;

  // Four chooser shapes, most specific first. A block that is found but
  // not LIVE (a numbered list in the transcript, say) does not end the
  // search: the shapes below it, and the single-line tails after, may be.
  // Builders never see identified composer rows, so a draft drawn like a menu
  // cannot displace a real menu above it as the latest block.
  const inComposer = (index: number): boolean => composerSpans.some(([start, end]) => index >= start && index <= end);
  const chooserTail = composerSpans.length === 0 ? tail : tail.filter((line) => !inComposer(line.index));
  const blocks = [
    numberedBlock(agent === 'muse' ? afterMuseApproval(raw, chooserTail) : chooserTail, rows),
    letterBlock(chooserTail),
    keyHintBlock(chooserTail, rows),
    pointerBlock(chooserTail, raw, rows),
  ];
  for (const block of blocks) {
    if (block === null) continue;
    if (block.rows.some(({ line }) => inComposer(line.index))) continue;
    if (agent === 'grok') {
      const end = block.rows.at(-1)!.line.index;
      if ((ownedComposer && ownedComposer[0] > end) || raw.slice(end + 1).some(row => /^ {5}(?:> \S|Worked for )/u.test(row))) continue;
    }
    const prompt = livePrompt(block, tail, raw, rows, busy, purpose, agent, readRows, ownedComposer?.[0]);
    if (prompt !== null) return prompt;
  }

  // No live option block: a y/n tail on the LAST content line is still a prompt.
  const last = lines[lines.length - 1]!;
  if (isYesNo(last.text) && !busy(last.text)) {
    const question = normalise(last.text);
    const options: string[] = [];
    reportRegion(options, 0, last.index);
    return { question, options, signature: question, rows: [last.index, last.index], basis: 'frame' };
  }

  // A bare press-enter wait (the Codex onboarding screens): the last content
  // line asks for enter and nothing below it can contradict that.
  if (rows.some(shape => shape.footer?.test(last.text))) {
    const question = normalise(last.text);
    const options: string[] = [];
    reportRegion(options, 0, last.index);
    return { question, options, signature: question, rows: [last.index, last.index], basis: 'frame' };
  }

  return null;
}

/** Text-only masking uses the same paired-rule geometry as the focused readers. */
function ruledComposerCandidate(raw: string[], agent: 'qoder' | 'codex'): boolean {
  const rule = agent === 'qoder' ? /^(?:\s*[─━]{10,}|─{10,} [^─\s][^─]* ─{3,})$/u : /^─{10,}$/u;
  const marker = agent === 'qoder' ? /^ > /u : /^›(?: |$)/u;
  return raw.some((row, index) => marker.test(row) && rule.test(raw[index - 1] ?? ''));
}

function ruledComposerSpans(raw: string[], agent: 'qoder' | 'codex', cols?: number,
  styled?: readonly StyledLine[]): [number, number][] {
  const rule = agent === 'qoder' ? /^\s*[─━]{10,}$/u : /^─{10,}$/u;
  const title = /^─{10,} [^─\s][^─]* ─{3,}$/u;
  const marker = agent === 'qoder' ? /^ > /u : /^›(?: |$)/u;
  const proof = readFrameGeometry(raw, { top: row => rule.test(row) || (agent === 'qoder' && title.test(row)),
    bottom: row => rule.test(row), marker }, cols);
  if (!('frame' in proof)) return [];
  const { first, bottom } = proof.frame;
  const continuation = agent === 'codex' ? /^ {2}/u : /^ {3}/u;
  if (raw.slice(first + 1, bottom).some(row => row.trim() && !continuation.test(row))) return [];
  // Any supported chooser shape can be live while the input frame redraws.
  // Keep those rows available to the prompt readers rather than masking them.
  const candidateLines = raw.slice(first, bottom).map((text, offset) => ({ text, index: first + offset }));
  const shapes = promptShapesFor(agent).filter((shape): shape is PromptRows => shape.kind === 'rows');
  if ([numberedBlock(candidateLines, shapes), letterBlock(candidateLines),
    keyHintBlock(candidateLines, shapes), pointerBlock(candidateLines, raw, shapes)]
    .some(block => block !== null)) return [];
  if (raw.slice(bottom + 1).some(row => marker.test(row) || /^\s*[┌╭]/u.test(row))) return [];
  if (styled) {
    if (styled.length !== raw.length || styled[proof.frame.top]?.text !== raw[proof.frame.top] ||
      styled[proof.frame.bottom]?.text !== raw[proof.frame.bottom]) return [];
    const ink = (index: number) => {
      const line = styled[index]!;
      return agent === 'codex' ? line.spans.length === 1 && line.spans[0]?.from === 0 &&
        line.spans[0].to === line.text.length && ['#808080', 'p8'].includes(line.spans[0].fg ?? '') :
        (title.test(line.text) && line.spans.every(span => span.fg === null && span.bg === null &&
          !span.bold && !span.dim && !span.italic && !span.inverse)) ||
        (line.spans.length > 0 && line.spans.every(span => span.fg === '#959490'));
    };
    if (!ink(proof.frame.top) || !ink(proof.frame.bottom)) return [];
    if (styled.slice(first, bottom).some((row, offset) => row.text !== raw[first + offset] ||
      row.spans.some(span => span.inverse || span.underline))) return [];
  }
  return [[proof.frame.first, proof.frame.bottom - 1]];
}

/** Older clipped views can show the mode or model line without both rules. */
function legacyQoderComposerSpans(raw: string[], requireBoth = false): [number, number][] {
  const spans: [number, number][] = [];
  for (let start = 0; start < raw.length; start++) {
    if (!QODER_COMPOSER.test(raw[start] ?? '')) continue;
    let end = start;
    while (!QODER_STATUS.test(raw[end + 1] ?? '') && /^ {3}\S/u.test(raw[end + 1] ?? '')) end++;
    const modeAbove = raw.slice(Math.max(0, start - 3), start).some(line => QODER_MODE.test(line));
    const statusBelow = QODER_STATUS.test(raw[end + 1] ?? '');
    if (requireBoth ? !modeAbove || !statusBelow : !modeAbove && !statusBelow) continue;
    const interior = raw.slice(start, end + 1);
    if (interior.some(line => /^\s*❯\s*\d+\.\s+\S/u.test(line))) continue;
    if (/\?/u.test(raw[start]!) && interior.filter(line => /^\s*\d+\.\s+\S/u.test(line)).length >= 2) continue;
    spans.push([start, end]);
  }
  return spans;
}

/**
 * A clack step waiting on its answer: a `◆` or `▲` headline, choice rows in
 * the gutter under it and the `└` that closes the step. The headline alone
 * says whether the step waits, because clack redraws a step once it is
 * answered or cancelled. A waiting step is also the last thing drawn: anything
 * under its `└` means nothing is waiting on it, as when a wizard is killed with
 * its question still on screen and the shell's output follows, or when an agent
 * prints a step-shaped diagram above its own input box. Only the rest of a
 * validation message may sit there, directly under the `└` that carries it and
 * indented as clack indents it (VALIDATION_REST).
 */
function clackPrompt(tail: Line[], raw: string[], shapes: PromptRows[], busy: (text: string) => boolean): DetectedPrompt | null {
  const text = (index: number): string => (raw[index] ?? '').trimEnd();
  let lastRow: Line | null = null;
  for (const line of tail) {
    if (CLACK_ROW.test(line.text)) lastRow = line;
  }
  if (lastRow === null) return null;

  // Up the gutter to the headline: every line of a step is in the gutter,
  // wrapped message and option text included.
  let top = lastRow.index;
  while (CLACK_GUTTER.test(text(top - 1))) top--;
  const headline = CLACK_HEADLINE.exec(text(top - 1));
  if (headline === null) return null;

  // Down past the footer to the `└`. On a narrow screen the terminal wraps
  // the end of the footer out of the gutter onto a line of its own.
  let end = lastRow.index + 1;
  while (text(end) !== '' && !CLACK_BAR_END.test(text(end))) end++;
  if (!CLACK_BAR_END.test(text(end))) return null;
  if (raw.slice(lastRow.index + 1).some((line) => busy(line))) return null;
  let after = end + 1;
  if (/^└ {2}\S/.test(text(end))) while (VALIDATION_REST.test(text(after))) after++;
  if (raw.slice(after).some((line) => line.trim() !== '')) return null;

  // The message runs from the headline down to the first row, less the
  // `...` clack draws where it has scrolled rows out of view. A step with no
  // message of its own is asked by the message logged just above it.
  const logged = headline[1] === undefined ? shapes.find(shape => shape.clackMessage)?.clackMessage?.(raw, top - 1) : undefined;
  const message = headline[1] === undefined ? logged?.lines ?? [] : [headline[1]];
  const options: string[] = [];
  const optionRows: number[] = [];
  let radios = 0;
  let selected = 0;
  for (let index = top; index <= lastRow.index; index++) {
    if (!CLACK_ROW.test(text(index))) {
      const wrapped = text(index).slice(1).trim();
      if (options.length === 0 && wrapped !== '...') message.push(wrapped);
      continue;
    }
    // Only a one-row radio confirm has a second control after a slash.
    // A checkbox or vertical select can have the same text inside a label.
    const row = text(index).slice(3);
    const parts = options.length === 0 && index === lastRow.index && /^[●○] /u.test(row)
      ? row.split(/ \/ (?=[●○] )/u) : [row];
    for (const choice of parts) {
      const glyph = choice.charAt(0);
      if (glyph === '●' || glyph === '○') radios++;
      if (glyph === '●') selected++;
      options.push(normalise(choice.slice(2)));
      optionRows.push(index);
    }
  }
  // A select has exactly one option selected, and so has a confirm.
  if (radios > 0 && selected !== 1) return null;

  // What moves with the selection stays out of the signature: the glyphs,
  // and the hint clack draws in brackets beside the focused or checked row.
  const withoutHint = (option: string): string => option.replace(/ \(.*$/, '');
  const question = normalise(message.join(' ')) || withoutHint(options[0] ?? '');
  const confirm = optionRows.length === 2 && optionRows[0] === optionRows[1];
  const select = radios === options.length && optionRows[0] !== optionRows[1];
  const drawing = confirm ? 'clack-confirm' : select ? 'clack-select' : 'clack';
  reportRegion(options, logged?.firstRow ?? (headline[1] === undefined ? 0 : top - 1), after - 1, drawing);
  return {
    question,
    options,
    optionRows,
    signature: [question, ...options.map(withoutHint)].join(' | '),
    // From the headline to the bar end, a validation message under it included.
    rows: [top - 1, after - 1],
    basis: 'frame',
  };
}

/**
 * Numbered option rows anywhere in the tail, wrap-tolerant: Codex wraps a
 * long option's text across several lines, so consecutive-row detection
 * would never see its blocks. Rows whose numbers never
 * DECREASE belong to one chooser; a decrease means a new list started and
 * only the newest can be live.
 */
function numberedBlock(tail: Line[], shapes: PromptRows[]): Block | null {
  let rows: Row[] = [];
  let previousNumber = 0;
  for (const line of tail) {
    const match = firstMatch(shapes.map(shape => shape.numbered), line.text);
    if (match === null) continue;
    const number = Number(match[1]);
    if (number < previousNumber) rows = [];
    previousNumber = number;
    rows.push({ line, option: stripMarkers(line.text) });
  }
  return rows.length >= 2 ? { rows, kind: 'numbered' } : null;
}

/**
 * Letter-keyed rows: `[Y] Yes` / `[N] No` / `[A] Always`. One block is rows
 * with DISTINCT keys no more than a few lines apart; a repeated key (a
 * checkbox list's `[x]`, `[x]`) or a gap starts over, keeping the newest.
 */
function letterBlock(tail: Line[]): Block | null {
  let rows: Row[] = [];
  let keys = new Set<string>();
  let lastIndex = -1;
  for (const line of tail) {
    const match = LETTER_ROW.exec(line.text);
    if (match === null) continue;
    const key = (match[1] ?? '').toLowerCase();
    if ((lastIndex !== -1 && line.index - lastIndex > 3) || keys.has(key)) {
      rows = [];
      keys = new Set();
    }
    keys.add(key);
    lastIndex = line.index;
    rows.push({ line, option: stripMarkers(line.text) });
  }
  return rows.length >= 2 ? { rows, kind: 'letter' } : null;
}

/**
 * Options with their keys after them, on adjacent rows that share an indent
 * and a key column: Grok's folder-trust question. Plenty of ordinary lines
 * end in a single letter, so the block must look like a yes/no chooser: each
 * key is the first letter of its label, as a key hint is, and the keys offer
 * both y and n. A table of y/n flags fails the first test and a list of
 * keyboard shortcuts the second.
 */
function keyHintBlock(tail: Line[], shapes: PromptRows[]): Block | null {
  let rows: Row[] = [];
  let keys: string[] = [];
  let layout = '';
  let lastIndex = -1;
  for (const line of tail) {
    const match = firstMatch(shapes.map(shape => shape.keyHint), line.text);
    if (match === null) continue;
    const label = match[2] ?? '';
    const key = (match[3] ?? '').toLowerCase();
    if (label.charAt(0).toLowerCase() !== key) continue;
    // Rows of one chooser line up on both the indent and the key's column.
    const indent = stringWidth(match[1] ?? '');
    const keyColumn = stringWidth(line.text) - 1;
    const lineLayout = `${String(indent)}:${String(keyColumn)}`;
    if (line.index !== lastIndex + 1 || lineLayout !== layout) {
      rows = [];
      keys = [];
    }
    layout = lineLayout;
    lastIndex = line.index;
    rows.push({ line, option: normalise(line.text) });
    keys.push(key);
  }
  return keys.includes('y') && keys.includes('n') ? { rows, kind: 'key-hint' } : null;
}

/**
 * A pointer against unnumbered rows: the LAST pointer row in the tail plus
 * the rows ADJACENT to it whose text starts in the same column. That is the
 * shape inquirer.js and Claude Code's folder-trust prompt draw. Adjacent
 * means adjacent: a blank line or a rule ends the block, which is what keeps
 * a composer line (`❯ Try "…"`) apart from the status lines drawn under its
 * rule. Claude Code's idle screen would otherwise read as a three-option
 * chooser. The Qoder composer is excluded when a block overlaps its framed
 * span, along with the other chooser shapes.
 */
function pointerBlock(tail: Line[], raw: string[], shapes: PromptRows[]): Block | null {
  let pointer: { line: Line; textCol: number } | null = null;
  for (const line of tail) {
    const match = firstMatch(shapes.map(shape => shape.pointer), line.text);
    if (match === null) continue;
    const text = match[3] ?? '';
    if (!/[\p{L}\p{N}]/u.test(text)) continue; // `│ >   │`: a box, not a choice
    pointer = { line, textCol: line.text.length - text.length };
  }
  if (pointer === null) return null;
  const { textCol } = pointer;

  const sibling = (index: number): Line | null => {
    const text = (raw[index] ?? '').trimEnd();
    if (text.length <= textCol) return null;
    if (text.slice(0, textCol).trim() !== '') return null;
    if (/\s/.test(text.charAt(textCol))) return null;
    if (shapes.some(shape => shape.pointer?.test(text))) return null;
    return { text, index };
  };
  const above: Line[] = [];
  for (let i = pointer.line.index - 1; i >= 0; i--) {
    const line = sibling(i);
    if (line === null) break;
    above.unshift(line);
  }
  const below: Line[] = [];
  for (let i = pointer.line.index + 1; i < raw.length; i++) {
    const line = sibling(i);
    if (line === null) break;
    below.push(line);
  }
  const all = [...above, pointer.line, ...below];
  if (all.length < 2) return null;
  return { rows: all.map((line) => ({ line, option: stripMarkers(line.text) })), kind: 'pointer' };
}

// Claude wraps its trust paragraph at word boundaries. Its first
// line follows a blank below the path. Only equally indented lines
// in that paragraph may continue it, never the workspace itself.
function trustContinuations(raw: string[], workspace: number, choices: number) {
  for (let i = workspace + 2; i < choices; i++) {
    const margin = /^( +)(?:Do you trust|Trust) /u.exec(raw[i]!)?.[1];
    if (!margin || raw[i - 1]!.trim()) continue;
    const continuations = new Map<number, number>();
    for (let row = i + 1; row < choices; row++) {
      const text = raw[row]!;
      if (!text.startsWith(margin) || !/^\S/u.test(text.slice(margin.length))) break;
      continuations.set(row, margin.length);
    }
    return continuations;
  }
}

/**
 * Whether a block is a prompt the program is WAITING on, and if so the
 * prompt as the consumer should see it.
 */
function livePrompt(block: Block, tail: Line[], raw: string[], shapes: PromptRows[], busy: (text: string) => boolean,
  purpose: PromptPurpose, agent: string, readRows?: ReadPromptRows, claudeInput?: number): DetectedPrompt | null {
  const { rows, kind } = block;
  const blockStart = rows[0]!.line.index;
  const blockEnd = rows[rows.length - 1]!.line.index;
  // The program drawing BUSY output below the options means it moved on:
  // the block is history. (The `Press enter…` footer below the block is
  // the opposite: it confirms the prompt is live.)
  const below = tail.filter((line) => line.index > blockEnd);
  const hasMarker = tail.some(
    (line) => line.index >= blockStart && line.index <= blockEnd && shapes.some(shape => shape.marker?.test(line.text)),
  );
  // Input delivery must also hold for a focused numbered menu drawn directly
  // above the spinner. Reporting a prompt keeps its usual transcript boundary.
  const menuAboveSpinner = purpose === 'queue' && kind === 'numbered' && hasMarker &&
    below[0] !== undefined && busy(below[0].text);
  if (!menuAboveSpinner && below.some(line => busy(line.text))) return null;
  const hasPressEnter = below.some((line) => shapes.some(shape => shape.footer?.test(line.text)));
  if (purpose === 'report' && agent === 'claude' && claudeInput !== undefined && blockEnd < claudeInput && kind !== 'key-hint') {
    if (kind === 'numbered' && !hasPressEnter && numberedReply(raw, rows.map(row => row.line.index))) return null;
    if (answeredChooser(raw, blockEnd, claudeInput)) return null;
  }
  const nothingBelow = below.every((line) => RULE_LINE.test(line.text));
  // A question mark above the bare bar that closes an older Grok command is
  // reasoning. The command below that bar is claimed on its own, further down.
  let question = findQuestion(tail, blockStart, shapes);
  const command = shapes.find(shape => shape.commandRegion)?.commandRegion?.(raw, blockStart, question?.index);
  const commandStart = command?.firstRow ?? blockStart;
  if (question !== null && commandStart < blockStart && question.index < commandStart) question = null;

  let live: boolean;
  let basis: DetectedPrompt['basis'];
  if (kind === 'key-hint') {
    // The key hints are the block's own markers; the question above must
    // frame it.
    live = question !== null;
    basis = 'frame';
  } else if (kind === 'letter') {
    // Distinct letter keys are the block. The weak signal the filter
    // declines is a numbered list with nothing below it, which is also how
    // reasoning draws a list. A letter menu is not that.
    live = hasMarker || hasPressEnter || (question !== null && nothingBelow);
    basis = 'frame';
  } else if (kind === 'pointer') {
    // The pointer is the block's own marker, so it proves nothing by itself:
    // Claude Code draws the same `❯` on each message in its transcript and on
    // the draft in its composer. An enter-to-confirm footer below frames the
    // block, or a question drawn with it, directly above with no blank line
    // between, as inquirer draws it. A transcript sets each message apart
    // with a blank line, so a question above an echoed message belongs to an
    // earlier one. What follows the choices cannot decide: inquirer draws a
    // description of the focused choice and a key-help line there.
    live = hasPressEnter || (question !== null && drawnTogether(tail, question.index, blockStart));
    basis = hasPressEnter ? 'footer' : 'marker';
  } else if (hasMarker) {
    // A focused-option marker or a press-enter footer is the strongest
    // signal a selector is live. Without either, a question-shaped headline
    // counts only when the block ENDS the screen: a program blocked on a
    // choice draws nothing after its options, while an agent that has
    // finished a turn draws its composer under the numbered list it printed.
    live = true;
    basis = 'marker';
  } else if (hasPressEnter) {
    live = true;
    basis = 'footer';
  } else {
    // A question and an unmarked numbered list also occur in Markdown reports.
    const heading = question && tail[tail.findIndex(line => line.index === question.index) - 1];
    live = question !== null && nothingBelow && !/^\s*(?:#{1,6} +)?Questions\s*$/iu.test(heading?.text ?? '');
    basis = 'question';
  }
  if (!live) return null;

  const options = rows.map((row) => row.option);
  const headline = question?.text ?? options[0]!;
  // The signature must survive the selection MOVING (arrow keys flip which
  // radio is filled). The prompt is still the same prompt, and resetting
  // the stall clock on every selection change would let a held prompt
  // evade the threshold forever. Normalise filled radios to hollow in the
  // signature only; `options` keeps the live state for the consumer.
  // From the question, when one is found, down to the last option row:
  // what a program draws between the two belongs to the question too.
  // With no question, an older Grok box still owns the command text a bare
  // bar, or a reasoning start, closes off above its radios, when that text
  // carries command evidence.
  let start = question?.index ?? blockStart;
  if (question === null) start = Math.min(start, commandStart);
  const stableOptions = options.map(radioLabel);
  const notice = command?.notice;
  // The folder named above Claude Code's trust question is part of the
  // decision. Its rule, confirmation hint and the surrounding screen are not.
  const workspace = kind === 'pointer' && hasPressEnter
    ? raw.slice(0, blockStart).map(line => line.trim()).lastIndexOf('Accessing workspace:') : -1;
  const confirm = below.find(line => /^ *(?:press +)?enter to (?:confirm|continue|select)\b/iu.test(line.text) &&
    shapes.some(shape => shape.footer?.test(line.text)));
  // An editor below a real chooser can repaint independently of the choices.
  const menuEnd = Math.min(confirm ? confirm.index - 1 : raw.length - 1,
    claudeInput !== undefined && blockEnd < claudeInput ? claudeInput - 2 : raw.length - 1);
  if (workspace >= 0) {
    const region = reportRegion(options, workspace, menuEnd, 'pointer');
    if (agent === 'claude') region.continuations = trustContinuations(raw, workspace, blockStart);
  } else if (notice || rows.every(row => /^\d+ \([○•●]\)/u.test(row.option))) {
    // Without a headline, a cropped command immediately above the choices
    // can still distinguish two requests even though its notice is neutral.
    reportRegion(options, command ? Math.min(start, commandStart) : 0, command ? blockEnd : menuEnd, command ? 'grok' : 'chooser');
  } else {
    // A confirmation footer closes the menu. Keep any description between
    // the choices and that footer, and any target above an unbounded chooser.
    // A target may sit above a blank line before the question. Unclassified
    // context and option continuations keep their exact row boundaries.
    reportRegion(options, 0, menuEnd, kind === 'pointer' ? 'pointer' : 'chooser');
  }
  const signatureHeadline = workspace >= 0
    ? normalise((readRows?.(raw, workspace, blockStart - 1) ?? raw.slice(workspace, blockStart)).join(' ')) : headline;
  return {
    question: command?.commandText ?? headline,
    options,
    ...(notice ? { notice } : {}),
    optionRows: rows.map((row) => row.line.index),
    signature: [radioLabel(signatureHeadline), ...stableOptions].join(' | '),
    rows: [start, blockEnd],
    basis,
  };
}

/**
 * Whether the prompt on screen is the one the caller has ALREADY ANSWERED.
 * A supervision loop is wait-for-prompt → answer → wait, and the second wait
 * can look before the program has repainted; it must not return the
 * question just answered as a new one.
 *
 * The guard remembers the prompt showing when input was last written and
 * treats it as stale until an observation has seen the screen without it, or
 * with a different prompt. An observation is a wait tick, a snapshot or the
 * daemon's stall scan. So a prompt with the SAME text drawn later is
 * new only once the earlier one was seen to go; a program that ignored the
 * input keeps showing a stale prompt, and the wait says so rather than
 * guessing.
 */
export class StalePromptGuard {
  private signatureAtInput: string | null = null;
  private cleared = false;

  /** Input is being written; `screen` is what the program showed at that moment. */
  noteInput(screen: string, agent = 'generic', styled?: readonly StyledLine[], cells?: readonly PromptCellRow[]): void {
    this.signatureAtInput = detectPrompt(screen, agent, undefined, styled, true, () => cells)?.signature ?? null;
    this.cleared = false;
  }

  /** A look at the screen found this prompt (or none, when null). */
  observe(signature: string | null): void {
    if (this.signatureAtInput !== null && signature !== this.signatureAtInput) {
      this.cleared = true;
    }
  }

  /** True while `signature` is the answered prompt, not yet seen to go away. */
  isStale(signature: string): boolean {
    return this.signatureAtInput !== null && signature === this.signatureAtInput && !this.cleared;
  }
}

/**
 * A question-shaped line above the option block: skips rules and box borders,
 * accepts a line that asks something or names a request ("Permission
 * Required", "Allow this command to run?", "Do you trust…", "Would you
 * like…"). Codex puts the command text between the headline and the
 * options, so the search inspects up to QUESTION_SEARCH_BUDGET non-rule
 * lines. It only ever RETURNS a question-shaped line, so the budget cannot
 * misattribute ordinary transcript text. A question mark anywhere counts,
 * not only at the end: Claude Code's trust prompt asks "…one you trust?
 * (Like your own code…" and inquirer's `? Select a template: (Use arrow keys)`
 * leads with it. Keyboard-help hints are skipped. Returns the line, its
 * text normalised.
 */
function findQuestion(tail: Line[], blockStart: number, shapes: PromptRows[]): Line | null {
  const above = tail.filter((line) => line.index < blockStart);
  let inspected = 0;
  for (let i = above.length - 1; i >= 0 && inspected < QUESTION_SEARCH_BUDGET; i--) {
    const line = above[i]!;
    if (RULE_LINE.test(line.text)) continue;
    if (KEY_HELP_HINT.test(line.text)) continue;
    inspected++;
    // Only Grok's exact box prefix is chrome. A question may itself begin
    // with `>` or a box character, so leave everything after that prefix.
    const prefix = shapes.find(shape => shape.questionPrefix?.test(line.text))?.questionPrefix;
    const cleaned = normalise(prefix === undefined ? line.text : line.text.replace(prefix, ''));
    if (
      prefix !== undefined ||
      /\?/.test(cleaned) ||
      /permission required/i.test(cleaned) ||
      /^allow\b/i.test(cleaned) ||
      /do you trust/i.test(cleaned) ||
      /^would you like\b/i.test(cleaned)
    ) {
      return { text: cleaned, index: line.index };
    }
  }
  return null;
}

/**
 * Whether two lines are drawn together: every line between them has content.
 * Blank lines are the only lines between two lines of the tail that the tail
 * leaves out.
 */
function drawnTogether(tail: Line[], upper: number, lower: number): boolean {
  return tail.filter((line) => line.index > upper && line.index < lower).length === lower - upper - 1;
}

function firstMatch(patterns: (RegExp | undefined)[], text: string): RegExpExecArray | null {
  for (const pattern of patterns) {
    const match = pattern?.exec(text);
    if (match !== undefined && match !== null) return match;
  }
  return null;
}

/** Each session owns its own settling clocks. A bare wait target retains the shared fallback. */
export function createPromptReader(agent = 'generic', settleAll = false): {
  (screen: string, now?: number, styled?: readonly StyledLine[], viewportRows?: number, observe?: boolean,
    readCells?: () => readonly PromptCellRow[] | undefined, cols?: number): DetectedPrompt | null;
  pending(now: number): boolean;
} {
  const modules = settleAll ? AGENT_MODULES : [moduleFor(agent)];
  const settlers = modules.flatMap(module => module?.createPromptSettler === undefined ? [] : [module.createPromptSettler()]);
  const read = (screen: string, now = Date.now(), styled?: readonly StyledLine[], viewportRows?: number,
    observe = true, readCells?: () => readonly PromptCellRow[] | undefined, cols?: number): DetectedPrompt | null => {
    let prompt = detectPrompt(screen, agent, viewportRows, styled, observe, readCells, cols);
    for (const settler of settlers) prompt = settler.settle(prompt, screen, now, styled, observe);
    return prompt;
  };
  return Object.assign(read, {
    pending: (now: number) => settlers.some(settler => settler.pending?.(now) === true) || dialogDetectionPending(agent, now),
  });
}
