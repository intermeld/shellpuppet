/**
 * Append-only action log at `~/.shellpuppet/audit.log` (design §4.5).
 *
 * Typed entries record input length. A marked submit header or legacy reporting marker adds an outcome. Start
 * entries record the command line because commands are visible to policy.
 * Typed content and screen output stay out of the log.
 *
 * `audit.captureContent: true` in config.json includes terminal report bytes for
 * debugging. Typed input entries carry fixed metadata and a character count.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AuditScan } from './auditScan.js';
import type { Logger } from '../core/types.js';
import { NULL_LOGGER } from '../core/types.js';

export interface Auditor {
  readonly captureContent: boolean;
  readonly history?: AuditHistory;
  /** Append synchronously or throw. Operations that require an audit entry use this path. */
  recordRequired?: Auditor['record'];
  record(
    actor: string,
    action: string,
    session?: string,
    meta?: Record<string, unknown>,
    callerSession?: string,
    credential?: 'client' | 'viewer' | 'dashboard' | 'daemon',
  ): void;
}

/** Observe this auditor's synchronous appends during message id recovery. */
export class AuditHistory {
  private scan?: AuditScan;

  track(scan: AuditScan): () => void {
    this.scan = scan;
    return () => { if (this.scan === scan) this.scan = undefined; };
  }

  append(file: string, row: string): void {
    const scan = this.scan;
    if (!scan) { fs.appendFileSync(file, row); return; }
    const bytes = Buffer.from(row);
    scan.beforeAppend();
    try {
      fs.appendFileSync(file, bytes);
    } catch (error) {
      scan.invalidate();
      throw error;
    }
    scan.afterAppend(bytes);
  }
}

export function auditLogPath(home: string): string {
  return path.join(home, 'audit.log');
}

/** An auditor that records nothing, used by unit-style tests. */
export const NULL_AUDITOR: Auditor = {
  captureContent: false,
  record: () => undefined,
};

export function createAuditor(
  home: string,
  options: { captureContent?: boolean } = {},
  logger: Logger = NULL_LOGGER,
  history = new AuditHistory(),
): Auditor {
  const file = auditLogPath(home);
  let warned = false;
  const append: Auditor['record'] = (actor, action, session, meta, callerSession, credential) => {
    const entry = {
      time: new Date().toISOString(),
      actor,
      action,
      ...(credential !== undefined ? { credential } : {}),
      ...(callerSession !== undefined ? { callerSession } : {}),
      ...(session !== undefined ? { session } : {}),
      ...(meta !== undefined ? { meta } : {}),
    };
    history.append(file, JSON.stringify(entry) + '\n');
  };
  return {
    captureContent: options.captureContent ?? false,
    history,
    recordRequired: append,
    record(...args) {
      try {
        append(...args);
      } catch (error) {
        if (!warned) {
          warned = true;
          logger.warn('audit log write failed: auditing disabled for this run', { error: String(error) });
        }
      }
    },
  };
}
