import { prompts } from './prompts.js';
import { permissionPreview } from './permissionPreview.js';
import type { AgentModule } from '../types.js';
import { reading } from './reading.js';
import { readingRules } from './readingRules.js';
import { readGrokInput, readiness } from './nudge.js';
import { submittingText } from '../input.js';

export const grok: AgentModule = {
  name: reading.name, programs: reading.programs, reading, prompts, readingRules, permissionPreview, permissionViewKey: '\x06',
  input: { composerVisible: view => readGrokInput(view).span !== undefined,
    submit: { key: '\r', auto: true, delayMs: 150, matches: submittingText } },
  nudge: { readiness, inputProof: readGrokInput, requireIdleMailEcho: 'at-caret' },
  readiness: { readyText: ['│ >'] },
  resumeIdMarkers: ['GROK_SESSION_ID'],
  env: {
    // Grok child-session variables: crates/codegen/xai-grok-tools/src/util/env.rs.
    sessionMarkers: [
      'GROK_AGENT',
      'GROK_SESSION_ID', // Hooks
    ],
  },
};
