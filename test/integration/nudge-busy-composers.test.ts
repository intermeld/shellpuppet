import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { api, eventually, makeTempHome, repoRoot, startTestDaemon } from './helpers.js';
import { nudgeExitArgs, stopNudgeFixtures } from './nudge-fixture.js';
import { batch, recordedMailbox, recordedSession } from './recorded-nudge.js';

const agents = ['codex', 'agy', 'mimo', 'qoder'] as const;
type Agent = typeof agents[number];
const cols = 120;
const size = { cols, rows: 32 };
const rule = '─'.repeat(cols);
const greyRule = '\x1b[38;2;149;148;144m' + rule + '\x1b[0m';
const dim = (text: string) => '\x1b[2m' + text + '\x1b[0m';
function frame(agent: Agent, draft = '', queued = '', dialog = false, overlay: string[] = []) {
  let lines: string[], editor: number, origin: number;
  switch (agent) {
    case 'codex':
      lines = ['• Working (4s • esc to interrupt)', ...(queued ? ['• Queued follow-up inputs',
        '  ↳ ' + queued, '    shift+← edit last queued message'] : []), '',
        '› ' + (draft || dim('Ask Codex to do anything')), '', '  GPT-example high · Context 90% left · weekly 75% left',
        draft ? '  tab to queue message' : '  ? for shortcuts'];
      editor = lines.length - 4; origin = 2; break;
    case 'agy':
      lines = ['⣻  Working...', ...(queued ? ['▸ ' + queued + ' (alt+m to send immediately)'] : []),
        rule, '> ' + draft, rule, (queued ? '  Press up to edit queued messages' : 'esc to cancel') + '    auto · Example · high'];
      editor = lines.length - 3; origin = 2; break;
    case 'qoder':
      lines = [...(queued ? ['  Queued (press ↑ to edit):', '    ' + queued, ''] : []),
        ' ⠸ Generating... (esc to cancel, 4s)     ? for shortcuts', rule, ' Default Shift+Tab to Accept Edits',
        greyRule, ' > ' + (draft || '\x1b[48;2;149;149;143m \x1b[0;38;2;149;149;143m Type your message or @path/to/file\x1b[0m'),
        greyRule, ' Example Model · High · ctx ░░░░░░░░░░ 1% · C:\\example'];
      editor = lines.length - 3; origin = 3; break;
    case 'mimo':
      lines = ['     ▣  Build · MiMo-Example', ...(queued ? ['  ┃  ' + queued, '  ┃   QUEUED'] : []),
        '', '  ┃', '  ┃  ' + draft, '  ┃', '  ┃  Build · MiMo-Example Xiaomi', '  ╹' + '▀'.repeat(114),
        '   🛸∙˙·∙˙          esc interrupt                tab switch mode  ctrl+p settings'];
      editor = lines.length - 5; origin = 5; break;
  }
  if (dialog) lines.push(' Would you like to continue?', ' ❯ 1. Yes', '   2. No', ' Enter to confirm');
  return '\x1b[2J\x1b[H' + [...overlay, ...lines].join('\r\n') +
    `\x1b[${overlay.length + editor + 1};${origin + draft.length + 1}H`;
}

it.each(agents)('%s submits once and marks only the line seen in the queue', async agent => {
  const f = recordedSession(agent, size);
  const mail = recordedMailbox(f.session);
  const id = mail.send();
  const state = () => mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state;
  f.bytes(frame(agent));
  await f.session.snapshot();
  f.session.nudgeState(f.session.lastChangeAt());
  const key = agent === 'codex' ? '\t' : '\r';
  f.observed.write = data => f.bytes(data === key ? frame(agent, '', 'an earlier message') : frame(agent, data));
  await mail.tick();
  expect(f.writes).toEqual([batch.line, key]);
  expect(state()).toBe('waiting');
  await mail.tick();
  expect(f.writes).toEqual([batch.line, key]);
  f.bytes(frame(agent, '', batch.line));
  await mail.tick();
  expect(state()).toBe('nudged');
  expect(mail.audits).toContainEqual({ action: 'nudge', meta: { messageIds: [id], count: 1, queued: true } });
});

