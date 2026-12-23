import { submittingText } from '../input.js';
import type { AgentModule } from '../types.js';
import { composer, readyScreen } from './frame.js';
import { composerBlock, confirmQueued, idleMailRetryRows, inputProof, readiness } from './nudge.js';
import { incompleteMenu, prompts } from './prompts.js';
import { answerFloor, hiddenRanges, reading } from './reading.js';

export const hermes: AgentModule = {
  name: reading.name, programs: reading.programs, reading, prompts, incompleteMenu,
  readingRules: {
    composerFrame: composer,
    hiddenRanges, answerFloor,
    busyWithoutComposer: true,
  },
  input: { composerVisible: view => { const { span, busy } = inputProof(view); return busy || !!span; },
    submit: { key: '\r', auto: true, delayMs: 150, matches: data => submittingText(data) || /^ +\r$/u.test(data) } },
  nudge: { readiness, inputProof, composerBlock, confirmQueued, idleMailRetryRows, requireIdleMailEcho: true,
    queueKey: '\t', queueKeyMayRetainDraft: true },
  readiness: { readyScreen: (screen, view) => view ? readiness(view()) === 'ready' : readyScreen(screen) },
};
