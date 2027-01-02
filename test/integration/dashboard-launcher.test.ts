import { expect, it } from 'vitest';
import { findBrowser } from '../../src/daemon/viewerLauncher.js';
import { captureDashboard } from './dashboardCapture.js';
import { api, eventually, startTestDaemon } from './helpers.js';

const fixture = `
  window.catalogue = { profiles: [{ name: 'review', purpose: 'Check a change', canResume: true,
    folderRequired: true, folders: [{ name: 'red' }, { name: 'blue' }] }] };
  const nativeFetch = window.fetch.bind(window);
  window.requests = [];
  window.fetch = (url, options) => {
    if (url === '/dashboard/profiles') return Promise.resolve(window.failProfiles
      ? Response.json({}, { status: 500 }) : Response.json(catalogue));
    if (url === '/dashboard/folder-picker') return Promise.resolve(Response.json({}, { status: 500 }));
    if (url !== '/v1/supervised/dashboard/launch') return nativeFetch(url, options);
    requests.push(JSON.parse(options.body));
    return new Promise(resolve => { window.reply = (body, status) => resolve(Response.json(body, { status })); });
  };
  window.byId = id => document.getElementById(id);
  window.feedSocket = () => window.__dashboardDiagnostics.streams.filter(s => s.url.endsWith('/dashboard/events')).at(-1).socket;
  window.reloadProfiles = () => feedSocket().onmessage({ data: JSON.stringify({ type: 'profiles-changed' }) });
  window.refresh = () => new Promise(resolve => {
    const observer = new MutationObserver(() => { observer.disconnect(); resolve(); });
    observer.observe(byId('profile'), { childList: true });
    reloadProfiles();
  });
  window.choose = (id, value) => {
    byId(id).value = value;
    byId(id).dispatchEvent(new Event('change'));
  };
  window.snapshot = sessions => {
    const d = window.__dashboardDiagnostics;
    const feed = d.streams.find(s => s.url.endsWith('/dashboard/events')).socket;
    d.snapshot(feed, sessions.map(id => ({ id, label: id, cols: 80, rows: 24,
      waitingOnPrompt: { waitingMs: 20000 } })));
  };
`;

type Interact = NonNullable<Parameters<typeof captureDashboard>[0]['interact']>;

async function exercise(browser: string, interact: Interact) {
  let viewerUrl = '';
  const daemon = await startTestDaemon({ launcher: url => {
    viewerUrl = url;
    return Promise.resolve({ launched: true, mode: 'isolated-app' });
  } });
  try {
    expect((await api(daemon.port, daemon.token, '/dashboard/open', { body: {} })).status).toBe(200);
    const result = await captureDashboard({ browser, viewerUrl, width: 480, height: 400, drive: true, probeOnly: true,
      timeoutMs: 60_000, beforeNavigateScript: fixture,
      probe: "document.getElementById('profile')?.value === 'review' && !document.getElementById('start').disabled",
      interact });
    return result.probe;
  } finally { await daemon.stop(); }
}

