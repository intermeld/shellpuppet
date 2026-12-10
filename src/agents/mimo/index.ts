import { prompts } from './prompts.js';
import type { AgentModule } from '../types.js';
import { reading } from './reading.js';
import { stalls } from './stalls.js';
import { readingRules } from './readingRules.js';
import { composerBlock, queuedLine, readiness } from './nudge.js';
import { submittingText } from '../input.js';
import { barComposerVisible } from '../barNudge.js';

export const mimo: AgentModule = {
  name: reading.name, programs: reading.programs, reading, prompts, stalls, readingRules,
  input: { composerVisible: view => barComposerVisible(view, 'tab switch mode'),
    submit: { key: '\r', auto: true, delayMs: 150, matches: submittingText } },
  nudge: { readiness, composerBlock, queuedLine, requireIdleMailEcho: true },
  readiness: { readyText: ['ctrl+p'] },
};
