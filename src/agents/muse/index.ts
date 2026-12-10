import { readingRules } from './readingRules.js';
import { MUSE_SUBMIT_DELAY_MS, museSubmittingText } from './input.js';
import { readiness as nudgeReadiness } from './nudge.js';
import { MusePromptSettler, prompts } from './prompts.js';
import type { AgentModule } from '../types.js';
import { reading } from './reading.js';
import { framedComposerVisible } from '../input.js';

export const muse: AgentModule = {
  name: reading.name, programs: reading.programs, reading, prompts, readingRules,
  readiness: {
    readyScreen: screen => {
      const lines = screen.split('\n');
      const hint = lines.findIndex(line => line.includes('Voice input (Alt+V to start)'));
      return hint >= 0 && lines.slice(hint + 1).some(line => /^\s*❯(?:\s|$)/u.test(line));
    },
  },
  nudge: { readiness: nudgeReadiness },
  input: { composerVisible: view => framedComposerVisible(reading, view, /^(?:background task \d+| {2}.+ · Launch overrides)$/u),
    submit: { key: '\r', auto: true, delayMs: MUSE_SUBMIT_DELAY_MS, matches: museSubmittingText }, resizeBehindSubmit: true },
  createPromptSettler: () => new MusePromptSettler(),
  matchesProgram: (pattern, program) => pattern === 'muse-bin-*' && /^muse-bin-\d+(?:\.\d+)*(?:[-+][a-z0-9]+(?:[.-][a-z0-9]+)*)?$/.test(program),
};
