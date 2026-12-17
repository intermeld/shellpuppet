import { afterEach, expect, it, vi } from 'vitest';

const affectedCaptures = [
  'test/integration/live-config-reads.test.ts',
  'test/integration/reasoning-screenshot.test.ts',
  'test/integration/viewer-capture.test.ts',
  'test/integration/viewer-clipboard-gestures.test.ts',
  'test/integration/viewer-notice-attachment.test.ts',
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
  },
);
