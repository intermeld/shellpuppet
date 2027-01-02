import { afterEach, expect, it, vi } from 'vitest';
import { submitOutcome } from '../../src/core/session.js';
import { barCommandList } from '../../src/agents/barCommand.js';
import { recordedSession } from '../integration/recorded-nudge.js';

type Agent = 'opencode' | 'mimo';
type Drawing = {
  names?: readonly string[];
  selected?: readonly number[];
  marked?: readonly number[];
  inputSelected?: boolean;
  caret?: 'hidden' | 'end' | 'elsewhere';
  description?: string;
  stars?: boolean;
  split?: boolean;
  short?: boolean;
  busy?: boolean;
};
const agents = ['opencode', 'mimo'] as const;
const choices = ['/exit', '/q', '/quit', '/lake', '/plan', '/list', '/details', '/new', '/about'];
const reset = '\x1b[0m';
const at = (row: number, col = 0) => '\x1b[' + (row + 1) + ';' + (col + 1) + 'H';

// A centred 75-cell welcome box and the wider editor under a transcript.
// Use different palettes, including a uniform left edge for MiMo.
function screen(agent: Agent, centred: boolean, body: string, options: Drawing = {}) {
  const { names = [], selected = [0], marked = selected, caret = 'end' } = options;
  const left = centred ? 23 : 2;
  const width = centred ? 75 : 116;
  const stars = agent === 'mimo' && centred && options.stars;
  const margin = stars ? '✦ ✧'.padEnd(left) : ' '.repeat(left);
  const outside = stars ? '✶' : '';
  const edge = '\x1b[36m┃' + reset;
  const base = agent === 'mimo' ? '\x1b[44m' : '\x1b[48;2;31;47;50m';
  const focus = agent === 'mimo' ? '\x1b[45m' : '\x1b[48;2;47;80;71m';
  const plain = '\x1b[38;2;238;238;238m';
  const active = '\x1b[38;2;10;10;10m';
  const rows = names.map((name, index) => {
    const chosen = selected.includes(index);
    const bar = marked.includes(index) && agent === 'opencode' ? edge : '\x1b[90m┃' + reset;
    const label = (' ' + name).padEnd(14);
    const description = (options.description ?? 'Choose sample ' + index).padEnd(width - 2 - label.length);
    const nameInk = agent === 'mimo' && marked.includes(index) ? active : plain;
    return margin + bar + (chosen ? focus : base) + nameInk + label +
      (options.split && chosen ? base : '') + (chosen ? '\x1b[30m' : '\x1b[90m') + description + reset +
      (options.short ? '' : '┃') + outside;
  });
  const box = (text: string, fill = base) =>
    margin + edge + fill + plain + text + '\x1b[39m' + ' '.repeat(width - 1 - text.length) + reset + outside;
  const textRow = centred ? 17 : 27;
  const footer = options.busy ? 'esc interrupt' : agent === 'mimo' ? 'tab switch mode  ctrl+p settings' : 'ctrl+p commands';
  return '\x1b[2J\x1b[H' + (stars ? '✦' : 'Previous turn') + at(textRow - rows.length - 1) +
    [...rows, box(''), box('  ' + body, options.inputSelected ? focus : base), box(''), box('  Build · Example'), margin + '╹' + '▀'.repeat(width - 1) + outside,
      '   ' + footer].join('\r\n') +
    (caret === 'hidden' ? '\x1b[?25l' + at(1) : '\x1b[?25h' + at(textRow, left + 3 + body.length - Number(caret === 'elsewhere')));
}

afterEach(() => vi.restoreAllMocks());

async function editor(agent: Agent, centred = true) {
  const f = recordedSession(agent, { cols: 120, rows: 34 });
  Reflect.set(f.session, 'command', agent);
  const draw = (body: string, options?: Drawing) => screen(agent, centred, body, options);
  f.bytes(draw(''));
  await f.session.snapshot();
  let now = 0;
  let enterAt: number | undefined;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const clock = (tick: (time: number) => void) => vi.spyOn(f.session, 'pauseSubmit').mockImplementation(ms => {
    now += ms;
    tick(now);
    return Promise.resolve();
  });
  clock(() => {});
  const submit = async (echo: string, body = '/exit', after = draw(''), submitMode: 'on' | 'auto' = 'on') => {
    f.observed.write = data => {
      if (data === '\r') enterAt = now;
      f.bytes(data === '\r' ? after : echo);
    };
    const result = await f.session.writeWithResult(body, { submitMode });
    return { writes: f.writes, ...submitOutcome(result, true) };
  };
  return { ...f, draw, submit, clock, enterAt: () => enterAt };
}

