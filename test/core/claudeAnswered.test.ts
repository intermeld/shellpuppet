import { describe, expect, it } from 'vitest';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { claudeLivePanel } from '../fixtures/claudePlanPanel.js';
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

describe('answered Claude Code choosers', () => {
  const controls = 'Enter to select · Esc to cancel';
  const done = '✻ Cooked for 3s · done 10:15';
  const numbered = ['Where to?', '❯ 1. Village', '  2. Coast', controls];
  const lettered = ['Which area?', '[W] West', '[E] East', controls];
  const pointer = ['Which route?', '❯ Canal', '  Trail', controls];

  it.each([numbered, lettered, pointer].map(menu => ({ menu })))('recognises later transcript below $menu', ({ menu }) => {
    for (const input of [editor, claudeDraft(80, ['A new note.'])]) {
      for (const transcript of [['● Route chosen.', done], ['  ⎿  Map saved.'], ['● Drawing the map.', '  ⎿  Map saved.'],
        [done], ['● Summary of the trip.', '  The map is ready.']]) {
        expect(read([...menu, '', ...transcript, ...input])).toBeNull();
      }
    }
  });

  it('recognises a later turn without a keyboard strip but keeps a bare chooser over the box', () => {
    const compact = numbered.slice(0, -1);
    expect(read([...compact, '● Route chosen.', done, ...editor])).toBeNull();
    expect(read([...compact, ...editor])?.options).toEqual(['1. Village', '2. Coast']);
    expect(read([...compact, '  ● Detail on the coast', ...editor])?.question).toBe('Where to?');
    expect(read([...compact, '✻ Worked for', ...editor])?.question).toBe('Where to?');
  });

  it('keeps transcript-like labels and descriptions inside the controls for every chooser shape', () => {
    for (const menu of [
      ['❯ 1. ● Lake', '     ● A quiet walk', '  2. ✻ Valley', '     ⎿  A steep climb'],
      ['[W] ● Lake', '    ✻ Worked for 3s', '[E] ⎿  Valley', '    ● A quiet climb'],
      ['❯ ● Lake', '  ✻ Worked for 3s'],
    ]) {
      const prompt = read(['Which site?', ...menu, '● This describes the choice.', controls, ...editor]);
      expect(prompt?.question).toBe('Which site?');
      expect(prompt?.options).toHaveLength(2);
      expect(prompt?.options[0]).toContain('● Lake');
    }
  });

  it('reports the later question when two drawings are stacked', () => {
    for (const between of [[], ['● Route chosen.', done]]) {
      const later = ['Which gate?', '  1. Red', '     ● By the hill', '❯ 2. Blue', controls];
      expect(read([...numbered, ...between, ...later, ...editor])).toMatchObject({
        question: 'Which gate?', options: ['1. Red', '2. Blue'],
      });
    }
    expect(read([...numbered, '● Route chosen.', ...pointer, ...editor])?.question).toBe('Which route?');
  });

  it('leaves a chooser above a panel or sidebar live', () => {
    for (const panel of [
      ['╭────────────╮', '│ ● Sidebar  │', '╰────────────╯'],
      ['    │ Details', '    │ ' + done], ['  Additional details', '  ● A marker in the panel'],
    ]) expect(read([...numbered, ...panel, ...editor])?.question).toBe('Where to?');
  });

  it('retains permission, plan and workspace controls and questions with a draft', () => {
    const permission = [' Bash command', '', '   inspect map', '', ' Do you want to proceed?',
      ' ❯ 1. Yes', '   2. No', ' Esc to cancel'];
    expect(read([...permission, ...editor])?.options).toEqual(['1. Yes', '2. No']);
    expect(read([' Accessing workspace:', ' /example', '', ' Do you trust this folder?', '',
      ' ❯ Yes, I trust this folder', '   No, exit', ' Enter to confirm'])?.options).toHaveLength(2);
    expect(read(claudeLivePanel(120).rows)?.signature).toBe('claude-plan-panel');
    const ask = [rule, '  Ask · Route', '  │ Which gate?', '    1. Red', '       ● Beside the river',
      '    2. Blue', '', '  Send or clear your message to answer', ...claudeDraft(80, ['My note'])];
    expect(read(ask)).toMatchObject({ question: 'Which gate?', options: ['1. Red', '2. Blue'] });
  });

  it.each(['generic', 'codex', 'grok', 'qoder', 'agy', 'muse', 'hermes', 'mimo', 'opencode'])(
    'preserves the existing reading on %s', agent => {
      expect(read([...numbered, '● Route chosen.', done, ...editor], agent)?.question).toBe('Where to?');
    });
});
