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

it('passes cancellation to the input request and reports an owner timeout', async () => {
  type TypeTool = (args: object, context: { signal: AbortSignal }) => Promise<{
    isError?: boolean; structuredContent?: object; content: { text: string }[];
  }>;
  let type!: TypeTool;
  registerTools({ registerTool(name: string, _spec: unknown, handler: TypeTool) {
    if (name === 'terminal_type') type = handler;
  } } as unknown as McpServer);
  const { signal } = new AbortController();
  const result = await type({ session: 'recipient', text: 'example', submit: true }, { signal });
  expect(vi.mocked(request).mock.calls[0]![4]?.signal).toBe(signal);
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({ outcome: 'withheld', reason: 'shell-owner-timeout' });
  expect(result.content[0]!.text).toContain('could not be checked in time');
});
