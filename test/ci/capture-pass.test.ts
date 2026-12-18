import { afterEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureFiles } from './capture-files.js';

const affectedCaptures = [
  'test/integration/cli.test.ts',
  'test/integration/dashboard-floor-fit.test.ts',
  'test/integration/live-config-reads.test.ts',
  'test/integration/mcp.test.ts',
  'test/integration/reasoning-readers.test.ts',
  'test/integration/reasoning-screenshot.test.ts',
  'test/integration/viewer-capture.test.ts',
  'test/integration/viewer-clipboard-gestures.test.ts',
  'test/integration/viewer-notice-attachment.test.ts',
  'test/integration/viewer-notices.test.ts',
  'test/integration/windows-input-error.test.ts',
];

afterEach(() => {
  vi.unstubAllEnvs();
});

it.each([['isolated', 'include'], ['remaining', 'exclude']] as const)(
  'routes files with browser startup stalls through the serial capture pass (%s)', async (pass, option) => {
    vi.stubEnv('SP_CI_CAPTURE_PASS', pass);
    vi.resetModules();
    const { default: config } = await import('../../vitest.config.js');
    const projects = config.test?.projects ?? [];
    const integration = projects
      .flatMap(project => typeof project === 'object' && 'test' in project ? [project.test] : [])
      .find(project => project?.name === 'integration');
    expect(integration?.[option]).toEqual(expect.arrayContaining(affectedCaptures));
    expect(integration?.[option]).toEqual(captureFiles(fileURLToPath(new URL('../..', import.meta.url))));
    expect(integration?.[option]).not.toContain('test/integration/pty-session.test.ts');
  },
);

it('discovers new browser tests without a list of test file names', () => {
  const root = mkdtempSync(join(tmpdir(), 'capture-pass-'));
  try {
    const sources = {
      'test/integration/new-dashboard.test.ts': "import { openPage } from '../fixtures/page.js';",
      'test/fixtures/page.ts': "export { capture as openPage } from './capture.js';",
      'test/fixtures/capture.ts': "import { captureViewer as capture } from '../../src/daemon/screenshot.js'; export { capture };",
      'test/integration/nested/api.test.ts': 'await api(port, token, `/sessions/${id}/screenshot`, { body: {} });',
      'test/integration/cli.test.ts': "await cli('screenshot', id);",
      'test/integration/mcp.test.ts': "await client.callTool({ name: 'terminal_screenshot' });",
      'test/integration/detection.test.ts': "import { findBrowser as find } from '../../src/daemon/viewerLauncher.js'; await find();",
      'test/integration/window.test.ts': "await api(port, token, '/dashboard/open', { body: {} });",
      'test/integration/new-harness.browser.test.ts': 'await newHarness();',
      'test/integration/pty.test.ts': "await api(port, token, '/sessions');",
      'test/integration/helpers.ts': "import { Daemon } from '../../src/daemon/server.js';",
      'test/integration/daemon.test.ts': "import { startTestDaemon } from './helpers.js'; await startTestDaemon();",
    };
    for (const [file, source] of Object.entries(sources)) {
      const target = join(root, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, source);
    }
    expect(captureFiles(root)).toEqual([
      'test/integration/cli.test.ts',
      'test/integration/detection.test.ts',
      'test/integration/mcp.test.ts',
      'test/integration/nested/api.test.ts',
      'test/integration/new-dashboard.test.ts',
      'test/integration/new-harness.browser.test.ts',
      'test/integration/window.test.ts',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
