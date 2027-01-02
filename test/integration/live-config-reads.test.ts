import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { readingContext } from '../../src/core/readingContext.js';
import { evaluateCommand } from '../../src/core/policy.js';
import { agentReadings } from '../../src/core/reasoning.js';
import { ConfigReload, parseConfigCandidate } from '../../src/daemon/configReload.js';
import { findBrowser } from '../../src/daemon/viewerLauncher.js';
import { captureDashboard } from './dashboardCapture.js';
import { serverLost } from '../fixtures/stalls/server-lost.mjs';
import { api, eventually, repoRoot, startTestDaemon, type TestDaemon } from './helpers.js';

async function save(td: TestDaemon, value: object) {
  writeFileSync(join(td.home, 'config.json'), JSON.stringify(value));
  await td.daemon['configWatcher']!.request();
  expect(td.daemon['reload']!.status.reason).toBeUndefined();
}
function start(td: TestDaemon, output: string, extras: Record<string, unknown> = {}) {
  return api(td.port, td.token, '/sessions', { body: { command: process.execPath, shell: false,
    args: ['-e', 'process.stdout.write(' + JSON.stringify(output) + ');setInterval(()=>{},1000)'], openViewer: false, ...extras } });
}
function latch() {
  let signal!: () => void;
  const wait = new Promise<void>(resolve => { signal = resolve; });
  return { wait, signal };
}
const customDialog = { name: 'local', title: '^Local decision', choices: '^Approve +Decline' };

it.each([
  ['launcher grant', { launcher: { profiles: [], sessionLaunch: ['desk'] } }],
  ['outside member', { messaging: { enabled: true, allow: [{ group: 'office', members: ['desk'] }] } }],
] as const)('retains the admitted name when a save adds this reservation: %s', async (kind, config) => {
  const td = await startTestDaemon();
  onTestFinished(td.stop);
  const reached = latch(), release = latch();
  const manager = td.daemon['manager'];
  const finish = manager.finishStart.bind(manager);
  manager.finishStart = async (...args) => {
    const started = await finish(...args);
    // Pause before the HTTP handler registers the participant with the mailbox.
    reached.signal();
    await release.wait;
    return started;
  };
  const pending = start(td, 'test', { label: 'desk' });
  try {
    await Promise.race([reached.wait, pending.then(result => {
      throw new Error('Start returned HTTP ' + String(result.status) + ' before admission.');
    })]);
    await save(td, config);
    if (kind === 'outside member') {
      const attempt = await api(td.port, td.token, '/messages/claims', { body: { name: 'desk' } });
      expect.soft(attempt.status).toBe(409);
    }
  } finally { release.signal(); }
  const result = await pending;
  expect(result.status).toBe(200);
  const rows = (await api(td.port, td.token, '/sessions')).body['sessions'];
  expect(rows).toMatchObject([{ name: 'desk', label: 'desk' }]);
});

it('reads an edited dialog immediately from the public session list', async () => {
  const td = await startTestDaemon({ promptScanIntervalMs: 60_000 });
  try {
    await save(td, { prompts: { dialogs: [customDialog] } });
    const child = await start(td, 'Local decision\r\nApprove   Decline');
    expect(child.status).toBe(200);
    await eventually(async () => {
      await readingContext.run(td.daemon['readings'], () => td.daemon['scanForPromptStalls']());
      return td.daemon['promptStates'].has(String(child.body['id']));
    });
    await save(td, {});
    const rows = (await api(td.port, td.token, '/sessions?waitingOnly=true')).body['sessions'];
    expect.soft(rows).toEqual([]);
    const poll = () => api(td.port, td.token, '/sessions/wait?prompt=true&now=true');
    expect.soft((await poll()).body['matched']).toBe(false);
    await save(td, { prompts: { dialogs: [customDialog] } });
    expect((await poll()).body).toMatchObject({ sessions: [{ question: 'Local decision', options: ['Approve', 'Decline'] }] });
    const frames: unknown[] = [];
    const unsubscribe = td.daemon['sessionFeed'].subscribe(frame => frames.push(frame));
    unsubscribe();
    expect(frames[1]).toMatchObject({ type: 'snapshot',
      sessions: [{ waitingOnPrompt: { question: 'Local decision' } }] });
  } finally { await td.stop(); }
});