it('keeps the panes still and the keyboard inside the labelled Start session dialog', async context => {
  const browser = await findBrowser();
  if (!browser) { context.skip(); return; }
  await exercise(browser, async ({ evaluate, send }) => {
    const key = async (key: string, windowsVirtualKeyCode: number, modifiers = 0) => {
      for (const type of ['keyDown', 'keyUp'])
        await send('Input.dispatchKeyEvent', { type, key, windowsVirtualKeyCode, modifiers,
          text: type === 'keyDown' && key === 'Enter' ? '\r' : '' });
    };
    expect(await evaluate(`[...document.querySelectorAll('header button[aria-controls="launcher"]')]
      .map(b => [b.textContent, b.getAttribute('aria-expanded'), byId('profile').getClientRects().length])`))
      .toEqual([['Start session', 'false', 0]]);
    const before = await evaluate(`(() => {
      snapshot(['one']);
      window.box = () => document.querySelector('.pane').getBoundingClientRect().toJSON();
      byId('launcher-toggle').focus();
      return box();
    })()`);
    await key('Enter', 13);
    expect(await evaluate(`(() => {
      const dialog = byId('launcher'), rect = dialog.getBoundingClientRect();
      return { pane: box(), focus: document.activeElement.id, expanded: byId('launcher-toggle').ariaExpanded,
        fits: rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
        scrolls: dialog.scrollHeight > dialog.clientHeight && dialog.scrollWidth === dialog.clientWidth };
    })()`)).toEqual({ pane: before, focus: 'profile', expanded: 'true', fits: true, scrolls: true });
    expect(await evaluate("byId('recent-label').offsetHeight")).toBe(0);
    const ax = await send('Accessibility.getFullAXTree') as { nodes: { role?: { value: string }; name?: { value: string } }[] };
    expect(ax.nodes.find(n => n.role?.value === 'dialog')?.name?.value).toBe('Start session');
    await key('Tab', 9, 8);
    expect(await evaluate('document.activeElement.textContent')).toBe('Cancel');
    await key('Tab', 9);
    expect(await evaluate('document.activeElement.id')).toBe('profile');
    await evaluate(`byId('session-name').focus(); byId('session-name').setSelectionRange(0, 0);
      snapshot(['one', 'two']);
      document.querySelector('.pane textarea').focus()`);
    await key('A', 65, 10);
    await send('Input.insertText', { text: 'draft' });
    expect(await evaluate("[document.activeElement.id, byId('session-name').value]")).toEqual(['session-name', 'draftreview']);
    await key('Escape', 27);
    const closed = "[byId('launcher-toggle').ariaExpanded, document.activeElement.id, byId('profile').getClientRects().length]";
    expect(await evaluate(closed)).toEqual(['false', 'launcher-toggle', 0]);
    for (const id of ['launcher-cancel', 'launcher-toggle']) {
      await evaluate(`byId('launcher-toggle').click(); byId('${id}').click()`);
      expect(await evaluate(closed)).toEqual(['false', 'launcher-toggle', 0]);
    }
    await evaluate(`byId('launcher-toggle').click(); byId('folder-filter').focus(); byId('folder-filter').value = 'red';
      byId('folder-filter').dispatchEvent(new Event('input'))`);
    expect(await evaluate("byId('folder').options.length")).toBe(1);
    await key('Escape', 27);
    expect(await evaluate("[byId('launcher').open, document.activeElement.id, byId('folder-filter').value, byId('folder').options.length]"))
      .toEqual([true, 'folder-filter', '', 2]);
    await key('Escape', 27);
    expect(await evaluate(closed)).toEqual(['false', 'launcher-toggle', 0]);
    await evaluate("byId('launcher-toggle').click()");
    for (const type of ['mousePressed', 'mouseReleased'])
      await send('Input.dispatchMouseEvent', { type, x: 2, y: 2, button: 'left', clickCount: 1 });
    expect(await evaluate(closed)).toEqual(['false', 'launcher-toggle', 0]);
    expect(await evaluate("byId('session-name').value")).toBe('draftreview');
  });
}, 120_000);

