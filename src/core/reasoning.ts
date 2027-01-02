/**
 * Reading an agent CLI's screen without its reasoning.
 *
 * Several agent CLIs draw the model's reasoning on screen as they work, and a
 * supervisor reading the screen with `terminal_snapshot` takes all of it into
 * its own context: text it did not need, and another model's reasoning it
 * has no business collecting. This module tells the parts of a screen apart:
 * the reasoning blocks, the answer that ends a turn, the composer and the
 * status lines under it. `terminal_snapshot` and `terminal_find` can then
 * leave the reasoning out (`hideReasoning`), and `terminal_result` returns
 * the answer alone.
 *
 * Each program is described as data, a signature, because each draws its
 * screen its own way. A signature says how to recognise a line by its text
 * and by how it is drawn (bold, dim, italic, colour): reasoning is usually
 * drawn dim or italic, an answer often starts with a bullet in the text
 * colour while tool calls get a grey or coloured one. Every built-in
 * signature is pinned by fixtures captured from the real program's screen
 * (`test/fixtures/reasoning/`), and config `agents.signatures` adds or
 * replaces one without a release.
 *
 * A question the program is waiting on is never hidden, whatever its
 * signature says: the rows the prompt detection (`promptDetector.ts`)
 * claims for a question on screen stay, so a permission box drawn in the
 * same style as the reasoning keeps every row of its own.
 *
 * Both readers fail closed. A session whose program has no signature is
 * refused rather than shown unfiltered, and `terminal_result` refuses when it
 * cannot find an answer it recognises, rather than returning something else.
 * What the filter cannot promise: a program that draws its reasoning in a
 * shape its signature does not describe, a new version that changes the
 * shape, or a screen that imitates one, defeats it. Screen content is
 * untrusted input either way (design §4.4).
 *
 * Signature patterns run under the regular-expression time budget
 * (`regexBudget.ts`), as patterns from config are text a person wrote.
 * The prompt detector times its dialog signatures the same way; its own
 * patterns are not timed.
 */

import { isDeepStrictEqual } from 'node:util';
import { readingContext as daemonReadings } from './readingContext.js';
import { BUILT_IN_SIGNATURES, claimsProgram, moduleFor, programName, resolveAgent } from '../agents/index.js';
import { claudeEditorContent, claudeEditorFrame } from '../agents/claude/nudge.js';
import { withoutClaudePanel } from '../agents/claude/panel.js';
import { grokPanel } from '../agents/grok/panel.js';
import { commandList as museCommandList, voiceFrame } from '../agents/muse/input.js';
import { barFrame, barPrompt, barText } from '../agents/barNudge.js';
import { laterCompletedReply } from '../agents/structuralInput.js';
import type { AgentSource, StallSignature } from '../agents/types.js';
import { RegexBudgetError, SET_ASIDE_MS, withSignatureBudget } from './regexBudget.js';
import { detectPrompt } from './promptDetector.js';
import { stringWidth } from './stringWidth.js';
import type { DetectedPrompt } from './promptDetector.js';
import type { CellStyle, StyledLine } from './renderer.js';
import type { StallState } from './types.js';

/** Conditions on how characters are drawn. Colours as in `CellStyle`, or `default`. */
export interface StyleTest {
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  /** Accepted foreground colours. */
  fg?: string[];
  /** Foreground colours that rule the line out. */
  notFg?: string[];
  /** Accepted background colours. */
  bg?: string[];
}

/** A test one line must pass. Every condition given must hold. */
export interface LineTest {
  /** A regular expression the line's text must match. */
  text?: string;
  /** How the first character that is not a space is drawn. */
  lead?: StyleTest;
  /** How every character after the first, other than spaces, is drawn. */
  body?: StyleTest;
  /**
   * How the first character after the lead and the space behind it is drawn:
   * a bold heading after a bullet marks a tool call where plain text marks a
   * message.
   */
  word?: StyleTest;
}

/** A block: its first line, and the lines that belong to it. */
export interface BlockTest {
  start: LineTest;
  /**
   * A line that continues the block. Without it, the block is its first line
   * alone. A blank line inside a block is kept when the line after it
   * continues the block too.
   */
  continues?: LineTest;
  /**
   * For an answer whose paragraphs all look alike, with no first line of its
   * own: the block also takes in the lines above that pass `start`, across
   * blank lines, as far as the first line that does not.
   */
  upward?: boolean;
}

/** One program's screen, as data. The shape of an `agents.signatures` entry. */
export interface AgentSignature {
  /** The agent's name, as `terminal_start`'s `agent` takes it. */
  name: string;
  /** Start commands that select it without an `agent`: `claude`, `codex`. */
  programs: string[];
  /** The program's version the fixtures were captured from, for the reader. */
  measured?: string;
  /** The composer's own line: the last line that passes is the composer. */
  composer: LineTest;
  /**
   * Lines the program draws between its transcript and the composer: borders,
   * a mode line, the line its spinner turns on. Walking up from the composer
   * over these and over blank lines finds where the transcript ends. A walk
   * that tests what it passes cannot swallow the answer, as a fixed count of
   * lines would when a mode line is not drawn.
   */
  chrome?: LineTest[];
  /** Lines that belong to the frame and carry nothing, dropped from status. */
  frame?: LineTest;
  /** A line present only while a turn is running: an answer is not final. */
  busy?: LineTest[];
  /** Where a turn begins: the person's prompt as the program echoes it. */
  turn?: LineTest;
  /** The program's reasoning blocks. */
  reasoning?: BlockTest[];
  /** The answer that ends a turn. */
  answer: BlockTest;
  /** Lines after the answer, above the composer, that go with it: a turn summary. */
  trailer?: LineTest;
  /**
   * The program always closes a finished turn with a trailer line, so a turn
   * without one has not finished (it was interrupted, or ended without an
   * answer): no result is given, rather than the last message before it.
   */
  requireTrailer?: boolean;
  /**
   * The composer holding text the person or an agent typed and has not sent
   * (as opposed to its placeholder): the latest turn is about to change, so no
   * result is given.
   */
  typed?: LineTest;
  /**
   * A regular expression for what the program draws on the same row as its
   * text but is not part of it, such as a right-aligned timestamp or a
   * sidebar: removed from the lines `terminal_result` returns.
   */
  tidy?: string;
}

export { BUILT_IN_SIGNATURES } from '../agents/index.js';

// ---------------------------------------------------------------- compiling

interface CompiledStyle {
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  fg?: Set<string>;
  notFg?: Set<string>;
  bg?: Set<string>;
}

interface CompiledLine {
  text?: RegExp;
  word?: CompiledStyle;
  lead?: CompiledStyle;
  body?: CompiledStyle;
}

interface CompiledBlock {
  start: CompiledLine;
  continues?: CompiledLine;
  upward: boolean;
}

export interface CompiledSignature {
  name: string;
  programs: string[];
  measured?: string;
  readingRules: Record<string, unknown>;
  composer: CompiledLine;
  chrome: CompiledLine[];
  frame?: CompiledLine;
  busy: CompiledLine[];
  turn?: CompiledLine;
  reasoning: CompiledBlock[];
  answer: CompiledBlock;
  trailer?: CompiledLine;
  requireTrailer: boolean;
  typed?: CompiledLine;
  tidy?: RegExp;
  /**
   * When a pattern last ran past its budget. The signature is set aside for
   * `SET_ASIDE_MS` after that, then tried again: a wall-clock budget can trip
   * once on a loaded machine without the signature being at fault.
   */
  overBudgetAt: number | null;
  /** Whether it is one of `BUILT_IN_SIGNATURES`, not an entry from config. */
  builtIn: boolean;
}

export { SET_ASIDE_MS };

/** Whether a signature is set aside for running past its time budget just now. */
export function setAside(signature: CompiledSignature, now = Date.now()): boolean {
  return signature.overBudgetAt !== null && now - signature.overBudgetAt < SET_ASIDE_MS;
}


function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A regular expression from a signature, or an error that says which one would not compile. */
function pattern(source: string, at: string): RegExp {
  try {
    return new RegExp(source, 'u');
  } catch {
    throw new Error(`${at} does not compile`);
  }
}

