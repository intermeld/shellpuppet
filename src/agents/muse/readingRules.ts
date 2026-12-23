import type { ReadingRules } from '../types.js';
import { laterWidget } from '../structuralInput.js';
import { commandList, foreground } from './input.js';

export const readingRules: ReadingRules = {
  busyWithoutComposer: true,
  pendingComposer: true,
  composer: (lines, i, signature, context) => {
    const candidate = lines[i]!;
    // A full-width rule above Muse's composer can leave its row marked as a
    // continuation. The voice bar still anchors that row as the composer.
    const wrappedMuseComposer = candidate.wrapped === true &&
      signature.composer.text?.test(candidate.text) === true &&
      lines.slice(Math.max(0, i - 2), i).some((line) => /^── Voice input \(Alt\+V to start\)/.test(line.text));
    if (!context.matches(candidate, signature.composer) && !wrappedMuseComposer) return false;
    if (/^❯ \//u.test(candidate.text)) {
      const rows = lines.map(line => line.text);
      const list = commandList(rows, lines);
      if (list && i >= list.start && i < list.end) return false;
      if (list?.first === i) return !laterWidget(rows, list.after - 1);
    }
    const hasVoice = /^── Voice input \(Alt\+V to start\)/u.test(lines[i - 1]?.text ?? '');
    const bottom = lines.findIndex((line, row) => row > i && /^[─━]{10,}$/u.test(line.text));
    const draft = foreground(candidate, 2);
    if (hasVoice && bottom >= 0) {
      if (laterWidget(lines.map(line => line.text), bottom)) return false;
      return lines.slice(i + 1, bottom).every(line => line.text.trim() === '' ||
        /^ {2}\S/u.test(line.text) && context.ink(line).every(style => style.fg === draft));
    }
    // Result attribution is read-only. Older captures swallow either rule or
    // both; the missing frame still cannot authorise input through readMuseInput.
    let inComposerBody = true;
    return lines.slice(i + 1).every(line => {
      if (line.text.trim() === '') return true;
      if (/^[─━]{10,}$/u.test(line.text)) { inComposerBody = false; return true; }
      if (/· Launch overrides\s*$/u.test(line.text)) return true;
      return inComposerBody && /^ {2}\S/u.test(line.text) &&
        context.ink(line).every(style => style.fg === draft);
    });
  },
  busy: (lines, turnStart, chrome, signature, context) => {
    let lastBusy = -1;
    for (let i = lines.length - 1; i >= turnStart; i--) {
      if (signature.busy.some((test) => context.matches(lines[i]!, test))) {
        lastBusy = i;
        break;
      }
    }
    // Muse can retain an activity row above a finished answer. Only a later
    // answer before the composer makes that row historical.
    let museAnswerAfterBusy = false;
    if (lastBusy >= 0) {
      const ranges = context.ranges(lines, signature, chrome);
      const inReasoning = (i: number): boolean => ranges.some(([from, to]) => i >= from && i < to);
      museAnswerAfterBusy = lines.slice(lastBusy + 1, chrome).some((line, offset) =>
        !inReasoning(lastBusy + 1 + offset) && context.matches(line, signature.answer.start));
    }
    return lastBusy >= 0 && !museAnswerAfterBusy;
  },
};
