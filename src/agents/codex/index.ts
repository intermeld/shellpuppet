import { composerBlock, composerVisible, idlePane, queuedLine, readCodexInput, readiness as nudgeReadiness, stagedDraft } from './nudge.js';
import { draftRepertoire } from './lineBreaks.js';
import { boxVisible, matchBox, pastePlaceholder } from './box.js';
import { prompts } from './prompts.js';
import type { AgentModule } from '../types.js';
import { reading, readingRules } from './reading.js';
import { submittingText } from '../input.js';

export const codex: AgentModule = {
  name: reading.name, programs: reading.programs, reading, prompts,
  readingRules,
  input: { composerVisible, submit: { key: '\r', auto: true, delayMs: 1_200, perCharacterMs: 3,
    quietMs: 350, settleMs: 800, maxWaitMs: 5_000,
    pastePlaceholder, boxVisible, matchBox,
    pastePlaceholderBody: draftRepertoire,
    matches: submittingText } },
  // Folder trust can replace the first input box up to three seconds later.
  readiness: { readyText: ['Ask Codex'], settleMs: 3_000 },
  nudge: { readiness: nudgeReadiness, inputProof: readCodexInput, waitAfterPersonInput: true,
    requireIdleMailEcho: 'at-caret',
    composerBlock, idlePane, queuedLine, stagedDraft, queueKey: '\t' },
  resumeIdMarkers: ['CODEX_THREAD_ID', 'CODEX_SESSION_ID'],
  env: {
    // Codex child-session variables: codex-rs/protocol/src/shell_environment.rs,
    // codex-rs/core/src/exec_env.rs and codex-rs/core/src/spawn.rs.
    sessionMarkers: [
      'CODEX_THREAD_ID',
      'CODEX_SESSION_ID',
      'CODEX_TOOL_CALL_ID',
      'CODEX_VERSION',
      'CODEX_PERMISSION_PROFILE',
      'CODEX_SANDBOX',
      'CODEX_SANDBOX_NETWORK_DISABLED',
    ],
  },
};
