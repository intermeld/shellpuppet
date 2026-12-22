import { expect, it } from 'vitest';
import { readBarEditor } from '../../src/agents/barNudge.js';
import { mimo } from '../../src/agents/mimo/index.js';
import { opencode } from '../../src/agents/opencode/index.js';
import { nudgeVerdict } from '../../src/core/nudge.js';
import { ScreenRenderer } from '../../src/core/renderer.js';
import { barFrame } from '../fixtures/opencodeMimoFrames.js';

const line = 'Review the sample';

for (const [agent, module] of [['opencode', opencode], ['mimo', mimo]] as const) {
  it.each(['', line, '   '])('reads the %s input in ' + agent + ' without granting focus', async body => {
    const frame = barFrame(agent, { body });
    const renderer = new ScreenRenderer({ agent, cols: frame.cols, rows: 24 });
    try {
      await renderer.write(frame.bytes);
      const styled = renderer.styledLines().lines;
      const view = { rows: styled.map(row => row.text), styled, viewportRows: 24, unchangedMs: 3000,
        untrimmedRow: (row: number) => renderer.untrimmedRow(row) };
      const focused = { ...view, cursor: renderer.cursor };
      const submit = { expectedDraft: line, requireDraftEnd: true };
      expect(nudgeVerdict(module, { ...focused, ...submit }).ready).toBe(body === line);
      for (const screen of [view, { ...focused, cursorHidden: true },
        { ...view, cursor: { x: 5, y: frame.cursor.y + 4 } }, { ...view, cursor: { x: 0, y: frame.cursor.y } }]) {
        expect(readBarEditor(screen, agent)).toMatchObject({ pieces: [body], occupied: !!body });
        expect(module.nudge!.inputProof!(screen).span).toBeUndefined();
        expect(module.input!.composerVisible!(screen)).toBe(false);
        expect(nudgeVerdict(module, { ...screen, mailbox: true }).ready).toBe(false);
        expect(nudgeVerdict(module, { ...screen, mailbox: true, expectedDraft: line }).ready).toBe(false);
        expect(nudgeVerdict(module, { ...screen, ...submit }).ready).toBe(false);
      }
      const middle = { ...view, cursor: { x: 6, y: frame.cursor.y }, expectedDraft: line };
      expect(nudgeVerdict(module, { ...middle, mailbox: true }).ready).toBe(false);
      expect(nudgeVerdict(module, { ...middle, whenBusy: 'skip' }).ready).toBe(false);
    } finally { await renderer.dispose(); }
  });
}
