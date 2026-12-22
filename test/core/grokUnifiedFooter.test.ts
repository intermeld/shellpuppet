import { describe, expect, it } from 'vitest';
import { grok } from '../../src/agents/grok/index.js';
import type { NudgeView } from '../../src/agents/types.js';
import { NUDGE_QUIET_MS, nudgeVerdict } from '../../src/core/nudge.js';

/** Synthetic square composer with the channel sharing the last footer row. */
function view(cols: 80 | 112 | 120, phase: 'welcome' | 'after-turn', draft = '', busy = false, margin = 0): NudgeView {
  const label = ' Grok sample · review ─┘';
  const frame = cols - margin;
  const top = `  ┌${'─'.repeat(frame - 4)}┐`;
  const composer = `  │ > ${draft}`.padEnd(frame - 1) + '│';
  const bottom = `  └${'─'.repeat(frame - 3 - label.length)}${label}`;
  const keys = phase === 'welcome' ? '' : '  Shift+Tab:mode  │  Ctrl+;:queue  │  Ctrl+x:shortcuts';
  const channel = phase === 'welcome' && cols === 80 ? 'Grok Build  3.2.1 [unified]' : '[unified]';
  const footer = `${keys}${' '.repeat(frame - keys.length - channel.length)}${channel}`;
  const before = phase === 'welcome' ? ['   Tip: Use @ to attach files like @sample.txt.', ''] :
    ['     A sample answer.', '', '     Worked for 2s', ''];
  const rows = [...before, ...(busy ? ['   / Thinking… 3s'] : []), top, composer, bottom, '', footer];
  return { rows, cursor: { x: 6 + draft.length, y: rows.length - 4 }, viewportCols: cols, viewportRows: 50 };
}

function verdict(screen: NudgeView) {
  return nudgeVerdict(grok, { ...screen, viewportRows: 50, unchangedMs: NUDGE_QUIET_MS });
}