function compileStyle(value: unknown, at: string): CompiledStyle {
  if (!isRecord(value)) throw new Error(`${at} must be an object`);
  const style: CompiledStyle = {};
  for (const key of Object.keys(value)) {
    const v = value[key];
    if (key === 'bold' || key === 'dim' || key === 'italic') {
      if (typeof v !== 'boolean') throw new Error(`${at}.${key} must be true or false`);
      style[key] = v;
    } else if (key === 'fg' || key === 'notFg' || key === 'bg') {
      if (!Array.isArray(v) || v.length === 0 || !v.every((c) => typeof c === 'string' && /^(default|p\d{1,3}|#[0-9a-f]{6})$/.test(c))) {
        throw new Error(`${at}.${key} must list colours as "default", "p<n>" or "#rrggbb"`);
      }
      style[key] = new Set(v as string[]);
    } else {
      throw new Error(`${at} has an unknown key ${key}`);
    }
  }
  return style;
}

function compileLine(value: unknown, at: string): CompiledLine {
  if (!isRecord(value)) throw new Error(`${at} must be an object`);
  const line: CompiledLine = {};
  for (const key of Object.keys(value)) {
    const v = value[key];
    if (key === 'text') {
      if (typeof v !== 'string' || v === '') throw new Error(`${at}.text must be a non-empty regular expression`);
      line.text = pattern(v, `${at}.text`);
    } else if (key === 'lead' || key === 'body' || key === 'word') {
      line[key] = compileStyle(v, `${at}.${key}`);
    } else {
      throw new Error(`${at} has an unknown key ${key}`);
    }
  }
  if (line.text === undefined && line.lead === undefined && line.body === undefined && line.word === undefined) {
    throw new Error(`${at} needs text, lead, word or body`);
  }
  return line;
}

function compileBlock(value: unknown, at: string): CompiledBlock {
  if (!isRecord(value)) throw new Error(`${at} must be an object with start`);
  for (const key of Object.keys(value)) {
    if (key !== 'start' && key !== 'continues' && key !== 'upward') throw new Error(`${at} has an unknown key ${key}`);
  }
  const upward = value['upward'] ?? false;
  if (typeof upward !== 'boolean') throw new Error(`${at}.upward must be true or false`);
  return {
    start: compileLine(value['start'], `${at}.start`),
    ...(value['continues'] !== undefined ? { continues: compileLine(value['continues'], `${at}.continues`) } : {}),
    upward,
  };
}

const SIGNATURE_KEYS = new Set([
  'name', 'programs', 'measured', 'composer', 'chrome', 'frame', 'busy', 'turn', 'reasoning', 'answer', 'trailer',
  'requireTrailer', 'typed', 'tidy',
]);

/**
 * Compile signatures, setting aside any that cannot be used and saying why,
 * in words a person can act on.
 */
export function compileSignatures(list: readonly unknown[], where = 'agents.signatures'): {
  signatures: CompiledSignature[];
  problems: string[];
  usable: number[];
} {
  const signatures: CompiledSignature[] = [];
  const problems: string[] = [];
  const usable: number[] = [];
  list.forEach((entry, index) => {
    const at = `${where}[${String(index)}]`;
    try {
      if (!isRecord(entry)) throw new Error(`${at} must be an object`);
      const name = entry['name'];
      if (typeof name !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(name)) {
        throw new Error(`${at}.name must be a short lower-case name such as "codex"`);
      }
      const named = `${at} (${name})`;
      for (const key of Object.keys(entry)) {
        if (!SIGNATURE_KEYS.has(key)) throw new Error(`${named} has an unknown key ${key}`);
      }
      const programs = entry['programs'] ?? [];
      if (!Array.isArray(programs) || !programs.every((p) => typeof p === 'string' && p !== '')) {
        throw new Error(`${named}.programs must be a list of command names`);
      }
      const composer = entry['composer'];
      const chrome = entry['chrome'] ?? [];
      const busy = entry['busy'] ?? [];
      const reasoning = entry['reasoning'] ?? [];
      if (!Array.isArray(chrome)) throw new Error(`${named}.chrome must be a list of line tests`);
      if (!Array.isArray(busy)) throw new Error(`${named}.busy must be a list of line tests`);
      if (!Array.isArray(reasoning)) throw new Error(`${named}.reasoning must be a list of blocks`);
      if (entry['answer'] === undefined) throw new Error(`${named} needs an answer block`);
      const measured = entry['measured'];
      const tidy = entry['tidy'];
      if (tidy !== undefined && (typeof tidy !== 'string' || tidy === '')) {
        throw new Error(`${named}.tidy must be a non-empty regular expression`);
      }
      const requireTrailer = entry['requireTrailer'] ?? false;
      if (typeof requireTrailer !== 'boolean') throw new Error(`${named}.requireTrailer must be true or false`);
      if (requireTrailer && entry['trailer'] === undefined) {
        throw new Error(`${named}.requireTrailer needs a trailer to require`);
      }
      signatures.push({
        name,
        programs: (programs as string[]).map((p) => p.toLowerCase()),
        ...(typeof measured === 'string' ? { measured } : {}),
        readingRules: Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'programs' && key !== 'measured')),
        composer: compileLine(composer, `${named}.composer`),
        chrome: chrome.map((c: unknown, i: number) => compileLine(c, `${named}.chrome[${String(i)}]`)),
        ...(entry['frame'] !== undefined ? { frame: compileLine(entry['frame'], `${named}.frame`) } : {}),
        busy: busy.map((b: unknown, i: number) => compileLine(b, `${named}.busy[${String(i)}]`)),
        ...(entry['turn'] !== undefined ? { turn: compileLine(entry['turn'], `${named}.turn`) } : {}),
        reasoning: reasoning.map((r: unknown, i: number) => compileBlock(r, `${named}.reasoning[${String(i)}]`)),
        answer: compileBlock(entry['answer'], `${named}.answer`),
        ...(entry['trailer'] !== undefined ? { trailer: compileLine(entry['trailer'], `${named}.trailer`) } : {}),
        requireTrailer,
        ...(entry['typed'] !== undefined ? { typed: compileLine(entry['typed'], `${named}.typed`) } : {}),
        ...(typeof tidy === 'string' ? { tidy: pattern(tidy, `${named}.tidy`) } : {}),
        overBudgetAt: null,
        builtIn: where === 'built-in',
      });
      usable.push(index);
    } catch (error) {
      problems.push(`${error instanceof Error ? error.message : String(error)}: ignored`);
    }
  });
  return { signatures, problems, usable };
}

export function agentReadings(extra: readonly unknown[], previous: readonly CompiledSignature[] = []): CompiledSignature[] {
  const configured = compileSignatures(extra).signatures;
  const replaced = new Set(configured.map(s => s.name));
  const ordered = [...compileSignatures(BUILT_IN_SIGNATURES, 'built-in').signatures.filter(s => !replaced.has(s.name)), ...configured];
  return ordered.map(signature => {
    const prior = previous.find(old => old.name === signature.name && isDeepStrictEqual(old.readingRules, signature.readingRules));
    if (!prior) return signature;
    if (prior.builtIn === signature.builtIn && prior.measured === signature.measured &&
      isDeepStrictEqual(prior.programs, signature.programs)) return prior;
    signature.overBudgetAt = prior.overBudgetAt;
    return signature;
  });
}

function currentReadings(): readonly CompiledSignature[] {
  return daemonReadings.getStore()?.agents() ?? active;
}

let active: CompiledSignature[] = compileSignatures(BUILT_IN_SIGNATURES, 'built-in').signatures;
let reportOverBudget: (name: string, builtIn: boolean) => void = () => undefined;

/**
 * Use the built-in signatures plus `extra`, the entries from config; an entry
 * named like a built-in one replaces it. `onOverBudget` is told, with whether
 * the signature is built in, each time one runs past its budget (the daemon
 * logs it). Returns what was wrong with `extra`.
 */
export function useAgentSignatures(
  extra: readonly unknown[],
  onOverBudget: (name: string, builtIn: boolean) => void = () => undefined,
): string[] {
  const { signatures, problems } = compileSignatures(extra);
  const replaced = new Set(signatures.map((s) => s.name));
  active = [
    ...compileSignatures(BUILT_IN_SIGNATURES, 'built-in').signatures.filter((s) => !replaced.has(s.name)),
    ...signatures,
  ];
  reportOverBudget = onOverBudget;
  return problems;
}

/** Resolve identity once, independently of a reading pattern's temporary time budget. */
export function resolveSessionAgent(agent: string | undefined, command: string): ReturnType<typeof resolveAgent> {
  return resolveAgent(agent, command, currentReadings());
}

/** The names `terminal_start`'s `agent` accepts. */
export function agentNames(): string[] {
  return currentReadings().map((s) => s.name).sort();
}

export { programName } from '../agents/index.js';

/**
 * The agent a session runs as, by name: the one it was started as, or the one
 * whose programs include its start command. The signatures are compiled and
 * ordered exactly as `useAgentSignatures` orders the daemon's (the built-ins
 * a config entry does not replace, then the config's entries in order, first
 * match), so a client and the daemon name the same agent. Null when neither
 * names one. For a client, which has no signature registry of its own; the
 * daemon reads screens with `signatureFor`.
 */
