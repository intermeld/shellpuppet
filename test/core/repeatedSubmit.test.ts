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
  const draw = (draft: string) => {
    const editor = frame(agent, 120, 'word', draft);
    if (!sent) return editor;
    const turn = agent === 'claude' ? '● pong' : '◆ pong';
    return editor.replace('\x1b[H', '\x1b[H❯ ' + body + '\r\n' + turn + '\r\n')
      .replace('\x1b[2;' + (3 + draft.length) + 'H', '\x1b[4;' + (3 + draft.length) + 'H');
  };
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
