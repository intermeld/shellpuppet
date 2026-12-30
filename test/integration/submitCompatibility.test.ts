import { execFile } from 'node:child_process';
import { statSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { IPty } from 'node-pty';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Session } from '../../src/core/session.js';
import { grokBox, paragraphs, qoderBox, welcome } from '../fixtures/longTextFrames.js';
import { museSlash } from '../fixtures/museSlash.js';
import { api, repoRoot, startTestDaemon } from './helpers.js';
import type { TestDaemon } from './helpers.js';
import { frame } from './nudge-frame.js';
import { recordedSession } from './recorded-nudge.js';

const exec = promisify(execFile);
// The daemon hands on a signal that fires only when the client goes away.
const liveSignal = expect.objectContaining({ aborted: false }) as unknown;
let td: TestDaemon;
let client: Client;
let session: Session;
const writes: string[] = [];
const requestSizes: number[] = [];
// The same wire tests can drive separately built clients against an older daemon.
const clientDist = process.env['SHELLPUPPET_TEST_CLIENT_DIST'] ?? join(repoRoot, 'dist');
const legacy = process.env['SHELLPUPPET_TEST_LEGACY_SUBMIT'] === '1';
const countInput = pathToFileURL(join(repoRoot, 'test/integration/fixtures/count-input-serialisations.mjs')).href;
const env = (): Record<string, string> => ({ ...process.env, SHELLPUPPET_HOME: td.home });

beforeAll(async () => {
  td = await startTestDaemon();
  td.daemon['server'].on('request', (req: IncomingMessage) => {
    if (req.method === 'POST' && req.url === '/sessions/s1/input') requestSizes.push(Number(req.headers['content-length']));
  });
  let output!: (data: string) => void;
  const pty = {
    pid: 0, cols: 80, rows: 24, process: 'fixture', handleFlowControl: false,
    onData(listener) { output = listener; return { dispose() {} }; }, onExit() { return { dispose() {} }; },
    write(data: string) { writes.push(data); }, resize() {}, kill() {}, clear() {}, pause() {}, resume() {},
  } satisfies IPty;
  session = new Session('s1', { command: process.execPath, agent: 'generic', shell: false },
    { platform: 'linux', spawn: () => pty });
  output('\x1b[?2004h');
  await session['renderer'].flush();
  vi.spyOn(td.daemon['manager'], 'get').mockImplementation(id => id === 's1' ? session : undefined);
  client = new Client({ name: 'input-test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['--import', countInput, join(clientDist, 'mcp/index.js')], env: env(), stderr: 'pipe',
  }));
});

afterAll(async () => {
  await client?.close();
  vi.restoreAllMocks();
  await session?.['renderer'].dispose();
  await td?.stop();
});

it('preserves CLI and MCP PTY writes and the fields supported by the daemon', async () => {
  for (const body of ['sample', 'sample\r']) {
    const expected = body === 'sample' ? [body, '\r'] : ['sample\r\r'];
    writes.length = 0;
    const cli = await exec(process.execPath, [join(clientDist, 'cli/index.js'), 'type', 's1', body, '--enter', '--json'], { env: env() });
    const cliResult: unknown = JSON.parse(cli.stdout);
    expect(writes).toEqual(expected);
    const fields = { ok: true, bytes: body.length + 1,
      ...(body === 'sample' ? { message: 'Submit key sent; this programme has no readable composer.' } : {}) };
    expect(cliResult).toEqual(legacy ? fields : { ...fields, outcome: 'unconfirmed' });

    writes.length = 0;
    const result = await client.callTool({ name: 'terminal_type', arguments: { session: 's1', text: body, submit: true } });
    expect(writes).toEqual(expected);
    expect(result.isError).not.toBe(true);
    const previous = `Typed ${String(body.length + 1)} bytes.` + (fields.message ? ' ' + fields.message : '');
    expect(result.content).toEqual([{ type: 'text', text: previous + (legacy ? '' : ' Submit outcome: unconfirmed.') }]);
    expect(result.structuredContent).toEqual(legacy ? undefined : cliResult);
  }
});

