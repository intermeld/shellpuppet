import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { vi } from 'vitest';
import type { Session } from '../../src/core/session.js';

export const shellFacts = '@{ version = [string]$PSVersionTable.PSVersion; edition = $PSVersionTable.PSEdition; ' +
  'psReadLine = [string](Get-Module PSReadLine).Version; predictionBefore = [string](Get-PSReadLineOption).PredictionSource }';

/** Record only this disposable session. The caller prints the trace on failure. */
export function tracePowerShellEnter(session: Session) {
  const renderer = session['renderer'];
  const started = performance.now();
  const events: object[] = [];
  const decisions: object[] = [];
  const elapsed = () => Math.round(performance.now() - started);
  const frame = () => ({
    cursor: renderer.cursor, cols: renderer.cols, rows: renderer.rows,
    lines: renderer.plainViewport().slice(Math.max(0, renderer.cursor.y - 4), renderer.cursor.y + 2),
  });
  const record = (kind: string, details: object) => {
    if (events.length === 40) events.shift();
    events.push({ ms: elapsed(), kind, ...details });
  };
  const decide = (kind: string, details: object) => decisions.push({ ms: elapsed(), kind, ...details });

  const off = session.onData(data => {
    void renderer.flush().then(() => record('output', { vt: data.slice(-800), ...frame() }));
  });
  const track = renderer.trackInputEcho.bind(renderer);
  const anchors = vi.spyOn(renderer, 'trackInputEcho').mockImplementation((...args) => {
    const echo = track(...args);
    if (echo) record('prompt anchor', { prompt: echo.prompt, ...frame() });
    return echo;
  });
  const pty = session['pty'];
  const write = pty.write.bind(pty);
  const writes = vi.spyOn(pty, 'write').mockImplementation(data => {
    record('input', { data: data.toString(), ...frame() });
    return write(data);
  });
  const target = session as unknown as { powerShellOwner: NonNullable<Session['powerShellOwner']> };
  const owner = target.powerShellOwner;
  const probes = vi.spyOn(target, 'powerShellOwner').mockImplementation(async (deadline, knownPid, beforeSample) => {
    const began = elapsed();
    const pid = await owner(deadline, knownPid, beforeSample);
    decide('owner', { began, durationMs: elapsed() - began, knownPid, pid: pid ?? null, rootPid: pty.pid });
    return pid;
  });
  return {
    decide,
    async report(factsFile: string) {
      let shell: unknown;
      try {
        shell = JSON.parse(readFileSync(factsFile, 'utf8'));
      } catch {
        // An early failure can precede setup. Label this independent sample explicitly.
        try {
          const { stdout } = await promisify(execFile)('pwsh', ['-NoLogo', '-NonInteractive', '-Command',
            'Import-Module PSReadLine; ' + shellFacts + ' | ConvertTo-Json -Compress'], { timeout: 5_000, windowsHide: true });
          shell = { source: 'separate process after failure', output: stdout.trim() };
        } catch (error) { shell = { unavailable: String(error) }; }
      }
      return JSON.stringify({ shell, decisions, frames: events, final: { ...frame(), screen: session.getScreen(false) } }, null, 2);
    },
    stop() { off(); probes.mockRestore(); writes.mockRestore(); anchors.mockRestore(); },
  };
}