it('preserves a held built-in prompt during its repaint grace when an unrelated dialog is added', async () => {
  let now = 1000;
  const td = await startTestDaemon({ now: () => now, monotonicNow: () => now, promptStallMs: 0, promptScanIntervalMs: 300_000 });
  onTestFinished(td.stop);
  const child = await api(td.port, td.token, '/sessions', { body: { command: process.execPath,
    args: [join(repoRoot, 'test/fixtures/repaint-dialog.mjs')], shell: false, agent: 'opencode', openViewer: false } });
  expect(child.status).toBe(200);
  const id = String(child.body['id']);
  const session = td.daemon['manager'].get(id)!;
  const scan = () => td.daemon['scanForPromptStalls']();
  const list = async () => ((await api(td.port, td.token, '/sessions')).body['sessions'] as
    { waitingOnPrompt?: { question: string; alerted: boolean; waitingMs: number } }[])[0]?.waitingOnPrompt;
  await eventually(async () => { await scan(); return (await list())?.alerted === true; }, 15000);
  now = 1700;
  await session['renderer'].write('\x1b[2J\x1b[H');
  await scan();
  const before = await list();
  expect(before).toMatchObject({ alerted: true, waitingMs: 700, question: 'Permission required' });
  await save(td, { prompts: { dialogs: [{ name: 'unrelated', title: '^Colour choice$', choices: '^Red +Blue$' }] } });
  expect(await list()).toEqual(before);
}, 120_000);

it('preserves the observed OpenCode stall across an unrelated dialog change', async () => {
  const td = await startTestDaemon();
  try {
    const child = await start(td, serverLost(), { agent: 'opencode', cols: 80, rows: 24 });
    expect(child.status).toBe(200);
    const id = String(child.body['id']);
    const wait = await api(td.port, td.token, '/sessions/' + id + '/wait?stalled=true&timeout=10000');
    expect(wait.body).toMatchObject({ stalled: { reason: 'server-lost' } });
    const session = td.daemon['manager'].get(id)!;
    const before = session.getStalled();
    const transitions: string[] = [];
    session.onStall(state => transitions.push(state?.reason ?? 'cleared'));
    await save(td, { prompts: { dialogs: [customDialog] } });
    expect.soft(transitions).toEqual([]);
    expect(session.getStalled()).toEqual(before);
  } finally { await td.stop(); }
});

it('resolves the reading when the wider snapshot actually reads the screen', async () => {
  const td = await startTestDaemon();
  try {
    await save(td, { agents: { signatures: [{ name: 'example', programs: ['node'], composer: { text: '^INPUT' },
      answer: { start: { text: '^ANSWER' } } }] } });
    const child = await start(td, 'ANSWER one\r\nINPUT', { agent: 'example', cols: 80, rows: 24 });
    expect(child.status).toBe(200);
    const id = String(child.body['id']);
    const session = td.daemon['manager'].get(id)!;
    expect(session.agent).toBe('example');
    await eventually(async () => String((await api(td.port, td.token, '/sessions/' + id + '/snapshot')).body['screen']).includes('ANSWER one'));
    expect((await api(td.port, td.token, '/sessions/' + id + '/snapshot?hideReasoning=1')).status).toBe(200);
    const wait = session.waitFor.bind(session);
    let edited = false;
    session.waitFor = async (...args) => {
      if (!edited) { edited = true; await save(td, {}); }
      return wait(...args);
    };
    const wide = await api(td.port, td.token, '/sessions/' + id + '/snapshot?wider=100x30&hideReasoning=1');
    expect(edited).toBe(true);
    const ordinary = await api(td.port, td.token, '/sessions/' + id + '/snapshot?hideReasoning=1');
    expect(ordinary.status).toBe(400);
    expect(wide.status).toBe(ordinary.status);
  } finally { await td.stop(); }
});