// Pass only the fixture path across the process boundary. The child builds the
// full argv from a regular file before importing the compiled CLI entry point.
function largeCli(body: string, verify: boolean) {
  const fixture = join(td.home, 'large CLI input.txt');
  writeFileSync(fixture, body, 'utf8');
  const bootstrap = [
    "import { readFileSync } from 'node:fs'",
    "import { pathToFileURL } from 'node:url'",
    "process.argv.splice(2, 1, 'type', 's1', readFileSync(process.argv[2], 'utf8'))",
    "await import(pathToFileURL(process.argv[1]).href)",
  ].join('\n');
  const args = ['--import', countInput, '--input-type=module', '-e', bootstrap,
    join(clientDist, 'cli/index.js'), fixture, '--enter', '--json', ...(verify ? ['--verify'] : [])];
  return new Promise<{ code: number | string; stdout: string; stderr: string; diagnostic: string }>(resolve => {
    execFile(process.execPath, args, { env: env() }, (error, stdout, stderr) => {
      const code = error ? error.code ?? error.signal ?? 'unknown' : 0;
      resolve({ code, stdout, stderr, diagnostic: `CLI exit ${String(code)}\nstderr: ${stderr || '(empty)'}` });
    });
  });
}

describe.each(['CLI', 'MCP'])('%s request boundary', adapter => {
  it.each([
    [999_986, false, true], [999_986, true, true], [999_987, true, false], [1_000_000, false, false],
  ] as const)('serialises once and delivers a %i-byte legacy JSON body, verify %s, marker fits %s', async (size, verify, fits) => {
    const prefix = '\t\u3000\n';
    const fixed = Buffer.byteLength(JSON.stringify({ data: prefix + '\r', ...(verify ? { verify: true } : {}) }));
    const body = prefix + ' '.repeat(size - fixed);
    const fields = { ok: true, bytes: body.length + 1, ...(verify ? { verified: true } : {}) };
    const reported = !legacy;
    const expected = { ...fields, ...(reported ? { outcome: 'unconfirmed' } : {}) };
    const counter = join(td.home, 'input-serialisations');
    writeFileSync(counter, '');
    requestSizes.length = 0;
    writes.length = 0;
    if (adapter === 'CLI') {
      const cli = await largeCli(body, verify);
      expect(cli.code, cli.diagnostic).toBe(0);
      expect(JSON.parse(cli.stdout), cli.diagnostic).toEqual(expected);
    } else {
      const mcp = await client.callTool({ name: 'terminal_type', arguments: { session: 's1', text: body, submit: true, verify } });
      expect(mcp.isError).not.toBe(true);
      expect(mcp.structuredContent).toEqual(reported ? expected : undefined);
      const message = `Typed ${String(fields.bytes)} bytes` + (verify ? ' (verified on screen).' : '.');
      expect(mcp.content).toEqual([{ type: 'text', text: message + (reported ? ' Submit outcome: unconfirmed.' : '') }]);
    }
    expect(requestSizes).toEqual([legacy ? fits ? size + Buffer.byteLength(',"submit":true') : size : size - 2]);
    expect(writes).toHaveLength(1);
    expect(writes[0] === '\x1b[200~' + body + '\x1b[201~\r').toBe(true);
    expect(statSync(counter).size).toBe(1);
  });
});

it('retains the refusal for a legacy body one byte above the limit', async () => {
  const text = 'a'.repeat((legacy ? 1_000_001 : 1_000_003) - Buffer.byteLength(JSON.stringify({ data: '\r' })));
  writes.length = 0;
  const cli = await largeCli(text, false);
  expect(cli.code, cli.diagnostic).toBe(1);
  expect(cli.stderr, cli.diagnostic).toMatch(/Request body too large/i);
  const mcp = await client.callTool({ name: 'terminal_type', arguments: { session: 's1', text, submit: true } });
  expect(mcp.isError).toBe(true);
  expect(mcp.content).toEqual([{ type: 'text', text: 'Request body too large: the limit is 1000000 bytes.' }]);
  expect(writes).toEqual([]);
});

it('defaults a new client to auto while explicit false keeps the PTY text alone', async () => {
  if (legacy) return;
  for (const args of [['type', 's1', 'sample', '--json'], ['type', 's1', 'sample', '--no-enter', '--json']]) {
    writes.length = 0;
    const cli = await exec(process.execPath, [join(clientDist, 'cli/index.js'), ...args], { env: env() });
    expect(JSON.parse(cli.stdout)).toEqual({ ok: true, bytes: 6, outcome: 'not-requested',
      ...(!args.includes('--no-enter') && { reason: 'agent-submit-unsupported' }) });
    expect(writes).toEqual(['sample']);
  }
  writes.length = 0;
  const mcp = await client.callTool({ name: 'terminal_type', arguments: { session: 's1', text: 'sample', submit: false } });
  expect(writes).toEqual(['sample']);
  expect(mcp.structuredContent).toEqual({ ok: true, bytes: 6, outcome: 'not-requested' });
});