describe('Grok unified-channel footer', () => {
  it.each([
    ['Turn off caching for 30s.', ''],
    ['Turn off caching for 30s.', '     Then try the request again.                  1:02 AM'],
    ['Worked for 2s', '     Then try the request again.'],
    ['Turn cancelled by user in 1m1s.', '     More output'],
    ['Turn stopped after 2h3m4s.', '       A continuation'],
  ])('holds an unfinished answer containing "%s" followed by "%s"', (line, next) => {
    for (const cols of [80, 120] as const) {
      for (const draft of ['', 'Next request']) {
        const screen = view(cols, 'after-turn', draft, false, 2);
        const rows = ['     > Troubleshoot the cache', '', '     ' + line, next, ...screen.rows.slice(4)];
        expect(grok.nudge!.readiness({ ...screen, rows, viewportRows: cols === 80 ? 24 : 34,
          whenBusy: 'skip', expectedDraft: draft || undefined })).toBe('unknown');
      }
    }
  });

  it.each(['Turn cancelled by user in 1m1s.', 'Turn cancelled by user in 1m 1s.',
    'Turn cancelled in 0.9s.', 'Worked for 1m1s', 'Turn stopped after 2h3m4s.'])(
    'accepts the focused editor after a timed closing row, %s', closing => {
      const screen = view(80, 'after-turn', '', false, 2);
      const read = (last: string, extra = '', footer = '') => {
        const rows = ['     > Start a task', '', '     ' + last, extra, ...screen.rows.slice(4), footer];
        return grok.nudge!.readiness({ ...screen, rows, whenBusy: 'skip' });
      };
      expect(read(closing)).toBe('ready');
      expect(read(closing, '   Tip: Use @ to attach files like @sample.txt.')).toBe('ready');
      expect(read(closing, '   / Still working… 0.1s')).toBe('busy');
      expect(read(closing, '', '  Shift+Tab:mode  │  Ctrl+c:cancel')).toBe('busy');
      expect(read(closing, '     > A later request')).toBe('unknown');
      expect(read('Turn cancelled by user')).toBe('unknown');
      expect(read('The upload finished in 1m1s.')).toBe('unknown');
      const typed = view(80, 'after-turn', 'Next request', false, 2);
      const rows = ['     > Start a task', '', '     ' + closing, '', ...typed.rows.slice(4)];
      expect(grok.nudge!.readiness({ ...typed, rows, expectedDraft: 'Next request' })).toBe('ready');
      expect(grok.nudge!.readiness({ ...typed, rows, expectedDraft: 'Next' })).toBe('draft');
    });

  for (const cols of [80, 112] as const) {
    for (const phase of ['welcome', 'after-turn'] as const) {
      it(`accepts the measured two-column frame margin after ${phase} at ${cols} columns`, () => {
        expect(verdict(view(cols, phase, '', false, 2))).toEqual({ ready: true });
      });

      it(`accepts an empty ${phase} composer at ${cols} columns`, () => {
        const screen = view(cols, phase);
        expect(grok.nudge!.readiness(screen)).toBe('ready');
        expect(verdict(screen)).toEqual({ ready: true });
      });

      it(`holds a running turn and a person's draft at ${cols} columns after ${phase}`, () => {
        const busy = view(cols, phase, '', true);
        expect(verdict(busy)).toEqual({ ready: false, reason: phase === 'welcome' ? 'input-box-not-found' : 'busy' });
        const draft = view(cols, phase, 'a draft the person owns');
        expect(verdict(draft)).toEqual({ ready: false, reason: 'draft' });
      });
    }
  }

  it('accepts only the exact daemon draft for submission', () => {
    const line = '[ShellPuppet] Message m1 from sender is waiting.';
    const screen = view(112, 'after-turn', line);
    expect(grok.nudge!.readiness({ ...screen, expectedDraft: line })).toBe('ready');
    expect(grok.nudge!.readiness({ ...screen, expectedDraft: 'another line' })).toBe('draft');
  });

  it('holds a prompt and accepts an unknown footer', () => {
    const screen = view(80, 'after-turn');
    const prompt = { ...screen, rows: ['  │  > Allow a sample command?',
      '  │  1 (•) Yes', '  │  2 (○) No'] };
    expect(verdict(prompt)).toEqual({ ready: false, reason: 'prompt' });
    const unknown = { ...screen, rows: [...screen.rows.slice(0, -1),
      '  Unrecognised choice'.padEnd(71) + '[unified]'] };
    expect(verdict(unknown)).toEqual({ ready: true });
  });

  it('holds an unfinished answer even when its spinner is no longer visible', () => {
    const screen = view(112, 'after-turn');
    const rows = [...screen.rows];
    rows[2] = '     Another sentence is still arriving.';
    expect(verdict({ ...screen, rows })).toEqual({ ready: false, reason: 'input-box-not-found' });
  });

  it('holds a copied footer when the cursor belongs to the surrounding programme', () => {
    const screen = view(112, 'after-turn');
    expect(verdict({ ...screen, cursor: { x: 0, y: 0 } })).toEqual({ ready: false, reason: 'input-box-not-found' });
  });

  it('holds a welcome footer when a turn transcript is visible', () => {
    const screen = view(112, 'welcome');
    const rows = ['     > An earlier request', ...screen.rows];
    expect(verdict({ ...screen, rows, cursor: { x: 6, y: screen.cursor!.y + 1 } }))
      .toEqual({ ready: false, reason: 'input-box-not-found' });
  });

  it('holds typed send hints over an empty composer', () => {
    const screen = view(112, 'after-turn');
    const keys = '  Enter:send  │  Alt+Enter:newline  │  Shift+Tab:mode  │  Ctrl+x:shortcuts';
    const rows = [...screen.rows];
    rows[rows.length - 1] = keys.padEnd(112 - '[unified]'.length) + '[unified]';
    expect(verdict({ ...screen, rows })).toEqual({ ready: false, reason: 'input-box-not-found' });
  });

  it('holds a clipped bottom border', () => {
    const screen = view(112, 'after-turn');
    const rows = [...screen.rows];
    rows[rows.length - 3] = '  └──── Grok';
    expect(verdict({ ...screen, rows })).toEqual({ ready: false, reason: 'input-box-not-found' });
  });

  it('holds a narrower complete frame inside a wider viewport', () => {
    const screen = view(80, 'after-turn');
    expect(verdict({ ...screen, viewportCols: 112 })).toEqual({ ready: false, reason: 'input-box-not-found' });
  });

  for (const cols of [80, 112] as const) {
    for (const margin of [0, 2]) {
      it(`holds a question after the welcome tip at ${cols} columns with margin ${margin}`, () => {
        const screen = view(cols, 'welcome', '', false, margin);
        const rows = [...screen.rows];
        rows[1] = '   Enter your sample access code:';
        expect(verdict({ ...screen, rows })).toEqual({ ready: false, reason: 'input-box-not-found' });
      });

      it(`holds activity after the welcome tip at ${cols} columns with margin ${margin}`, () => {
        const screen = view(cols, 'welcome', '', false, margin);
        const rows = [...screen.rows];
        rows[1] = '   / Still working on a sample task';
        expect(verdict({ ...screen, rows })).toEqual({ ready: false, reason: 'input-box-not-found' });
      });
    }
  }

  for (const cols of [80, 112] as const) {
    for (const margin of [0, 2]) {
      it(`accepts the complete resume hint at ${cols} columns with margin ${margin}`, () => {
        const screen = view(cols, 'welcome', '', false, margin);
        const rows = [...screen.rows];
        rows[0] = '   Coming from another tool? Press ctrl+u to resume your session from moments ago';
        expect(verdict({ ...screen, rows })).toEqual({ ready: true });
      });

      it(`holds a second instruction on the tip at ${cols} columns with margin ${margin}`, () => {
        const screen = view(cols, 'welcome', '', false, margin);
        const rows = [...screen.rows];
        rows[0] += ' Type YES to approve this sample action.';
        expect(verdict({ ...screen, rows })).toEqual({ ready: false, reason: 'input-box-not-found' });
      });

      it(`holds an appended prompt on the resume hint at ${cols} columns with margin ${margin}`, () => {
        const screen = view(cols, 'welcome', '', false, margin);
        const rows = [...screen.rows];
        rows[0] = '   Coming from another tool? Press ctrl+u to resume your session from moments ago' +
          ' Enter your access code:';
        expect(verdict({ ...screen, rows })).toEqual({ ready: false, reason: 'input-box-not-found' });
      });
    }
  }

  it('accepts every measured tip sentence with synthetic variable values', () => {
    for (const tip of [
      '   Tip: Use @ to attach files like @sample.txt.',
      '   Tip: Use @! for hidden or ignored files: @!.sample/config.',
      '   Tip: Use Shift+Tab to cycle between modes like Review mode.',
      '   Tip: Press Ctrl+O to toggle auto-approve mode.',
    ]) {
      const screen = view(112, 'welcome');
      const rows = [...screen.rows];
      rows[0] = tip;
      expect(verdict({ ...screen, rows }), tip).toEqual({ ready: true });
    }
  });

  it('holds a question mark appended to a tip sentence', () => {
    const screen = view(112, 'welcome');
    const rows = [...screen.rows];
    rows[0] += ' Approve this action?';
    expect(verdict({ ...screen, rows })).toEqual({ ready: false, reason: 'input-box-not-found' });
  });

  it('accepts an unrecognised row before the welcome tip', () => {
    const screen = view(112, 'welcome');
    const rows = ['   An unrelated notice', ...screen.rows];
    expect(verdict({ ...screen, rows, cursor: { x: 6, y: screen.cursor!.y + 1 } }))
      .toEqual({ ready: true });
  });

  it('accepts an unrelated URL before the welcome tip', () => {
    const screen = view(80, 'welcome');
    const rows = ['               https://unrelated.example/help', ...screen.rows];
    expect(verdict({ ...screen, rows, cursor: { x: 6, y: screen.cursor!.y + 1 } }))
      .toEqual({ ready: true });
  });

  for (const cols of [80, 112] as const) {
    for (const margin of [0, 2]) {
      it(`accepts a synthetic full welcome screen at ${cols} columns with margin ${margin}`, () => {
        const screen = view(cols, 'welcome', '', false, margin);
        const frame = cols - margin;
        const title = 'Grok Build  3.2.1';
        const welcome = 'Welcome to a sample Grok Build!';
        const panel = cols === 112 ? [
          `   ╭${'─'.repeat(frame - 5)}╮`,
          `   │  ${title}`.padEnd(frame - 1) + '│',
          `   │  ${welcome}`.padEnd(frame - 1) + '│',
          `   │  Check out sample features in /changelog or https://example.invalid/help`
            .padEnd(frame - 1) + '│',
          `   ╰${'─'.repeat(frame - 5)}╯`,
        ] : [`               ${title}`, `               ${welcome}`,
          '               Check out sample features in /changelog or',
          '               https://example.invalid/help'];
        const above = ['  C:\\sample\\project', '', ...panel, ''];
        expect(verdict({ ...screen, rows: [...above, ...screen.rows],
          cursor: { x: 6, y: screen.cursor!.y + above.length } })).toEqual({ ready: true });
      });
    }
  }
});