for (const agent of agents) {
  for (const centred of [true, false]) {
    it.each([1, 2, 9])(agent + (centred ? ' welcome' : ' session') + ' sends one Enter for %i choices', async count => {
      const f = await editor(agent, centred);
      const names = choices.slice(0, count).reverse();
      const echo = f.draw('/exit', { names, selected: [count - 1], stars: true });
      expect(await f.submit(echo, '/exit', f.draw(''), centred ? 'on' : 'auto'))
        .toEqual({ writes: ['/exit', '\r'], outcome: 'submitted' });
    });
  }

  it.each([
    ['a prefix', '/ex', { names: choices.slice(0, 2) }],
    ['another selection', '/exit', { names: choices, selected: [1] }],
    ['no highlight', '/exit', { names: choices, selected: [] }],
    ['two highlights', '/exit', { names: choices, selected: [0, 8] }],
    ['two highlights hiding the plain row', '/exit', { names: ['/exit', '/q', '/quit'], selected: [1, 2] }],
    ['two identical backgrounds', '/exit', { names: ['/exit', '/q'], selected: [0, 1] }],
    ['a second choice highlighted', '/exit', { names: ['/exit', '/q'], selected: [1] }],
    ['a plain single row', '/exit', { names: ['/exit'], selected: [] }],
    ['a partly highlighted row', '/exit', { names: choices, split: true }],
    ['a wrong text background', '/exit', { names: ['/exit', '/q'], selected: [1], inputSelected: true }],
    ['a conflicting mark', '/exit', { names: ['/exit', '/q'], marked: [1] }],
    ['no mark on a single entry', '/exit', { names: ['/exit'], marked: [] }],
    ['two marks', '/exit', { names: choices, marked: [0, 1] }],
    ['a longer name', '/exit', { names: ['/exit?'], description: '' }],
    ['a hidden caret', '/exit', { names: choices, caret: 'hidden' }],
    ['a missing right edge', '/exit', { names: choices, short: true }],
    ['a visible caret in the command', '/exit', { names: choices, caret: 'elsewhere' }],
    ['a busy turn', '/exit', { names: choices, busy: true }],
  ] as const)(agent + ' holds Enter for %s', async (_, body, options) => {
    const f = await editor(agent);
    expect(await f.submit(f.draw(body, options), body)).toEqual({ writes: [body], outcome: 'withheld', reason: 'line-not-seen' });
  });

  it.each(['/exitx', ' /exit', '/edit', '/exit extra', '/exit\nother'])(agent + ' rejects a different box %j', async text => {
    const f = await editor(agent);
    expect((await f.submit(f.draw(text, { names: choices }))).writes).toEqual(['/exit']);
  });

  it(agent + ' accepts an exact name followed by blank padding without a description', async () => {
    const f = await editor(agent);
    const echo = f.draw('/exit', { names: ['/q', '/exit'], selected: [1], description: '' });
    expect(await f.submit(echo)).toEqual({ writes: ['/exit', '\r'], outcome: 'submitted' });
  });

  it(agent + ' requires a visible cursor even at the exact end and keeps mail out', async () => {
    const f = await editor(agent);
    f.bytes(f.draw('/exit', { names: choices, stars: true }));
    const { screen } = await f.session.snapshot();
    const view = f.session['nudgeView']();
    expect(view).toMatchObject({ cursor: { x: 31, y: 17 }, cursorHidden: false });
    expect(barCommandList(agent, view, '/exit')).toBeDefined();
    expect(barCommandList(agent, { ...view, cursorHidden: true }, '/exit')).toBeUndefined();
    expect(barCommandList(agent, { ...view, cursor: undefined }, '/exit')).toBeUndefined();
    expect(f.session.answerablePrompt(screen)).toBeNull();
    expect(f.session.nudgeReadyWithLine('/exit')).toBe(false);
    expect(await f.deliver()).toMatchObject({ outcome: 'unknown', reason: 'input-box-not-found' });
    expect(f.writes).toEqual([]);
  });

  it(agent + ' cannot claim an old command when the cursor merely reappears', async () => {
    const f = await editor(agent);
    const echo = f.draw('/exit', { names: choices });
    f.bytes(echo + '\x1b[?25l');
    await f.session.snapshot();
    expect((await f.submit('\x1b[?25h', '/exit', f.draw(''), 'auto')).writes).not.toContain('\r');
  });

  it(agent + ' sends the exact selection once through a launcher and recognises its new panel', async () => {
    const f = await editor(agent);
    Reflect.set(f.session, 'command', 'pwsh');
    const echo = f.draw('/lake', { names: choices, selected: [3] });
    const panel = '\x1b[2J\x1b[HSelect lake\r\n❯ North\r\n  South';
    expect(await f.submit(echo, '/lake', panel, 'auto')).toEqual({ writes: ['/lake', '\r'], outcome: 'submitted' });
  });

  it(agent + ' rejects a second highlighted command across a gap in the list', async () => {
    const f = await editor(agent);
    const echo = f.draw('/exit', { names: ['/q', '/exit'], selected: [0, 1] }).replace('\r\n', '\r\n\r\n');
    expect((await f.submit(echo)).writes).toEqual(['/exit']);
  });

  for (const cursor of ['visible', 'hidden']) {
    it.each(['review> ', '❯ ', '$ ', '', 'PS D:\\sample> '])(
      agent + ' ignores an old list above shell prompt %j with the cursor ' + cursor, async prompt => {
        const f = await editor(agent);
        Reflect.set(f.session, 'command', 'pwsh');
        const echo = f.draw('/exit', { names: choices }) + at(31) + prompt + (cursor === 'hidden' ? '\x1b[?25l' : '');
        expect((await f.submit(echo, '/exit', f.draw(''), 'auto')).writes).toEqual(['/exit']);
      });
  }

  it(agent + ' waits for the cursor to return and settle at the end', async () => {
    const f = await editor(agent);
    f.clock(time => {
      if (time === 200) f.bytes('\x1b[?25h');
    });
    expect((await f.submit(f.draw('/exit', { names: choices }) + '\x1b[?25l')).writes).toEqual(['/exit', '\r']);
    expect(f.enterAt()).toBeGreaterThanOrEqual(350);
  });

  it.each(['changed selection', 'hidden cursor'])(agent + ' refuses a %s at the final drain', async change => {
    const f = await editor(agent);
    const renderer = f.session['renderer'];
    const flush = renderer.flush.bind(renderer);
    let drains = 0;
    vi.spyOn(renderer, 'flush').mockImplementation(() => {
      if (performance.now() === 150 && ++drains === 2) {
        f.bytes(change === 'hidden cursor' ? '\x1b[?25l' : f.draw('/exit', { names: choices, selected: [1] }));
      }
      return flush();
    });
    expect((await f.submit(f.draw('/exit', { names: choices }))).writes).toEqual(['/exit']);
    expect(drains).toBeGreaterThanOrEqual(2);
  });

  it(agent + ' keeps the same selected command when only the conversation changes at the final drain', async () => {
    const f = await editor(agent, false);
    const renderer = f.session['renderer'];
    const flush = renderer.flush.bind(renderer);
    let drains = 0;
    vi.spyOn(renderer, 'flush').mockImplementation(() => {
      if (performance.now() === 150 && ++drains === 2) f.bytes('\x1b7' + at(0) + 'Updated answer\x1b8');
      return flush();
    });
    expect(await f.submit(f.draw('/exit', { names: choices }))).toEqual({ writes: ['/exit', '\r'], outcome: 'submitted' });
    expect(drains).toBeGreaterThanOrEqual(2);
  });

  it(agent + ' refuses a click queued before the body reaches the PTY', async () => {
    const f = await editor(agent);
    const sending = f.submit(f.draw('/exit', { names: choices }));
    const click = f.session.writeBinary(Buffer.from([27, 91, 77, 32, 35, 34]), { terminalReport: true });
    const result = await sending;
    await click;
    expect(result.writes).not.toContain('\r');
    expect(result.outcome).toBe('withheld');
  });

  it.each(['/tmp/x', '/export notes.md'])(agent + ' keeps %s out of an open command list', async body => {
    const f = await editor(agent);
    expect((await f.submit(f.draw(body, { names: choices }), body)).writes).toEqual([body]);
  });

  it.each(['a path', 'a message'])(agent + ' still requires a caret for %s with the list closed', async kind => {
    const f = await editor(agent);
    const body = kind === 'a path' ? '/tmp/x' : 'A small sample';
    expect((await f.submit(f.draw(body, { caret: 'hidden' }), body)).writes).toEqual([body]);
  });

  it(agent + ' reports a command left on screen as unconfirmed without a retry', async () => {
    const f = await editor(agent);
    const echo = f.draw('/exit', { names: choices, caret: 'end' });
    expect(await f.submit(echo, '/exit', echo)).toEqual({ writes: ['/exit', '\r'], outcome: 'unconfirmed' });
  });

  it(agent + ' waits for the list after an early echo, then for its descriptions to settle', async () => {
    const f = await editor(agent);
    f.clock(time => {
      if (time < 200 || time >= 600) return;
      f.bytes(f.draw('/exit', { names: choices, description: time < 300 ? 'First' : 'Second', stars: time % 100 === 0 }));
    });
    expect((await f.submit(f.draw('/exit'))).writes).toEqual(['/exit', '\r']);
    expect(f.enterAt()).toBeGreaterThanOrEqual(450);
  });

  it.each(['changing', 'gone', 'prefix without a list'])(agent + ' waits while the list is %s', async state => {
    const f = await editor(agent);
    const body = state === 'prefix without a list' ? '/ex' : '/exit';
    const echo = f.draw(body, { names: choices });
    f.clock(time => f.bytes(f.draw(body, state === 'changing' ? { names: choices, description: String(time) } : {})));
    expect((await f.submit(state === 'prefix without a list' ? f.draw(body) : echo, body)).writes).toEqual([body]);
  });

  it.each(['key', 'click'])(agent + ' withholds Enter after a viewer %s', async action => {
    const f = await editor(agent);
    let interrupt: Promise<unknown> | undefined;
    f.clock(() => {
      interrupt ??= action === 'key' ? f.session.write('x', { humanInput: true })
        : f.session.write('\x1b[<0;3;2M', { terminalReport: true });
    });
    const result = await f.submit(f.draw('/exit', { names: choices }));
    await interrupt;
    expect(result.writes).not.toContain('\r');
    expect(result.outcome).toBe('withheld');
  });

  it.each(['/export notes.md', '/tmp/x'])(agent + ' keeps ordinary submission for %s after the menu closes', async body => {
    const f = await editor(agent);
    expect((await f.submit(f.draw(body), body)).writes).toEqual([body, '\r']);
  });
}

