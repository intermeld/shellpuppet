import { prompts } from './prompts.js';
import type { AgentModule } from '../types.js';
import { reading } from './reading.js';
import { stalls } from './stalls.js';
import { readingRules } from './readingRules.js';
import { composerBlock, idlePane, inputProof, queuedLine, readiness } from './nudge.js';
import { barPastePlaceholder, submittingText } from '../input.js';
import { matchBarBox } from '../barNudge.js';

export const mimo: AgentModule = {
  name: reading.name, programs: reading.programs, reading, prompts, stalls, readingRules,
  input: { composerVisible: view => inputProof(view).span !== undefined,
    submit: { key: '\r', auto: true, delayMs: 150, matches: submittingText, scrolls: true, pastePlaceholder: barPastePlaceholder,
      matchBox: (view, body, previous) => matchBarBox(view, body, previous, 'mimo') } },
  nudge: { readiness, composerBlock, idlePane, queuedLine, requireIdleMailEcho: true, inputProof },
  readiness: { readyText: ['ctrl+p'] },
};
