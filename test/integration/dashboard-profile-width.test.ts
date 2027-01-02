import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parseDaemonConfig } from '../../src/daemon/config.js';
import { findBrowser } from '../../src/daemon/viewerLauncher.js';
import { captureDashboard } from './dashboardCapture.js';
import { api, eventually, makeTempHome, startTestDaemon } from './helpers.js';

// Capture the live boxes first. Only change sizing to measure the intrinsic
// width of an offender, restoring its styles before measuring the next one.
const headerWidths = `(() => {
  const header = document.querySelector('header');
  const style = getComputedStyle(header);
  const left = header.getBoundingClientRect().left + header.clientLeft + parseFloat(style.paddingLeft);
  const contentWidth = header.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const headerOverflow = header.scrollWidth - header.clientWidth;
  // Compare painted edges. Adding a fractional left and width can put the
  // reported right edge a few millionths of a CSS pixel past the same edge.
  const pixel = edge => Math.round(edge * devicePixelRatio);
  const offenders = [...header.querySelectorAll('*')].filter(el => {
    const box = el.getBoundingClientRect();
    return box.width > 0 && (pixel(box.left) < pixel(left) || pixel(box.right) > pixel(left + contentWidth) ||
      (headerOverflow > 0 && el.scrollWidth > el.clientWidth));
  }).map(el => {
    const rectWidth = el.getBoundingClientRect().width;
    const scrollWidth = el.scrollWidth;
    const saved = el.style.cssText;
    el.style.cssText += '; position: absolute; width: min-content; min-width: 0; max-width: none';
    const minContentWidth = el.getBoundingClientRect().width;
    el.style.cssText = saved;
    return { tag: el.localName, id: el.id, class: el.className, scrollWidth, rectWidth, minContentWidth };
  });
  return headerOverflow || offenders.length ? { headerOverflow, contentWidth, offenders } : { headerOverflow };
})()`;

it('keeps the selected profile, purpose and folder within the Start session panel', async context => {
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
    probe: "document.getElementById('profile')?.value === 'plain' && document.getElementById('start')?.disabled === false",
      interact: async ({ evaluate, send }) => {
        await evaluate("document.getElementById('launcher-toggle').click()");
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
            const page = document.documentElement;
            const profile = document.getElementById('profile');
            const dialog = document.getElementById('launcher');
            const hint = document.getElementById(profile.getAttribute('aria-describedby'));
            const range = document.createRange();
            if (hint) range.selectNodeContents(hint);
            return { width: page.clientWidth, ...${headerWidths},
              pageOverflow: page.scrollWidth - page.clientWidth, hint: hint?.textContent,
              panelOverflow: dialog.scrollWidth - dialog.clientWidth,
              hintBelowProfile: hint?.getBoundingClientRect().top >= profile.getBoundingClientRect().bottom,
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
        panelOverflow: 0, hintBelowProfile: true, wraps: true, recent: folder + ' (root 1)' })),
      options: [['plain', 'plain', ''], ['selected', label, purpose]], description: purpose, empty: true,
    });
  } finally { await daemon.stop(); }
}, 120_000);

type HeaderCapture = Pick<Parameters<typeof captureDashboard>[0], 'width' | 'probe' | 'interact' | 'beforeNavigateScript'>;

async function captureHeader(browser: string, options: HeaderCapture) {
  let viewerUrl = '';
  const daemon = await startTestDaemon({ launcher: url => {
    viewerUrl = url;
    return Promise.resolve({ launched: true, mode: 'isolated-app' });
  } });
  try {
    expect((await api(daemon.port, daemon.token, '/dashboard/open', { body: {} })).status).toBe(200);
    return (await captureDashboard({ browser, viewerUrl, height: 800, drive: true, probeOnly: true,
      timeoutMs: 60_000, ...options })).probe;
  } finally { await daemon.stop(); }
}

it.for([
  ['Hangul Jamo', '\u1100'.repeat(40)],
  ['Devanagari conjunct', 'क्'.repeat(60) + 'क'],
] as const)('contains a %s purpose and recent folder and lets a keyboard user read both', { timeout: 120_000 }, async ([script, text], context) => {
  const browser = await findBrowser();
  if (!browser) { context.skip(); return; }
  // Use a catalogue fixture so the host file system need not support these folder names.
  const profiles = [{ name: 'purpose', purpose: text },
    { name: 'folder', folderRequired: true, rootFolders: [{ name: text, rootIndex: 0 }] }];
  const recent = JSON.stringify({ folder: ['root:0:' + text] });
  const result = await captureHeader(browser, { width: 360,
    beforeNavigateScript: `localStorage.setItem('shellpuppet.dashboard.recentFolders', ${JSON.stringify(recent)});
      const nativeFetch = window.fetch.bind(window);
      window.fetch = (url, options) => url === '/dashboard/profiles'
        ? Promise.resolve(Response.json({ profiles: ${JSON.stringify(profiles)} })) : nativeFetch(url, options);`,
    probe: "document.getElementById('profile')?.value === 'purpose' && document.getElementById('start')?.disabled === false",
    interact: async ({ send, evaluate }) => {
      await evaluate("document.getElementById('launcher-toggle').click()");
      const press = async (key: string, windowsVirtualKeyCode: number) => {
        for (const type of ['rawKeyDown', 'keyUp']) {
          await send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode });
        }
      };
      const samples = [];
      for (const width of [360, 1280]) {
        await send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false });
        for (const [name, selector, previous] of [
          ['purpose', '#profile-purpose', '#profile'], ['folder', '#recent-folders button', '#folder'],
        ] as const) {
          await evaluate(`(() => {
            const profile = document.getElementById('profile');
            profile.value = ${JSON.stringify(name)};
            profile.dispatchEvent(new Event('change'));
            document.querySelector(${JSON.stringify(previous)}).focus();
          })()`);
          await press('Tab', 9);
          const element = 'document.querySelector(' + JSON.stringify(selector) + ')';
          const atEnd = `Math.ceil(${element}.scrollLeft + ${element}.clientWidth) >= ${element}.scrollWidth`;
          if (await evaluate(`document.activeElement === ${element} && ['auto', 'scroll'].includes(getComputedStyle(${element}).overflowX)`)) {
            await eventually(async () => {
              if (await evaluate(atEnd)) return true;
              await press('ArrowRight', 39);
              return false;
            }, 10_000, 100, script + ' ' + name + ' scrolls to the end');
          }
          samples.push(await evaluate(`(() => {
            const el = ${element};
            return { width: innerWidth, name: ${JSON.stringify(name)}, label: el.textContent, title: el.title,
              focused: document.activeElement === el, reachedEnd: ${atEnd},
              panelOverflow: document.getElementById('launcher').scrollWidth - document.getElementById('launcher').clientWidth,
              ...${headerWidths},
              documentOverflow: document.documentElement.scrollWidth - innerWidth };
          })()`));
        }
      }
      return samples;
    },
  });
  const folder = text + ' (root 1)';
  expect(result).toEqual([360, 1280].flatMap(width => [
    { width, name: 'purpose', label: text, title: text, focused: true, reachedEnd: true, headerOverflow: 0, panelOverflow: 0, documentOverflow: 0 },
    { width, name: 'folder', label: folder, title: 'Start now in ' + folder, focused: true, reachedEnd: true, headerOverflow: 0, panelOverflow: 0, documentOverflow: 0 },
  ]));
});