export function agentNameFor(agent: string | undefined, command: string, extra: readonly unknown[] = []): string | null {
  if (agent !== undefined) return agent;
  const configured = compileSignatures(extra).signatures;
  const replaced = new Set(configured.map((signature) => signature.name));
  const ordered = [
    ...compileSignatures(BUILT_IN_SIGNATURES, 'built-in').signatures.filter((s) => !replaced.has(s.name)),
    ...configured,
  ];
  const program = programName(command);
  return ordered.find((signature) => claimsProgram(signature, program))?.name ?? null;
}

/**
 * The signature for a session: the agent it was started as, or the one whose
 * programs include its start command. Null when neither names one.
 */
export function signatureFor(agent: string | undefined, command = ''): CompiledSignature | null {
  if (agent !== undefined) return currentReadings().find((s) => s.name === agent && !setAside(s)) ?? null;
  const program = programName(command);
  return currentReadings().find((s) => !setAside(s) && claimsProgram(s, program)) ?? null;
}

/** A fallback identity must not select a configured reading named generic. */
export function signatureForSession(session: { agent: string; agentSource: AgentSource }): CompiledSignature | null {
  return session.agentSource === 'fallback' ? null : signatureFor(session.agent);
}

// ---------------------------------------------------------------- matching

/** A row that holds nothing but whitespace and box drawing: border, not text. */
const BORDER_ROW = /^[\s─-╿-]*$/u;

function styleFits(style: CellStyle, test: CompiledStyle): boolean {
  if (test.bold !== undefined && style.bold !== test.bold) return false;
  if (test.dim !== undefined && style.dim !== test.dim) return false;
  if (test.italic !== undefined && style.italic !== test.italic) return false;
  const fg = style.fg ?? 'default';
  if (test.fg !== undefined && !test.fg.has(fg)) return false;
  if (test.notFg !== undefined && test.notFg.has(fg)) return false;
  if (test.bg !== undefined && !test.bg.has(style.bg ?? 'default')) return false;
  return true;
}

/** The style of each character that is not a space, in order. */
function inkStyles(line: StyledLine): CellStyle[] {
  const out: CellStyle[] = [];
  for (const span of line.spans) {
    for (let i = span.from; i < span.to; i++) {
      if (!/\s/u.test(line.text[i] ?? ' ')) out.push(span);
    }
  }
  return out;
}

function lineFits(line: StyledLine, test: CompiledLine): boolean {
  // A continuation has no independent meaning, even when its text happens
  // to look like a turn, question, composer, answer or reasoning start.
  if (line.wrapped) return false;
  if (test.text !== undefined && !test.text.test(line.text)) return false;
  if (test.lead === undefined && test.body === undefined && test.word === undefined) return true;
  if (test.lead !== undefined && test.body === undefined && test.word === undefined) {
    const first = line.text.search(/\S/u);
    const style = line.spans.find(span => span.from <= first && span.to > first);
    return style !== undefined && styleFits(style, test.lead);
  }
  const ink = inkStyles(line);
  if (ink.length === 0) return false;
  if (test.lead !== undefined && !styleFits(ink[0]!, test.lead)) return false;
  if (test.word !== undefined && (ink.length < 2 || !styleFits(ink[1]!, test.word))) return false;
  if (test.body !== undefined) {
    const body = ink.slice(1);
    if (body.length === 0 || !body.every((style) => styleFits(style, test.body!))) return false;
  }
  return true;
}

/**
 * Whether a line holds nothing of the transcript: blank, or blank once the
 * signature's `tidy` has taken away what is drawn beside the text (a side
 * panel, a scrollbar).
 */
const blank = (line: StyledLine | undefined, tidy?: RegExp): boolean =>
  line === undefined || (tidy === undefined ? line.text : line.text.replace(tidy, '')).trim() === '';

/** The end (exclusive) of the block that starts at `at`, stopping at `limit`. */
function blockEnd(
  lines: readonly StyledLine[],
  at: number,
  block: CompiledBlock,
  limit: number,
  tidy?: RegExp,
  claimed?: ReadonlySet<number> | null,
): number {
  let end = at + 1;
  let i = at + 1;
  while (i < limit) {
    if (lines[i]!.wrapped) {
      i++;
      end = i;
      continue;
    }
    if (block.continues === undefined) break;
    // A line a question on screen claims for itself is never part of a
    // block: the block ends before it rather than running over it.
    if (claimed?.has(i)) break;
    const line = lines[i]!;
    if (!blank(line, tidy) && lineFits(line, block.continues)) {
      i++;
      end = i;
      continue;
    }
    if (blank(line, tidy)) {
      // A blank line stays inside the block only if the block carries on after it.
      let next = i;
      while (next < limit && blank(lines[next], tidy)) next++;
      if (next < limit && lineFits(lines[next]!, block.continues)) {
        i = next;
        continue;
      }
    }
    break;
  }
  return end;
}

/** Run `body` under the budget; a signature that overruns is set aside. */
function guarded<T>(signature: CompiledSignature, body: () => T): T | null {
  try {
    return withSignatureBudget(signature.name, body);
  } catch (error) {
    if (!(error instanceof RegexBudgetError)) throw error;
    // Reported each time it trips: a person reading daemon.log sees whether
    // a signature keeps running long or tripped once under load.
    signature.overBudgetAt = Date.now();
    const context = daemonReadings.getStore();
    if (context) context.overBudget('agent', signature.name, signature.builtIn);
    else reportOverBudget(signature.name, signature.builtIn);
    return null;
  }
}

/** The first and last composer rows and the first row of chrome above them. */
function composerAt(lines: readonly StyledLine[], signature: CompiledSignature) {
  const { composer: composerRule, composerSpan } = moduleFor(signature.name)?.readingRules ?? {};
  const span = composerSpan?.(lines.map(line => line.text));
  if (composerSpan && !span) return null;
  for (let i = span?.[0] ?? lines.length - 1; i >= 0; i--) {
    const candidate = lines[i]!;
    if (!span && !(composerRule === undefined ? lineFits(candidate, signature.composer) :
      composerRule(lines, i, signature, readingContext))) continue;
    // Reasoning is never drawn below the composer. A line with reasoning under
    // it is the echo of the person's prompt, taken for the composer while a
    // dialog stands in its place: no composer is found, so the filter reads
    // the whole screen and a result is refused.
    const end = span?.[1] ?? i;
    for (let j = end + 1; j < lines.length; j++) {
      if (signature.reasoning.some((block) => lineFits(lines[j]!, block.start))) return null;
    }
    let top = i;
    while (top > 0) {
      const above = lines[top - 1]!;
      if (!blank(above, signature.tidy) && !signature.chrome.some((test) => lineFits(above, test))) break;
      top--;
    }
    return { line: i, chrome: top, end };
  }
  return null;
}

/**
 * Whether every row of `[first, last]` sits inside one reasoning block that
 * began above `first`. The block scan here ignores claims: this is what
 * decides whether a claim is made at all.
 */
function enclosedByReasoning(
  lines: readonly StyledLine[],
  signature: CompiledSignature,
  first: number,
  last: number,
): boolean {
  const composer = composerAt(lines, signature);
  const limit = composer?.line ?? lines.length;
  return reasoningRanges(lines, signature, limit).some(([from, to]) => from < first && last < to);
}

/**
 * The rows a question on screen claims for itself: the prompt detection's
 * own rows (`promptDetector.ts`), and the rows of nothing but border beside
 * them, which belong to the question's box. A filter that hides reasoning
 * must never hide a question, so a hidden block is cut at the first of
 * these rows and never starts on one. Null when no question is on screen,
 * so the block scan below runs as before.
 *
 * A detection whose only signal is a question with nothing below it is not
 * claimed when that whole span sits inside a reasoning block that began
 * above the question: a numbered list the reasoning drew, on a screen that
 * happens to end there, is not a question the program is waiting on. A line
 * that begins a reasoning block between the question and the last option
 * stays reasoning too.
 */
function claimedRows(
  lines: readonly StyledLine[],
  signature: CompiledSignature,
  prompt: DetectedPrompt | null,
): ReadonlySet<number> | null {
  if (prompt?.basis === 'question' && enclosedByReasoning(lines, signature, ...prompt.rows)) return null;
  const claim = moduleFor(signature.name)?.readingRules?.claimPromptRows?.(lines, prompt);
  const bounds = prompt?.rows ?? claim;
  if (!bounds) return null;
  const [first, last] = bounds;
  let [top, bottom] = claim ?? bounds;
  if (!claim) {
    while (top > 0 && BORDER_ROW.test(lines[top - 1]!.text)) top--;
    while (bottom + 1 < lines.length && BORDER_ROW.test(lines[bottom + 1]!.text)) bottom++;
  }
  const rows = new Set<number>();
  for (let i = top; i <= bottom; i++) {
    // A one-line reasoning summary drawn between the question and the last
    // option is still reasoning. A start that also continues (the bar a
    // command is written on) is the prompt's own text, and stays.
    const summary = signature.reasoning.some(
      (block) => block.continues === undefined && lineFits(lines[i]!, block.start),
    );
    if (i > first && i < last && summary) continue;
    rows.add(i);
  }
  // A question keeps its own wrapped continuation rows. A continuation
  // cannot be claimed independently of the physical row above it.
  for (let i = top; i <= bottom; i++) {
    if (!rows.has(i)) continue;
    for (let j = i + 1; j < lines.length && lines[j]!.wrapped; j++) rows.add(j);
  }
  return rows;
}

