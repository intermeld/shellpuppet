import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { frame, layout, modules, type Module, type Paint } from './nudge-frame.js';
import { recordedSession } from './recorded-nudge.js';

beforeEach(() => { vi.useFakeTimers({ now: 60_000, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] }); });
afterEach(() => { vi.useRealTimers(); });

async function advance<T>(pending: Promise<T>) {
  const [result] = await Promise.all([pending, vi.advanceTimersByTimeAsync(6000)]);
  return result;
}

async function deliver(agent: Module, cols: number, paint: Paint, line: string, painted: string) {
  const f = recordedSession(agent, { cols, rows: 24 });
  f.bytes(frame(agent, cols, paint, ''));
  await advance(f.settle());
  f.observed.write = data => {
    if (agent === 'claude' && data === '\r') f.readInbox();
    const echo = data === line ? painted : data;
    f.bytes(frame(agent, cols, paint, data === '\r' ? '' : echo, data === '\r' ? painted : undefined));
  };
  const result = await advance(f.session.deliverMailNudge({ ids: ['m1'], line }, Date.now));
  const label = `${agent} ${cols} ${paint} ${JSON.stringify(painted)}`;
  expect(result.outcome, label).toBe(painted === line ? 'sent' : 'wait');
  expect(f.writes, label).toEqual(painted === line ? [line, '\r'] : [line]);
  if (result.outcome === 'sent') expect(result.ids).toEqual(['m1']);
}

it.each(modules)('%s submits only the complete wrapped composer at three widths', async agent => {
  for (const cols of [88, 103, 128]) {
    if (['claude', 'codex', 'agy', 'qoder', 'muse', 'hermes'].includes(agent)) {
      const paint = agent === 'hermes' ? 'soft' : 'terminal';
      const start = 'x'.repeat(cols - layout(agent, cols, paint).first.length - 1);
      const tail = '界'.repeat(cols) + ' end';
      await deliver(agent, cols, paint, start + tail, start + tail);
      await deliver(agent, cols, paint, start + tail, start + tail + '!');
      await deliver(agent, cols, paint, start + tail, start + ' ' + tail);
    }
    for (const paint of ['hard', 'soft', 'word'] as const) {
      const { first, end } = layout(agent, cols, paint);
      const notice = '[ShellPuppet] 2 notices: m128 (example-child, permission), m129 (example-parent, stalled). Read them with the session_inbox tool.';
      await deliver(agent, cols, paint, notice, notice);
      const line = 'x'.repeat(end - first.length - 1) + '  ' + '界'.repeat(cols) + ' end';
      await deliver(agent, cols, paint, line, line);
      await deliver(agent, cols, paint, line, line + '!');
      await deliver(agent, cols, paint, line, line + ' ');
    }
  }
});

it('confirms exactly the generated drafts and holds unknown composers', async () => {
  let seed = 350;
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * limit);
  };
  for (let sample = 0; sample < 54; sample++) {
    const agent = modules[sample % modules.length]!;
    const cols = 84 + random(80);
    const f = recordedSession('generic', { cols, rows: 24 });
    const paint = (['soft', 'hard', 'word'] as const)[random(3)]!;
    const word = sample % 3 ? '界' : 'abc';
    const line = 'x'.repeat(1 + random(cols * 2)) + ' ' + word.repeat(1 + random(cols)) + ' end';
    f.bytes(frame(agent, cols, paint, line));
    await advance(f.session.snapshot());
    expect((await f.session.deliverMailNudge({ ids: ['m1'], line }, Date.now)).outcome).toBe('unknown');
    expect(f.writes).toEqual([]);
    const altered = [line.slice(1), line + '!', line.replace(word, 'Z'), line + ' '][random(4)]!;
    await deliver(agent, cols, paint, line, sample % 2 ? altered : line);
  }
});
