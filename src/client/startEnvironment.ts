import { resolveAgent } from '../agents/index.js';
import { SESSION_IDENTITY_ENV_NAMES, SESSION_IDENTITY_ENV_RULE } from '../core/types.js';
import { planPassedEnv } from '../mcp/config.js';
import { request } from './http.js';
import type { ApiResponse, ClientOptions, DaemonConnection } from './http.js';

export interface StartSettings {
  instanceId: string;
  revision: number;
  reason?: string;
  programs: { name: string; programs: string[] }[];
  envNames: string[];
  agentPassEnv: Record<string, string[]>;
}

export async function startWithEnvironment(connection: DaemonConnection, body: Record<string, unknown> & { command: string },
  requested: readonly string[], environment: NodeJS.ProcessEnv, source: string, options: ClientOptions & { signal?: AbortSignal }) {
  const refused = (error: string) => ({ response: { status: 400, body: { error } } as ApiResponse, notes: [] as string[] });
  const reserved = requested.filter(name => SESSION_IDENTITY_ENV_NAMES.has(name.toUpperCase()));
  if (reserved.length) return refused(`Not started: ${SESSION_IDENTITY_ENV_RULE} ${reserved.join(', ')}.`);
  for (let attempt = 0; ; attempt++) {
    const projection = await request(connection, 'GET', '/environment?include=client', undefined, options);
    if (projection.status !== 200) return { response: projection, notes: [] };
    const settings = projection.body as StartSettings;
    if (!settings.instanceId && ['clean', 'list', 'passthrough'].includes((projection.body as { mode: string }).mode)) {
      if (requested.length) return refused('Update the daemon to verify the variables requested for this session.');
      const response = await request(connection, 'POST', '/sessions', body, options);
      return { response, notes: ['The daemon cannot report its active variable lists. No variables were copied from the client.'] };
    }
    if (!settings.instanceId || !Number.isInteger(settings.revision) || !Array.isArray(settings.programs)) {
      throw new Error('The daemon cannot supply its active environment settings. Update the daemon to start a session with this client.');
    }
    const identity = resolveAgent(typeof body['agent'] === 'string' ? body['agent'] : undefined, body.command, settings.programs);
    const plan = planPassedEnv({ agent: identity.agentSource === 'fallback' ? null : identity.agent, requested,
      adHoc: settings.envNames, agentLists: settings.agentPassEnv, environment, source });
    const diagnostic = settings.reason ? ' ' + settings.reason : '';
    if (plan.refusedForAgent.length) {
      return refused(`Not started: ${plan.refusedForAgent.join(', ')} is outside agents.passEnv.${identity.agent} in ~/.shellpuppet/config.json.${diagnostic}`);
    }
    if (plan.refused.length) {
      return refused(`Not started: ${plan.refused.join(', ')} ${plan.refused.length === 1 ? 'is' : 'are'} not listed in envNames in ~/.shellpuppet/config.json.${diagnostic}`);
    }
    const prepared = Object.keys(plan.env).length ? { ...body, env: plan.env } : body;
    const response = await request(connection, 'POST', '/sessions', prepared, { ...options,
      expectedInstanceId: settings.instanceId, configRevision: settings.revision });
    if (attempt > 0 || response.status !== 409 || (response.body as { code?: string }).code !== 'config-changed') {
      return { response, notes: plan.notes };
    }
  }
}
