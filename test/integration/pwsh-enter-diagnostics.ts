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
  const elapsed = () => Math.round((performance.now() - started) * 1000) / 1000;
  let chunk = 0, parsed = 0, characters = 0, omitted = 0;
  const frame = () => ({
    cursor: renderer.cursor, cursorHidden: session['cursorHidden'], cols: renderer.cols, rows: renderer.rows,
    baseY: renderer['term'].buffer.active.baseY,
    lines: renderer.plainViewport().slice(Math.max(0, renderer.cursor.y - 4), renderer.cursor.y + 2),
  });
  const record = (kind: string, details: object) => {
    // Keep the start of the command even if the terminal floods the reader.
    if (events.length >= 16_384 || characters > 4 * 1024 * 1024) { omitted++; return; }
    events.push({ ms: elapsed(), kind, chunk, ...details });
  };
  const decide = (kind: string, details: object) => {
    if (kind === 'command') {
      events.length = 0;
      characters = omitted = 0;
    }
    decisions.push({ ms: elapsed(), kind, chunk, ...details });
  };

  const pty = session['pty'];
  const output = pty.onData(data => {
    // Timestamp receipt synchronously. Several chunks can share a parser drain.
    const received = ++chunk;
    characters += data.length;
    record('output', { vt: data });
    void renderer.flush().then(() => { parsed = received; });
  });
  let mismatch: object | undefined;
  const previous = renderer['echoMismatch'];
  renderer['echoMismatch'] = (comparison, row, expected, found) => {
    mismatch = { comparison, row, expected, found };
  };
  const track = renderer.trackInputEcho.bind(renderer);
  const anchors = vi.spyOn(renderer, 'trackInputEcho').mockImplementation((...args) => {
    const echo = track(...args);
    if (!echo) return undefined;
    record('prompt anchor', { parsed, prompt: echo.prompt, vt: renderer['serializeBuffer'](0), ...frame() });
    return { prompt: echo.prompt, read: () => {
      mismatch = undefined;
      const state = echo.read();
      record('read', { parsed, state, mismatch, ...frame() });
      return state;
    } };
  });
  const write = pty.write.bind(pty);
  const writes = vi.spyOn(pty, 'write').mockImplementation(data => {
    record('input', { data: data.toString(), ...frame() });
    return write(data);
  });
  const target = session as unknown as { powerShellOwner: NonNullable<Session['powerShellOwner']> };
  const owner = target.powerShellOwner;
  const probes = vi.spyOn(target, 'powerShellOwner').mockImplementation(async (deadline, knownPid, beforeSample) => {
    const began = elapsed();
    const remainingMs = deadline - performance.now();
    let snapshot: object | undefined;
    const pid = await owner(deadline, knownPid, () => {
      snapshot = { ms: elapsed(), chunk, parsed };
      beforeSample?.();
    });
    decide('owner', { began, remainingMs, durationMs: elapsed() - began, snapshot, knownPid, pid: pid ?? null, rootPid: pty.pid });
    return pid;
  });
  return {
    decide,
    async report(factsFile?: string) {
      let shell: unknown;
      try {
        if (factsFile) shell = JSON.parse(readFileSync(factsFile, 'utf8'));
      } catch {
        // An early failure can precede setup. Label this independent sample explicitly.
        try {
          const { stdout } = await promisify(execFile)('pwsh', ['-NoLogo', '-NonInteractive', '-Command',
            'Import-Module PSReadLine; ' + shellFacts + ' | ConvertTo-Json -Compress'], { timeout: 5_000, windowsHide: true });
          shell = { source: 'separate process after failure', output: stdout.trim() };
        } catch (error) { shell = { unavailable: String(error) }; }
      }
      return JSON.stringify({ shell, decisions, omitted, frames: events,
        final: { ...frame(), screen: session.getScreen(false) } }, null, 2);
    },
    stop() {
      output.dispose();
      renderer['echoMismatch'] = previous;
      probes.mockRestore();
      writes.mockRestore();
      anchors.mockRestore();
    },
  };
}