it('submits once, announces a refusal in place and focuses a successful late pane', async context => {
  const browser = await findBrowser();
  if (!browser) { context.skip(); return; }
  await exercise(browser, async ({ evaluate, send }) => {
    await evaluate(`snapshot(['one']);
      byId('launcher-toggle').click();
      byId('folder-filter').value = 'blu';
      byId('folder-filter').dispatchEvent(new Event('input'));
      byId('parent-session').value = 'one';
      byId('session-name').value = 'reviewer';
      byId('resume-id').value = 'abc';
      byId('resume-id').focus()`);
    for (const type of ['keyDown', 'keyUp'])
      await send('Input.dispatchKeyEvent', { type, key: 'Enter', windowsVirtualKeyCode: 13, text: type === 'keyDown' ? '\r' : '' });
    expect(await evaluate('requests.length')).toBe(1);
    await evaluate(`snapshot(['one', 'two']); byId('start').click(); byId('start').click();
      reply({ error: 'Name already taken.' }, 409)`);
    await eventually(async () => await evaluate("byId('launcher').querySelector('[role=alert]')?.textContent") === 'Name already taken.');
    expect(await evaluate(`[requests.length, byId('launcher-toggle').ariaExpanded, byId('error').hidden,
      ...['folder-filter', 'folder', 'session-name', 'parent-session', 'resume-id'].map(id => byId(id).value)]`))
      .toEqual([1, 'true', true, 'blu', 'blue', 'reviewer', 'one', 'abc']);
    expect(await evaluate(`(() => {
      const panel = byId('launcher').getBoundingClientRect();
      return ['launcher-error', 'start', 'launcher-cancel'].every(id => {
        const rect = byId(id).getBoundingClientRect();
        return rect.top >= panel.top && rect.bottom <= panel.bottom;
      });
    })()`)).toBe(true);
    await evaluate(`byId('start').click(); byId('start').click(); reply({ id: 'three', open: 'grid' }, 200)`);
    await eventually(async () => await evaluate("byId('launcher-toggle').ariaExpanded") === 'false');
    const expected = {
      window: await evaluate("window.__dashboardDiagnostics.streams.find(s => s.url.endsWith('/dashboard/events')).windowState.designated"),
      profile: 'review', folder: 'blue', parent: 'one', resumeId: 'abc', name: 'reviewer',
    };
    expect(await evaluate('requests')).toEqual([expected, expected]);
    await evaluate("snapshot(['one', 'two', 'three'])");
    await eventually(async () => await evaluate("document.activeElement.closest('.pane')?.dataset.session") === 'three');
    await evaluate(`byId('launcher-toggle').click();
      byId('folder-filter').value = 'missing';
      byId('folder-filter').dispatchEvent(new Event('input'));
      byId('start').click()`);
    expect(await evaluate("[requests.length, byId('launcher-error').textContent]")).toEqual([2, 'Choose a folder.']);
    expect(await evaluate(`(() => {
      const label = byId('recent-label');
      const first = byId('recent-folders').querySelector('button');
      return label.offsetHeight > 0 && label.getBoundingClientRect().bottom <= first.getBoundingClientRect().top && label.innerText;
    })()`)).toBe('Start now in a recent folder');
    const ax = await send('Accessibility.getFullAXTree') as { nodes: { role?: { value: string }; name?: { value: string } }[] };
    expect(ax.nodes.some(n => n.role?.value === 'group' && n.name?.value === 'Start now in a recent folder')).toBe(true);
    expect(ax.nodes.some(n => n.role?.value === 'button' && n.name?.value === 'Start now in blue')).toBe(true);
    await evaluate(`byId('recent-folders').querySelector('button').click();
      byId('launcher-cancel').click();
      byId('launcher-toggle').click();
      reply({ id: 'four', open: 'grid' }, 200)`);
    await eventually(async () => await evaluate("byId('start').hasAttribute('aria-disabled')") === false);
    expect(await evaluate("snapshot(['one', 'two', 'three', 'four']); [requests.length, requests[2].folder, document.activeElement.id]"))
      .toEqual([3, 'blue', 'profile']);
  });
}, 120_000);