it('checks the current signature before filtering a captured viewer screen', async context => {
  if (!await findBrowser()) { context.skip(); return; }
  const capture = vi.fn(() => Promise.resolve({ png: Buffer.alloc(0), width: 800, height: 600, rows: [] }));
  const td = await startTestDaemon({ capture });
  try {
    await save(td, { agents: { signatures: [{ name: 'example', composer: { text: '^INPUT' },
      answer: { start: { text: '^ANSWER' } } }] } });
    const child = await start(td, 'ANSWER one', { agent: 'example' });
    expect(child.status).toBe(200);
    const id = String(child.body['id']);
    const session = td.daemon['manager'].get(id)!;
    const freeze = session.captureViewerScreen.bind(session);
    const snapshot = vi.spyOn(session, 'captureViewerScreen').mockImplementationOnce(async (...args) => {
      await save(td, {});
      return freeze(...args);
    });
    const result = await api(td.port, td.token, '/sessions/' + id + '/screenshot', { body: { hideReasoning: true } });
    expect(snapshot).toHaveBeenCalledOnce();
    expect.soft(result.status).toBe(400);
    expect(capture.mock.calls.length).toBe(0);
  } finally { await td.stop(); }
});

it('clears the obsolete policy diagnostic on valid repair to an empty allowlist', async () => {
  const reload = new ConfigReload(parseConfigCandidate(JSON.stringify({ policy: 'invalid' })), {
    ownsHome: () => true, audit() {}, changed() {}, log() {},
  });
  expect(reload.status.revision).toBe(0);
  await reload.reconcile({ text: JSON.stringify({ policy: { mode: 'allowlist', allow: [] } }), current: () => true });
  expect(reload.status.lastAccepted).toBeTruthy();
  expect(evaluateCommand(reload.state.policy, 'example')).toEqual({ allowed: false, reason: 'Command is not on the allowlist: example' });
});

it('keeps a screen pattern cooldown when only the launch program alias changes', () => {
  const rule = { name: 'example', programs: ['one'], composer: { text: '^INPUT' }, answer: { start: { text: '^ANSWER' } } };
  const prior = agentReadings([rule]);
  const previous = prior.find(s => s.name === rule.name)!;
  const before = Date.now();
  previous.overBudgetAt = before;
  const current = agentReadings([{ ...rule, measured: 'New measurement note', programs: ['two'] }], prior).find(s => s.name === rule.name)!;
  expect(current.programs).toEqual(['two']);
  expect(current.overBudgetAt).toBe(before);
  const edited = agentReadings([{ ...rule, composer: { text: '^NEW' } }], prior).find(s => s.name === rule.name)!;
  expect(edited.overBudgetAt).toBeNull();
});

it('keeps the accepted claims record when a save overtakes grant preparation', async () => {
  const td = await startTestDaemon();
  try {
    const accepted = { messaging: { enabled: true, allow: [] }, launcher: { profiles: [], sessionLaunch: ['desk'] } };
    await save(td, accepted);
    const claim = await api(td.port, td.token, '/messages/claims', { body: { name: 'desk' } });
    expect(claim.status).toBe(201);
    const file = join(td.home, 'launcher-claims.json');
    const previous = readFileSync(file, 'utf8');
    const reload = td.daemon['reload']!;
    const revision = reload.status.revision;
    const mailbox = td.daemon['mailbox'];
    const savedClaims = mailbox.savedClaims.bind(mailbox);
    const prepare = vi.spyOn(mailbox, 'savedClaims').mockImplementationOnce(names => {
      writeFileSync(join(td.home, 'config.json'), JSON.stringify(accepted));
      return savedClaims(names);
    });
    const audit = vi.spyOn(reload['hooks'], 'audit');
    writeFileSync(join(td.home, 'config.json'), JSON.stringify({ ...accepted, launcher: { profiles: [] } }));
    await td.daemon['configWatcher']!.request();
    expect(prepare).toHaveBeenCalled();
    expect.soft(audit).not.toHaveBeenCalled();
    expect.soft(reload.status.revision).toBe(revision);
    expect(readFileSync(file, 'utf8') === previous).toBe(true);
  } finally { await td.stop(); }
});

