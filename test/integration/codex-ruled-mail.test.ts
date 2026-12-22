import { expect, it, vi } from 'vitest';
import { batch, recordedMailbox, recordedSession } from './recorded-nudge.js';
import { draftWords } from '../../src/agents/codex/lineBreaks.js';

const clear = '\x1b[2J\x1b[H';
const dim = (text: string) => '\x1b[2m' + text + '\x1b[0m';
const at = (row: number, column: number) => `\x1b[${row + 1};${column + 1}H`;

function frame(cols: number, effort: string, history: string[], draft = '', bare = false,
  footer = `  GPT-6 ${effort} · Context 99% left · weekly 76% left`, hint = '  1 monitor', rows = Infinity) {
  const rule = '\x1b[38;2;128;128;128m' + '─'.repeat(cols) + '\x1b[0m';
  const first = history.length;
  const pieces: string[] = [];
  if (draft) {
    let row = '';
    for (const word of draftWords(draft) ?? [draft]) {
      if (row && row.length + word.trimEnd().length > cols - 3) {
        pieces.push(row.trimEnd());
        row = '';
      }
      row += word;
    }
    pieces.push(row.trimEnd());
  }
  const editor = draft ? pieces.map((piece, i) => (i ? '  ' : '› ') + piece) :
    [bare ? '› ' : '› ' + dim('Ask Codex to do anything')];
  return clear + [...history, rule, ...editor, rule, footer, hint].join('\r\n') +
    at(Math.min(first + editor.length, rows - 4), 2 + (pieces.at(-1)?.length ?? 0));
}

const work = '• Working (7s • esc to interrupt)';
const queueHint = '  tab to queue message';

async function advanceDelivery<T>(start: () => Promise<T>) {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  try {
    const result = start();
    await vi.advanceTimersByTimeAsync(8_000);
    return await result;
  } finally { vi.useRealTimers(); }
}