it('fits two panes at 256 CSS pixels and the Shortcut chord at 120 CSS pixels', async context => {
  const browser = await findBrowser();
  if (!browser) { context.skip(); return; }
  const result = await captureHeader(browser, { width: 256,
    probe: "document.getElementById('watch-only')?.hidden === false && document.getElementById('designated-window')?.disabled === false",
    interact: async ({ send, evaluate }) => {
      const modes = await evaluate(`(() => {
        const diagnostics = window.__dashboardDiagnostics;
        const feed = diagnostics.streams.find(stream => stream.url.endsWith('/dashboard/events'));
        diagnostics.snapshot(feed.socket, ['one', 'two'].map(id => ({ id, label: id, cols: 80, rows: 24 })));
        const panes = document.getElementById('panes');
        return ['auto', 'focus', 'grid'].map(mode => {
          document.getElementById(mode).click();
          const boxes = [...panes.querySelectorAll('.pane')].map(pane => pane.getBoundingClientRect());
          return { mode, layout: panes.dataset.layout, count: boxes.length,
            fit: boxes.every(box => box.width > 0 && box.left >= 0 && box.right <= innerWidth),
            documentOverflow: document.documentElement.scrollWidth - innerWidth };
        });
      })()`);
      // A 600 px window at 500% zoom has a 120 CSS pixel layout viewport.
      await send('Emulation.setDeviceMetricsOverride', { width: 120, height: 320, deviceScaleFactor: 1, mobile: false });
      const shortcut = await evaluate(`(() => {
        const button = document.getElementById('shortcut');
        const range = document.createRange();
        range.selectNodeContents(button);
        const box = button.getBoundingClientRect();
        return { chord: button.textContent, ...${headerWidths},
          fits: [...range.getClientRects()].every(line => line.left >= box.left && line.right <= box.right) };
      })()`);
      return { modes, shortcut };
    },
  });
  expect(result).toEqual({
    modes: ['auto', 'focus', 'grid'].map(mode => ({ mode, layout: mode === 'grid' ? 'grid' : 'focus',
      count: 2, fit: true, documentOverflow: 0 })),
    shortcut: { chord: 'Shortcut: Ctrl+Shift+A', headerOverflow: 0, fits: true },
  });
}, 120_000);

it('wraps the ShellPuppet heading inside a 100 CSS pixel viewport', async context => {
  const browser = await findBrowser();
  if (!browser) { context.skip(); return; }
  const font = readFileSync(new URL('../fixtures/floor-metrics.ttf', import.meta.url)).toString('base64');
  const result = await captureHeader(browser, { width: 100,
    probe: "document.getElementById('watch-only')?.hidden === false && document.getElementById('designated-window')?.disabled === false",
    interact: ({ evaluate }) => evaluate(`(async () => {
      function sample() {
        const heading = document.querySelector('header h1');
        const range = document.createRange();
        range.selectNodeContents(heading);
        return { width: innerWidth, title: heading.textContent, wraps: range.getClientRects().length > 1,
          ...${headerWidths}, documentOverflow: document.documentElement.scrollWidth - innerWidth };
      }
      const native = sample();
      const bytes = Uint8Array.from(atob('${font}'), char => char.charCodeAt(0));
      const face = await new FontFace('HeaderTest', bytes).load();
      document.fonts.add(face);
      document.querySelector('header').style.fontFamily = 'HeaderTest, monospace';
      document.getElementById('connection').textContent = 'Reconnecting';
      document.getElementById('attention-count').textContent = '1 waiting';
      document.getElementById('share-count').textContent = '1 of 12 here, 2 windows';
      return { native, fontStatus: face.status, wide: sample() };
    })()`),
  });
  const fits = { width: 100, title: 'ShellPuppet', wraps: true, headerOverflow: 0, documentOverflow: 0 };
  expect(result).toEqual({ native: fits, fontStatus: 'loaded', wide: fits });
}, 120_000);
