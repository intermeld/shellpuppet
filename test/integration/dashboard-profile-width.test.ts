import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parseDaemonConfig } from '../../src/daemon/config.js';
import { findBrowser } from '../../src/daemon/viewerLauncher.js';
import { captureDashboard } from './dashboardCapture.js';
import { api, eventually, makeTempHome, startTestDaemon } from './helpers.js';

it('keeps the selected profile, purpose and folder within the dashboard header', async context => {
  const browser = await findBrowser();
  if (!browser) { context.skip(); return; }
  const label = 'L'.repeat(200);
  const purpose = 'P'.repeat(400);
  const folder = 'f'.repeat(72);
  const home = makeTempHome();
  const root = join(home, 'folders');
  const cwd = join(root, folder);
  mkdirSync(cwd, { recursive: true });
  const { config, problems } = parseDaemonConfig({ launcher: { profiles: [
    { name: 'plain', command: process.execPath, args: ['-v'], shell: false },
    { name: 'selected', label, purpose, command: process.execPath, shell: false, cwd: 'ask', folderRoots: [root],
      args: ['-e', "require('node:fs').writeFileSync('launched.txt', 'selected')"] },
  ] } });
  expect(problems).toEqual([]);
  let viewerUrl = '';
  const daemon = await startTestDaemon({ home, launchProfiles: config.launcher, launcher: url => {
    viewerUrl = url;
    return Promise.resolve({ launched: true, mode: 'isolated-app' });
  } });
  try {
    expect((await api(daemon.port, daemon.token, '/dashboard/open', { body: {} })).status).toBe(200);
    const result = await captureDashboard({ browser, viewerUrl, width: 1280, height: 800, drive: true, probeOnly: true,
      timeoutMs: 60_000, beforeNavigateScript: `localStorage.setItem('shellpuppet.dashboard.recentFolders',
        JSON.stringify({ selected: [${JSON.stringify('root:0:' + folder)}] }));`,
      probe: "document.getElementById('profile')?.value === 'plain' && !document.getElementById('start').disabled",
      interact: async ({ evaluate, send }) => {
        const choose = (name: string) => evaluate(`(() => {
          const profile = document.getElementById('profile');
          profile.value = ${JSON.stringify(name)};
          profile.dispatchEvent(new Event('change'));
        })()`);
        await choose('selected');
        const options = await evaluate("[...document.getElementById('profile').options].map(o => [o.value, o.text, o.title])");
        const layouts = [];
        for (const width of [1280, 360]) {
          await send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false });
          layouts.push(await evaluate(`(() => {
            const header = document.querySelector('header');
            const page = document.documentElement;
            const profile = document.getElementById('profile');
            const hint = document.getElementById(profile.getAttribute('aria-describedby'));
            const range = document.createRange();
            if (hint) range.selectNodeContents(hint);
            return { width: page.clientWidth, headerOverflow: header.scrollWidth - header.clientWidth,
              pageOverflow: page.scrollWidth - page.clientWidth, hint: hint?.textContent,
              wraps: range.getClientRects().length > 1, recent: document.querySelector('#recent-folders button')?.textContent };
          })()`));
        }
        const tree = await send('Accessibility.getFullAXTree') as { nodes: {
          role?: { value?: string }; name?: { value?: string }; description?: { value?: string };
        }[] };
        const profile = tree.nodes.find(node => node.role?.value === 'combobox' && node.name?.value === 'Profile');
        await choose('plain');
        const empty = await evaluate(`(() => {
          const hint = document.getElementById(document.getElementById('profile').getAttribute('aria-describedby'));
          return hint?.textContent === '' && hint.getClientRects().length === 0;
        })()`);
        await choose('selected');
        await evaluate("document.getElementById('start').click()");
        return { layouts, options, description: profile?.description?.value, empty };
      },
    });
    const receipt = join(cwd, 'launched.txt');
    await eventually(() => existsSync(receipt) && readFileSync(receipt, 'utf8') === 'selected');
    expect(result.probe).toEqual({
      layouts: [1280, 360].map(width => ({ width, headerOverflow: 0, pageOverflow: 0, hint: purpose,
        wraps: true, recent: folder + ' (root 1)' })),
      options: [['plain', 'plain', ''], ['selected', label, purpose]], description: purpose, empty: true,
    });
  } finally { await daemon.stop(); }
}, 120_000);
