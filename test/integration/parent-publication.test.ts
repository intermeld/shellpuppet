import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { api, eventually, makeTempHome, startTestDaemon, type TestDaemon } from './helpers.js';

const home = makeTempHome();
const finished = join(home, 'finished');
const launcher = 'publication-' + randomUUID().slice(0, 8);
const profile = 'generated-delegate';
const command = { command: process.execPath, shell: false, cwd: home,
  args: ['-e', "setInterval(()=>{if(require('node:fs').existsSync(process.argv[1]))process.exit(0)},50)", finished] };
let time = 1000;
let td: TestDaemon;

beforeAll(async () => {
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    messaging: { enabled: true, allow: ['parent-child'], claimIdleMinutes: 1 },
    launcher: { profiles: [{ name: profile, ...command }], sessionLaunch: [launcher] },
  }));
  td = await startTestDaemon({ home, now: () => time, monotonicNow: () => time });
}, 120000);

afterAll(async () => {
  writeFileSync(finished, '');
  try {
    if (td) await eventually(() => td.daemon['manager'].list().every(s => s.exited), 30000);
  } finally { await td?.stop(); }
}, 120000);

it.each(['free', 'profile'])('publishes the %s start unparented when its claim expires in recognition', async route => {
  const daemon = td.daemon, manager = daemon['manager'], box = daemon['mailbox'];
  const name = route === 'profile' ? launcher : 'generated-parent';
  const claim = await api(td.port, td.token, '/messages/claims', { body: { name } });
  expect(claim.body.error).toBeUndefined();
  expect(claim.status).toBe(201);
  const id = String(claim.body.claimId);
  const headers = { 'x-shellpuppet-claim': id, 'x-shellpuppet-claim-secret': String(claim.body.secret) };
  const dispositions = vi.spyOn(daemon['notices']['hooks'], 'audit');
  const published: { id: string; status?: string; recorded: boolean }[] = [];
  const off = daemon.subscribeDashboardFeed(frame => {
    if (frame.type === 'session-added') published.push({ id: frame.session.id, status: frame.session.parentStatus,
      recorded: dispositions.mock.calls.some(([child, fields]) => child === frame.session.id && fields.reason === 'no-live-parent') });
  });
  const finish = manager.finishStart.bind(manager);
  const boundary: boolean[] = [];
  const injection = vi.spyOn(manager, 'finishStart').mockImplementation(async (...args) => {
    const child = await finish(...args);
    time += 59999;
    boundary.push(box.claimExpired(id));
    vi.spyOn(child, 'answerablePrompt').mockImplementationOnce(() => {
      time += 2;
      boundary.push(box.claimExpired(id));
      return detectPrompt('Generated opening choice? [y/n]');
    });
    return child;
  });
  try {
    const result = route === 'free' ? await api(td.port, td.token, '/sessions', { headers, body: { ...command, openViewer: false } }) :
      await api(td.port, td.token, '/v1/supervised/launcher/launch', { headers, body: { profile } });
    expect(result.body.error).toBeUndefined();
    expect(result.status).toBe(200);
    expect(boundary).toEqual([false, true]);
    expect(published).toEqual([{ id: result.body.id, status: 'unparented', recorded: true }]);
    const rows = (await api(td.port, td.token, '/sessions')).body.sessions;
    expect(rows).toContainEqual(expect.objectContaining({ id: result.body.id, parentStatus: 'unparented' }));
    expect(manager.get(String(result.body.id))?.parent).toBeUndefined();
    expect(box.participant(id)).toBeUndefined();
  } finally { injection.mockRestore(); dispositions.mockRestore(); off(); }
}, 120000);

it.each(['free', 'profile'])('publishes the %s start unparented after the last expiry sweep', async route => {
  const daemon = td.daemon, box = daemon['mailbox'];
  const claim = async (name: string) => {
    const response = await api(td.port, td.token, '/messages/claims', { body: { name } });
    expect(response.status).toBe(201);
    return { claimId: String(response.body.claimId), secret: String(response.body.secret) };
  };
  const earlier = await claim('earlier-' + randomUUID().slice(0, 8));
  time += 10;
  const parent = await claim(route === 'profile' ? launcher : 'selected-' + randomUUID().slice(0, 8));
  const start = time;
  const captures: unknown[] = [];
  const off = daemon.subscribeDashboardFeed(frame => {
    if (frame.type === 'session-added') captures.push([frame.session.parentStatus, frame.session.parent]);
  });
  const finish = daemon['manager'].finishStart.bind(daemon['manager']);
  const finishSpy = vi.spyOn(daemon['manager'], 'finishStart').mockImplementation(async (...args) => {
    const child = await finish(...args);
    time = start + 59989;
    await child['renderer'].write('Generated opening decision? [y/n]');
    return child;
  });
  const hooks = daemon['notices']['hooks'], audit = hooks.audit.bind(hooks);
  const accepted: boolean[] = [];
  const notices = vi.spyOn(hooks, 'audit').mockImplementation((id, fields) => {
    audit(id, fields);
    if (fields.outcome === 'accepted' && fields.recipient === parent.claimId) {
      accepted.push(!box.claimExpired(parent.claimId));
      time = start + 59991;
    }
  });
  const record = daemon['audit'].record.bind(daemon['audit']);
  const sweep = vi.spyOn(daemon['audit'], 'record').mockImplementation((...args) => {
    record(...args);
    if (args[1] === 'msg-lapse' && args[2] === earlier.claimId) time = start + 60001;
  });
  try {
    const headers = { 'x-shellpuppet-claim': parent.claimId, 'x-shellpuppet-claim-secret': parent.secret };
    const response = route === 'free' ? await api(td.port, td.token, '/sessions', { headers, body: { ...command, openViewer: false } }) :
      await api(td.port, td.token, '/v1/supervised/launcher/launch', { headers, body: { profile } });
    expect(response.status).toBe(200);
    expect(accepted).toEqual([true]);
    expect(time).toBe(start + 60001);
    expect(captures).toEqual([['unparented', undefined]]);
    expect(box.participant(parent.claimId)).toBeUndefined();
    const list = (await api(td.port, td.token, '/sessions')).body.sessions;
    expect(list).toContainEqual(expect.objectContaining({ id: response.body.id, parentStatus: 'unparented' }));
  } finally { off(); finishSpy.mockRestore(); notices.mockRestore(); sweep.mockRestore(); }
});
