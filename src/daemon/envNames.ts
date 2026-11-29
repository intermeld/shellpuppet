import { isEnvName, SESSION_IDENTITY_ENV_NAMES, SESSION_IDENTITY_ENV_RULE } from '../core/types.js';

export type ReportEnvProblem = (problem: string, diagnostic: string) => void;

/** Keep usable siblings and report each rejected entry at its original position. */
export function parseEnvNames(
  names: readonly unknown[],
  field: string,
  report?: ReportEnvProblem,
  diagnosticField = field,
): string[] {
  const allowed: string[] = [];
  for (const [index, name] of names.entries()) {
    const location = `${diagnosticField}[${String(index)}]`;
    if (!isEnvName(name)) {
      const message = `${location} is not a valid variable name.`;
      report?.(field === 'envNames' ? `envNames in config.json: ${message}` : message, message);
    } else if (SESSION_IDENTITY_ENV_NAMES.has(name.toUpperCase())) {
      report?.(`${field}: ${SESSION_IDENTITY_ENV_RULE} Ignoring ${name}.`, `${location} is reserved for the daemon.`);
    } else {
      allowed.push(name);
    }
  }
  return allowed;
}
