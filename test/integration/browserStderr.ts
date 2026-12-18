/** Raw browser output belongs only in CI test logs, never in capture errors. */
export function logCiBrowserStartupStderr(tail: string): void {
  if (process.env['CI'] === 'true' && process.env['SP_CI_CAPTURE_PASS'] === 'isolated') {
    console.error('[capture browser startup stderr, last 8192 bytes]\n' + tail);
  }
}