function barReader(signature: CompiledSignature): boolean {
  return signature.builtIn && (signature.name === 'opencode' || signature.name === 'mimo');
}

/** `[from, to)` ranges of reasoning above `limit`. */
function reasoningRanges(
  lines: readonly StyledLine[],
  signature: CompiledSignature,
  limit: number,
  claimed?: ReadonlySet<number> | null,
  firstVisible = 0,
): [number, number][] {
  const rules = signature.builtIn ? moduleFor(signature.name)?.readingRules : undefined;
  if (rules?.hiddenRanges) return rules.hiddenRanges(lines, limit, firstVisible);
  const transcript = rules?.reasoningRows?.(lines);
  const ranges: [number, number][] = [];
  let i = 0;
  // A leading continuation can have lost its parent. On the two bar
  // interfaces a question can replace the editor and fill every row.
  // A whole screen of wrap flags alone cannot identify a thought there.
  if (signature.reasoning.length > 0) {
    while (i < limit && lines[i]!.wrapped) i++;
    if (i > 0 && (i < limit || !barReader(signature))) ranges.push([0, i]);
  }
  while (i < limit) {
    // A control quoted inside a known transcript cannot claim a prompt.
    if (transcript?.has(i)) {
      const start = i++;
      while (i < limit && (transcript.has(i) || lines[i]!.wrapped)) i++;
      ranges.push([start, i]);
      continue;
    }
    if (claimed?.has(i)) {
      i++;
      continue;
    }
    const block = signature.reasoning.find((b) => lineFits(lines[i]!, b.start));
    if (block === undefined) {
      i++;
      continue;
    }
    const end = blockEnd(lines, i, block, limit, signature.tidy, claimed);
    ranges.push([i, end]);
    i = end;
  }
  return ranges;
}

/** What `hideReasoning` gives back: the lines kept, where each came from, and how much went. */
export interface FilteredLines {
  lines: string[];
  /** For each kept line, its index in the input; a marker line has its block's first index. */
  rows: number[];
  /** Which kept lines are markers standing in for a hidden block. */
  markers: boolean[];
  hiddenLines: number;
  hiddenBlocks: number;
}

/** The line that stands in for a hidden block. */
export function hiddenMarker(count: number): string {
  return `[reasoning hidden: ${String(count)} line${count === 1 ? '' : 's'}]`;
}

/** Claude's panel is separate from the transcript even with a configured signature.
 * A replacement OpenCode or MiMo composer need not share the built-in sidebar. */
function contentRegion(lines: readonly StyledLine[], signature: CompiledSignature, viewportRows?: number) {
  const crop = moduleFor(signature.name)?.readingRules?.contentRegion;
  if (crop === withoutClaudePanel) return withoutClaudePanel(lines, viewportRows);
  return signature.builtIn && crop ? crop(lines) : lines;
}

/** Only the physical viewport can prove a split. Scrollback above it can
 * come from a different layout, and a short tail may omit the editor. */
function transcript(lines: readonly StyledLine[], signature: CompiledSignature, first: number) {
  const panel = signature.name === 'grok' && grokPanel(lines.map(line => line.text), first);
  return panel ? { lines: lines.map(panel.styled), left: panel.width } : { lines, left: 0 };
}

/** Source styles, cursor offset and filtered text for the same drawing. */
export function filteredView(view: { lines: readonly StyledLine[]; firstVisible: number },
  signature: CompiledSignature, viewportRows?: number) {
  const { firstVisible } = view;
  const first = viewportRows === undefined ? firstVisible : Math.max(0, view.lines.length - viewportRows);
  const pane = transcript(view.lines, signature, first);
  return { ...pane, firstVisible, filtered: filterLines(pane.lines, signature, firstVisible) };
}

/**
 * The lines from `firstVisible` on, with every reasoning block above the
 * composer replaced by one marker line. The lines before `firstVisible` are
 * context only: a block whose first line is among them is still recognised
 * where it carries on into what is returned. `rows` count from
 * `firstVisible`. Null when the signature was set aside for running past its
 * time budget, which the caller must treat as "cannot filter".
 */
export function hideReasoning(
  lines: readonly StyledLine[],
  signature: CompiledSignature,
  firstVisible = 0,
): FilteredLines | null {
  return filteredView({ lines, firstVisible }, signature).filtered;
}

/** A full-width repaint can join Muse's whole input frame to the thought
 * above it. Allow at most one hint row between the last choice and the
 * bottom rule, then up to two physical rows for the status and only blanks
 * after that. An input box below the frame or text beyond those two rows
 * keeps a quotation hidden. A quoted frame that ends the screen this way
 * looks identical to a live one, so we treat it as live. */
function wrappedMuseMenu(lines: readonly StyledLine[]) {
  if (!lines.some(line => line.wrapped && voiceFrame.top(line.text))) return;
  const prompt = detectPrompt(lines.map(line => line.text).join('\n'), 'muse', undefined, lines);
  if (prompt?.basis !== 'marker' || !prompt.notice || prompt.selectedOption === undefined) return;
  const [question, last] = prompt.rows;
  const top = question - 1;
  if (!lines[top]?.wrapped || !voiceFrame.top(lines[top].text)) return;
  const tail = lines.slice(last + 1);
  if (tail.some(line => voiceFrame.marker.test(line.text) || voiceFrame.top(line.text))) return;
  const hintRows = tail.findIndex(line => voiceFrame.bottom(line.text));
  if (hintRows < 0 || hintRows > 1) return;
  const bottom = last + 1 + hintRows;
  if (lines.slice(bottom + 3).some(line => !blank(line))) return;
  return { top, end: bottom + 1 };
}

function filterLines(lines: readonly StyledLine[], signature: CompiledSignature, firstVisible: number): FilteredLines | null {
  lines = contentRegion(lines, signature);
  // Outside the signature's budget, so the two never nest. A signature with
  // no reasoning rules can hide nothing, so the detector is not run. Dialog
  // signatures are the only patterns the detector times (`dialogs.ts`); its
  // own patterns are not.
  const detected =
    signature.reasoning.length === 0 ? null : detectPrompt(lines.map((line) => line.wrapped ? '' : line.text).join('\n'), signature.name);
  const menu = signature.builtIn && signature.name === 'muse' ? wrappedMuseMenu(lines) : undefined;
  return guarded(signature, () => {
    const claimed = claimedRows(lines, signature, detected);
    // Everything above the composer's own line, the chrome over it included:
    // a spinner there can carry the model's words about what it is thinking.
    const framed = signature.builtIn && moduleFor(signature.name)?.readingRules?.composerFrame;
    const composer = framed ? null : composerAt(lines, signature);
    // Above Voice the choices can carry the wrap flag of a preceding
    // reasoning line. Stop before the first physical choice in that case.
    const list = composer && signature.builtIn && signature.name === 'muse'
      ? museCommandList(lines.map(line => line.text), lines) : undefined;
    const limit = list && list.first === composer?.line ? Math.min(list.start, list.first) : composer?.line ?? lines.length;
    const ranges = reasoningRanges(lines, signature, limit, claimed, firstVisible);
    const out: FilteredLines = { lines: [], rows: [], markers: [], hiddenLines: 0, hiddenBlocks: 0 };
    const keep = (i: number): void => {
      out.lines.push(lines[i]!.text);
      out.rows.push(i - firstVisible);
      out.markers.push(false);
    };
    let next = firstVisible;
    const hide = (from: number, to: number) => {
      const start = Math.max(from, firstVisible);
      if (to <= start) return;
      for (let i = next; i < start; i++) keep(i);
      out.lines.push(hiddenMarker(to - start));
      out.rows.push(start - firstVisible);
      out.markers.push(true);
      out.hiddenLines += to - start;
      out.hiddenBlocks++;
      next = to;
    };
    // Cut only the verified rows out of either a leading continuation or
    // a thought with a known parent. A wrap after the menu stays hidden.
    for (const [from, to] of ranges) {
      if (menu && from < menu.end && menu.top < to) {
        hide(from, menu.top);
        hide(menu.end, to);
      } else hide(from, to);
    }
    for (let i = next; i < lines.length; i++) keep(i);
    return out;
  });
}