it.each(agents)('%s holds a personal draft, a dialog and wake-up only delivery', async agent => {
  const f = recordedSession(agent, size);
  for (const screen of [frame(agent, 'personal draft'), frame(agent, '', '', true)]) {
    f.bytes(screen);
    await f.session.snapshot();
    f.session.nudgeState(0);
    await f.deliver();
    expect(f.writes).toEqual([]);
  }
  f.bytes(frame(agent));
  await f.session.snapshot();
  f.session.nudgeState(0);
  expect(f.session.nudgeState(Date.now(), 'skip').ready).toBe(false);
});

it('uses the queue hint while an answer streams without a work line', async () => {
  const f = recordedSession('codex', size);
  const streaming = (answer: string, draft = '', queued = '') =>
    frame('codex', draft, queued).replace('• Working (4s • esc to interrupt)', answer);
  f.bytes(streaming('• The first words'));
  await f.session.snapshot();
  f.session.nudgeState(Date.now() - 2000, undefined, true);
  f.bytes(streaming('• The first words of the answer'));
  await f.session.snapshot();
  expect(f.session.nudgeState(Date.now(), 'skip', true).ready).toBe(false);
  expect(f.session.nudgeState(Date.now(), undefined, true).ready).toBe(true);
  f.observed.write = data => {
    if (data === batch.line) {
      // The paste window expires before the TUI paints the typed queue hint.
      setTimeout(() => f.bytes(streaming('• Still answering', data)), 450);
    } else if (data === '\t') f.bytes(streaming('• Still answering', '', batch.line));
  };
  expect(await f.session.deliverMailNudge(batch, Date.now)).toMatchObject({ outcome: 'sent', queued: true });
  expect(f.writes).toEqual([batch.line, '\t']);
});

it('waits across scans for the exact streaming draft, the Tab hint and then its receipt', async () => {
  const f = recordedSession('codex', size);
  const mail = recordedMailbox(f.session);
  const id = mail.send();
  const state = () => mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state;
  const stream = (draft = '', queued = '') => frame('codex', draft, queued, false,
    [dim('  Worked for 2s • 11:22'), '› Another question'])
    .replace('• Working (4s • esc to interrupt)', '• Continuing the answer');
  f.bytes(stream());
  await f.session.snapshot();
  f.session.nudgeState(f.session.lastChangeAt(), undefined, true);
  f.observed.write = data => {
    if (data === batch.line) f.bytes(stream(data).replace('  tab to queue message', '  ? for shortcuts'));
    else f.bytes(frame('codex', '', 'an earlier message'));
  };
  await mail.tick(); // The body has been visible for the entire submit window.
  expect.soft(f.writes).toEqual([batch.line]);
  expect.soft(state()).toBe('waiting');
  f.bytes(stream(batch.line + 'x'));
  await mail.tick();
  expect(f.writes).toEqual([batch.line]);
  f.bytes(stream(batch.line));
  await mail.tick();
  expect(f.writes).toEqual([batch.line, '\t']);
  expect(state()).toBe('waiting');
  f.bytes(frame('codex').replace('• Working (4s • esc to interrupt)', dim('  Worked for 4s • 11:23')));
  await mail.tick();
  expect(state()).toBe('waiting');
  f.bytes(stream('', batch.line));
  await mail.tick();
  expect(state()).toBe('nudged');
  expect(f.writes).toEqual([batch.line, '\t']);
  expect(mail.audits).toContainEqual({ action: 'nudge', meta: { messageIds: [id], count: 1, queued: true } });
});

