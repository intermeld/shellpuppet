import { prompts } from './prompts.js';
import type { AgentModule } from '../types.js';
import { reading } from './reading.js';
import { stalls } from './stalls.js';
import { composerBlock, idlePane, matchBox, readiness } from './nudge.js';
import { submittingText } from '../input.js';
import { barComposerVisible } from '../barNudge.js';

export const opencode: AgentModule = {
  name: reading.name, programs: reading.programs, reading, prompts, stalls,
  input: { composerVisible: view => barComposerVisible(view, 'ctrl+p commands'),
    submit: { key: '\r', auto: true, delayMs: 150, matches: submittingText, matchBox } },
  nudge: { readiness, composerBlock, idlePane },
  readiness: { readyText: ['ctrl+p'] },
  env: {
    // OpenCode child-session variables: packages/opencode/src/index.ts and
    // packages/core/src/shell.ts.
    sessionMarkers: [
      'OPENCODE_TERMINAL',
      'OPENCODE',
      'OPENCODE_PID',
    ],
  },
};