it('retains choices on refresh and keeps catalogue problems and the empty state in view', async context => {
  const browser = await findBrowser();
  if (!browser) { context.skip(); return; }
  await exercise(browser, async ({ evaluate }) => {
    await evaluate(`byId('launcher-toggle').click();
      byId('folder').value = 'blue';
      byId('session-name').value = 'draft';
      byId('resume-id').value = 'previous';
      byId('session-name').focus();
      catalogue.profiles.unshift({ name: 'other' });
      catalogue.profiles[1].purpose = 'Revised purpose';
      reloadProfiles()`);
    await eventually(async () => await evaluate("byId('profile-purpose').textContent") === 'Revised purpose');
    expect(await evaluate(`[document.activeElement.id, byId('launcher-toggle').ariaExpanded,
      ...['profile', 'folder', 'session-name', 'resume-id'].map(id => byId(id).value)]`))
      .toEqual(['session-name', 'true', 'review', 'blue', 'draft', 'previous']);
    await evaluate("catalogue = { profiles: [], problems: ['Missing command.'] }; reloadProfiles()");
    await eventually(async () => await evaluate("byId('launcher-toggle').hidden") === true);
    expect(await evaluate("[byId('launcher').open, byId('profile').value, byId('session-name').value, byId('start').disabled]"))
      .toEqual([true, '', 'draft', true]);
    await evaluate("byId('launcher-cancel').click()");
    expect(await evaluate(`[byId('launcher-toggle').ariaExpanded, byId('watch-only').innerText,
      byId('profile-problems').innerText, byId('watch-only').offsetHeight > 0, byId('profile-problems').offsetHeight > 0]`))
      .toEqual(['false', 'No profile is loaded.', 'Missing command.', true, true]);
  });
}, 120_000);

it('requires a new choice when a reload removes the selected profile', async context => {
  const browser = await findBrowser();
  if (!browser) { context.skip(); return; }
  const result = await exercise(browser, ({ evaluate }) => evaluate(`(async () => {
    byId('launcher-toggle').click();
    catalogue.profiles.push({ ...catalogue.profiles[0], name: 'other' });
    await refresh();
    choose('folder', 'blue');
    byId('session-name').value = 'draft';
    byId('resume-id').value = 'previous';
    catalogue.profiles.shift();
    await refresh();
    const state = () => [byId('profile').value, byId('profile').selectedOptions[0]?.text, byId('folder').value,
      byId('session-name').value, byId('resume-id').value, byId('start').disabled, byId('launcher-error').textContent];
    byId('start').click();
    const removed = state();
    await refresh();
    const again = state();
    choose('profile', 'other');
    return { removed, again, next: state(), requests: requests.length };
  })()`));
  const missing = ['', 'Choose a profile', '', 'draft', '', true,
    'The profile review is no longer available. Choose another profile.'];
  expect(result).toEqual({ removed: missing, again: missing, next: ['other', 'other', 'red', 'draft', '', false, ''], requests: 0 });
}, 120_000);

it('requires an explicit replacement for a lost folder and never copies a selection across profiles', async context => {
  const browser = await findBrowser();
  if (!browser) { context.skip(); return; }
  const result = await exercise(browser, ({ evaluate }) => evaluate(`(async () => {
    byId('launcher-toggle').click();
    catalogue.profiles.push({ ...catalogue.profiles[0], name: 'other' },
      ...['free', 'another'].map(name => ({ name, folderRequired: true, anyFolder: true })));
    await refresh();
    choose('folder', 'blue');
    choose('profile', 'other');
    const changed = byId('folder').value;
    choose('profile', 'free');
    byId('folder-path').value = '/example';
    await refresh();
    const kept = byId('folder-path').value;
    choose('profile', 'another');
    const cleared = byId('folder-path').value;
    choose('profile', 'review');
    choose('folder', 'blue');
    byId('session-name').value = 'draft';
    byId('resume-id').value = 'thread';
    catalogue.profiles[0].folders = [{ name: 'red' }];
    await refresh();
    const state = () => [byId('folder').value, byId('session-name').value, byId('resume-id').value,
      byId('start').disabled, byId('launcher-error').textContent];
    const removed = state();
    byId('start').click();
    await refresh();
    const again = state();
    choose('folder', 'red');
    return { changed, kept, cleared, removed, again, next: state(), requests: requests.length };
  })()`));
  const missing = ['', 'draft', 'thread', true, 'The folder blue is no longer available, so choose another folder.'];
  expect(result).toEqual({ changed: 'red', kept: '/example', cleared: '', removed: missing, again: missing,
    next: ['red', 'draft', 'thread', false, ''], requests: 0 });
}, 120_000);

