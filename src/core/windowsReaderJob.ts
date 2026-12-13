import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
let executable: Promise<string | undefined> | undefined;

/** Compile once per daemon with the compiler included with Windows PowerShell.
 * If local policy disallows it, the existing one-shot image lookup remains available. */
export function windowsReaderJob(): Promise<string | undefined> {
  executable ??= prepare().catch(() => undefined);
  return executable;
}

async function prepare(): Promise<string | undefined> {
  const framework = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'Microsoft.NET');
  const compiler = ['Framework64', 'Framework'].map(dir => join(framework, dir, 'v4.0.30319', 'csc.exe')).find(existsSync);
  if (!compiler) return undefined;
  const dir = mkdtempSync(join(tmpdir(), 'shellpuppet-reader-'));
  const file = join(dir, 'reader-job.exe');
  function clean() {
    try { unlinkSync(file); } catch { /* No executable after a failed compile. */ }
    try { rmdirSync(dir); } catch { /* The OS may still hold the file during exit. */ }
  }
  try {
    await run(compiler, ['/nologo', '/noconfig', '/reference:System.dll', '/target:exe', '/optimize+', '/out:' + file,
      fileURLToPath(new URL('./windowsReaderJob.cs', import.meta.url))], { cwd: dir, windowsHide: true, timeout: 10_000 });
    process.once('exit', clean);
    return file;
  } catch {
    clean();
    return undefined;
  }
}
