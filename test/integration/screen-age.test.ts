import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, it } from 'vitest';
import { api, repoRoot, startTestDaemon } from './helpers.js';
import { recordedSession } from './recorded-nudge.js';

it('lists sampled screen age through HTTP, CLI and MCP without returning the screen', async () => {
  let now = 1_000;
  const td = await startTestDaemon({ promptScanIntervalMs: 300_000, monotonicNow: () => now });
  const f = recordedSession('generic');
  const sessions = td.daemon['manager']['sessions'];
  sessions.set(f.session.id, f.session);
  const scan = () => td.daemon['scanForPromptStalls']();
  const list = async (query = '') => (await api(td.port, td.token, '/sessions' + query)).body['sessions'];
  const env = { ...process.env, SHELLPUPPET_HOME: td.home };
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [join(repoRoot, 'dist/cli/index.js'), 'list', ...args], { env });
  const client = new Client({ name: 'screen-age-test', version: '1' });
  try {
    const drawing = '\x1b[2J\x1b[HSynthetic private output\r\n⠋ Working (3s)';
    f.bytes(drawing);
    await scan();
    now += 59_999;
    expect(await list('?unchangedForMinutes=1')).toEqual([]);
    expect((await cli()).stdout).not.toContain('unchanged');
    now += 1;
    f.bytes(drawing.replace('⠋ Working (3s)', '⠹ Working (63s)') + '\x1b[?25l');
    await scan();
    expect(await list('?unchangedForMinutes=1')).toMatchObject([{ id: f.session.id, unchangedMs: 60_000 }]);
    now += 133 * 60_000;
    const json = (await cli('--unchanged-for', '134', '--json')).stdout;
    expect(JSON.parse(json)).toMatchObject({ sessions: [{ unchangedMs: 8_040_000 }] });
    expect(json).not.toContain('Synthetic private output');
    expect((await cli('--unchanged-for', '134')).stdout).toContain('unchanged 2h 14m');
    expect((await cli('--unchanged-for', '135')).stdout).toContain('no sessions');
    await expect(cli('--unchanged-for', '1.5')).rejects.toMatchObject({ code: 2 });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [join(repoRoot, 'dist/mcp/index.js')], env, stderr: 'pipe',
    }));
    const tool = (args: Record<string, unknown>) => client.callTool({ name: 'terminal_list', arguments: args });
    const reply = await tool({ unchangedForMinutes: 134 });
    expect(JSON.stringify(reply.content)).toContain('unchanged 2h 14m');
    expect(JSON.stringify(reply)).not.toContain('Synthetic private output');
    expect(JSON.stringify((await tool({ unchangedForMinutes: 135 })).content)).toContain('No sessions.');
    expect((await tool({ unchangedForMinutes: -1 })).isError).toBe(true);
    expect((await tool({ previous: true, unchangedForMinutes: 1 })).isError).toBe(true);

    f.bytes('\x1b[2J\x1b[HOpen the sample? [y/n]');
    await scan();
    expect(await list('?unchangedForMinutes=1')).toEqual([]);
    now += 60_000;
    const compact = await list('?waitingOnly=1&unchangedForMinutes=1&hideReasoning=1');
    expect(compact).toMatchObject([{ id: f.session.id, unchangedMs: 60_000 }]);
    expect(JSON.stringify(compact)).not.toContain('Open the sample');
    expect((await cli('--waiting', '--unchanged-for', '1', '--hide-reasoning')).stdout).toContain('unchanged 1m');
    const waiting = await tool({ waitingOnly: true, unchangedForMinutes: 1, hideReasoning: true });
    expect(JSON.stringify(waiting.content)).toContain('unchanged 1m');
    expect(JSON.stringify(waiting.content)).not.toContain('Open the sample');
    f.exit();
    expect(await list('?unchangedForMinutes=1')).toEqual([]);
    expect((await list() as object[])[0]).not.toHaveProperty('unchangedMs');
    for (const value of ['0', '-1', 'one', '1.5', '1&unchangedForMinutes=2']) {
      expect((await api(td.port, td.token, '/sessions?unchangedForMinutes=' + value)).status).toBe(400);
    }
  } finally {
    sessions.delete(f.session.id);
    await client.close();
    await td.stop();
  }
}, 120_000);
