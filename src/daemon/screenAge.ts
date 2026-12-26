import { createHash } from 'node:crypto';

// Ignore a rotating marker and its elapsed time, keeping the task and counters.
// A clock in ordinary transcript text is still data.
const spinner = /^(\s*)(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⠁⠂⠄⡀⢀⠠⠐⠈✶✻✽✢✳✷✸✹✺✼✾✿⟳◐◓◑◒]|[|/\\-])(?=\s|$)/u;
const elapsed = /\b(?:\d+h\s*)?(?:\d+m\s*)?\d+(?:\.\d+)?s\b/gu;
const clock = /\b\d{1,2}:\d{2}(?::\d{2})?(?: [AP]M)?\b/giu;

function fingerprint(screen: string): string {
  const rows = screen.split('\n');
  for (const [index, row] of rows.entries()) {
    if (spinner.test(row)) {
      rows[index] = row.replace(spinner, '$1⠋').replace(elapsed, '<time>').replace(clock, '<clock>');
    } else if (index === rows.length - 1 || /^\s*(?:status|time|clock)\b/iu.test(row)) {
      rows[index] = row.replace(clock, '<clock>');
    }
  }
  return createHash('sha256').update(rows.join('\n')).digest('hex');
}

/** Sample the existing prompt scan. No work on the PTY path and no retained screen text. */
export class ScreenAge {
  private readonly samples = new WeakMap<object, { digest: string; since: number }>();

  observe(session: object, screen: string, now: number): void {
    const digest = fingerprint(screen);
    if (this.samples.get(session)?.digest !== digest) this.samples.set(session, { digest, since: now });
  }

  elapsed(session: object, now: number): number {
    return Math.max(0, Math.floor(now - (this.samples.get(session)?.since ?? now)));
  }
}