for (const [cols, rows] of [[170, 40], [80, 24]] as const) {
  const size = `${cols}x${rows}`;
  const history = ['› A request', dim('▸ Worked for 7s'), ...Array.from({ length: rows }, (_, i) => '  Result ' + i)];
  const paint = (draft = '', hint?: string, above = history) => frame(cols, 'low', above, draft, false, undefined, hint, rows);

  async function afterAnswer(nudgeWhenBusy: 'queue' | 'hold' = 'queue') {
    const f = recordedSession('codex', { cols, rows });
    const mail = recordedMailbox(f.session, undefined, { nudgeWhenBusy });
    f.bytes(frame(cols, 'low', ['› A request', work]));
    await f.session.snapshot();
    expect(f.session.nudgeState(0, 'skip').reason).toBe('busy');
    f.bytes(paint());
    const screen = await f.session.snapshot();
    expect(screen.screen).not.toContain('Worked for');
    expect(f.session.nudgeState(0, 'skip').reason).toBe('busy');
    return { ...f, mail };
  }

  it('submits mail once after a long Codex answer at ' + size, async () => {
    const f = await afterAnswer();
    const id = f.mail.send();
    const receipt = vi.spyOn(f.session, 'noteInboxRead');
    const times: number[] = [];
    f.observed.write = data => {
      times.push(performance.now());
      if (data === '\r') f.mail.peekInbox();
      f.bytes(paint(data === batch.line ? data : ''));
    };
    await advanceDelivery(f.mail.tick);
    await f.mail.tick();
    expect(f.writes).toEqual([batch.line, '\r']);
    expect(times[1]! - times[0]!).toBe(1_200);
    expect(receipt).toHaveBeenCalledExactlyOnceWith([id], expect.any(Function));
    expect(f.mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [id], count: 1 } }]);
    expect(f.mail.mailbox.inbox(f.session.id, { markRead: false })).toMatchObject([{ id, state: 'nudged' }]);
    expect(f.session.nudgeState(f.session.lastChangeAt() + 2000, 'queue')).toMatchObject({ ready: true, queued: false });
  });

  it.each([0, 600])('uses Tab for the same Codex mail with the hint at %i ms at ' + size, async delay => {
    const f = await afterAnswer();
    const id = f.mail.send();
    const times: number[] = [];
    f.observed.write = data => {
      times.push(performance.now());
      if (data === '\t') f.bytes(paint('', undefined, [...history, work]));
      if (data !== batch.line) return;
      if (!delay) f.bytes(paint(data, queueHint, [...history, work]));
      else {
        f.bytes(paint(data));
        setTimeout(() => f.bytes(paint(data, queueHint)), delay);
      }
    };
    await advanceDelivery(f.mail.tick);
    expect(f.writes).toEqual([batch.line, '\t']);
    expect(times[1]! - times[0]!).toBe(1_200);
    expect(f.mail.audits).toContainEqual({ action: 'nudge-submitted', meta: { messageIds: [id], count: 1, queued: true } });
  });

  it.each(['work', 'prompt', 'menu', 'slash menu', 'edit', 'missing rule', 'viewer'])('withholds Codex mail for %s at ' + size, async change => {
    const f = await afterAnswer();
    f.mail.send();
    let person: Promise<string> | undefined;
    f.observed.write = data => {
      if (data !== batch.line) return;
      f.bytes(paint(data));
      setTimeout(() => {
        switch (change) {
          case 'work': f.bytes(paint(data, undefined, [...history, work])); break;
          case 'prompt': f.bytes(paint(data, '  Press enter to confirm')); break;
          case 'menu': f.bytes(paint(data, '┌──── Choose an option ────')); break;
          case 'slash menu': f.bytes(paint(data, undefined, [...history, '\x1b[7m› /model  choose a model\x1b[0m'])); break;
          case 'edit': f.bytes(paint(data + '!')); break;
          case 'missing rule': f.bytes('\x1b7' + at(rows - 3, 0) + '\x1b[2K\x1b8'); break;
          case 'viewer': person = f.session.write('x', { humanInput: true }); break;
        }
      }, 1_190);
    };
    await advanceDelivery(f.mail.tick);
    await person;
    const tail = change === 'viewer' ? ['\x15', 'x'] : change === 'work' ? ['\x15'] : [];
    expect(f.writes).toEqual([batch.line, ...tail]);
    expect(f.mail.mailbox.log()[0]?.state).toBe('waiting');
    expect(f.session['codexRunningTurn']).toBe(true);
  });

  it('queues Codex mail when the hint first appears after an idle paste at ' + size, async () => {
    const f = recordedSession('codex', { cols, rows });
    const mail = recordedMailbox(f.session);
    mail.send();
    f.bytes(frame(cols, 'low', ['› Last task', dim('  Worked for 3s')]));
    await f.session.snapshot();
    expect(f.session.nudgeState(f.session.lastChangeAt() + 2000, 'skip', true).ready).toBe(true);
    f.observed.write = data => f.bytes(data === batch.line ? paint(data, queueHint) : paint());
    await advanceDelivery(mail.tick);
    expect(f.writes).toEqual([batch.line, '\t']);
  });

  it('holds Codex mail and skips reminders after a long answer at ' + size, async () => {
    const f = await afterAnswer('hold');
    f.mail.send();
    await f.mail.tick();
    expect(await f.mail.due('skip')).toMatchObject({ outcome: 'skipped', reason: 'busy' });
    expect(f.writes).toEqual([]);
  });

  it('checks for a repaint between the delayed Codex read and the key at ' + size, async () => {
    const f = await afterAnswer();
    f.observed.write = data => f.bytes(data === batch.line ? paint(data) : paint());
    let changed = false;
    const current = () => {
      // This guard runs just after the session inspects its draft.
      if (!changed && f.writes.length === 1 && performance.now() >= 1_200) {
        changed = true;
        f.bytes(paint(batch.line, queueHint));
      }
      return true;
    };
    await advanceDelivery(() => f.session.deliverMailNudge({ ...batch, current }, () => f.session.lastChangeAt() + 2000));
    expect(changed).toBe(true);
    expect(f.writes).toEqual([batch.line, '\t']);
  });

  it('sends only one Codex Enter if the exact staged draft stays painted at ' + size, async () => {
    const f = await afterAnswer();
    f.mail.send();
    f.observed.write = data => { if (data === batch.line) f.bytes(paint(data)); };
    await advanceDelivery(f.mail.tick);
    await advanceDelivery(f.mail.tick);
    expect(f.writes).toEqual([batch.line, '\r']);
    expect(f.mail.mailbox.log()[0]?.state).toBe('waiting');
  });

  it.each([0, 1_400])('skips a Codex reminder before a %i ms hint if work was never read at ' + size, async delay => {
    const f = recordedSession('codex', { cols, rows });
    const mail = recordedMailbox(f.session);
    const tasks = ['› Older task', dim('  Worked for 3s'), '› Current task'];
    const stream = [...tasks, '• A partial answer.'];
    f.bytes(frame(cols, 'low', [...tasks, work]));
    f.bytes(frame(cols, 'low', stream));
    await f.session.snapshot();
    f.observed.write = data => {
      if (data === '\r') return;
      f.bytes(paint(data, delay ? undefined : queueHint, stream));
      if (delay) setTimeout(() => f.bytes(paint(data, queueHint, stream)), delay);
    };
    const result = await advanceDelivery(() => mail.due('skip'));
    expect(f.writes).toEqual([]);
    expect(result).toMatchObject({ outcome: 'skipped', reason: 'busy' });
    expect(f.session.nudgePendingLine()).toBeNull();
  });

  it.each(['idle', 'queue'])('chooses the %s key for a queue-policy Codex reminder at ' + size, async mode => {
    const f = await afterAnswer();
    f.observed.write = data => {
      if (data === 'scheduled reminder') f.bytes(paint(data, mode === 'queue' ? queueHint : undefined));
    };
    const result = await advanceDelivery(() => f.mail.due('queue'));
    expect(f.writes).toEqual(['scheduled reminder', mode === 'queue' ? '\t' : '\r']);
    expect(result.outcome).toBe(mode === 'queue' ? 'queued' : 'sent');
    expect(f.session['codexRunningTurn']).toBe(mode === 'queue');
  });
}

