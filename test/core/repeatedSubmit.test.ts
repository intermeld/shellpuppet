import { expect, it } from 'vitest';
import { submitOutcome } from '../../src/core/session.js';
import { claudeLivePanel } from '../fixtures/claudePlanPanel.js';
import { frame } from '../integration/nudge-frame.js';
import { recordedSession } from '../integration/recorded-nudge.js';

function terminal(agent: 'claude' | 'muse') {
  const f = recordedSession(agent, { cols: 120, rows: 34 });
  Reflect.set(f.session, 'command', agent);
  return f;
}

function afterTurn(agent: 'claude' | 'muse', previous: string, draft: string) {
  const editor = frame(agent, 120, 'word', draft);
  const turn = agent === 'claude' ? '● pong' : '◆ pong';
  return editor.replace('\x1b[H', '\x1b[H❯ ' + previous + '\r\n' + turn + '\r\n')
    .replace('\x1b[2;' + (3 + draft.length) + 'H', '\x1b[4;' + (3 + draft.length) + 'H');
}

for (const agent of ['claude', 'muse'] as const) {
  it.each(['wait', 'interrupt', 'binary interrupt'])('protects a late viewer echo of a repeated ' + agent + ' line (%s)', async action => {
    const f = terminal(agent);
    const draw = (draft: string) => afterTurn(agent, 'Go', draft);
    const viewer = (text: string) => action === 'binary interrupt' ? f.session.writeBinary(Buffer.from(text))
      : f.session.write(text, { humanInput: true });
    f.bytes(draw(''));
    await f.session.snapshot();
    await viewer('Go');
    let interruption: Promise<unknown> | undefined;
    f.observed.write = text => {
      if (text === '\r') f.bytes(draw(''));
      if (text !== 'Go') return;
      // Only the viewer's copy has reached the screen when the caller checks its echo.
      f.bytes(draw('Go'));
      if (action !== 'wait') interruption = f.session.snapshot().then(async () => viewer('!'));
    };
    const result = await f.session.writeWithResult('Go', { submitMode: 'auto' });
    await interruption;
    expect(f.writes).toEqual(action === 'wait' ? ['Go', 'Go'] : ['Go', 'Go', '!']);
    expect(submitOutcome(result)).toEqual({ outcome: 'withheld',
      reason: action === 'wait' ? 'line-not-seen' : 'other-input-arrived' });
  });

  it.each(['alone', 'after a viewer turn'])('submits repeated ' + agent + ' commands and prose %s', async state => {
    const f = terminal(agent);
    if (state === 'after a viewer turn') {
      f.bytes(frame(agent, 120, 'word', ''));
      await f.session.snapshot();
      await f.session.write('Hello', { humanInput: true });
      await f.session.write('\r', { humanInput: true });
      f.bytes(afterTurn(agent, 'Hello', ''));
      await f.session.snapshot();
      await new Promise(resolve => setTimeout(resolve, 2100));
    }
    for (const body of ['/context', '/exit', '/model x', 'Reply with exactly: pong']) {
      const start = f.writes.length;
      f.bytes(afterTurn(agent, body, ''));
      await f.session.snapshot();
      f.observed.write = text => f.bytes(afterTurn(agent, body, text === '\r' ? '' : text));
      const result = await f.session.writeWithResult(body, { submitMode: 'auto' });
      expect(f.writes.slice(start)).toEqual([body, '\r']);
      expect(submitOutcome(result)).toEqual({ outcome: 'submitted' });
    }
  }, 15_000);
}

it('submits /context below an earlier Claude /context turn', async () => {
  const f = terminal('claude');
  const draw = (draft: string) => frame('claude', 120, 'word', draft, '/context');
  f.bytes(draw(''));
  await f.session.snapshot();
  expect(f.session.nudgeReadyWithLine('/context')).toBe(false);
  f.observed.write = text => f.bytes(draw(text === '\r' ? '' : text));
  const result = await f.session.writeWithResult('/context', { submitMode: 'auto' });
  expect({ writes: f.writes, ...submitOutcome(result) }).toEqual({ writes: ['/context', '\r'], outcome: 'submitted' });
});