it('announces an earlier refusal in the new opening and leaves it in the strip on Cancel', async context => {
  const browser = await findBrowser();
  if (!browser) { context.skip(); return; }
  const result = await exercise(browser, async ({ evaluate }) => {
    await evaluate(`byId('launcher-toggle').click(); byId('start').click(); byId('launcher-cancel').click();
      byId('launcher-toggle').click(); byId('session-name').value = 'newer'; reply({ error: 'Name taken.' }, 409)`);
    await eventually(async () => await evaluate("byId('start').hasAttribute('aria-disabled')") === false);
    return evaluate(`(() => {
      const open = [byId('launcher').open, byId('launcher-error').role, byId('launcher-error').textContent,
        document.activeElement.id, byId('session-name').value];
      byId('launcher-cancel').click();
      return { open, closed: [byId('error').hidden, byId('error-message').textContent] };
    })()`);
  });
  const refusal = 'The earlier start was refused: Name taken.';
  expect(result).toEqual({ open: [true, 'alert', refusal, 'profile', 'newer'], closed: [false, refusal] });
}, 120_000);

it('shows catalogue failures and other page errors in the active view and clears only resolved messages', async context => {
  const browser = await findBrowser();
  if (!browser) { context.skip(); return; }
  const result = await exercise(browser, async ({ evaluate }) => {
    await evaluate("byId('launcher-toggle').click(); window.failProfiles = true; reloadProfiles()");
    await eventually(async () => !!await evaluate("byId('launcher-error').textContent || byId('error-message').textContent"));
    return evaluate(`(async () => {
      const failed = byId('launcher-error').textContent;
      byId('launcher-cancel').click();
      const strip = [byId('error').hidden, byId('error-message').textContent];
      const panes = byId('panes').getBoundingClientRect();
      byId('launcher-toggle').click();
      const messages = () => [byId('launcher-error').textContent, byId('error').hidden, byId('error-message').textContent,
        byId('panes').getBoundingClientRect().top === panes.top];
      const reopened = messages();
      feedSocket().onmessage({ data: JSON.stringify({ type: 'window-person-refused' }) });
      const together = byId('launcher-error').textContent;
      window.failProfiles = false;
      await refresh();
      const recovered = messages();
      byId('launcher-cancel').click();
      const closed = [byId('error').hidden, byId('error-message').textContent];
      byId('error-close').click();
      byId('launcher-toggle').click();
      return { failed, strip, reopened, together, recovered, closed, dismissed: byId('launcher-error').textContent };
    })()`);
  });
  const failure = 'The profile list could not be loaded.';
  const move = 'The session or window changed before the move could be applied.';
  expect(result).toEqual({ failed: failure, strip: [false, failure], reopened: [failure, true, '', true],
    together: failure + ' ' + move, recovered: [move, true, '', true], closed: [false, move], dismissed: '' });
}, 120_000);

it('clears a picker failure after typing a folder or starting with the current path', async context => {
  const browser = await findBrowser();
  if (!browser) { context.skip(); return; }
  const result = await exercise(browser, async ({ evaluate, send }) => {
    await evaluate(`(async () => {
      byId('launcher-toggle').click();
      catalogue.profiles.push({ name: 'free', folderRequired: true, anyFolder: true });
      await refresh();
      choose('profile', 'free');
    })()`);
    const failPicker = async () => {
      await evaluate("byId('browse-folder').click()");
      await eventually(async () => await evaluate("byId('launcher-error').textContent") === 'The folder picker failed.');
    };
    await failPicker();
    await evaluate("byId('folder-path').focus()");
    await send('Input.insertText', { text: '/example' });
    const typed = await evaluate("byId('launcher-error').textContent");
    await failPicker();
    await evaluate("byId('start').click(); reply({ id: 'one', open: 'grid' }, 200)");
    await eventually(async () => await evaluate("byId('launcher').open") === false);
    return [typed, await evaluate("[byId('error').hidden, byId('error-message').textContent, requests[0].folderPath]")];
  });
  expect(result).toEqual(['', [true, '', '/example']]);
}, 120_000);