it('marks new requests but leaves an old unmarked request and audit intent unchanged', async () => {
  const audit = vi.spyOn(td.daemon['audit'], 'record');
  try {
    writes.length = 0;
    const old = await api(td.port, td.token, '/sessions/s1/input', { body: { data: 'x' } });
    expect(old.body).toEqual({ ok: true, bytes: 1 });
    expect(writes).toEqual(['x']);
    writes.length = 0;
    const marked = await api(td.port, td.token, '/sessions/s1/input', {
      body: { data: 'x' }, headers: { 'x-shellpuppet-submit': 'on' },
    });
    expect(marked.body).toEqual({ ok: true, bytes: 2, outcome: 'unconfirmed',
      message: 'Submit key sent; this programme has no readable composer.' });
    expect(writes).toEqual(['x', '\r']);
    const inputs = audit.mock.calls.filter(call => call[1] === 'input').slice(-2);
    expect(inputs.map(call => call[3])).toEqual([
      { chars: 1 }, { chars: 2, submitMode: 'on', outcome: 'unconfirmed' },
    ]);
  } finally { audit.mockRestore(); }
});

it('refuses a daemon replacement after marked preflight before writing input', async () => {
  writes.length = 0;
  const result = await api(td.port, td.token, '/sessions/s1/input', {
    body: { data: 'private line' },
    headers: { 'x-shellpuppet-submit': 'auto', 'x-shellpuppet-expected-instance': 'different instance' },
  });
  expect(result.status).toBe(409);
  expect(result.body).toEqual({ error: 'The daemon changed after submit preflight.' });
  expect(writes).toEqual([]);
});

it.each(['pointer', 'bold', 'above'])('reports a Muse slash command through MCP with a %s selection and accepts later text', async style => {
  if (legacy) return;
  const f = recordedSession('muse', { cols: 80, rows: 24 });
  const draw = (draft: string) => {
    if (style !== 'pointer') return museSlash(draft, { commands: draft === '/status' ? [draft] : [], above: style === 'above' });
    const editor = frame('muse', 80, 'word', draft);
    return draft === '/status'
      ? editor.replace('\r\n\x1b[2;38;', '\r\n⟩ /status   Inspect\r\n\x1b[2;38;') : editor;
  };
  f.bytes(draw(''));
  await f.session.snapshot();
  f.observed.write = data => f.bytes(draw(data === '\r' ? '' : data));
  const previous = session;
  session = f.session;
  try {
    const result = await client.callTool({ name: 'terminal_type', arguments: { session: 's1', text: '/status', submit: true } });
    expect(result.structuredContent).toEqual({ ok: true, bytes: 8, submitted: true, outcome: 'submitted' });
    const next = await client.callTool({ name: 'terminal_type', arguments: { session: 's1', text: 'later', submit: false } });
    expect(next.structuredContent).toEqual({ ok: true, bytes: 5, outcome: 'not-requested' });
    expect(f.writes).toEqual(['/status', '\r', 'later']);
  } finally { session = previous; }
});

it('withholds MCP Enter when Muse draws a conflicting completion above Voice after the echo', async () => {
  if (legacy) return;
  const f = recordedSession('muse', { cols: 80, rows: 24 });
  const draw = (draft: string, commands: string[] = []) => museSlash(draft, { commands, above: true })
    .replace('\x1b[2J', '\x1b[2J\x1b[H❯ Say hello\r\n◆ Hello');
  f.bytes(draw(''));
  await f.session.snapshot();
  let timer: NodeJS.Timeout | undefined;
  f.observed.write = data => {
    if (data === '\r') return f.bytes(draw(''));
    f.bytes(draw(data));
    timer = setTimeout(() => f.bytes(draw(data, ['/status'])), 95);
  };
  const previous = session;
  session = f.session;
  try {
    const result = await client.callTool({ name: 'terminal_type', arguments: { session: 's1', text: '/sta', submit: true } });
    expect(result.structuredContent).toMatchObject({ outcome: 'withheld', reason: 'line-not-seen' });
    expect(f.writes).toEqual(['/sta']);
    expect(f.session.getScreen()).toContain('/status');
    expect(await f.deliver()).toMatchObject({ outcome: 'wait' });
    expect(f.writes).toEqual(['/sta']);
  } finally {
    clearTimeout(timer);
    session = previous;
  }
});

