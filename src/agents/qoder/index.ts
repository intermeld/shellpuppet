import { matchBox, pastePlaceholder, queuedLine, readQoderInput, readiness as nudgeReadiness } from './nudge.js';
import { prompts } from './prompts.js';
import type { AgentModule } from '../types.js';
import { reading, readingRules } from './reading.js';
import { submittingText } from '../input.js';

export const qoder: AgentModule = {
  name: reading.name, programs: reading.programs, reading, prompts,
  readingRules,
  input: { composerVisible: view => readQoderInput(view).span !== undefined,
    submit: { key: '\r', auto: true, delayMs: 150, matches: submittingText, scrolls: true, pastePlaceholder, matchBox } },
  // First paint at 22 to 23 s, accepting input at 24 s (agent-profiles.md).
  readiness: { readyText: ['Type your message'], settleMs: 2000 },
  nudge: { readiness: nudgeReadiness, inputProof: readQoderInput, queuedLine,
    requireIdleMailEcho: 'at-caret' },
};
