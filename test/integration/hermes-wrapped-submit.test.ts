import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { api, repoRoot, startTestDaemon } from './helpers.js';
import type { TestDaemon } from './helpers.js';
import { recordedSession } from './recorded-nudge.js';

const cols = 112;
const rows = 26;
const reset = '\x1b[0m';
const grey = '\x1b[38;2;139;134;130m';
const prompt = '\x1b[38;2;255;248;220m❯ ' + reset;
const footerText = {
  clipped: ' ☤ Demo alias · Capacity estimate · [████░░░░░░] ~40% · ◎ 75% · ● live 8m · ◷ 2.5s · ↑ 12 t/s · 2h 6m · ⏲ 24...',
  normal: '\x1b[38;2;192;192;192m ☤ \x1b[1;38;2;255;215;0mmodel' + reset +
    ' · 1K/1M pinned · \x1b[38;2;138;122;74m[██░░░░░░░░]' + reset +
    ' 20% · ◎ 7% · ◷ 1s · ↑ 4 t/s · 3m · ⏲ 2s · ✓ 3s',
};
type Footer = keyof typeof footerText;
type Layout = 'reserved column' | 'full width repaint' | 'terminal wrap';
const idleFixture = readFileSync(new URL('../fixtures/hermes/post-turn-review-112.ansi', import.meta.url), 'utf8');
// The recorded editor rows start at these ANSI cursor positions.
// eslint-disable-next-line no-control-regex
const [transcriptAndReview, top, hint, bottom] = idleFixture.split(/\x1b\[(?:23|24|25|26);1H/u);
const transcript = transcriptAndReview?.split(at(17))[0];
if (!transcript || !top || !hint || !bottom) throw new Error('The Hermes fixture is missing its transcript or editor.');

let td: TestDaemon;
let client: Client;

beforeAll(async () => {
  td = await startTestDaemon();
  client = new Client({ name: 'hermes-wrap-test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(repoRoot, 'dist', 'mcp', 'index.js')],
    env: { ...process.env, SHELLPUPPET_HOME: td.home }, stderr: 'pipe',
  }));
});

afterAll(async () => {
  await client?.close();
  await td?.stop();
});

function at(row: number, column = 1): string { return `\x1b[${row};${column}H`; }

function screen(footer: Footer, draft: string, layout: Layout, submitted = '') {
  const width = layout === 'reserved column' ? cols - 1 : cols;
  const parts = draft ? [draft.slice(0, width - 2)] : [''];
  for (let offset = width - 2; offset < draft.length; offset += width) parts.push(draft.slice(offset, offset + width));
  const first = rows - parts.length - 1;
  const editor = draft ? prompt + parts[0] + parts.slice(1).map((part, index) =>
    (layout === 'terminal wrap' ? '' : at(first + index + 1)) + part).join('') : hint;
  const cursor = parts.at(-1)!.length + (parts.length === 1 ? 3 : 1);
  return '\x1b[2J\x1b[H' + transcript + (submitted ? at(7) + reset + submitted : '') +
    at(first - 2) + reset + '\x1b[2m─ 2s · ran 1 command · 10:15 AM' +
    at(first - 1) + top + at(first) + editor + at(rows - 1) + bottom +
    at(rows) + reset + (footer === 'clipped' ? grey : '') + footerText[footer] + reset + at(rows - 2, cursor);
}

const letters = 'Please read the waiting messages and confirm when the sample task is settled. ';
const twoRows = letters.repeat(2).trimEnd();
const boundary = 'A'.repeat(cols - 2);
const beforeSecondBoundary = 'A'.repeat(cols * 2 - 3);
interface SubmitCase {
  footer: Footer;
  layout: Layout;
  inputRows: number;
  scenario: string;
  requested?: string;
  painted?: string;
  ambiguous?: boolean;
}