/** What the CLI and the MCP tool say when there is no result to give. */
export function resultRefusal(reason: string): string {
  switch (reason) {
    case 'busy':
      return 'No result yet: the agent is still working on its turn.';
    case 'no-answer':
      return "No result: nothing below the latest prompt reads as the agent's answer.";
    case 'no-composer':
      return (
        "No result: the agent's composer is not on screen (a dialog, another view, or a " +
        'program still starting), so its turn cannot be read.'
      );
    case 'over-budget':
      return 'No result: the signature ran past the regular-expression time budget and was set aside for a minute.';
    case 'unfinished':
      return (
        'No result: the latest turn has no closing line, so it has not finished (it was ' +
        'interrupted, or ended without an answer).'
      );
    case 'prompt-typed':
      return 'No result: the composer holds a prompt that has not been sent, so the latest turn is about to change.';
    default:
      return 'No result.';
  }
}

/** What `terminal_result` gives back. */
export type AgentResult =
  | {
      found: true;
      /** The answer that ends the latest turn, as drawn. */
      answer: string[];
      /** The closing summary for this answer, when the program draws one. */
      trailer: string[];
      /** The status lines under the composer. */
      status: string[];
      /** The echo of the prompt the answer follows, so a caller can check it is the one it sent. */
      prompt: string | null;
    }
  | {
      found: false;
      reason: 'busy' | 'no-composer' | 'no-answer' | 'over-budget' | 'unfinished' | 'prompt-typed';
      /** The status lines under the composer, when there is one. */
      status: string[];
    };

/**
 * The answer that ends the latest turn. It has to start below the latest
 * prompt the person typed, sit above the composer, and lie outside every
 * reasoning block; nothing else is ever returned in its place.
 */
export function latestResult(lines: readonly StyledLine[], signature: CompiledSignature, viewportRows?: number): AgentResult {
  const rules = moduleFor(signature.name)?.readingRules;
  lines = transcript(lines, signature, Math.max(0, lines.length - (viewportRows ?? lines.length))).lines;
  lines = signature.builtIn && rules?.resultRegion ? rules.resultRegion(lines) : contentRegion(lines, signature, viewportRows);
  const result = guarded<AgentResult>(signature, () => {
    const tidy = (text: string): string =>
      (signature.tidy === undefined ? text : text.replace(signature.tidy, '')).replace(/\s+$/u, '');
    const bar = barReader(signature);
    if (bar) {
      const rows = lines.map(line => line.text);
      const oldBar = barFrame({ rows, styled: lines }, signature.name);
      const later = oldBar && laterCompletedReply(rows, oldBar.foot, signature.trailer?.text);
      if (later) {
        const status = lines.slice(later.footer + 1).filter(line => !blank(line)).map(line => line.text);
        if (!lineFits(lines[later.first]!, signature.answer.start) ||
            (signature.trailer && !lineFits(lines[later.footer]!, signature.trailer))) {
          return { found: false, reason: 'no-answer', status };
        }
        let first = later.first;
        while (first > oldBar.foot + 2) {
          let above = first - 1;
          while (above > oldBar.foot + 1 && blank(lines[above])) above--;
          if (above <= oldBar.foot + 1 || !lineFits(lines[above]!, signature.answer.start)) break;
          first = above;
        }
        return { found: true, answer: lines.slice(first, later.footer).map(line => tidy(line.text)),
          trailer: [tidy(lines[later.footer]!.text)], status, prompt: null };
      }
    }
    const editor = signature.builtIn && signature.name === 'claude' ? claudeEditorFrame(lines.map(l => l.text)) : undefined;
    const readFrame = signature.builtIn ? rules?.composerFrame : undefined;
    const frame = readFrame?.(lines);
    const bounds = editor ?? frame;
    const composer = bounds ? { line: bounds.first, chrome: bounds.top, end: bounds.bottom } :
      readFrame ? null : composerAt(lines, signature);
    if (!composer) {
      const busy = rules?.busyWithoutComposer === true && lines.some((line) =>
        signature.busy.some((test) => lineFits(line, test)));
      return { found: false, reason: busy ? 'busy' : 'no-composer', status: [] };
    }
    // Muse can wrap the draft off the Voice rule and change its ink as
    // the command becomes exact. Its completions still belong to the input.
    const list = signature.builtIn && signature.name === 'muse' && lines[composer.line]!.text.startsWith('❯ /')
      ? museCommandList(lines.map(line => line.text), lines) : undefined;
    const completing = list?.first === composer.line;
    const status = lines
      .slice(completing ? list.after : composer.end + 1, frame && composer.end + 2)
      .filter((line) => !blank(line) && !(signature.frame !== undefined && lineFits(line, signature.frame)))
      .map((line) => line.text);
    // A fresh or failed turn has an editor but no completed answer to search.
    const answerEnd = frame ? frame.summary ?? 0 : composer.chrome;
    let turnStart = 0;
    let prompt: string | null = null;
    if (signature.turn !== undefined) {
      for (let i = answerEnd - 1; i >= 0; i--) {
        if (lineFits(lines[i]!, signature.turn)) {
          turnStart = i + 1;
          prompt = bar ? barPrompt(lines, i, tidy) : lines[i]!.text.replace(/\s+$/u, '');
          break;
        }
      }
    }
    // A spinner can be drawn in the latest turn or the chrome under it;
    // a stale copy in the scrollback above says nothing.
    if (frame?.busy ?? turnBusy(lines, signature, turnStart, composer.chrome)) return { found: false, reason: 'busy', status };
    if (completing) return { found: false, reason: 'prompt-typed', status };
    if (editor) {
      if (claudeEditorContent(lines, composer.line, composer.end) === 'draft')
        return { found: false, reason: 'prompt-typed', status };
    } else if (signature.typed !== undefined) {
      for (let i = composer.chrome; i <= composer.line; i++) {
        if (lineFits(lines[i]!, signature.typed)) return { found: false, reason: 'prompt-typed', status };
      }
    }
    if (frame && frame.summary === undefined) return { found: false, reason: 'no-answer', status };
    const ranges = reasoningRanges(lines, signature, answerEnd);
    const inReasoning = (i: number): boolean => ranges.some(([from, to]) => i >= from && i < to);
    const floor = signature.builtIn ? rules?.answerFloor?.(lines, answerEnd) : undefined;
    const answerFloor = Math.max(turnStart, floor ?? turnStart);
    let start = -1;
    for (let i = answerEnd - 1; i >= answerFloor; i--) {
      if (!inReasoning(i) && lineFits(lines[i]!, signature.answer.start)) {
        start = i;
        break;
      }
    }
    if (start === -1) return { found: false, reason: 'no-answer', status };
    let end = blockEnd(lines, start, signature.answer, answerEnd, signature.tidy);
    if (signature.answer.upward) {
      for (;;) {
        let above = start - 1;
        while (above >= answerFloor && blank(lines[above], signature.tidy)) above--;
        // Judge the previous paragraph at its first physical row. Its last
        // wrapped row cannot independently identify an answer.
        while (above >= answerFloor && lines[above]!.wrapped && !inReasoning(above)) above--;
        if (above < answerFloor || inReasoning(above) || !lineFits(lines[above]!, signature.answer.start)) break;
        start = above;
      }
    }
    const firstReasoningAfter = ranges.find(([from]) => from > start);
    if (firstReasoningAfter !== undefined) end = Math.min(end, firstReasoningAfter[0]);
    // In Claude's framed view the blank separator before the summary can
    // itself carry a wrap flag, even after a one-word reply.
    if (editor) while (end > start && lines[end - 1]!.wrapped && blank(lines[end - 1])) end--;
    const trailer: string[] = [];
    if (frame?.summary !== undefined) trailer.push(tidy(lines[frame.summary]!.text));
    else if (signature.trailer !== undefined) {
      for (let i = end; i < composer.chrome; i++) {
        if (lineFits(lines[i]!, signature.trailer)) trailer.push(tidy(lines[i]!.text));
      }
      const before = signature.builtIn && prompt !== null && trailer.length === 0 && rules?.trailerBeforeAnswer;
      if (before) {
        let above = start - 1;
        while (above >= answerFloor && blank(lines[above], signature.tidy)) above--;
        if (above >= answerFloor && lineFits(lines[above]!, signature.trailer) && before(lines[above]!)) {
          trailer.push(tidy(lines[above]!.text));
        }
      }
    }
    if (signature.requireTrailer && trailer.length === 0) return { found: false, reason: 'unfinished', status };
    const answer = lines.slice(start, end);
    return { found: true, answer: bar ? barText(answer, tidy) : answer.map(line => tidy(line.text)), trailer, status, prompt };
  });
  return result ?? { found: false, reason: 'over-budget', status: [] };
}

