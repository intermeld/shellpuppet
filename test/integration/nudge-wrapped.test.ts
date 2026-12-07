import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { stringWidth } from '../../src/core/stringWidth.js';
import { recordedSession } from './recorded-nudge.js';

const modules = ['claude', 'codex', 'agy', 'mimo', 'qoder', 'muse', 'grok', 'opencode', 'hermes'] as const;
type Module = typeof modules[number];
type Paint = 'soft' | 'hard' | 'word' | 'terminal';
const grey = '\x1b[38;2;139;134;130m';
const reset = '\x1b[0m';

function layout(agent: Module, cols: number, paint: Paint) {
  switch (agent) {
    case 'hermes': return { first: '❯ ', indent: '', end: cols - Number(paint !== 'soft') };
    case 'mimo': return { first: '  ┃  ', indent: '  ┃  ', end: cols - (paint === 'hard' ? 2 : 4) };
    case 'opencode': return { first: '  ┃  ', indent: '  ┃  ', end: cols - 4 };
    case 'grok': return { first: '  │ > ', indent: '  │   ', end: cols - (paint === 'hard' ? 1 : 2) };
    case 'qoder': return { first: ' > ', indent: '   ', end: cols };
    case 'codex': return { first: '› ', indent: '  ', end: cols - 1 };
    case 'agy': return { first: '> ', indent: '  ', end: cols };
    default: return { first: '❯ ', indent: '  ', end: cols };
  }
}

// Paint cells independently of the reader. Soft paints fill the viewport and
// let the terminal advance. Hard paints explicitly move to the following row.
function frame(agent: Module, cols: number, paint: Paint, body: string): string {
  const layoutRow = layout(agent, cols, paint);
  const first = layoutRow.first;
  const indent = paint === 'terminal' ? '' : layoutRow.indent;
  const end = paint === 'terminal' ? cols : layoutRow.end;
  const input = [first];
  const add = (glyph: string) => {
    if (stringWidth(input.at(-1)!) + stringWidth(glyph) > end) input.push(indent);
    input[input.length - 1] += glyph;
  };
  for (const token of body.match(/ *[^ ]+| +$/gu) ?? []) {
    const word = token.trimStart();
    if (paint === 'word' && word && word !== token && stringWidth(input.at(-1)! + token) > end) {
      input.push(indent);
      for (const glyph of word) add(glyph);
    } else {
      for (const glyph of token) add(glyph);
    }
  }
  const x = stringWidth(input.at(-1)!);
  const rule = '─'.repeat(cols);
  let above: string[] = [rule];
  let below: string[] = [rule];
  const plain = [...input];
  if (agent === 'grok') {
    above = ['  ┌' + '─'.repeat(cols - 4) + '┐'];
    below = ['  └' + '─'.repeat(cols - 4) + '┘', '  Grok example █░░░ 2%', '  Shift+Tab:mode  │  Ctrl+x:shortcuts'];
    for (let i = 0; i < input.length; i++) input[i] += ' '.repeat(cols - 1 - stringWidth(input[i]!)) + '│';
  } else if (agent === 'hermes') {
    above = [grey + '─'.repeat(cols - 1) + reset];
    below = [...above, '\x1b[38;2;192;192;192m ☤ \x1b[1;38;2;255;215;0mm' + reset +
      ' · ctx -- · \x1b[38;2;138;122;74m[░░░░░░░░░░]' + reset + ' -- · 1s · ⏲ 0s · x  / commands · @ files · ! shell'];
    input[0] = '\x1b[38;2;255;248;220m❯ ' + reset + (body ? input[0]!.slice(2) : '\x1b[3;38;2;136;136;136mAsk anything…' + reset);
  } else if (agent === 'mimo' || agent === 'opencode') {
    above = ['  ┃'];
    below = ['  ┃', '  ┃  Build · ' + (agent === 'mimo' ? 'MiMo-example' : 'Example'), '  ╹' + '▀'.repeat(cols - 5),
      agent === 'mimo' ? '   tab switch mode' : '  ~/example  shift+tab agents  ctrl+p commands'];
  } else if (agent === 'codex') {
    // Busy delivery also requires evidence that this editor follows a finished turn.
    above = ['\x1b[2m  Worked for 1s • 00:00' + reset];
    below = ['', '  GPT-example high · Context 99% left · weekly 90% left'];
    if (!body) input[0] += '\x1b[2mAsk Codex to do anything' + reset;
  } else if (agent === 'qoder' && !body) {
    input[0] += '\x1b[38;2;149;149;143mType your message or @path/to/file' + reset;
  } else if (agent === 'agy') below.push('? for shortcuts');
  const editor = input.map((row, i) => {
    if (i === input.length - 1) return row;
    if (paint === 'terminal') return row;
    if (paint !== 'soft') return row + '\r\n';
    if (agent === 'hermes' || agent === 'grok') return row;
    return row + ' '.repeat(cols - stringWidth(plain[i]!));
  }).join('');
  return '\x1b[2J\x1b[H' + [...above, editor, ...below].join('\r\n') +
    `\x1b[${above.length + input.length};${Math.min(cols, x + 1)}H`;
}

beforeEach(() => { vi.useFakeTimers({ now: 60_000, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] }); });
afterEach(() => { vi.useRealTimers(); });

async function advance<T>(pending: Promise<T>) {
  await vi.advanceTimersByTimeAsync(6000);
  return pending;
}

async function deliver(agent: Module, cols: number, paint: Paint, line: string, painted: string) {
  const f = recordedSession(agent, { cols, rows: 24 });
  f.bytes(frame(agent, cols, paint, ''));
  await advance(f.settle());
  f.observed.write = data => {
    const echo = data === line ? painted : data;
    f.bytes(frame(agent, cols, paint, data === '\r' ? '' : echo));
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