const cases: SubmitCase[] = [
  ...(['normal', 'clipped'] as const).flatMap(footer =>
    (['reserved column', 'full width repaint', 'terminal wrap'] as const).flatMap(layout =>
      ([2, 3] as const).map(inputRows => ({ footer, layout, inputRows, scenario: 'MCP',
        // The three-row draft has a space in the last column of its second full-width row.
        ambiguous: layout === 'full width repaint' && inputRows === 3 })))),
  { footer: 'clipped', layout: 'reserved column', inputRows: 2, scenario: 'legacy request' },
  { footer: 'normal', layout: 'full width repaint', inputRows: 2, scenario: 'changed draft',
    painted: twoRows.slice(0, 70) + 'X' + twoRows.slice(71) },
  { footer: 'normal', layout: 'full width repaint', inputRows: 2, scenario: 'missing boundary space',
    requested: boundary + ' B', painted: boundary + 'B' },
  { footer: 'normal', layout: 'full width repaint', inputRows: 2, scenario: 'extra boundary space',
    requested: boundary + 'B', painted: boundary + ' B' },
  { footer: 'normal', layout: 'full width repaint', inputRows: 3, scenario: 'extra space in the last column',
    requested: beforeSecondBoundary + 'BB', painted: beforeSecondBoundary + ' BB' },
  { footer: 'normal', layout: 'full width repaint', inputRows: 3, scenario: 'fully visible boundaries',
    requested: 'A'.repeat(cols * 2) },
];

it.each(cases)(
  '$footer footer, $layout, $inputRows rows, $scenario', async ({ footer, layout, inputRows, scenario, requested, painted, ambiguous }) => {
    const body = requested ?? letters.repeat(inputRows).trimEnd();
    const displayed = painted ?? body;
    const withheld = ambiguous || displayed !== body;
    const f = recordedSession('hermes', { cols, rows });
    const readDraft = async () => {
      const snapshot = await f.session.snapshot();
      return { snapshot, styled: f.session.styledScreenNow().lines };
    };
    let draftSnapshot: ReturnType<typeof readDraft> | undefined;
    const manager = vi.spyOn(td.daemon['manager'], 'get').mockImplementation(id => id === f.session.id ? f.session : undefined);
    try {
      f.bytes(screen(footer, '', layout));
      await f.session.snapshot();
      f.observed.write = data => {
        if (data === body) {
          f.bytes(screen(footer, displayed, layout));
          draftSnapshot = readDraft();
        }
        if (data === '\r') f.bytes(screen(footer, '', layout, displayed));
      };
      const result = scenario === 'legacy request' ? (await api(td.port, td.token, `/sessions/${f.session.id}/input`, {
        body: { data: body + '\r', submit: true, verify: true },
      })).body : (await client.callTool({ name: 'terminal_type', arguments: {
        session: f.session.id, text: body, submit: true, verify: true,
      } })).structuredContent;
      expect(draftSnapshot).toBeDefined();
      const { snapshot, styled } = (await draftSnapshot)!;
      expect(snapshot.cursor.y).toBe(rows - 3);
      const input = styled.slice(rows - 2 - inputRows, rows - 2);
      const width = layout === 'reserved column' ? cols - 1 : cols;
      const expected = '❯ ' + displayed;
      // The styled renderer trims spaces at the right margin, even inside a draft.
      expect(input.map(row => row.text)).toEqual(Array.from({ length: inputRows }, (_, index) =>
        expected.slice(index * width, (index + 1) * width).trimEnd()));
      expect(input.slice(1).map(row => !!row.wrapped)).toEqual(Array<boolean>(inputRows - 1).fill(layout === 'terminal wrap'));
      expect.soft(f.writes, JSON.stringify(result)).toEqual(withheld ? [body] : [body, '\r']);
      expect(result).toMatchObject(withheld
        ? { submitted: false, outcome: 'withheld', reason: 'line-not-seen' }
        : { verified: true, submitted: true });
      if (requested === undefined) expect(result).toHaveProperty('verified', true);
    } finally {
      manager.mockRestore();
    }
  });
