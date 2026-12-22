import type { AgentModule } from '../types.js';
import { reading } from './reading.js';
import { prompts } from './prompts.js';
import { composerSpan, ownsMailDraft, queuedLine, readAgyInput, readiness } from './nudge.js';
import { submittingText } from '../input.js';

const turn = new RegExp(reading.turn!.text!, 'u');

export const agy: AgentModule = {
  name: reading.name, programs: reading.programs, reading, prompts,
  input: { composerVisible: view => readAgyInput(view).span !== undefined,
    submit: { key: '\r', auto: true, delayMs: 150, matches: submittingText } },
  nudge: { readiness, queuedLine, inputProof: readAgyInput, ownsMailDraft, requireIdleMailEcho: 'at-caret' },
  readingRules: {
    composerSpan,
    // The welcome screen also has rows at the reply indent.
    answerFloor: (lines, limit) => lines.some((line, i) => i < limit && !line.wrapped && turn.test(line.text)) ? 0 : limit,
  },
  readiness: { readyText: ['? for shortcuts'] },
};
