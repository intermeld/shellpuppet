import { prompts } from './prompts.js';
import { permissionPreview } from './permissionPreview.js';
import type { AgentModule, NudgeView } from '../types.js';
import { reading } from './reading.js';
import { readingRules } from './readingRules.js';
import { matchBox, readGrokInput, readiness } from './nudge.js';
import { grokView } from './panel.js';
import { submittingText } from '../input.js';

const inputProof = (view: NudgeView) => readGrokInput(grokView(view));

export const grok: AgentModule = {
  name: reading.name, programs: reading.programs, reading, prompts, readingRules, permissionPreview, permissionViewKey: '\x06',
  input: { composerVisible: view => inputProof(view).span !== undefined,
    submit: { key: '\r', auto: true, delayMs: 150, matches: submittingText, scrolls: true, matchBox } },
  nudge: { readiness: view => readiness(grokView(view)), inputProof, requireIdleMailEcho: 'at-caret' },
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