it('honours a name granted to its current free-form holder on each launcher request', async () => {
  const td = await startTestDaemon();
  try {
    const child = await start(td, 'ready', { label: 'desk' });
    expect(child.status).toBe(200);
    const id = String(child.body['id']);
    const headers = { 'x-shellpuppet-session': id,
      'x-shellpuppet-session-token': td.daemon['manager']['identities'].get(id)!.token };
    const previous = () => api(td.port, td.token, '/launcher/previous', { headers });
    const launch = () => api(td.port, td.token, '/launcher/launch', { headers, body: { profile: 'job' } });
    expect((await previous()).status).toBe(403);
    await save(td, { launcher: { profiles: [{ name: 'job', command: process.execPath, args: ['-v'], shell: false }],
      sessionLaunch: ['desk', 'reserved'] } });
    expect.soft((await previous()).status).toBe(409);
    expect.soft((await launch()).status).toBe(200);
    const other = await start(td, 'ready', { label: 'reserved' });
    expect(other.status).toBe(200);
    const sessions = (await api(td.port, td.token, '/sessions')).body['sessions'];
    expect(sessions).toContainEqual(expect.objectContaining({ id: other.body['id'], name: other.body['id'] }));
    await save(td, {});
    expect((await previous()).status).toBe(403);
    expect((await launch()).status).toBe(403);
  } finally { await td.stop(); }
});

for (const change of ['removed', 'new command', 'new resume arguments']) it('clears the conversation ID after a catalogue edit: ' + change, async context => {
  const browser = await findBrowser();
  if (!browser) { context.skip(); return; }
  let url = '';
  const td = await startTestDaemon({ launcher: page => {
    url = page;
    return Promise.resolve({ launched: true, mode: 'isolated-app' });
  } });
  try {
    const profile = (name: string) => ({ name, command: process.execPath, shell: false, resume: ['--example','{id}'] });
    await save(td, { launcher: { profiles: [profile('first'), profile('second')] } });
    expect((await api(td.port, td.token, '/dashboard/open', { body: {} })).status).toBe(200);
    const result = await captureDashboard({ browser, viewerUrl: url, width: 1000, height: 700, drive: true, probeOnly: true,
      timeoutMs: 35_000, probe: "document.getElementById('profile')?.value === 'first'", interact: async ({ evaluate }) => {
        await evaluate("document.getElementById('launcher-toggle').click()");
        await evaluate("document.getElementById('resume-id').value = 'first-conversation'");
        const replacement = change === 'removed' ? profile('second') : { ...profile('first'), label: 'Replacement',
          ...(change === 'new command' ? { command: 'claude' } : { resume: ['replacement.mjs', '{id}'] }) };
        await save(td, { launcher: { profiles: [replacement] } });
        await eventually(async () => change === 'removed'
          ? await evaluate(`document.getElementById('profile').value === '' &&
              document.getElementById('profile').selectedOptions[0]?.text === 'Choose a profile' &&
              !!document.querySelector('#profile option[value="second"]') && document.getElementById('start').disabled`) === true
          : String(await evaluate("document.getElementById('profile').selectedOptions[0]?.textContent")).includes('Replacement'));
        return evaluate("document.getElementById('resume-id').value");
      } });
    expect(result.probe).toBe('');
  } finally { await td.stop(); }
});

it.skipIf(process.platform !== 'win32')('checks the ACL again after staging a grant edit', async () => {
  const td = await startTestDaemon();
  try {
    const permissions = td.daemon['configPermissions']!;
    expect(permissions['child']).toBeUndefined();
    let checkedAfterStaging = false;
    const check = permissions['check'].bind(permissions);
    vi.spyOn(permissions as unknown as { check(file: boolean): Promise<void> }, 'check').mockImplementation(file => {
      if (file && readdirSync(td.home).some(name => name.startsWith('launcher-claims.json.') && name.endsWith('.tmp'))) {
        checkedAfterStaging = true;
      }
      return check(file);
    });
    await save(td, { launcher: { profiles: [], sessionLaunch: ['desk'] } });
    expect(checkedAfterStaging).toBe(true);
    expect(permissions['child']).toBeUndefined();
    expect(permissions['aclReplies'].size).toBe(0);
    expect(permissions['aclReader']).toBeDefined();
  } finally { await td.stop(); }
});
