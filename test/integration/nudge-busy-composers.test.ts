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
function frame(agent: Agent, draft = '', queued = '', dialog = false) {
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
  return '\x1b[2J\x1b[H' + lines.join('\r\n') + `\x1b[${editor + 1};${origin + draft.length + 1}H`;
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