const readingContext = { matches: lineFits, ink: inkStyles, ranges: reasoningRanges };

/** Shared turn boundary and busy rules for result reading and stall detection. */
function turnBusy(lines: readonly StyledLine[], signature: CompiledSignature, turnStart: number, chrome: number): boolean {
  const rule = moduleFor(signature.name)?.readingRules?.busy;
  return rule === undefined
    ? signature.busy.some(test => lines.slice(turnStart).some(line => lineFits(line, test)))
    : rule(lines, turnStart, chrome, signature, readingContext);
}

export interface StallCandidate {
  reason: string;
  description: string;
  /** Internal identity only, never part of a public stall state. */
  identity: string;
  /** Refusal and footer without the user turn, for bounded revalidation. */
  blockIdentity: string;
}

/** The visible shape qualifies, but its user-turn context is unavailable. */
export interface InconclusiveStall { inconclusive: true; blockIdentity: string }
export type StallValidation = StallCandidate | InconclusiveStall | null;

export const STALL_SETTLE_MS = 1000;

/** The same candidate must survive settling; input suppresses old refusal screens. */
export class StallTracker {
  private candidate: StallCandidate | null = null;
  private since = 0;
  private observedAt = 0;
  ageMs(): number { return Math.max(0, performance.now() - this.observedAt); }
  private suppressed: string | null = null;
  private state: StallState | undefined;

  /** A candidate has been recognised and may still be settling. */
  get tracking(): boolean { return this.candidate !== null; }

  /** Includes a recognised candidate that has not yet settled. */
  get reason(): string | undefined { return this.candidate?.reason ?? this.state?.reason; }

  matchesBlock(candidate: StallValidation): boolean {
    return candidate !== null && this.candidate?.blockIdentity === candidate.blockIdentity;
  }

  /** Changed rendered content ends this observation, without undoing input suppression. */
  invalidate(): void {
    this.candidate = null;
    this.state = undefined;
  }

  noteInput(): void {
    if (this.reason === 'server-lost') return;
    this.suppressed = this.candidate?.blockIdentity ?? this.suppressed;
    this.candidate = null;
    this.state = undefined;
  }

  observe(candidate: StallValidation, now = Date.now()): StallState | undefined {
    // Discovery needs the complete user turn. Once established, its text is
    // layout-sensitive: only the validated refusal and footer identify it.
    // Input suppression uses that same block across user-text redraws.
    if (this.state !== undefined && this.matchesBlock(candidate)) return this.state;
    if (candidate !== null && 'inconclusive' in candidate) {
      // Missing context cannot discover or finish settling a new refusal.
      this.invalidate();
      return undefined;
    }
    if (candidate === null) this.suppressed = null;
    if (candidate === null || candidate.blockIdentity === this.suppressed) {
      this.candidate = null;
      this.state = undefined;
      return undefined;
    }
    if (this.candidate?.identity !== candidate.identity) {
      this.candidate = candidate;
      this.since = now;
      this.observedAt = performance.now();
      this.state = undefined;
    }
    if (now - this.since >= STALL_SETTLE_MS) {
      this.state ??= { reason: candidate.reason, description: candidate.description, since: new Date(this.since).toISOString() };
    }
    return this.state;
  }

  remaining(now = Date.now()): number | null {
    return this.candidate === null || this.state !== undefined ? null : Math.max(1, this.since + STALL_SETTLE_MS - now);
  }
}

const compiledStalls = new WeakMap<StallSignature, {
  before: CompiledLine; rows: CompiledLine[]; footer: CompiledLine; composer: CompiledLine; composerStatus?: CompiledLine; chrome: CompiledLine[]; idle: CompiledLine[]; idleClipped?: CompiledLine; bottom: CompiledLine[];
}>();

function stallTests(shape: StallSignature) {
  let tests = compiledStalls.get(shape);
  if (tests === undefined) {
    tests = {
      before: compileLine(shape.before, 'stall.before'),
      rows: shape.rows.map(row => compileLine(row, 'stall.rows')),
      footer: compileLine(shape.footer, 'stall.footer'),
      composer: compileLine(shape.composer, 'stall.composer'),
      composerStatus: shape.composerStatus === undefined ? undefined : compileLine(shape.composerStatus, 'stall.composerStatus'),
      chrome: shape.chrome.map(row => compileLine(row, 'stall.chrome')),
      idle: shape.idle.map(row => compileLine(row, 'stall.idle')),
      idleClipped: shape.idleClipped === undefined ? undefined : compileLine(shape.idleClipped.row, 'stall.idleClipped'),
      bottom: shape.bottom.map(row => compileLine(row, 'stall.bottom')),
    };
    compiledStalls.set(shape, tests);
  }
  return tests;
}

/** A wrapped control first has to establish its own row. Once the frame
 * is known, require the control at its particular position below the edge. */
function stallControl(shape: StallSignature, line: StyledLine, index?: number): boolean {
  const tests = stallTests(shape).bottom;
  const text = shape.bottomText?.(line.text) ?? line.text;
  if (index === undefined) return tests.some(test => test.text?.test(text));
  const test = tests[index];
  return test !== undefined && lineFits(text === line.text ? line : { ...line, text }, test);
}

/** Cheap viewport comparison; cursor, styles and known controls are not output. */
function stallScreenFrame(lines: readonly string[], shapes: readonly StallSignature[]): { content: string; footer: number } {
  const framed = stallRegion(lines, shapes);
  const composer = stallComposer(framed, shapes);
  let footer = (composer?.chrome ?? 0) - 1;
  while (footer >= 0 && blank(framed[footer])) footer--;
  const content = framed.map((row, index) => {
    let line = row.text;
    for (const shape of shapes) {
      if (index === footer && shape.cosmetic !== undefined) line = line.replace(shape.cosmetic, '$1');
    }
    return line.trimEnd();
  }).join('\n').trimEnd();
  return { content, footer: framed.length === lines.length ? footer : -1 };
}

export function stallScreenContent(lines: readonly string[], shapes: readonly StallSignature[]): string {
  return stallScreenFrame(lines, shapes).content;
}

/** Cache physical semantic rows; a repaint usually changes only a control. */
export class StallScreenCache {
  private lines: string[] = [];
  private shapes: readonly StallSignature[] | undefined;
  private footer = -1;
  private semantic = '';

  content(lines: readonly string[], shapes: readonly StallSignature[]): string {
    if (shapes === this.shapes && lines.length === this.lines.length) {
      let changed = -1;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i] === this.lines[i]) continue;
        if (changed !== -1) { changed = -2; break; }
        changed = i;
      }
      if (changed === -1) return this.semantic;
      if (changed >= 0 && changed === this.footer) {
        const normalise = (line: string) => {
          for (const shape of shapes) line = line.replace(shape.cosmetic ?? /$^/u, '$1');
          return line.trimEnd();
        };
        // The composer, its gutter run and any panel dividers are unchanged.
        // Only a control on the already framed footer may skip that walk.
        // All other row changes, including a moved footer, re-establish it.
        if (normalise(lines[changed]!) === normalise(this.lines[changed]!)) {
          this.lines[changed] = lines[changed]!;
          return this.semantic;
        }
      }
    }
    const frame = stallScreenFrame(lines, shapes);
    this.lines = [...lines];
    this.shapes = shapes;
    this.footer = frame.footer;
    this.semantic = frame.content;
    return this.semantic;
  }
}

function stallRegion(lines: readonly (string | StyledLine)[], shapes: readonly StallSignature[]): readonly StyledLine[] {
  let rows: readonly StyledLine[] = lines.map(line => typeof line === 'string' ? { text: line, spans: [] } : line);
  const applied = new Set<StallSignature['contentRegion']>();
  for (const shape of shapes) {
    if (shape.contentRegion !== undefined && !applied.has(shape.contentRegion)) {
      rows = shape.contentRegion(rows);
      applied.add(shape.contentRegion);
    }
  }
  return rows;
}

