import { stripVTControlCharacters } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { readCodexInput } from '../../src/agents/codex/nudge.js';
import { latestResult, signatureFor } from '../../src/core/reasoning.js';
import { recordedMailbox, recordedSession } from './recorded-nudge.js';

const dim = (text: string) => '\x1b[2m' + text + '\x1b[0m';
const work = '• Working (7s • esc to interrupt)';
const done = dim('  Worked for 1s • 00:28');
const status = '  GPT-example xhigh · Context 100% left · weekly 89% left · Mode off';
const shortcuts = '  ← for agents · ? for shortcuts';
const question = '› Without any tool, reply with exactly these two words on one line: garden';
const answer = [question, '  pong. Then stop, please, and wait for me.', '', dim('•') + ' garden pong', '', done];

afterEach(() => { vi.useRealTimers(); });

async function advance<T>(delivery: Promise<T>) {
  await vi.advanceTimersByTimeAsync(8_000);
  return delivery;
}

for (const [cols, rows] of [[80, 24], [90, 27], [170, 40]] as const) {
  const size = cols + 'x' + rows;
  const rule = '\x1b[38;2;128;128;128m' + '─'.repeat(cols) + '\x1b[0m';
  const ids = 'm51, '.repeat(Math.floor((cols - 3) / 5)).trimEnd();
  const head = '[ShellPuppet] Messages ' + ids.slice(0, cols - 26);
  const two = [cols === 80 ? '[ShellPuppet] Message m51 from parent is waiting. Read it with the' : head,
    'session_inbox tool.'];
  const prompt = ['Review ' + 'garden '.repeat(Math.floor((cols - 10) / 7)).trimEnd(), 'arrangements today.'];

  // Fill the terminal cells without a line break so xterm marks even the
  // short rows and the closing rule as continuations. Restore the live caret.
  function screen(history: string[], pieces: string[] = [], hint = shortcuts) {
    const input = pieces.length ? pieces.map((part, i) => (i ? '  ' : '› ') + part) :
      ['› ' + dim('Ask Codex to do anything')];
    const lines = [...history, rule, ...input, rule, status, hint];
    const paint = lines.map(line => line + ' '.repeat(cols - stripVTControlCharacters(line).length)).join('');
    return '\x1b[2J\x1b[H' + paint + '\x1b[' + (history.length + input.length + 1) + ';' +
      (3 + (pieces.at(-1)?.length ?? 0)) + 'H';
  }

  async function editor(busy = false, draft: string[] = []) {
    const f = recordedSession('codex', { cols, rows });
    const history = ['› A request', busy ? work : done];
    const paint = (pieces: string[]) => f.bytes(screen(history, pieces, busy ? '  tab to queue message' : shortcuts));
    f.bytes(screen(history, draft));
    await f.session.snapshot();
    f.session.nudgeState(f.session.lastChangeAt(), undefined, true);
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const mail = (line: string) => f.session.deliverMailNudge({ ids: ['m51'], line }, () => f.session.lastChangeAt() + 2000);
    return { ...f, paint, mail };
  }

  it('recognises every row of a wrapped Codex draft at ' + size, async () => {
    const f = recordedSession('codex', { cols, rows });
    f.bytes(screen([done], two));
    const { cursor } = await f.session.snapshot();
    const { lines } = await f.session.styledScreen();
    expect(lines.slice(2).map(line => line.wrapped)).toEqual([true, true, true, true, true]);
    expect(readCodexInput({ rows: lines.map(line => line.text), styled: lines, viewportCols: cols, cursor }))
      .toMatchObject({ span: { occupied: true, cursor: { x: 2 + two[1]!.length, y: 3 } } });
  });

  for (const busy of [false, true]) {
    const mode = busy ? 'during a turn' : 'when idle';
    for (const pieces of [['[ShellPuppet] Read message m51.'], two, [head, ids, two[1]!]]) {
      it('submits ' + pieces.length + ' rows of Codex mail once ' + mode + ' at ' + size, async () => {
        const f = await editor(busy);
        const line = pieces.join(' ');
        f.observed.write = data => data === line ? f.paint(pieces) : f.bytes(screen([work]));
        await advance(f.mail(line));
        expect(f.writes).toEqual([line, busy ? '\t' : '\r']);
      });
    }

    it.each(['second row', 'extra row'])('holds Codex mail after a change to the %s ' + mode + ' at ' + size, async change => {
      const f = await editor(busy);
      const line = two.join(' ');
      f.observed.write = () => f.paint(change === 'second row' ? [two[0]!, 'session_inbox note.'] : [...two, 'my notes']);
      await advance(f.mail(line));
      expect(f.writes).toEqual([line]);
    });

    it('leaves a personal Codex draft alone ' + mode + ' at ' + size, async () => {
      const f = await editor(busy, prompt);
      await advance(f.mail(two.join(' ')));
      expect(f.writes).toEqual([]);
    });
  }

  it.each(['scheduled', 'typed'])('submits a wrapped %s Codex prompt once at ' + size, async route => {
    const f = await editor();
    const line = prompt.join(' ');
    f.observed.write = data => data === line ? f.paint(prompt) : f.bytes(screen([work]));
    if (route === 'scheduled') await advance(recordedMailbox(f.session).due('skip', line));
    else await advance(f.session.writeWithResult(line, { submitMode: 'on' }));
    expect(f.writes).toEqual([line, '\r']);
  });

  it('reads just the Codex answer above the wrapped editor at ' + size, async () => {
    const f = recordedSession('codex', { cols, rows });
    f.bytes(screen(answer));
    const { lines } = await f.session.styledScreen();
    expect(lines.slice(1).every(line => line.wrapped)).toBe(true);
    expect(latestResult(lines, signatureFor('codex')!)).toEqual({
      found: true, answer: ['• garden pong'], trailer: ['  Worked for 1s • 00:28'], prompt: question,
      status: [status, shortcuts],
    });
  });

  it('withholds a wrapped Codex result during work or with an unsent draft at ' + size, async () => {
    const f = recordedSession('codex', { cols, rows });
    f.bytes(screen([...answer, work]));
    const result = async () => latestResult((await f.session.styledScreen()).lines, signatureFor('codex')!);
    expect.soft(await result()).toMatchObject({ found: false, reason: 'busy' });
    f.bytes(screen(answer, prompt));
    expect(await result()).toMatchObject({ found: false, reason: 'prompt-typed' });
  });
}