it.each([24, 17])('submits wrapped Codex mail when the paste scrolls the idle evidence off 80x%i', async rows => {
  const f = recordedSession('codex', { cols: 80, rows });
  const mail = recordedMailbox(f.session, undefined, { nudgeWhenBusy: 'hold' });
  const id = mail.send();
  const history = rows === 24 ? [dim('▸ Worked for 7s'), ...Array<string>(18).fill('  Another result.')] :
    ['  >_ OpenAI Codex (v1.0.0)', '  /review - review any changes and find issues', ...Array<string>(10).fill('')];
  if (rows === 24) {
    f.bytes(frame(80, 'low', ['› A request', work]));
    await f.session.snapshot();
    expect(f.session.nudgeState(0, 'skip', true).reason).toBe('busy');
  }
  f.bytes(frame(80, 'low', history));
  await f.session.snapshot();
  expect(f.session.nudgeState(f.session.lastChangeAt() + 2000, 'skip', true).ready).toBe(true);
  f.observed.write = data => f.bytes(data === '\r' ? frame(80, 'low', [work]) :
    frame(80, 'low', history, data, false, undefined, undefined, rows));
  await advanceDelivery(mail.tick);
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(mail.deliveryOutcomes).toEqual([{ action: 'nudge', meta: { messageIds: [id], count: 1 } }]);
});