it('keeps an ambiguous Codex attempt on the queue path when the turn finishes before the hint', async () => {
  const f = recordedSession('codex', size);
  const trailer = dim('  Worked for 4s • 11:23');
  const screen = (answer: string, draft = '') => frame('codex', draft)
    .replace('• Working (4s • esc to interrupt)', answer)
    .replace('  tab to queue message', '  ? for shortcuts');
  f.bytes(screen('• Still answering'));
  await f.session.snapshot();
  f.session.nudgeState(0, undefined, true);
  expect(f.session.nudgeState(f.session.lastChangeAt() + 2000, 'skip', true)).toMatchObject({ ready: false, reason: 'busy' });
  f.observed.write = data => f.bytes(screen(trailer, data));
  expect(await f.deliver()).toMatchObject({ outcome: 'wait' });
  expect(await f.deliver()).toMatchObject({ outcome: 'wait' });
  expect(f.writes).toEqual([batch.line]);
});

it.each([
  ['completion trailer', [dim('  Worked for 1m 4s • 11:23')]],
  ['initial welcome', ['  >_ OpenAI Codex (v0.172.0)', '  /review - review any changes and find issues',
    '• Daybreak is on for new turns.', '       ⚠ weekly limit: 25% left · /status']],
] as const)('uses Enter for mail on the Codex %s', async (_name, idleRows) => {
  const f = recordedSession('codex', size);
  const idle = (draft = '') => frame('codex', draft, '', false, [...idleRows])
    .replace('• Working (4s • esc to interrupt)', '')
    .replace('  tab to queue message', '  ? for shortcuts');
  f.bytes(idle());
  await f.session.snapshot();
  f.session.nudgeState(0, undefined, true);
  f.observed.write = data => f.bytes(data === '\r' ? frame('codex') : idle(data));
  expect(await f.deliver()).toMatchObject({ outcome: 'sent', queued: false });
  expect(f.writes).toEqual([batch.line, '\r']);
});

it('keeps idle Codex mail waiting through an unrecognised repaint after Enter', async () => {
  const f = recordedSession('codex', size);
  const mail = recordedMailbox(f.session);
  mail.send();
  const idle = (draft = '') => frame('codex', draft)
    .replace('• Working (4s • esc to interrupt)', dim('  Worked for 4s • 11:23'))
    .replace('  tab to queue message', '  ? for shortcuts');
  f.bytes(idle());
  await f.session.snapshot();
  f.session.nudgeState(0, undefined, true);
  f.observed.write = data => f.bytes(data === '\r' ? '\x1b[2J\x1b[H' : idle(data));
  await mail.tick();
  expect(f.writes).toEqual([batch.line, '\r']);
  expect(mail.mailbox.inbox(f.session.id, { markRead: false })[0]?.state).toBe('waiting');
});

const enterAgents = ['qoder', 'agy', 'mimo'] as const;
it.each(enterAgents)('%s leaves the body unwritten while a menu owns the cursor', async agent => {
  const f = recordedSession(agent, size);
  f.bytes(frame(agent, '', '', false, ['Menu filter']) + '\x1b[1;6H');
  await f.session.snapshot();
  f.session.nudgeState(0);
  await f.deliver();
  expect(f.writes).toEqual([]);
});

it.each(enterAgents)('%s requires the cursor at the end of its exact busy draft before Enter', async agent => {
  const f = recordedSession(agent, size);
  const menu = ['Menu filter'];
  f.bytes(frame(agent, '', '', false, menu));
  await f.session.snapshot();
  f.session.nudgeState(0);
  f.observed.write = data => {
    if (data === batch.line) f.bytes(frame(agent, data, '', false, menu) + '\x1b[1;6H');
    if (data === '\r') f.bytes(frame(agent, '', batch.line));
  };
  expect(await f.deliver()).toMatchObject({ outcome: 'wait' });
  expect(f.writes).toEqual([batch.line]);
  f.bytes(frame(agent, batch.line) + '\x1b[1D');
  expect(await f.deliver()).toMatchObject({ outcome: 'wait' });
  expect(f.writes).toEqual([batch.line]);
  f.bytes(frame(agent, batch.line));
  expect(await f.deliver()).toMatchObject({ outcome: 'sent', queued: true });
  expect(f.writes).toEqual([batch.line, '\r']);
});