function stallComposer(lines: readonly StyledLine[], shapes: readonly StallSignature[], partial = false): { line: number; chrome: number } | null {
  for (let line = lines.length - 1; line >= 0; line--) {
    const complete = shapes.some(shape => shape.overlay === undefined && lineFits(lines[line]!, stallTests(shape).composer));
    // A native redraw may replace the closing edge with one gutter row. The
    // independently styled mode row and preceding input gutter still establish
    // ownership, but never prove a complete composer for discovery.
    if (!complete && !(partial && line > 1 && shapes.some(shape => {
      if (shape.overlay !== undefined) return false;
      const tests = stallTests(shape);
      return tests.composerStatus !== undefined && lineFits(lines[line - 1]!, tests.composerStatus) &&
        tests.chrome.some(test => lineFits(lines[line - 2]!, test)) &&
        (blank(lines[line]) || tests.chrome.some(test => lineFits(lines[line]!, test)));
    }))) continue;
    let chrome = line;
    // Use the owning module's reading walk, with no broad tidy expression.
    while (chrome > 0 && (blank(lines[chrome - 1]) ||
      shapes.some(shape => shape.overlay === undefined && stallTests(shape).chrome.some(test => {
        const above = lines[chrome - 1]!;
        // Unstyled rows serve only the cosmetic cache and suggestion hint.
        // Validation and transcript ownership always supply gutter ink.
        return lineFits(above, above.spans.length === 0 ? { text: test.text } : test);
      })))) chrome--;
    return { line, chrome };
  }
  return null;
}

/**
 * Cheap evidence of new transcript text, using the module's presentation rules.
 * Text that could be idle chrome is left for styled validation, never accepted
 * as proof of an idle composer here. The caller supplies joined terminal wraps.
 */
export function stallTranscriptContent(lines: readonly (string | StyledLine)[], shapes: readonly StallSignature[], signature?: CompiledSignature): string {
  const content = stallRegion(lines, shapes);
  // The modal owns the busy screen beneath it. Its animated title is not new
  // transcript output; loss of the modal is checked on the next frame.
  if (shapes.some(shape => shape.overlay !== undefined && content.some(line => stallMarker(line.text, shape)))) return '';
  const composer = stallComposer(content, shapes, true);
  const omitted = new Set<number>();
  const limit = composer?.chrome ?? content.length;
  let turnStart = 0;
  if (signature?.turn !== undefined) for (let i = limit - 1; i >= 0; i--) {
    if (lineFits(content[i]!, signature.turn)) { turnStart = i + 1; break; }
  }
  for (const shape of shapes) {
    if (shape.overlay !== undefined) continue;
    const tests = stallTests(shape);
    // Only the error-ink gutter run immediately before the completed footer
    // owns these rows. The same words elsewhere remain transcript output.
    let footer = limit - 1;
    while (footer >= turnStart && blank(content[footer])) footer--;
    let end = footer;
    let completed = false;
    if (footer >= turnStart) {
      const text = content[footer]!.text.replace(shape.cosmetic ?? /$^/u, '$1');
      if (tests.footer.text?.test(text)) {
        completed = true;
        omitted.add(footer);
        end--;
      }
    }
    while (end >= turnStart && blank(content[end])) end--;
    let start = end;
    const lead = tests.rows[0]?.lead;
    while (start >= turnStart) {
      const row = content[start]!;
      if (row.text.trim() !== '' && !(lead !== undefined && lineFits(row, { text: signature?.chrome[0]?.text, lead }))) break;
      start--;
    }
    if (start < end) {
      for (let i = start + 1; i <= end; i++) omitted.add(i);
      // The gutter still owns its block when the footer is temporarily gone.
      // Its introduction is the preceding paragraph, not a phrase elsewhere.
      if (start >= turnStart) omitted.add(start);
    } else if (completed && end >= turnStart && footer - end - 1 >= tests.rows.length &&
      lineFits(content[end]!, tests.before)) {
      // Erasure can leave the introduction above the now-empty error slots.
      // The completed footer and those module-sized slots retain ownership;
      // full validation still confirms the missing ink. A new paragraph after
      // a surviving error block leaves that block in the comparison and clears.
      omitted.add(end);
    }
    if (composer !== null) {
      for (let i = composer.chrome; i <= composer.line; i++) {
        const row = content[i]!;
        // Suggestion ink belongs to the framed input row, including its
        // terminal wraps. Physical-row text equality cannot establish that.
        const presentation = tests.idle.some(test => test.body !== undefined &&
          lineFits(row, { lead: test.lead, body: test.body }));
        if (tests.idle.some(test => test.text?.test(row.text)) || presentation || blank(row)) omitted.add(i);
      }
      for (let n = 0; n < tests.bottom.length; n++) {
        const i = composer.line + 1 + n;
        if (content[i] !== undefined && stallControl(shape, content[i], n)) omitted.add(i);
      }
    }
  }
  return content.slice(turnStart).filter((_, index) => !omitted.has(index + turnStart))
    .map(line => line.text.trimEnd()).filter(text => text !== '').join('\n');
}

/** A clipped viewport cannot prove that a changed transcript is new output. */
export function stallTurnVisible(lines: readonly StyledLine[], shapes: readonly StallSignature[], signature: CompiledSignature): boolean {
  if (signature.turn === undefined) return true;
  const content = stallRegion(lines, shapes);
  const limit = stallComposer(content, shapes, true)?.chrome ?? content.length;
  return content.slice(0, limit).some(line => lineFits(line, signature.turn!));
}

/** Reject ordinary screens before styled context and prompt detection. */
export function possibleStall(lines: readonly string[], signature: CompiledSignature): boolean {
  if (setAside(signature)) return false;
  const shapes = moduleFor(signature.name)?.stalls;
  // This hint uses only module-owned marker and closing-edge rules. No
  // configured pattern runs here; full validation retains its regex budget.
  if (!shapes?.some(shape => lines.some(line => stallMarker(line, shape)))) return false;
  if (shapes.some(shape => shape.overlay !== undefined && lines.some(line => stallMarker(line, shape)))) return true;
  // Busy rules run within the turn during validation. Testing the entire
  // viewport here would also reject an ordinary user echo quoting a rule.
  return shapes.some(shape => {
    if (!lines.some(line => stallMarker(line, shape))) return false;
    // Stall closing edges are narrower than the reading composer's rule.
    const test = stallTests(shape).composer;
    return test.text !== undefined && lines.some(line => test.text!.test(line));
  });
}

function stallMarker(line: string, shape: StallSignature): boolean {
  const text = line.trimEnd();
  return typeof shape.marker.text === 'string' ? text === shape.marker.text : shape.marker.text.test(text);
}

/** Keep the physical origin for visibility, but match soft wraps as one line. */
function logicalStallLines(physical: readonly StyledLine[], shapes: readonly StallSignature[]): { lines: StyledLine[]; starts: number[] } {
  const lines: StyledLine[] = [];
  const starts: number[] = [];
  for (let i = 0; i < physical.length; i++) {
    const row = physical[i]!;
    const previous = lines.at(-1);
    // A captured full-width MiMo footer makes xterm mark subsequent, separately
    // painted interface rows as wraps. Their own styled anchors restore the
    // boundaries; ordinary wrapped transcript text is still joined.
    const frameAnchor = /^ {2}[┃╹]/u.test(row.text);
    const footerAnchor = /^ {5}▣ {2}Build · /u.test(row.text);
    const first = frameAnchor ? 2 : footerAnchor ? 5 : -1;
    const firstInk = first < 0 ? undefined : row.spans.find(span => span.from <= first && span.to > first)?.fg;
    const framed = frameAnchor && (firstInk === '#fb8147' || firstInk === '#ff8040');
    const footer = footerAnchor && firstInk === '#fb8147';
    const belowEdge = row.wrapped && previous !== undefined &&
      (/^ {2}╹▀+/u.test(previous.text) || shapes.some(shape => stallControl(shape, previous))) &&
      shapes.some(shape => stallControl(shape, row));
    const busyBelowFooter = previous !== undefined && /^ {5}▣ {2}Build · /u.test(previous.text) &&
      /^ {3}esc (?:to )?interrupt\s*$/u.test(row.text);
    const ownRow = shapes.length > 0 && (framed || footer || belowEdge || busyBelowFooter);
    if (row.wrapped && previous !== undefined && !ownRow) {
      const offset = previous.text.length + (physical[i - 1]!.wrapPadding ?? 0);
      previous.text = previous.text.padEnd(offset) + row.text;
      previous.spans.push(...row.spans.map(span => ({ ...span, from: span.from + offset, to: span.to + offset })));
    } else {
      lines.push({ ...row, ...(ownRow ? { wrapped: false } : {}), spans: [...row.spans] });
      starts.push(i);
    }
  }
  return { lines, starts };
}

/** Discovery requires the complete live-turn context. */
export function detectStall(physical: readonly StyledLine[], signature: CompiledSignature, prompt: boolean, firstVisible = 0): StallCandidate | null {
  const result = validateStall(physical, signature, prompt, firstVisible);
  return result === null || 'inconclusive' in result ? null : result;
}