it('sends and confirms Codex mail after a completed turn with a right-aligned warnings hint at 170 columns', async () => {
  const cols = 170;
  const history = ['› An earlier request', '• An example answer.', dim('  Worked for 4s • 00:04'),
    ...Array<string>(16).fill('')];
  const footer = '  GPT-6-Sol xhigh · Context 93% left · weekly 97% left · Daybreak off';
  const shortcut = '  ← for agents · ? for shortcuts';
  const warning = '⚠ 3 warnings · f2 to view';
  const hint = shortcut + ' '.repeat(cols - shortcut.length - warning.length) + warning;
  const f = recordedSession('codex', { cols, rows: 24 });
  const mail = recordedMailbox(f.session, () => f.session.lastChangeAt() + 2000,
    { nudgeWhenBusy: 'hold' });
  const id = mail.send();
  const running = ['› An earlier request', '• Working (1s • esc to interrupt)',
    ...Array<string>(17).fill('')];
  f.bytes(frame(cols, 'xhigh', running, '', false, footer, hint));
  await f.session.snapshot();
  expect(f.session.nudgeState(f.session.lastChangeAt() + 2000, 'skip', true).reason).toBe('busy');
  f.bytes(frame(cols, 'xhigh', history, '', false, footer, hint));
  const screen = await f.session.snapshot();
  expect(screen.cols).toBe(170);
  expect(screen.screen.split('\n').slice(-2)).toEqual([footer, hint]);
  expect(screen.cursor).toEqual({ x: 2, y: 20 });
  const observedAt = f.session.lastChangeAt();
  f.session.nudgeState(observedAt, 'skip', true);
  expect(f.session.nudgeState(observedAt + 2000, 'skip', true)).toMatchObject({ ready: true });
  let typed = '';
  f.observed.write = data => {
    if (data === '\r') f.bytes(frame(cols, 'xhigh', [`› ${typed}`, '• Working (1s • esc to interrupt)'],
      '', false, footer, hint));
    else {
      typed = data;
      f.bytes(frame(cols, 'xhigh', history, data, false, footer, hint));
    }
  };
  await mail.tick();
  expect(f.writes).toEqual([expect.stringContaining(id), '\r']);
  await mail.tick();
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state).toBe('nudged');
});

for (const cols of [80, 112]) {
  for (const effort of ['low', 'xhigh']) {
    for (const firstTurn of [true, false]) {
      it(`sends and confirms Codex mail at ${cols} columns with ${effort} effort ${firstTurn ? 'on the welcome screen' : 'after a turn'}`, async () => {
        const f = recordedSession('codex', { cols, rows: 24 });
        const mail = recordedMailbox(f.session);
        const id = mail.send();
        const history = firstTurn ? ['  >_ OpenAI Codex (v1.0.0)',
          '  /review - review any changes and find issues', '• Model changed to GPT-6 for this session only',
          '• Another session notice'] :
          ['› An earlier request', '• An example answer.', dim('  Worked for 4s • 00:04')];
        f.bytes(frame(cols, effort, history));
        await f.session.snapshot();
        f.session.nudgeState(0, undefined, true);
        let typed = '';
        f.observed.write = data => {
          if (data === '\r') {
            f.bytes(frame(cols, effort, [`› ${typed}`,
              '• Working (1s • esc to interrupt)']));
          } else {
            typed = data;
            f.bytes(frame(cols, effort, history, data));
          }
        };
        await mail.tick();
        expect(f.writes).toEqual([expect.stringContaining(id), '\r']);
        await mail.tick();
        expect(mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state).toBe('nudged');
      });
    }
  }
}

it('waits for the owned Codex draft before sending idle Enter', async () => {
  const cols = 80;
  const history = ['  >_ OpenAI Codex (v1.0.0)',
    '  /review - review any changes and find issues'];
  const f = recordedSession('codex', { cols, rows: 24 });
  const mail = recordedMailbox(f.session);
  const id = mail.send();
  f.bytes(frame(cols, 'low', history));
  await f.session.snapshot();
  f.observed.write = data => {
    if (data === '\r') f.bytes(frame(cols, 'low', [`› ${id}`, '• Working (1s • esc to interrupt)']));
  };
  await mail.tick();
  expect(f.writes).toEqual([expect.stringContaining(id)]);
  const body = f.writes[0]!;
  f.bytes(frame(cols, 'low', history, body));
  await mail.tick();
  expect(f.writes).toEqual([body, '\r']);
});

it.each([80, 112])('sends mail from the rendered bare Codex marker at %i columns', async cols => {
  const history = ['  >_ OpenAI Codex (v1.0.0)',
    '  /review - review any changes and find issues'];
  const f = recordedSession('codex', { cols, rows: 24 });
  const mail = recordedMailbox(f.session);
  const id = mail.send();
  f.bytes(frame(cols, 'low', history, '', true));
  await f.session.snapshot();
  f.observed.write = data => {
    if (data === '\r') f.bytes(frame(cols, 'low', [`› ${id}`, '• Working (1s • esc to interrupt)']));
    else f.bytes(frame(cols, 'low', history, data));
  };
  await mail.tick();
  expect(f.writes).toEqual([expect.stringContaining(id), '\r']);
  await mail.tick();
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state).toBe('nudged');
});