it('keeps the legacy positive field but reports marked acceptance as unconfirmed', async () => {
  const write = vi.spyOn(session, 'writeWithResult').mockResolvedValue({ before: '', submitted: true,
    submitRetried: false, submitApplied: true, inputBytes: 2 });
  try {
    const result = await api(td.port, td.token, '/sessions/s1/input', {
      body: { data: 'x' }, headers: { 'x-shellpuppet-submit': 'on' },
    });
    expect(result.body).toEqual({ ok: true, bytes: 2, submitted: true, outcome: 'unconfirmed' });
    expect(write.mock.calls).toEqual([['x', { submitMode: 'on', terminalReport: false, signal: liveSignal }]]);
  } finally { write.mockRestore(); }
});

it('handles an older wire request containing Enter with the old response fields', async () => {
  writes.length = 0;
  const result = await api(td.port, td.token, '/sessions/s1/input', { body: { data: 'sample\r' } });
  expect(writes).toEqual(['sample', '\r']);
  expect(result.body).toEqual({ ok: true, bytes: 7, message: 'Submit key sent; this programme has no readable composer.' });
});

it.each([{}, { submit: false }])('sends ordinary input through the original route with %j', async fields => {
  const write = vi.spyOn(session, 'writeWithResult');
  try {
    writes.length = 0;
    const result = await api(td.port, td.token, '/sessions/s1/input', { body: { data: 'x', ...fields } });
    expect(write.mock.calls).toEqual([['x', { terminalReport: false, signal: liveSignal }]]);
    expect(writes).toEqual(['x']);
    expect(result.body).toEqual({ ok: true, bytes: 1 });
  } finally { write.mockRestore(); }
});

it.each([
  [true, false, undefined, { outcome: 'submitted' }],
  [undefined, false, undefined, { outcome: 'unconfirmed' }],
  [false, true, 'The typed text is still in the composer after one submit retry.', { outcome: 'unconfirmed' }],
  [false, false, 'The typed text was not seen in the composer; Enter was not sent.', { outcome: 'withheld', reason: 'line-not-seen' }],
  [false, false, 'Other input arrived after the typed text; Enter was not sent.', { outcome: 'withheld', reason: 'other-input-arrived' }],
] as const)('derives an outcome from submitted %s, retried %s, message %s', async (submitted, submitRetried, message, report) => {
  const write = vi.spyOn(session, 'writeWithResult').mockResolvedValue({ before: '', submitted, submitRetried, message });
  try {
    const result = await api(td.port, td.token, '/sessions/s1/input', { body: { data: '\r', submit: true, verify: true } });
    expect(write.mock.calls).toEqual([['\r', { terminalReport: false, signal: liveSignal }]]);
    expect(result.body).toEqual({ ok: true, bytes: 1, verified: true, ...report,
      ...(submitted !== undefined ? { submitted } : {}), ...(submitRetried ? { submitRetried } : {}),
      ...(message ? { message } : {}) });
  } finally { write.mockRestore(); }
});

it('explains an unsent draft behind a configured launcher through CLI and MCP', async () => {
  if (legacy) return;
  const previous = session;
  const f = recordedSession('opencode', { cols: 100, rows: 24, command: 'pwsh', shell: true },
    { resolvedAgent: { agent: 'opencode', agentSource: 'program' } });
  session = f.session;
  const cli = (...flags: string[]) => exec(process.execPath,
    [join(clientDist, 'cli/index.js'), 'type', 's1', 'sample', ...flags], { env: env() });
  try {
    const warning = /waiting in the input box.*through pwsh.*submit: true.*--enter/i;
    const expected = { outcome: 'not-requested', warning: expect.stringMatching(warning) as unknown };
    const screen = (draft = '') => frame('opencode', 100, 'word', draft);
    f.observed.write = data => f.bytes(screen(data));
    f.bytes(screen());
    const reply = await client.callTool({ name: 'terminal_type', arguments: { session: 's1', text: 'sample', verify: true } });
    expect(reply.structuredContent).toMatchObject({ ...expected, verified: true });
    expect(JSON.stringify(reply.content)).toMatch(warning);
    f.bytes(screen());
    expect((await cli()).stdout).toMatch(warning);
    f.bytes(screen());
    expect(JSON.parse((await cli('--json')).stdout)).toMatchObject(expected);
    expect(f.writes).toEqual(['sample', 'sample', 'sample']);
  } finally { session = previous; }
});