/** Validate the visible shape independently of whether the turn boundary is available. */
export function validateStall(physical: readonly StyledLine[], signature: CompiledSignature, prompt: boolean, firstVisible = 0): StallValidation {
  const signatures = moduleFor(signature.name)?.stalls;
  if (signatures === undefined || setAside(signature)) return null;
  return guarded(signature, () => {
    for (const shape of signatures) {
      if (shape.overlay === undefined) continue;
      const candidate = validateOverlayStall(physical, shape, firstVisible);
      if (candidate !== null && (!prompt || candidate.reason === 'server-lost')) return candidate;
    }
    if (prompt) return null;
    if (signatures.every(shape => shape.overlay !== undefined)) return null;
    const logical = logicalStallLines(physical, signatures);
    const lines = stallRegion(logical.lines, signatures);
    const starts = logical.starts;
    const composer = stallComposer(lines, signatures);
    if (composer === null || starts[composer.line]! < firstVisible) return null;
    let turnStart = 0;
    for (let i = composer.chrome - 1; i >= 0; i--) {
      if (signature.turn !== undefined && lineFits(lines[i]!, signature.turn)) { turnStart = i + 1; break; }
    }
    let lastOutput = composer.chrome - 1;
    while (lastOutput >= turnStart && blank(lines[lastOutput])) lastOutput--;
    const completedFooter = lastOutput >= turnStart && signatures.some(shape => {
      const row = lines[lastOutput]!;
      return lineFits({ ...row, text: row.text.replace(shape.cosmetic ?? /$^/u, '$1') }, stallTests(shape).footer);
    });
    const busyInComposer = lines.slice(composer.chrome).some(line => signature.busy.some(test => lineFits(line, test)));
    if (turnBusy(lines, signature, turnStart, composer.chrome) && (!completedFooter || busyInComposer)) return null;
    for (const shape of signatures) {
      if (shape.overlay !== undefined) continue;
      const tests = stallTests(shape);
      if (!lineFits(lines[composer.line]!, tests.composer)) continue;
      if (lines.slice(composer.line + 1).some((line, index) =>
        !blank(line) && !stallControl(shape, line, index))) continue;
      const rules = moduleFor(signature.name)?.readingRules;
      const rawInput = lines.slice(composer.chrome, composer.line + 1);
      const input = rules?.inputRegion?.(rawInput, rawInput.length - 1) ?? rawInput;
      const clipped = shape.idleClipped;
      const rightEdge = stringWidth(lines[composer.line]!.text) - (clipped?.rightInset ?? 0);
      // A row cut off at the edge after a space renders without that space,
      // one cell short; it counts when the restored space completes the rule.
      const clippedAtEdge = (line: StyledLine): boolean => {
        if (!tests.idleClipped) return false;
        const width = stringWidth(line.text);
        return (width === rightEdge && lineFits(line, tests.idleClipped)) ||
          (width === rightEdge - 1 && lineFits({ ...line, text: `${line.text} ` }, tests.idleClipped));
      };
      if (input.some(line =>
        !blank(line) && !tests.idle.some(test => lineFits(line, test)) && !clippedAtEdge(line))) continue;
      let end = composer.chrome - 1;
      while (end >= turnStart && blank(lines[end])) end--;
      const footer = end < turnStart ? undefined : { ...lines[end]!,
        text: lines[end]!.text.replace(shape.cosmetic ?? /$^/u, '$1') };
      if (footer === undefined || !lineFits(footer, tests.footer)) continue;
      if (shape.clippedBody) {
        // A marker that has scrolled away cannot establish a new turn boundary.
        // Require the red block to run from the top of the available history
        // straight to the completed recovery footer.
        if (turnStart !== 0 || !lines[end]!.text.includes('↻ /recover')) continue;
        let top = end - 1;
        while (top >= 0 && blank(lines[top])) top--;
        let messages = 0;
        while (top >= 0 && /^ {2}┃(?: {3,}.*)?$/u.test(lines[top]!.text) &&
          lines[top]!.spans.some(span => span.from <= 2 && span.to > 2 && span.fg === '#fb7185' && span.bg === '#141414')) {
          if (lines[top]!.text.length > 3) messages++;
          top--;
        }
        if (top >= 0 || messages < 2 || !/^ {2}┃ {3,}.+/u.test(lines[0]!.text)) continue;
        const block = lines.slice(0, end).map(line => line.text.trim().replace(/\s+/gu, ' ')).filter(Boolean);
        const blockIdentity = JSON.stringify([shape.reason, block, footer.text.trim()]);
        return { reason: shape.reason, description: shape.description, blockIdentity, identity: blockIdentity };
      }
      let row = end - 1;
      while (row >= turnStart && blank(lines[row])) row--;
      let matches = true;
      if (shape.flexibleMessage) {
        if (row < turnStart || !lineFits(lines[row]!, tests.rows[4]!)) matches = false;
        else {
          row--;
          let messages = 0;
          let startFound = false;
          for (let checked = 0; row >= turnStart && checked < 32; checked++, row--) {
            if (row >= turnStart + 2 && lineFits(lines[row]!, tests.rows[2]!) &&
              lineFits(lines[row - 1]!, tests.rows[1]!) && lineFits(lines[row - 2]!, tests.rows[0]!)) {
              row -= 3;
              startFound = true;
              break;
            }
            if (lineFits(lines[row]!, tests.rows[3]!)) { messages++; continue; }
            if (!lineFits(lines[row]!, tests.rows[2]!)) break;
          }
          if (!startFound || messages === 0) matches = false;
        }
      } else for (let n = tests.rows.length - 1; n >= 0; n--, row--) {
        if (row < turnStart || !lineFits(lines[row]!, tests.rows[n]!)) { matches = false; break; }
      }
      if (!matches) continue;
      const errorStart = row + 1;
      while (row >= turnStart && blank(lines[row])) row--;
      const hasBefore = row >= turnStart && lineFits(lines[row]!, tests.before);
      if (!hasBefore && !shape.beforeOptional) continue;
      const blockStart = hasBefore ? row : errorStart;
      const live = rules?.liveContent?.(lines, turnStart, blockStart, readingContext);
      if (live !== true && live !== 'inconclusive') continue;
      // The same semantic identity drives both settlement and suppression.
      // Styles prove the shape above, but do not identify an occurrence.
      const semantic = (line: StyledLine): string => {
        const text = line.text;
        return (line === lines[end] ? footer.text : text).trim().replace(/\s+/gu, ' ');
      };
      const block = lines.slice(blockStart, end + 1).map(semantic).filter(Boolean);
      const blockIdentity = JSON.stringify([shape.reason, block]);
      if (live === 'inconclusive' && !(firstVisible === 0 && lines[0]?.text.startsWith('  ┃') &&
        inkStyles(lines[0])[0]?.fg === '#0a0a0a')) return { inconclusive: true as const, blockIdentity };
      return { reason: shape.reason, description: shape.description, blockIdentity,
        identity: JSON.stringify([shape.reason, turnStart > 0 ? semantic(lines[turnStart - 1]!) : '',
          block]) };
    }
    return null;
  });
}

function validateOverlayStall(lines: readonly StyledLine[], shape: StallSignature, firstVisible: number): StallCandidate | null {
  const overlay = shape.overlay;
  if (overlay === undefined || !(shape.marker.text instanceof RegExp)) return null;
  const message = compileLine(overlay.message, 'stall.overlay.message').text;
  const styleAt = (line: StyledLine, column: number) => line.spans.find(span => span.from <= column && span.to > column);
  const visibleRows = lines.length - firstVisible;
  const visibleWidth = Math.max(...lines.slice(firstVisible).map(line => stringWidth(line.text)));
  for (let i = firstVisible; i + 3 < lines.length; i++) {
    const title = lines[i]!;
    if (!shape.marker.text.test(title.text)) continue;
    if (Math.abs(i - firstVisible - (Math.floor((visibleRows + 1) / 2) + overlay.centreOffset)) > 1) continue;
    const column = title.text.indexOf('Connection lost…') - 2;
    if (column < 18 || title.text[column - 2] !== ' ' || title.text[column - 1] !== ' ') continue;
    if (Math.abs(column - 2 - (Math.floor((visibleWidth + 1) / 2) - 24)) > 2) continue;
    const detail = lines[i + 2]!;
    // The dialog gutter can remain in the blank modal row; blank background
    // cells themselves have no spans after the renderer trims the row.
    if (!/^\s*(?:┃)?$/u.test(lines[i + 1]!.text) || !message?.test(detail.text.slice(column))) continue;
    const background = overlay.background;
    if (styleAt(title, column - 2)?.bg !== background || styleAt(title, column)?.fg !== shape.marker.fg[0] ||
      styleAt(title, column)?.bg !== background || styleAt(detail, column - 2)?.bg !== background ||
      styleAt(detail, column)?.fg !== '#808080' || styleAt(detail, column)?.bg !== background) continue;
    const identity = JSON.stringify([shape.reason, 'live-overlay']);
    return { reason: shape.reason, description: shape.description, identity, blockIdentity: identity };
  }
  return null;
}