it('keeps a running Codex turn busy across a repaint without its work row', async () => {
  const f = recordedSession('codex', { cols: 80, rows: 24 });
  f.bytes(frame(80, 'low', ['› Earlier request', '• Working (3s • esc to interrupt)']));
  await f.session.snapshot();
  f.session.nudgeState(0, 'skip', true);
  f.bytes(frame(80, 'low', ['› Earlier request', '• An answer still streaming.']));
  await f.session.snapshot();
  expect(f.session.nudgeState(10_000, 'skip', true).reason).toBe('busy');
  f.bytes(frame(80, 'low', ['› Earlier request', '  Worked for 3s • 00:03']));
  await f.session.snapshot();
  expect(f.session.nudgeState(15_000, 'skip', true).reason).toBe('busy');
  f.bytes(frame(80, 'low', ['› Earlier request', '• An answer.', dim('  Worked for 3s • 00:03')]));
  await f.session.snapshot();
  expect(f.session.nudgeState(20_000, 'skip', true).reason).not.toBe('busy');
});

for (const completion of ['▸ Worked for 54s • 18:19', '▸ Worked for 54s', '  Worked for 54s']) {
  it(`releases a 40-row Codex mail hold after ${completion}`, async () => {
    const cols = 170;
    const footer = '  GPT-6-Sol xhigh · Context 93% left · weekly 97% left · Daybreak off';
    const shortcut = '  ← for agents · ? for shortcuts';
    const warning = '⚠ 3 warnings · f2 to view';
    const hint = shortcut + ' '.repeat(cols - shortcut.length - warning.length) + warning;
    const running = ['› An earlier request', '• Working (54s • esc to interrupt)',
      ...Array<string>(33).fill('')];
    const finished = ['› An earlier request', '• An example answer.',
      ...Array<string>(31).fill(''), '  └ Tip: a previous hint', dim(completion)];
    const f = recordedSession('codex', { cols, rows: 40 });
    const mail = recordedMailbox(f.session, () => f.session.lastChangeAt() + 2000,
      { nudgeWhenBusy: 'hold' });
    const id = mail.send();
    f.bytes(frame(cols, 'xhigh', running, '', false, footer, hint));
    await f.session.snapshot();
    expect(f.session.nudgeState(f.session.lastChangeAt() + 2000, 'skip', true).reason).toBe('busy');
    f.bytes(frame(cols, 'xhigh', finished, '', false, footer, hint));
    const screen = await f.session.snapshot();
    expect(screen.cursor).toEqual({ x: 2, y: 36 });
    expect(screen.screen.split('\n').slice(35)).toEqual([
      '─'.repeat(cols), '› Ask Codex to do anything', '─'.repeat(cols), footer, hint,
    ]);
    expect(f.session.nudgeState(f.session.lastChangeAt() + 2000, 'skip', true)).toMatchObject({ ready: true });
    let typed = '';
    f.observed.write = data => {
      if (data === '\r') f.bytes(frame(cols, 'xhigh', [`› ${typed}`, '• Working (1s • esc to interrupt)',
        ...Array<string>(33).fill('')], '', false, footer, hint));
      else {
        typed = data;
        f.bytes(frame(cols, 'xhigh', finished, data, false, footer, hint));
      }
    };
    await mail.tick();
    expect(f.writes).toEqual([expect.stringContaining(id), '\r']);
    await mail.tick();
    expect(mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state).toBe('nudged');
  });
}

it.each(['split', 'combined'])('holds Codex mail after a %s work and streaming repaint before the first read', async mode => {
  const f = recordedSession('codex', { cols: 80, rows: 24 });
  const work = frame(80, 'low', ['› Earlier request', '• Working (2s • esc to interrupt)']);
  const stream = frame(80, 'low', ['› Earlier request', '• An answer still streaming.']);
  if (mode === 'split') f.bytes(work);
  f.bytes(mode === 'split' ? stream : work + stream);
  await f.session.snapshot();
  expect(f.session.nudgeState(f.session.lastChangeAt() + 2000, 'skip', true).reason).toBe('busy');
});