it.each(agents)('%s gives a question or approval priority before typing and before submit', async agent => {
  const f = recordedSession(agent, size);
  const approval: Record<Agent, string[]> = {
    codex: ['  Would you like to run the following command?', '› 1. Yes, proceed (y)', '  2. No (esc)', '  Press enter to confirm'],
    agy: [' Allow this command to run?', '  ❯ 1. Allow once', '    2. Reject and type something'],
    qoder: [' Permission Required', ' Allow this command to run?', '  ❯ 1. Allow once', '    2. Reject and type something'],
    mimo: ['  ┃  △ Permission required', '  ┃  $ echo example', '  ┃   Allow once   Reject'],
  };
  const modal = (draft = '') => frame(agent, draft, '', false, approval[agent]).replace('     ▣  Build · MiMo-Example', '');
  f.bytes(modal());
  await f.session.snapshot();
  expect(f.session.nudgeState(0, undefined, true)).toMatchObject({ ready: false, reason: 'prompt' });
  await f.deliver();
  expect(f.writes).toEqual([]);
  f.bytes(frame(agent));
  await f.session.snapshot();
  f.session.nudgeState(0, undefined, true);
  f.observed.write = data => f.bytes(modal(data));
  expect(await f.deliver()).toMatchObject({ outcome: 'wait' });
  expect(f.writes).toEqual([batch.line]);
});

it('holds a busy PTY in wake-up only mode and queues its waiting mail with Tab on reload', async () => {
  const messaging = { enabled: true, allow: ['parent-child'], nudgeWhenBusy: 'hold' };
  const home = makeTempHome('busy-mail-', { messaging });
  const td = await startTestDaemon({ home, promptScanIntervalMs: 120_000 });
  try {
    const fixture = join(td.home, 'frames.json');
    writeFileSync(fixture, JSON.stringify([frame('codex'), frame('codex', batch.line), frame('codex', '', batch.line)]));
    const claim = await api(td.port, td.token, '/messages/claims', { body: { name: 'sender' } });
    expect(claim.status).toBe(201);
    const headers = { 'x-shellpuppet-claim': String(claim.body.claimId), 'x-shellpuppet-claim-secret': String(claim.body.secret) };
    const started = await api(td.port, td.token, '/sessions', { headers, body: { ...size, command: process.execPath,
      args: [...nudgeExitArgs, join(repoRoot, 'test/fixtures/busy-queue.mjs'), fixture],
      label: 'recipient', agent: 'codex', shell: false, openViewer: false } });
    expect(started.status).toBe(200);
    const session = td.daemon['manager'].get(String(started.body['id']))!;
    const sent = await api(td.port, td.token, '/messages', { headers, body: { to: 'recipient', text: 'private mail' } });
    expect(sent.status).toBe(201);
    const state = () => td.daemon['mailbox'].inbox(session.id, { markRead: false })[0]?.state;
    await eventually(() => session.nudgeState(Date.now()).queued);
    await td.daemon['nudges'].tick();
    expect(state()).toBe('waiting');
    expect(existsSync(fixture + '.input')).toBe(false);
    writeFileSync(join(home, 'config.json'), JSON.stringify({ viewer: { launchMode: 'no-window' },
      messaging: { enabled: true, allow: ['parent-child'] } }));
    await eventually(async () => {
      await td.daemon['nudges'].tick();
      return state() === 'nudged';
    });
    expect(readFileSync(fixture + '.input', 'utf8')).toBe(batch.line + '\t');
  } finally { await stopNudgeFixtures(td); }
});
