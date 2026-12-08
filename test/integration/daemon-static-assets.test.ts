import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { NULL_LOGGER } from '../../src/core/types.js';

it('starts and serves unrelated routes when an optional icon is unreadable', async () => {
  const icon = fileURLToPath(new URL('../../src/viewer/icon-180.png', import.meta.url));
  const hidden = `${icon}.unreadable-test`;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shellpuppet-unreadable-icon-'));
  let daemon: import('../../src/daemon/server.js').Daemon | undefined;
  let port: number | undefined;
  fs.renameSync(icon, hidden);
  try {
    // Import while the optional file is unavailable. A module-level preload
    // would throw here, before the daemon could answer /health.
    vi.resetModules();
    const { Daemon } = await import('../../src/daemon/server.js');
    daemon = new Daemon({ home, logger: NULL_LOGGER });
    ({ port } = await daemon.start());
    const origin = `http://127.0.0.1:${String(port)}`;
    expect((await fetch(`${origin}/health`)).status).toBe(200);
    expect((await fetch(`${origin}/dashboard`)).status).toBe(200);
    const unavailable = await fetch(`${origin}/viewer/icon-180.png`);
    expect(unavailable.status).toBe(500);
    const body = await unavailable.text();
    expect(body).not.toContain(icon);
    expect(body).not.toContain('icon-180.png');
    expect(body).not.toContain('ENOENT');
    fs.renameSync(hidden, icon);
    const recovered = await fetch(`${origin}/viewer/icon-180.png`);
    expect(recovered.status).toBe(200);
    expect(recovered.headers.get('content-type')).toBe('image/png');
    expect(recovered.headers.get('cache-control')).toBe('no-store');
    expect((await recovered.arrayBuffer()).byteLength).toBeGreaterThan(0);
  } finally {
    if (fs.existsSync(hidden)) fs.renameSync(hidden, icon);
    await daemon?.stop();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}, 120_000);
