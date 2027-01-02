import { expect, it } from 'vitest';
import { barFrame, colours, ink, mimoControls } from '../fixtures/opencodeMimoFrames.js';
import { recordedMailbox, recordedSession, runRecordedInput } from '../integration/recorded-nudge.js';

const line = 'Name a flowering tree.';

for (const [cols, rows] of [[110, 30], [80, 24]] as const) {
  it('keeps mail, schedules and reminders out of a busy MiMo draft at ' + cols + ' columns', async () => {
    const f = recordedSession('mimo', { cols, rows });
    f.bytes(barFrame('mimo', { cols, body: line, ...mimoControls(cols) }).bytes);
    await f.session.snapshot();
    const start = f.session.lastChangeAt();
    f.session.nudgeState(start, undefined, true);
    expect(f.session.mailReminder.observe(start)).toBe(false);
    expect(f.session.mailReminder.observe(start + 61_000)).toBe(false);
    const mail = recordedMailbox(f.session, () => start + 3200, { nudgeWhenBusy: 'queue' });
    mail.send();
    await runRecordedInput(() => mail.tick());
    await runRecordedInput(() => mail.due('queue'));
    expect(f.writes).toEqual([]);
    expect(f.session.nudgeReadyWithLine(line, false, 'skip')).toBe(false);
    expect(f.session.nudgeReadyWithLine(line)).toBe(true);
  });

  it('requires both shortcut pairs and their inks around neutral usage at ' + cols + ' columns', async () => {
    const f = recordedSession('mimo', { cols, rows });
    const read = async (footer: string, after: string[]) => {
      f.bytes(barFrame('mimo', { cols, body: line, footer, after }).bytes);
      await f.session.snapshot();
      return f.session.nudgeReadyWithLine(line);
    };
    const { footer, after } = mimoControls(cols, '12 345 tokens · €0,13', 7);
    const wrong = (row: string, text: string) => row.replace(text, ink('117;192;208', text));
    for (const word of ['esc', 'interrupt', 'tab', 'switch', 'mode', 'ctrl+p', 'settings']) {
      expect.soft(await read(wrong(footer, word), after.map(row => wrong(row, word))), word).toBe(false);
    }
    expect.soft(await read(footer.replace('ctrl+p', 'ctrl+x'), after)).toBe(false);
    expect.soft(await read(footer.replace('12 345 tokens', 'Allow access?'), after)).toBe(false);
    expect.soft(await read(footer.replace('12 345 tokens', ink(colours.typed, 'enter select')), after)).toBe(false);
    if (cols === 80) {
      expect.soft(await read(footer, [])).toBe(false);
      expect.soft(await read(footer, [' ' + after[0]!])).toBe(false);
      expect.soft(await read(footer, [after[0]!.replace('mode', ' mode')])).toBe(false);
    }
    expect(await read(footer, after)).toBe(true);
  });
}