it.each(['claude', 'muse'] as const)('submits ordinary text twice in the same %s session', async agent => {
  const f = terminal(agent);
  const body = 'Reply with exactly: pong';
  let sent = false;
  const draw = (draft: string) => sent ? afterTurn(agent, body, draft) : frame(agent, 120, 'word', draft);
  f.bytes(draw(''));
  await f.session.snapshot();
  f.observed.write = text => {
    if (text === '\r') sent = true;
    f.bytes(draw(text === '\r' ? '' : text));
  };
  for (let i = 0; i < 2; i++) {
    const result = await f.session.writeWithResult(body, { submitMode: 'on' });
    expect(submitOutcome(result)).toEqual({ outcome: 'submitted' });
  }
  expect(f.writes).toEqual([body, '\r', body, '\r']);
}, 10_000);

it.each(['/exit', '/model example'])('finds the repeated Claude command %s above its completions', async body => {
  const f = terminal('claude');
  const editor = (text: string) => frame('claude', 120, 'word', text, body).replace('\r\n❯ ', '\r\n❯\u00a0');
  f.bytes(editor(''));
  await f.session.snapshot();
  const choices = '\x1b7\x1b[6;1H\x1b[36m  ' + body + '    Command help\x1b[0m\r\n  /help    Show commands\x1b8';
  f.observed.write = text => f.bytes(text === '\r' ? editor('') : editor(body) + choices);
  await f.session.writeWithResult(body, { submitMode: 'auto' });
  expect(f.writes).toEqual([body, '\r']);
});

it('refuses a matching draft already in the Claude editor', async () => {
  const f = terminal('claude');
  f.bytes(frame('claude', 120, 'word', '/context', '/context'));
  await f.session.snapshot();
  const result = await f.session.writeWithResult('/context', { submitMode: 'auto' });
  expect(submitOutcome(result)).toEqual({ outcome: 'withheld', reason: 'draft' });
  expect(f.writes).toEqual([]);
});

it('can replace a matching dim Claude suggestion with a real echo', async () => {
  const f = terminal('claude');
  const editor = (draft: string) => frame('claude', 120, 'word', draft, '/context');
  f.bytes(editor('').replace('\r\n❯ ', '\r\n❯ \x1b[2m/context\x1b[0m'));
  await f.session.snapshot();
  f.observed.write = text => f.bytes(editor(text === '\r' ? '' : text));
  await f.session.writeWithResult('/context', { submitMode: 'auto' });
  expect(f.writes).toEqual(['/context', '\r']);
});

const echo = frame('claude', 120, 'word', '/context', '/context');
it.each([
  { name: 'transcript alone', paint: frame('claude', 120, 'word', '', '/context') },
  { name: 'dim suggestion', paint: echo.replace('\r\n❯ /context', '\r\n❯ \x1b[2m/context\x1b[0m') },
  { name: 'caret on the completion', paint: echo + '\x1b[6;1H  /context  Usage' },
  { name: 'menu', paint: echo + '\x1b7\x1b[6;1HChoose a model\r\n❯ 1. Fast\r\n  2. Slow\x1b8' },
  { name: 'approval', paint: echo + '\x1b7\x1b[6;1HDo you want to proceed?\r\n❯ 1. Yes\r\n  2. No\x1b8' },
  { name: 'plan', paint: claudeLivePanel(120).ansi },
])('holds automatic Enter after typing when Claude shows a $name', async ({ name, paint }) => {
  const f = terminal('claude');
  f.bytes(frame('claude', 120, 'word', '', '/context'));
  await f.session.snapshot();
  f.observed.write = () => f.bytes(paint);
  const result = await f.session.writeWithResult('/context', { submitMode: 'auto' });
  expect(f.writes).toEqual(['/context']);
  expect(submitOutcome(result).outcome).toBe('withheld');
  if (name === 'plan') expect(result.writeWithheld).toBe('plan-panel-open');
}, 10_000);
