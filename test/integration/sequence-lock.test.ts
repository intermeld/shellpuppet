import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { createAuditor } from '../../src/daemon/audit.js';
import { api, interactiveShell, makeTempHome, readyMailbox, startTestDaemon, type ApiResult } from './helpers.js';
import { lockRecord } from './record-lock.js';

/** TEMP can be a short Windows name while the daemon renames by the full path. */
const fullPath = (file: string) => join(fs.realpathSync.native(dirname(file)), basename(file));

/** Let Windows refuse the first rename, then release the handle before returning that error. */
async function duringHold(file: string, request: () => Promise<ApiResult>, persistent = false) {
  const unlock = await lockRecord(file, 'no-delete');
  const rename = fs.renameSync;
  const held = fullPath(file);
  let released: Promise<void> | undefined;
  const failures: string[] = [];
  fs.renameSync = (from, to) => {
    try { rename(from, to); }
    catch (error) {
      if ([from, to].some(path => fullPath(String(path)) === held)) {
        failures.push(String((error as NodeJS.ErrnoException).code));
        if (!persistent && !released) released = Promise.resolve(unlock());
      }
      throw error;
    }
  };
  syncBuiltinESMExports();
  try {
    const reply = await request();
    expect(failures[0], String(reply.body.error)).toMatch(/^(EPERM|EACCES|EBUSY)$/);
    return { reply, failures };
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
    await (released ?? unlock());
  }
}

it.runIf(process.platform === 'win32').each(['session', 'message'])(
  'reserves one %s number after a brief hold on either copy and refuses a lasting hold', async kind => {
    const td = await startTestDaemon({
      messaging: { enabled: true, allow: [{ group: 'team', members: ['sender', 'reader'] }] },
    });
    try {
      const box = await readyMailbox(td);
      const sender = box.claim('sender');
      box.claim('reader');
      const headers = { 'x-shellpuppet-claim': sender.claimId, 'x-shellpuppet-claim-secret': sender.secret };
      const session = kind === 'session';
      const request = () => session
        ? api(td.port, td.token, '/sessions', { body: { ...interactiveShell(), cwd: td.home, openViewer: false } })
        : api(td.port, td.token, '/messages', { headers, body: { to: 'reader', text: 'hello' } });
      const primary = join(td.home, kind + '-sequence.json');
      const backup = join(td.home, kind + '-sequence.backup.json');
      const copies = () => [primary, backup].map(file => fs.readFileSync(file, 'utf8'));
      const published = () => session ? td.daemon.liveSessions : box.outbox(sender.claimId).length;
      const staged = async () => {
        await td.daemon['messageIds']!.prepare();
        const name = fs.readdirSync(td.home).find(name => /^message-sequence\.json\..+\.tmp$/.test(name));
        return join(td.home, name!);
      };
      const check = (reply: ApiResult, n: number, failures: string[] = []) => {
        expect(reply.status, JSON.stringify({ failures, body: reply.body })).toBe(session ? 200 : 201);
        expect(reply.body.id).toBe((session ? 's' : 'm') + String(n));
        expect(copies()).toEqual([String(n), String(n)]);
        expect(published()).toBe(n);
      };
      check(await request(), 1);
      if (!session) {
        const file = await staged();
        const held = await duringHold(file, request, true);
        expect.soft(held.reply.status, JSON.stringify(held.reply.body)).toBe(503);
        expect.soft(held.reply.body.error).toContain('release any file lock');
        expect(copies()).toEqual(['1', '1']);
        expect(published()).toBe(1);
        fs.rmSync(file, { force: true });
      }
      const brief = await duringHold(primary, request);
      check(brief.reply, 2, brief.failures);
      const locked = await duringHold(backup, request, true);
      expect(locked.reply.status).toBe(503);
      expect(locked.failures).toHaveLength(7);
      expect(locked.reply.body.error).toContain(kind + '-sequence.backup.json');
      expect(locked.reply.body.error).toContain('release any file lock');
      expect(copies()).toEqual(['3', '2']);
      expect(published()).toBe(2);
      const repaired = await duringHold(backup, request);
      check(repaired.reply, 3, repaired.failures);
      if (!session) {
        const source = await duringHold(await staged(), request);
        check(source.reply, 4, source.failures);
      }
    } finally { await td.stop(); }
  }, 120_000,
);

it.runIf(process.platform === 'win32')('audits a launcher claim replacement once while retrying publication', async () => {
  const home = makeTempHome();
  const td = await startTestDaemon({ home, audit: createAuditor(home),
    launchProfiles: { profiles: [], problems: [], sessionLaunch: ['desk'] },
    messaging: { enabled: true, allow: [] } });
  try {
    const claim = (replace: boolean) => api(td.port, td.token, '/messages/claims', { body: { name: 'desk', replace } });
    expect((await claim(false)).status).toBe(201);
    const file = join(home, 'launcher-claims.json');
    const { reply } = await duringHold(file, () => claim(true));
    expect(reply.status, String(reply.body.error)).toBe(201);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject([{ id: reply.body.claimId }]);
    expect(fs.readFileSync(join(home, 'audit.log'), 'utf8').match(/"action":"msg-replace"/g)).toHaveLength(1);
  } finally { await td.stop(); }
});
