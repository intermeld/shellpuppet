import { readFileSync } from 'node:fs';
import type { IPty } from 'node-pty';
import { expect, it } from 'vitest';
import { api, startTestDaemon } from './helpers.js';

it.each(['answered', 'answered-two-paragraphs', 'working', 'working-second-turn'])(
  'reads the MiMo %s recording through the HTTP result route', async turn => {
    const capture = (extension: string) =>
      readFileSync(new URL(`../fixtures/reasoning/mimo-${turn}.${extension}`, import.meta.url), 'utf8');
    const { cols, rows } = JSON.parse(capture('json')) as { cols: number; rows: number };
    const td = await startTestDaemon();
    try {
      let paint: (data: string) => void = () => {};
      const pty = { pid: 99_999_999, cols, rows, process: 'recording', handleFlowControl: false,
        onData(fn) { paint = fn; return { dispose() {} }; },
        onExit() { return { dispose() {} }; },
        write() {}, resize() {}, clear() {}, kill() {}, pause() {}, resume() {},
      } satisfies IPty;
      const manager = td.daemon['manager'];
      Object.assign(manager, { sessionDeps: { ...manager['sessionDeps'], platform: 'linux', spawn: () => pty,
        treeKiller: () => Promise.resolve(null) } });
      const created = await api(td.port, td.token, '/sessions', { body: {
        agent: 'mimo', shell: false, command: process.execPath, cols, rows, cwd: td.home,
      } });
      expect(created.status).toBe(200);
      paint(capture('ansi'));
      const result = await api(td.port, td.token, `/sessions/${String(created.body.id)}/result`);
      expect(result.status).toBe(200);
      if (turn.startsWith('working')) expect(result.body).toMatchObject({ found: false, reason: 'busy' });
      else if (turn === 'answered') expect(result.body).toMatchObject({ found: true, answer: ['     PINEAPPLE'] });
      else {
        expect(result.body.found).toBe(true);
        const answer = (result.body.answer as string[]).join('\n');
        expect(answer.split(/\n\s*\n/u)).toHaveLength(2);
        expect(answer).toMatch(/KIWI$/u);
      }
    } finally { await td.stop(); }
  });
