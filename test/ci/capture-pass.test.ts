import { afterEach, expect, it, vi } from 'vitest';

const gestures = 'test/integration/viewer-clipboard-gestures.test.ts';

afterEach(() => {
  vi.unstubAllEnvs();
});

it.each([['isolated', 'include'], ['remaining', 'exclude']] as const)(
  'routes clipboard gestures through the serial capture pass (%s)', async (pass, option) => {
    vi.stubEnv('SP_CI_CAPTURE_PASS', pass);
    vi.resetModules();
    const { default: config } = await import('../../vitest.config.js');
    const projects = config.test?.projects ?? [];
    const integration = projects
      .flatMap(project => typeof project === 'object' && 'test' in project ? [project.test] : [])
      .find(project => project?.name === 'integration');
    expect(integration?.[option]).toContain(gestures);
  },
);
