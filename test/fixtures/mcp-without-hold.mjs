import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { registerTools } from '../../dist/mcp/tools.js';

// Exercise the ordinary claim API from a live adapter without a mailbox feed.
const server = new McpServer({ name: 'without-hold', version: '1' });
registerTools(server);
await server.connect(new StdioServerTransport());
