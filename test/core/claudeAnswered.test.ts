import { describe, expect, it } from 'vitest';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { claudeDraft } from '../fixtures/claudeDraft.js';

const rule = '─'.repeat(80);
const editor = [rule, '❯', rule];
const jump = '  ↓ Jump to bottom (ctrl+end)';
const read = (rows: string[], agent = 'claude') =>
  detectPrompt(rows.join('\n'), agent, 24, undefined, true, undefined, 80);

describe('numbered answers in Claude Code', () => {
  const list = ['● Which places changed?', '  1. The lake', '     - A new path',
    '  2. The wood', '  3. The harbour', '  4. The town', '  5. The island',
    '  6. The hill', '  7. The bridge', '  8. The river', '  9. The valley'];

  it('ignores a scrolled reply ending in a numbered list above the ready editor', () => {
    expect(read([jump, ...list, ...editor])).toBeNull();
  });

  it('does not borrow focus from inside a sub-bullet or label', () => {
    for (const index of [2, 3]) {
      const reply = list.map((line, i) => i === index ? line + ' via Maps › Trails' : line);
      expect(read([...reply, jump, ...claudeDraft(80, [])])).toBeNull();
    }
  });

  it('keeps live questions with a scroll hint and keeps the old result when the editor is cropped', () => {
    const options = ['  ❯ 1. Harbour', '    2. River'];
    for (const rows of [[jump, '  Which place?', ...options, ...editor],
      ['  Which place?', ...options, jump], [...options, jump, ...editor]]) {
      expect(read(rows)?.options).toEqual(['1. Harbour', '2. River']);
    }
    expect(read([jump, ...list])?.options).toHaveLength(9);
    expect(read([jump, ...list, ...editor], 'generic')).toBeNull();
    expect(read([...list, ...editor].map(line => line.replace('path', 'path › gate')), 'generic')?.options).toHaveLength(9);
  });
});
