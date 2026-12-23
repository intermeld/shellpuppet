/** A recorded daemon is still running but did not answer before the patient checks ended. */
export class DaemonNotAnsweringError extends Error {
  constructor(
    readonly pid: number,
    readonly port: number,
    readonly statePath: string,
  ) {
    // A pid may have been reused, so the way out never says to end it unchecked.
    super(
      `The ShellPuppet daemon (pid ${String(pid)}, port ${String(port)}) is running but did ` +
        `not answer in time; it may be busy. Its sessions are still there: try again ` +
        `shortly. If it stays unresponsive, check that pid ${String(pid)} is a ShellPuppet ` +
        'daemon before ending it. If no ShellPuppet daemon is running, delete daemon.json in the ShellPuppet home.',
    );
    this.name = 'DaemonNotAnsweringError';
  }
}
