import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { expect, it, vi } from 'vitest';
import { request } from '../../src/client/http.js';
import { registerTools } from '../../src/mcp/tools.js';

vi.mock('../../src/client/http.js', async original => ({
  ...await original<typeof import('../../src/client/http.js')>(),
  ensureDaemon: () => Promise.resolve({ warnings: [], instanceId: 'local', inputSubmitMode: 1 }),
  request: vi.fn(() => Promise.resolve({ status: 200, body: { outcome: 'withheld', submitted: false,
    reason: 'shell-owner-timeout', message: 'The program reading the input could not be checked in time.' } })),
}));

function typeTool() {
  type TypeTool = (args: object, context: { signal: AbortSignal }) => Promise<{
    isError?: boolean; structuredContent?: object; content: { text: string }[];
  }>;
  let type!: TypeTool;
  registerTools({ registerTool(name: string, _spec: unknown, handler: TypeTool) {
    if (name === 'terminal_type') type = handler;
  } } as unknown as McpServer);
  return type;
}

it('passes cancellation to the input request and reports an owner timeout', async () => {
  const type = typeTool();
  const { signal } = new AbortController();
  const result = await type({ session: 'recipient', text: 'example', submit: true }, { signal });
  expect(vi.mocked(request).mock.calls[0]![4]?.signal).toBe(signal);
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({ outcome: 'withheld', reason: 'shell-owner-timeout' });
  expect(result.content[0]!.text).toContain('could not be checked in time');
});

it('warns of possible submission when cancellation loses the reply', async () => {
  const controller = new AbortController();
  vi.mocked(request).mockImplementationOnce(() => {
    controller.abort();
    return Promise.reject(new Error('Request aborted'));
  });
  const result = await typeTool()({ session: 'recipient', text: 'example', submit: true }, controller);
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  expect(result.content[0]!.text).toContain('Enter may have been sent');
});

it('uses a received submit result even when cancellation races the response', async () => {
  const controller = new AbortController();
  const body = { outcome: 'unconfirmed', bytes: 8, message: 'Submit key sent; the composer did not confirm submission.' };
  vi.mocked(request).mockImplementationOnce(() => {
    controller.abort();
    return Promise.resolve({ status: 200, body });
  });
  const result = await typeTool()({ session: 'recipient', text: 'example', submit: true }, controller);
  expect(result.structuredContent).toEqual(body);
  expect(result.content[0]!.text).toContain(body.message);
  expect(result.content[0]!.text).toContain('8 bytes');
});

it('keeps the submit receipt when the text has already left the screen', async () => {
  const body = { outcome: 'unconfirmed', bytes: 8, verified: false,
    message: 'Submit key sent; the composer did not confirm submission.' };
  vi.mocked(request).mockResolvedValueOnce({ status: 200, body });
  const result = await typeTool()({ session: 'recipient', text: 'example', submit: true, verify: true }, new AbortController());
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toEqual(body);
  expect(result.content[0]!.text).toContain(body.message);
  expect(result.content[0]!.text).not.toContain('retype');
});
