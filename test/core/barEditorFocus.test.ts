import { expect, it, vi } from 'vitest';
import { readBarEditor } from '../../src/agents/barNudge.js';
import { mimo } from '../../src/agents/mimo/index.js';
import { opencode } from '../../src/agents/opencode/index.js';
import { nudgeVerdict } from '../../src/core/nudge.js';
import { ScreenRenderer } from '../../src/core/renderer.js';
import { barFrame } from '../fixtures/opencodeMimoFrames.js';
import { recordedSession, runRecordedInput } from '../integration/recorded-nudge.js';

const line = 'Review the sample';

for (const [agent, module] of [['opencode', opencode], ['mimo', mimo]] as const) {
  it.each(['answer', 'new input', 'hidden cursor'])(agent + ' checks a fully rendered %s that overtakes the last drain', async change => {
    const f = recordedSession(agent, { cols: 80, rows: 24, command: agent, shell: true });
    const draw = (body: string, prior?: string[]) => barFrame(agent, { cols: 80, body, prior }).bytes;
    f.bytes(draw(''));
    await f.session.snapshot();
    f.observed.write = data => f.bytes(draw(data === '\r' ? '' : line));
    const wait = f.session['waitForTypedDraft'].bind(f.session);
    const flush = f.session['flushOutputBefore'].bind(f.session);
    const target = f.session as unknown as { waitForTypedDraft: typeof wait; flushOutputBefore: typeof flush };
    let changed = false;
    vi.spyOn(target, 'waitForTypedDraft').mockImplementation(async (...args) => {
      const seen = await wait(...args);
      vi.spyOn(target, 'flushOutputBefore').mockImplementationOnce(async (...params) => {
        const drained = await flush(...params);
        f.bytes(draw(change === 'new input' ? line + '!' : line, ['   Reply', '   More text', '']) +
          (change === 'hidden cursor' ? '\x1b[?25l' : ''));
        await f.session['renderer'].flush();
        changed = true;
        return drained;
      });
      return seen;
    });
    await runRecordedInput(() => f.session.writeWithResult(line, { submitMode: 'auto' }));
    expect(changed).toBe(true);
    expect(f.writes).toEqual(change === 'answer' ? [line, '\r'] : [line]);
  });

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
