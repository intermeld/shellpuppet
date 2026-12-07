/**
 * A permission dialog drawn inside a TUI, recognised by its signature
 * (`dialogs.ts`), is a prompt like any other: `wait prompt:true` returns it,
 * the session list shows it waiting and the stall alert is audited. The
 * screens are OpenCode's own, captured live with private text replaced.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditLogPath, createAuditor } from '../../src/daemon/audit.js';
import { api, claimFixtureParent, eventually, makeTempHome, repoRoot, startTestDaemon } from './helpers.js';
import type { TestDaemon } from './helpers.js';
import { clippedQuestion } from '../fixtures/dialogs/clipped-question.js';
import { materialAnswered, materialMenu, materialOptions, materialQuestion } from '../fixtures/dialogs/material-question.js';

const fixtures = path.join(repoRoot, 'test', 'fixtures');
const SINK = path.join(fixtures, 'dialog-sink.mjs');
const DIALOG = path.join(fixtures, 'dialogs', 'opencode-permission-dialog.txt');
const ANSWERED = path.join(fixtures, 'dialogs', 'opencode-permission-answered.txt');
const QUESTION = path.join(fixtures, 'dialogs', 'mimo-question-menu.txt');

let td: TestDaemon;

beforeAll(async () => {
  const home = makeTempHome('shellpuppet-dialog-');
  td = await startTestDaemon({
    home,
    audit: createAuditor(home, { captureContent: false }),
    promptScanIntervalMs: 100,
    promptStallMs: 300,
    messaging: { enabled: true, allow: ['parent-child'] },
  });
});

afterAll(async () => {
  await td.stop();
});

async function startDialog(): Promise<string> {
  // Narrower than OpenCode drew it, so the sidebar and the request wrap onto
  // rows of their own and the buttons sit well below the title.
  const started = await api(td.port, td.token, '/sessions', {
    body: { command: process.execPath, args: [SINK, DIALOG, ANSWERED], shell: false, cols: 80, rows: 40 },
  });
  return String((started.body as { id: string }).id);
}

interface Listed {
  sessions: { id: string; waitingOnPrompt?: { question: string; options: string[] } }[];
}

describe('a dialog drawn inside a TUI', () => {
  it('reports the focused material in the blue OpenCode menu and clears WAITING after Enter', async () => {
    const menu = path.join(td.home, 'material-menu.txt');
    const answered = path.join(td.home, 'material-answered.txt');
    fs.writeFileSync(menu, materialMenu([2], 'screenshot').join('\n'));
    fs.writeFileSync(answered, materialAnswered);
    const started = await api(td.port, td.token, '/sessions', { body: {
      command: process.execPath, args: [SINK, menu, answered], agent: 'opencode', shell: false, cols: 89, rows: 29,
    } });
    expect(started.status).toBe(200);
    const id = String(started.body.id);
    const waiting = async () => {
      const list = await api(td.port, td.token, '/sessions?waitingOnly=true');
      return (list.body.sessions as { id: string; selectedOption?: number }[]).find(entry => entry.id === id);
    };
    try {
      for (const hide of [0, 1]) {
        const waited = await api(td.port, td.token, `/sessions/${id}/wait?prompt=true&hideReasoning=${String(hide)}&timeout=15000`);
        expect(waited.body).toMatchObject({ matched: true, prompt: { question: materialQuestion, options: materialOptions } });
        expect.soft(waited.body.prompt, `wait, hideReasoning=${String(hide)}`).toHaveProperty('selectedOption', 1);
      }
      await eventually(async () => (await waiting()) !== undefined);
      const entry = await waiting();
      expect(entry).toMatchObject({ question: materialQuestion, options: materialOptions });
      expect.soft(entry, 'waiting list').toHaveProperty('selectedOption', 1);

      expect((await api(td.port, td.token, `/sessions/${id}/key`, { body: { key: 'enter' } })).status).toBe(200);
      await eventually(async () => {
        const snap = await api(td.port, td.token, `/sessions/${id}/snapshot`);
        return snap.body.screen === materialAnswered;
      });
      await eventually(async () => (await waiting()) === undefined);
    } finally { await api(td.port, td.token, `/sessions/${id}`, { method: 'DELETE' }); }
  });

  it.each([
    ['mimo', 'fitting', 'enter'], ['opencode', 'fitting', 'enter'],
    ['mimo', 'clipped', 'enter'], ['opencode', 'clipped', 'enter'],
    ['mimo', 'clipped', 'escape'], ['opencode', 'clipped', 'escape'],
  ])('reports a %s %s question to the waiting list, wait and parent inbox, then clears WAITING on %s', async (agent, layout, key) => {
    const headers = await claimFixtureParent(td.port, td.token);
    const clipped = layout === 'clipped';
    const heading = agent === 'opencode' ? '  ┃\n  ┃  Questions\n' : '';
    const frame = clipped ? clippedQuestion(agent).join('\n') :
      heading + fs.readFileSync(path.join(fixtures, 'dialogs', 'four-answer-question.txt'), 'utf8');
    const question = clipped ? 'Which route should we take?' : 'Which compass point should the map show?';
    const options = clipped ? ['Canal', 'Hills'] : ['North', 'East', 'South', 'West', 'Type your own answer'];
    const file = path.join(td.home, agent + '-question.txt');
    fs.writeFileSync(file, frame);
    const started = await api(td.port, td.token, '/sessions', { headers, body: {
      command: process.execPath, args: [SINK, file, ANSWERED], agent, shell: false, cols: 80, rows: clipped ? 24 : 40,
    } });
    expect(started.status).toBe(200);
    const id = String(started.body.id);
    try {
      for (const hide of [0, 1]) {
        const waited = await api(td.port, td.token, `/sessions/${id}/wait?prompt=true&hideReasoning=${String(hide)}&timeout=15000`);
        expect(waited.body).toMatchObject({ matched: true, prompt: { question, options } });
      }
      const waiting = async () => {
        const list = await api(td.port, td.token, '/sessions?waitingOnly=true');
        return (list.body.sessions as { id: string; options: string[]; waitingMs: number }[]).find(s => s.id === id);
      };
      await eventually(async () => (await waiting()) !== undefined, 15000);
      const entry = await waiting();
      expect(entry?.options).toEqual(options);
      expect(entry?.waitingMs).toBeGreaterThanOrEqual(0);
      const inbox = await api(td.port, td.token, '/messages/inbox', { headers });
      expect(inbox.body.messages).toMatchObject([{ notice: { kind: 'prompt', phase: 'first' } }]);
      expect((await api(td.port, td.token, `/sessions/${id}/key`, { body: { key } })).status).toBe(200);
      if (key === 'escape') {
        await eventually(async () => {
          const snap = await api(td.port, td.token, `/sessions/${id}/snapshot`);
          return String(snap.body.screen).trim() === 'Question dismissed.';
        }, 15000);
      }
      await eventually(async () => (await waiting()) === undefined, 15000);
    } finally { await api(td.port, td.token, `/sessions/${id}`, { method: 'DELETE' }); }
  });
  it('reports a MiMo Code question in wait and list, with filtered list text omitted', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${String(td.port)}/events?token=${td.token}`);
    const events: Record<string, unknown>[] = [];
    ws.on('message', (data: Buffer | string) => events.push(JSON.parse(String(data)) as Record<string, unknown>));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    const started = await api(td.port, td.token, '/sessions', {
      body: { command: process.execPath, args: [SINK, QUESTION, ANSWERED], agent: 'mimo', shell: false, cols: 100, rows: 30 },
    });
    const id = String((started.body as { id: string }).id);
    try {
      const waited = await api(td.port, td.token, `/sessions/${id}/wait?prompt=true&timeout=15000`);
      const prompt = (waited.body as { matched: boolean; prompt?: { question: string; options: string[] } }).prompt;
      expect(waited.body['matched']).toBe(true);
      expect(prompt?.question).toBe('Which of these should the build use for the release notes?');
      expect(prompt?.options).toEqual(['Use the existing notes', 'Write new notes', 'Type your own answer']);
      const filteredWait = await api(td.port, td.token, `/sessions/${id}/wait?prompt=true&hideReasoning=1&timeout=15000`);
      expect(filteredWait.body['matched']).toBe(true);
      expect((filteredWait.body as { prompt?: { question: string } }).prompt?.question).toBe(prompt?.question);
      await eventually(async () => {
        const listed = await api(td.port, td.token, '/sessions');
        return (listed.body as unknown as Listed).sessions.find((s) => s.id === id)?.waitingOnPrompt !== undefined;
      }, 15_000);
      const listed = await api(td.port, td.token, '/sessions');
      expect((listed.body as unknown as Listed).sessions.find((s) => s.id === id)?.waitingOnPrompt?.question).toBe(prompt?.question);
      const hidden = await api(td.port, td.token, '/sessions?hideReasoning=1');
      expect((hidden.body as unknown as Listed).sessions.find((s) => s.id === id)?.waitingOnPrompt).not.toHaveProperty('question');
      await eventually(() => events.some((event) => event.type === 'prompt-stall' && event.session === id), 15_000);
      const stall = events.find((event) => event.type === 'prompt-stall' && event.session === id)!;
      expect(stall['question']).toBe(prompt?.question);
      expect(stall['options']).toEqual(prompt?.options);
    } finally {
      ws.close();
      await api(td.port, td.token, `/sessions/${id}`, { method: 'DELETE' });
    }
  });
  it('shows the highlighted permission button in a snapshot, prompt wait and waiting list', async () => {
    const file = path.join(td.home, 'permission-buttons.txt');
    fs.writeFileSync(file, '  ┃  △ Permission required\n  ┃  Read the sample\n' +
      '  \x1b[38;2;35;52;75m┃\x1b[39;48;2;32;32;32m   Allow once  \x1b[48;2;35;52;75m Always allow ' +
      '\x1b[48;2;32;32;32m  Reject     ⇆ select  enter confirm\x1b[0m\n  ┃');
    const started = await api(td.port, td.token, '/sessions', { body: {
      command: process.execPath, args: [SINK, file, ANSWERED], agent: 'opencode', shell: false, cols: 80, rows: 24,
    } });
    const id = String(started.body.id);
    try {
      const waited = await api(td.port, td.token, `/sessions/${id}/wait?prompt=true&timeout=5000`);
      expect(waited.body).toMatchObject({ matched: true, prompt: { selectedOption: 1 } });
      for (const hide of [0, 1]) {
        const snap = await api(td.port, td.token, `/sessions/${id}/snapshot?hideReasoning=${String(hide)}`);
        expect(snap.body.screen).toContain('⟦SP:selected⟧ Always allow');
      }
      await eventually(async () => {
        const listed = await api(td.port, td.token, '/sessions?waitingOnly=true');
        return (listed.body.sessions as { id: string; selectedOption?: number }[]).some(s => s.id === id && s.selectedOption === 1);
      }, 5000);
    } finally { await api(td.port, td.token, `/sessions/${id}`, { method: 'DELETE' }); }
  });

  it('satisfies wait prompt:true with its title and choices', async () => {
    const id = await startDialog();
    const waited = await api(td.port, td.token, `/sessions/${id}/wait?prompt=true&timeout=15000`);
    const result = waited.body as { matched: boolean; prompt?: { question: string; options: string[] } };
    expect(result.matched).toBe(true);
    expect(result.prompt?.question).toBe('Permission required');
    expect(result.prompt?.options).toEqual(['Allow once', 'Always allow', 'Reject']);
    // The wait JSON carries the question and the options, not the rows the filter uses.
    expect(result.prompt).not.toHaveProperty('rows');
    expect(result.prompt).not.toHaveProperty('basis');
    await api(td.port, td.token, `/sessions/${id}`, { method: 'DELETE' });
  });

  it('shows the session waiting, audits the stall and clears once answered', async () => {
    const id = await startDialog();
    const waiting = async (): Promise<Listed['sessions'][number] | undefined> => {
      const listed = await api(td.port, td.token, '/sessions');
      return (listed.body as unknown as Listed).sessions.find((s) => s.id === id);
    };
    await eventually(async () => (await waiting())?.waitingOnPrompt !== undefined, 15_000);
    expect((await waiting())?.waitingOnPrompt?.question).toBe('Permission required');

    const stalls = (): number =>
      fs
        .readFileSync(auditLogPath(td.home), 'utf8')
        .split('\n')
        .filter((line) => line.includes('"prompt-stall"') && line.includes(`"${id}"`)).length;
    await eventually(() => stalls() === 1, 15_000);

    await api(td.port, td.token, `/sessions/${id}/key`, { body: { key: 'enter' } });
    await eventually(async () => (await waiting())?.waitingOnPrompt === undefined, 15_000);
    await api(td.port, td.token, `/sessions/${id}`, { method: 'DELETE' });
  });
});