it('suppresses a waiting draft warning in JSON, CLI and MCP when verification fails', async () => {
  if (legacy) return;
  const previous = session;
  const f = recordedSession('opencode', { cols: 100, rows: 24, command: 'pwsh', shell: true },
    { resolvedAgent: { agent: 'opencode', agentSource: 'program' } });
  session = f.session;
  const write = vi.spyOn(session, 'writeWithResult');
  const cli = (...flags: string[]) => exec(process.execPath,
    [join(clientDist, 'cli/index.js'), 'type', 's1', 'sample', '--verify', ...flags], { env: env() });
  try {
    // The reader sees an idle editor at each write, but the PTY never echoes the text.
    f.bytes(frame('opencode', 100, 'word', ''));
    const json = await cli('--json');
    const plain = await cli().catch((error: { code: number; stdout: string; stderr: string }) => error);
    const reply = await client.callTool({ name: 'terminal_type', arguments: { session: 's1', text: 'sample', verify: true } });
    expect(f.writes).toEqual(['sample', 'sample', 'sample']);
    // Prove the server actually had a warning to suppress for each reply.
    for (const result of write.mock.results) {
      await expect(result.value).resolves.toHaveProperty('warning', expect.stringContaining('waiting in the input box'));
    }
    const expected = { ok: true, bytes: 6, outcome: 'not-requested', verified: false };
    expect(JSON.parse(json.stdout)).toEqual(expected);
    expect(plain).toMatchObject({ code: 1 });
    expect(plain.stdout).toContain('did NOT appear on screen');
    expect(plain.stdout + plain.stderr).not.toMatch(/waiting in the input box|through pwsh/i);
    expect(reply.isError).toBe(true);
    expect(reply.structuredContent).toEqual(expected);
    expect(JSON.stringify(reply.content)).toContain('did NOT appear on screen');
    expect(JSON.stringify(reply.content)).not.toMatch(/waiting in the input box|through pwsh/i);
  } finally {
    write.mockRestore();
    session = previous;
  }
});

it('does not retry an automatic Grok submit when the box changes to a matching tail', async () => {
  if (legacy) return;
  const previous = session;
  const f = recordedSession('grok', { cols: 80, rows: 24, command: 'pwsh', shell: true });
  session = f.session;
  try {
    const row = 'Describe the garden in spring and list the plants in the middle flower bed.';
    const body = row.repeat(6) + ' Start with the herbs.';
    const draw = (text: string) => frame('grok', 80, 'hard', text);
    f.bytes(draw(''));
    await session.snapshot();
    session['lastChange'] = Date.now() - 5000;
    // The scroll track takes space away from the seven original lines.
    const tail = body.slice(2 * 68).match(/.{1,68}/gu)!;
    const scrolled = grokBox(80, tail, { bar: '  ▄██' });
    f.observed.write = data => f.bytes(data === '\r' ? scrolled : draw(body));
    const result = await client.callTool({ name: 'terminal_type', arguments: { session: 's1', text: body } });
    expect(result.structuredContent).toMatchObject({ outcome: 'unconfirmed', bytes: body.length + 1 });
    expect(result.structuredContent).toHaveProperty('message', expect.stringContaining('still shows the draft'));
    expect(f.writes).toEqual([body, '\r']);
  } finally { session = previous; }
});

it.each(['CLI', 'MCP'])('sends a long OpenCode paste once through a launcher from the %s', async source => {
  if (legacy) return;
  const previous = session;
  const f = recordedSession('opencode', { cols: 80, rows: 24, command: 'pwsh', shell: true });
  session = f.session;
  try {
    const body = 'Describe the garden in spring. ' + 'Green leaves and flowers. '.repeat(80) + 'End.';
    const editor = (text = '') => frame('opencode', 80, 'word', text);
    f.bytes('\x1b[?2004h' + editor());
    await session.snapshot();
    session['lastChange'] = Date.now() - 5000;
    // Once submitted the transcript shows the start and end of the message.
    const echo = '\x1b7\x1b[10;1H' + body.slice(0, 48) + '\r\n' + body.slice(-48) + '\x1b8';
    f.observed.write = data => f.bytes(data === '\r' ? editor() + echo : editor('[Pasted ~1 lines] '));
    const result: unknown = source === 'CLI'
      ? JSON.parse((await exec(process.execPath, [join(clientDist, 'cli/index.js'), 'type', 's1', body,
        '--json', '--verify'], { env: env() })).stdout)
      : (await client.callTool({ name: 'terminal_type', arguments: {
        session: 's1', text: body, submit: true, verify: true,
      } })).structuredContent;
    expect(f.writes).toEqual(['\x1b[200~' + body + '\x1b[201~', '\r']);
    expect(result).toMatchObject({ outcome: 'unconfirmed', submitted: true, verified: true });
  } finally { session = previous; }
});