it('distinguishes two OpenCode backgrounds by the matching edge when the box has its own fill', async () => {
  const f = await editor('opencode');
  const echo = f.draw('/exit', { names: ['/exit', '/q'] }).replace('\x1b[48;2;31;47;50m', '\x1b[42m');
  expect(await f.submit(echo)).toEqual({ writes: ['/exit', '\r'], outcome: 'submitted' });
});

it('compares MiMo name colours across a different palette and rejects mixed ink', async () => {
  const f = await editor('mimo');
  const echo = f.draw('/exit', { names: ['/exit', '/q'] })
    .replaceAll('\x1b[38;2;238;238;238m', '\x1b[96m').replace('\x1b[38;2;10;10;10m', '\x1b[32m');
  f.bytes(echo);
  await f.session.snapshot();
  expect(barCommandList('mimo', f.session['nudgeView'](), '/exit')).toBeDefined();
  f.bytes(echo.replace('/exit', '/ex\x1b[96mit'));
  await f.session.snapshot();
  expect(barCommandList('mimo', f.session['nudgeView'](), '/exit')).toBeUndefined();
});

it('withholds two MiMo backgrounds with no baseline and identical edges', async () => {
  const f = await editor('mimo');
  const echo = f.draw('/exit', { names: ['/exit', '/q'] }).replace('\x1b[44m', '\x1b[42m');
  expect(await f.submit(echo)).toEqual({ writes: ['/exit'], outcome: 'withheld', reason: 'line-not-seen' });
});