it('holds Codex mail when a dim completion scrolls away before the mailbox read', async () => {
  const f = recordedSession('codex', { cols: 80, rows: 24 });
  f.bytes(frame(80, 'low', ['› Earlier request', '• Working (2s • esc to interrupt)']));
  await f.session.snapshot();
  expect(f.session.nudgeState(f.session.lastChangeAt() + 2000, 'skip', true).reason).toBe('busy');
  f.bytes(frame(80, 'low', ['› Earlier request', dim('▸ Worked for 2s')]));
  f.bytes(frame(80, 'low', ['› Earlier request', '• An answer.', '• Later notice.']));
  await f.session.snapshot();
  expect(f.session.nudgeState(f.session.lastChangeAt() + 2000, 'skip', true).reason).toBe('busy');
});

it('keeps an older completion from releasing Codex mail while the new editor redraws', async () => {
  const f = recordedSession('codex', { cols: 94, rows: 24 });
  const mail = recordedMailbox(f.session, undefined, { nudgeWhenBusy: 'hold' });
  mail.send();
  const history = ['› First request', dim('▸ Worked for 2s'), '› Second request'];
  f.bytes(frame(94, 'low', [...history, '• Working (1s • esc to interrupt)']));
  await f.session.snapshot();
  const state = () => f.session.nudgeState(f.session.lastChangeAt() + 2000, 'skip', true);
  expect(state().reason).toBe('busy');
  const stream = [...history, '• An answer still streaming.'];
  const repaint = frame(94, 'low', stream);
  const split = repaint.indexOf('\x1b[38;2;128;128;128m');
  f.bytes(repaint.slice(0, split));
  await f.session.snapshot();
  expect(state().ready).toBe(false);
  f.bytes(repaint.slice(split));
  await f.session.snapshot();
  expect(f.session.nudgeState(f.session.lastChangeAt() + 2000, 'skip').reason).toBe('busy');
  f.observed.write = data => f.bytes(frame(94, 'low', stream, data));
  await mail.tick();
  expect(f.writes).toEqual([]);
  expect(state().reason).toBe('busy');
});

it('does not read the styled Codex viewport while applying output', async () => {
  const f = recordedSession('codex', { cols: 170, rows: 40 });
  f.bytes(frame(170, 'low', ['› A request', '• Working (1s • esc to interrupt)']));
  const renderer = f.session['renderer'];
  await renderer.flush();
  const styled = vi.spyOn(renderer, 'styledLines');
  for (let i = 0; i < 96; i++) f.bytes(at(0, 10) + i % 10);
  await renderer.flush();
  expect(styled.mock.calls).toHaveLength(0);
});

for (const route of ['mail', 'schedule', 'direct']) {
  it.each(['unchanged', 'edited'])('checks the %s Codex draft after the 1,200 ms paste window for ' + route, async state => {
    const f = recordedSession('codex', { cols: 120, rows: 24 });
    const mail = recordedMailbox(f.session);
    const history = ['› A request', dim('▸ Worked for 13s')];
    const body = route === 'mail' ? batch.line : 'scheduled reminder';
    if (route === 'mail') mail.send();
    f.bytes(frame(120, 'low', history));
    await f.session.snapshot();
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const times: number[] = [];
      f.observed.write = data => {
        times.push(performance.now());
        if (data === '\r') f.bytes(frame(120, 'low', ['› ' + body, '• Working (1s • esc to interrupt)']));
        else {
          f.bytes(frame(120, 'low', history, data));
          if (state === 'edited') setTimeout(() => f.bytes(frame(120, 'low', history, data + '!')), 1_100);
        }
      };
      const delivery = route === 'mail' ? mail.tick() : route === 'schedule' ? mail.due() :
        f.session.writeWithResult(body, { submitMode: 'on' });
      await vi.advanceTimersByTimeAsync(8_000);
      await delivery;
      expect(f.writes).toEqual(state === 'edited' ? [body] : [body, '\r']);
      if (state === 'unchanged') expect(times[1]! - times[0]!).toBe(1_200);
    } finally { vi.useRealTimers(); }
  });
}