it.each(['grok', 'qoder'] as const)('submits once through the launcher with verification in %s', async agent => {
  if (legacy) return;
  const previous = session;
  const rows = agent === 'grok' ? 24 : 34;
  const f = recordedSession(agent, { cols: 120, rows, command: 'pwsh', shell: true });
  session = f.session;
  try {
    const pieces = paragraphs([109, 110, 108, 110]);
    const body = agent === 'grok' ? pieces.join(' ') : 'Describe these flowers. '.repeat(49) + 'List the herbs by colour';
    const editor = (parts: string[]) => agent === 'grok' ? welcome(120, rows, parts) : qoderBox(120, parts);
    const draft = editor(agent === 'grok' ? pieces : ['[Pasted Text: 1200 chars]']);
    f.bytes('\x1b[?2004h' + editor(['']));
    await session.snapshot();
    session['lastChange'] = Date.now() - 5000;
    const echo = '\x1b7\x1b[1;1H' + body.slice(0, 48) + '\r\n' + body.slice(-48) + '\x1b8';
    f.observed.write = data => f.bytes(data === '\r' ? editor(['']) + echo : draft);
    const cli = await exec(process.execPath, [join(clientDist, 'cli/index.js'), 'type', 's1', body,
      '--json', '--verify'], { env: env() });
    expect(JSON.parse(cli.stdout)).toMatchObject({ outcome: 'unconfirmed', submitted: true, verified: true });
    expect(f.writes).toEqual([agent === 'grok' ? body : '\x1b[200~' + body + '\x1b[201~', '\r']);
  } finally { session = previous; }
});

it('reports why a named launcher only typed, then submits in the live editor through CLI and MCP', async () => {
  if (legacy) return;
  const f = recordedSession('opencode', { cols: 100, rows: 24, command: 'pwsh', args: ['-File', 'start-agent.ps1'], shell: true });
  const previous = session;
  session = f.session;
  const audit = vi.spyOn(td.daemon['audit'], 'record');
  const cli = (...flags: string[]) => exec(process.execPath,
    [join(clientDist, 'cli/index.js'), 'type', 's1', 'sample', ...flags], { env: env() });
  const tool = () => client.callTool({ name: 'terminal_type', arguments: { session: 's1', text: 'sample' } });
  try {
    const screen = (text = '') => frame('opencode', 100, 'word', text);
    f.bytes(screen() + '\x1b[10;1HPS D:\\sample> ');
    const outcome = { outcome: 'not-requested', reason: 'agent-input-not-focused' };
    const typed = { ok: true, bytes: 6, ...outcome };
    const explanation = 'Submit outcome: not-requested (agent-input-not-focused).';
    expect((await cli()).stdout).toContain(explanation);
    expect(JSON.parse((await cli('--json')).stdout)).toEqual(typed);
    const result = await tool();
    expect(result.structuredContent).toEqual(typed);
    expect(JSON.stringify(result.content)).toContain(explanation);
    expect(audit.mock.calls.filter(call => call[1] === 'input').at(-1)?.[3]).toEqual({
      chars: 6, submitMode: 'auto', ...outcome,
    });
    expect(f.writes).toEqual(['sample', 'sample', 'sample']);

    // The next input sees a launched editor in the very same session.
    f.bytes(screen());
    f.observed.write = data => f.bytes(screen(data === '\r' ? '' : data));
    const sent = { ok: true, bytes: 7, outcome: 'unconfirmed' };
    expect(JSON.parse((await cli('--json')).stdout)).toMatchObject(sent);
    expect((await tool()).structuredContent).toMatchObject(sent);
    expect(f.writes.slice(3)).toEqual(['sample', '\r', 'sample', '\r']);
  } finally {
    audit.mockRestore();
    session = previous;
  }
});
