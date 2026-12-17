import { submittingText } from '../input.js';
import type { AgentModule } from '../types.js';
import { composer, readyScreen } from './frame.js';
import { composerBlock, confirmQueued, idleMailRetryRows, readiness } from './nudge.js';
import { incompleteMenu, prompts } from './prompts.js';
import { answerFloor, hiddenRanges, reading } from './reading.js';

export const hermes: AgentModule = {
  name: reading.name, programs: reading.programs, reading, prompts, incompleteMenu,
  readingRules: {
    composer: (lines, i, signature, context) => context.matches(lines[i]!, signature.composer) &&
      (!signature.builtIn || composer(lines)?.first === i),
    hiddenRanges, answerFloor,
    busyWithoutComposer: true,
    busy: (lines, start, _chrome, signature, context) => signature.builtIn ? !composer(lines)?.idle :
      lines.slice(start).some(line => signature.busy.some(test => context.matches(line, test))),
  },
  input: { composerVisible: view => composer(view.styled ?? []) !== undefined,
    submit: { key: '\r', auto: true, delayMs: 150, matches: data => submittingText(data) || /^ +\r$/u.test(data) } },
  nudge: { readiness, composerBlock, confirmQueued, idleMailRetryRows, queueKey: '\t', queueKeyMayRetainDraft: true },
  readiness: { readyScreen: (screen, view) => view ? readiness(view()) === 'ready' : readyScreen(screen) },
};