it('keeps Profile and the field being edited in view when messages appear', async context => {
  const browser = await findBrowser();
  if (!browser) { context.skip(); return; }
  const result = await exercise(browser, ({ evaluate }) => evaluate(`(async () => {
    const visibleFocus = () => {
      const panel = byId('launcher').getBoundingClientRect(), field = document.activeElement.getBoundingClientRect();
      return field.top >= panel.top && field.bottom <= panel.bottom && document.activeElement.id;
    };
    feedSocket().onmessage({ data: JSON.stringify({ type: 'window-person-refused' }) });
    byId('launcher-toggle').click();
    const opened = visibleFocus();
    byId('folder-filter').focus();
    byId('folder-filter').value = 'r';
    byId('folder-filter').dispatchEvent(new Event('input'));
    catalogue.profiles[0].folders.shift();
    await refresh();
    return [opened, visibleFocus(), byId('launcher-error').textContent.includes('folder red')];
  })()`));
  expect(result).toEqual(['profile', 'folder-filter', true]);
}, 120_000);

it('moves focus to the replacement choice when a reload hides the focused field', async context => {
  const browser = await findBrowser();
  if (!browser) { context.skip(); return; }
  const result = await exercise(browser, ({ evaluate }) => evaluate(`(async () => {
    byId('launcher-toggle').click();
    catalogue.profiles[0].anyFolder = true;
    await refresh();
    byId('folder-path').value = '/example';
    byId('folder-path').focus();
    catalogue.profiles[0].anyFolder = false;
    await refresh();
    const folder = document.activeElement.id;
    byId('folder-filter').focus();
    catalogue.profiles = [{ name: 'other' }];
    await refresh();
    return [folder, document.activeElement.id];
  })()`));
  expect(result).toEqual(['folder', 'profile']);
}, 120_000);

it('explains a lost connection until the dashboard registers again', async context => {
  const browser = await findBrowser();
  if (!browser) { context.skip(); return; }
  const result = await exercise(browser, async ({ evaluate }) => {
    // Hold the reconnect callback while observing the disconnected state.
    await evaluate(`(() => {
      byId('launcher-toggle').click();
      const socket = feedSocket(), close = socket.onclose;
      socket.onclose = event => {
        const schedule = window.setTimeout;
        window.setTimeout = (callback, delay, ...args) => {
          if (delay !== 2000) return schedule(callback, delay, ...args);
          window.reconnect = callback;
        };
        try { close.call(socket, event); } finally { window.setTimeout = schedule; }
      };
      socket.close();
    })()`);
    await eventually(async () => await evaluate("typeof window.reconnect === 'function'") === true);
    const state = "[byId('launcher').open, byId('start').disabled, byId('launcher-error').textContent]";
    const offline = await evaluate(state);
    await evaluate("byId('launcher-cancel').click()");
    const strip = await evaluate("[byId('error').hidden, byId('error-message').textContent]");
    await evaluate("byId('launcher-toggle').click(); window.reconnect()");
    await eventually(async () => await evaluate("byId('designated-window').disabled") === false);
    return { offline, strip, online: await evaluate(state) };
  });
  const reconnecting = 'Not connected. Reconnecting...';
  expect(result).toEqual({ offline: [true, true, reconnecting], strip: [false, reconnecting], online: [true, false, ''] });
}, 120_000);

it('points to configuration problems only while they exist', async context => {
  const browser = await findBrowser();
  if (!browser) { context.skip(); return; }
  const result = await exercise(browser, ({ evaluate }) => evaluate(`(async () => {
    byId('launcher-toggle').click();
    const notice = () => byId('launcher').innerText.includes('There are problems in the configuration. Close this panel to read them.');
    const before = notice();
    catalogue.problems = ['Missing command.'];
    await refresh();
    const during = notice();
    byId('launcher-cancel').click();
    const detail = byId('profile-problems').innerText;
    byId('launcher-toggle').click();
    catalogue.problems = [];
    await refresh();
    return [before, during, detail, notice(), byId('profile-problems').hidden];
  })()`));
  expect(result).toEqual([false, true, 'Missing command.', false, true]);
}, 120_000);
