/** Browser proof of the dashboard window protocol. */
import { beforeAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { captureDashboard, dashboardDiagnosticsScript } from './dashboardCapture.js';
import type { LaunchOpen } from '../../src/daemon/launchProfiles.js';
import { findBrowser } from '../../src/daemon/viewerLauncher.js';
import { api, eventually, makeTempHome, startTestDaemon } from './helpers.js';
import type { TestDaemon } from './helpers.js';

let browser: string | null = null;
beforeAll(async () => { browser = await findBrowser(); }, 60_000);

type Page = { evaluate: (expression: string) => Promise<unknown>;
  send: (method: string, params?: Record<string, unknown>, browserWideOrSession?: boolean | string) => Promise<unknown> };
type Target = { targetId: string; url: string; type: string };
type Child = Page & { id: string };
type Primary = Parameters<NonNullable<Parameters<typeof captureDashboard>[0]['interact']>>[0];
type WindowFacts = { visibility: string; visibilityChanges: { at: number; state: string }[];
  windowCount: number | null; paneCount: number; connected: boolean; profileCount: number; startDisabled: boolean };

const windowFacts = (evaluate: Page['evaluate']): Promise<WindowFacts> =>
  evaluate(`(() => {
    const share = document.getElementById('share-count')?.textContent ?? '';
    const count = /(\\d+) windows?/.exec(share)?.[1];
    return { visibility: document.visibilityState,
      visibilityChanges: window.__dashboardDiagnostics?.visibilityChanges ?? [],
      windowCount: count ? Number(count) : null,
      paneCount: document.querySelectorAll('#panes .pane').length,
      profileCount: document.getElementById('profile')?.options.length ?? 0,
      startDisabled: document.getElementById('start')?.disabled === true,
      connected: document.getElementById('connection')?.textContent === 'Connected' };
  })()`) as Promise<WindowFacts>;

async function until<T>(read: () => T | null | Promise<T | null>, limitMs = 30_000): Promise<T> {
  const deadline = Date.now() + limitMs;
  do {
    const value = await read();
    if (value !== null) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  throw new Error('Dashboard did not acknowledge the expected state.');
}

const ids = (evaluate: Page['evaluate']): Promise<unknown> =>
  evaluate(`[...document.querySelectorAll('#panes .pane')].map(p => p.dataset.session)`);

async function exercise(count: number, action: (primary: Primary, openChild: (useButton?: boolean, tabForFocus?: boolean) => Promise<Child>,
  start: () => Promise<string>, daemon: TestDaemon, setPhase: (phase: string) => void) => Promise<unknown>, open: LaunchOpen = 'grid'): Promise<unknown> {
  const started = Date.now();
  let phase = 'daemon start';
  let primaryFacts: WindowFacts | null = null;
  let childFacts: WindowFacts | null = null;
  const urls: string[] = [];
  // A fresh read of the private configuration must keep the launch profile.
  const home = makeTempHome('dashboard-windows-', { launcher: { profiles: [{ name: 'lead', command: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000)'], shell: false, open }] } });
  const daemon = await startTestDaemon({ home,
    launcher: (url) => { urls.push(url); return Promise.resolve({ launched: true, mode: 'isolated-app' as const, browser: 'mock' }); },
    idleCheckIntervalMs: 600_000 });
  const start = async (): Promise<string> => {
    phase = 'session start';
    const result = await api(daemon.port, daemon.token, '/sessions', { body: { command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'], shell: false, openViewer: false } });
    expect(result.status).toBe(200);
    return String(result.body['id']);
  };
  try {
    for (let index = 0; index < count; index++) await start();
    phase = 'dashboard open';
    expect((await api(daemon.port, daemon.token, '/dashboard/open', { method: 'POST', body: {} })).status).toBe(200);
    phase = 'browser readiness';
    const result = await captureDashboard({ browser: browser!, viewerUrl: urls.at(-1)!, width: 1280, height: 720,
      drive: true, probeOnly: true, timeoutMs: 180_000,
      failureFacts: () => ({ phase, elapsedMs: Date.now() - started, primary: primaryFacts, child: childFacts }),
      probe: `(() => document.getElementById('connection')?.textContent === 'Connected' &&
        document.querySelectorAll('#panes .pane').length === ${count})()`,
      interact: async (primary) => {
        phase = 'primary registration';
        primaryFacts = await windowFacts(primary.evaluate);
        expect(primaryFacts.visibility, 'dashboard capture must start visible').toBe('visible');
        await until(async () => {
          primaryFacts = await windowFacts(primary.evaluate);
          return primaryFacts.windowCount === 1 ? true : null;
        });
        const targets = async (): Promise<Target[]> => ((await primary.send('Target.getTargets', {}, true)) as
          { targetInfos: Target[] }).targetInfos.filter((target) => target.type === 'page');
        const existing = new Set((await targets()).map((target) => target.targetId));
        let lastChild: Child | undefined;
        const connectedChild = async (targetId: string, sessionId: string, windowCount: number): Promise<Child> => {
          phase = 'child registration';
          existing.add(targetId);
          const evaluate = async (expression: string): Promise<unknown> => ((await primary.send('Runtime.evaluate',
            { expression, returnByValue: true, awaitPromise: true }, sessionId)) as { result: { value?: unknown } }).result.value;
          await until(async () => {
            try {
              childFacts = await windowFacts(evaluate);
              return childFacts.connected && childFacts.windowCount === windowCount ? true : null;
            } catch (error) {
              if (/Execution context was destroyed|Cannot find context|Inspected target navigated or closed/i.test(String(error))) return null;
              throw error;
            }
          });
          phase = 'primary window count';
          await until(async () => {
            primaryFacts = await windowFacts(primary.evaluate);
            return primaryFacts.windowCount === windowCount ? true : null;
          });
          phase = 'action after child registration';
          lastChild = { id: targetId, evaluate, send: (method, params) => primary.send(method, params, sessionId) };
          return lastChild;
        };
        const openChild = async (useButton = false, tabForFocus = false): Promise<Child> => {
          phase = 'read window count';
          const current = String(await primary.evaluate(`document.getElementById('share-count').textContent`));
          const windowCount = Number(/(\d+) windows?/.exec(current)?.[1] ?? 1) + 1;
          if (!useButton) {
            phase = 'create child target';
            const { targetId, sessionId } = await primary.openPage({
              url: `http://127.0.0.1:${String(daemon.port)}/dashboard#screen=test-${Date.now().toString(36)}`,
              newWindow: !tabForFocus,
              beforeNavigateScript: dashboardDiagnosticsScript,
            });
            return connectedChild(targetId, sessionId, windowCount);
          }
          phase = 'new window button';
          expect(await primary.evaluate(`!!document.getElementById('new-window')`)).toBe(true);
          await primary.send('Runtime.evaluate', { expression: "document.getElementById('new-window').click()",
            userGesture: true, returnByValue: true });
          phase = 'new window target';
          const target = await until(async () => (await targets()).find((entry) =>
            !existing.has(entry.targetId) && entry.url.includes('/dashboard#screen=')) ?? null);
          const { sessionId } = await primary.send('Target.attachToTarget',
            { targetId: target.targetId, flatten: true }, true) as { sessionId: string };
          return connectedChild(target.targetId, sessionId, windowCount);
        };
        phase = 'action';
        try {
          return await action(primary, openChild, start, daemon, value => { phase = value; });
        } catch (error) {
          primaryFacts = await windowFacts(primary.evaluate).catch(() => null);
          if (lastChild) childFacts = await windowFacts(lastChild.evaluate).catch(() => null);
          throw error;
        }
      },
    });
    return result.probe;
  } finally { await daemon.stop(); }
}

it('opens a New window empty with the same controls', async (context) => {
  if (!browser) { context.skip(); return; }
  const started = Date.now();
  const result = await exercise(1, async (primary, openChild) => {
    const child = await openChild(true);
    return { primary: await ids(primary.evaluate), child: await ids(child.evaluate),
      controls: await child.evaluate(`['new-window','designated-window','launcher'].every(id => !!document.getElementById(id))`),
      screens: await child.evaluate(`document.querySelectorAll('#screens button').length`),
      diagnostics: { phase: 'final assertion', elapsedMs: Date.now() - started,
        primary: await windowFacts(primary.evaluate), child: await windowFacts(child.evaluate) } };
  });
  const diagnostics = (result as { diagnostics: unknown }).diagnostics;
  expect(result, `New window state: ${JSON.stringify(diagnostics)}`)
    .toMatchObject({ primary: [expect.any(String)], child: [], controls: true, screens: 0 });
}, 240_000);

it('renders the daemon order after client changes and lets the person reorder immediately', async (context) => {
  if (!browser) { context.skip(); return; }
  const state = await exercise(3, async (primary, openChild, _start, daemon) => {
    const child = await openChild(true);
    const original = await ids(primary.evaluate) as string[];
    const change = async (fields: Record<string, unknown>) => {
      const layout = (await api(daemon.port, daemon.token, '/dashboard/layout')).body;
      const response = await api(daemon.port, daemon.token, '/dashboard/layout', { body: {
        ...fields, daemonInstanceId: layout['daemonInstanceId'], expectedRevision: layout['revision'], operationId: randomUUID(),
      } });
      expect(response.status).toBe(200);
      return response.body;
    };
    const layout = (await api(daemon.port, daemon.token, '/dashboard/layout')).body;
    const [a, b] = layout['windows'] as { id: string }[];
    await change({ op: 'add', window: b!.id, session: original[1] });
    await until(async () => (await ids(child.evaluate) as string[]).includes(original[1]!) ? true : null);
    await change({ op: 'reorder', window: a!.id, session: original[2], before: original[0] });
    await until(async () => JSON.stringify(await ids(primary.evaluate)) === JSON.stringify([original[2], original[0]]) ? true : null);
    await change({ op: 'remove', window: b!.id, session: original[1] });
    await until(async () => (await ids(primary.evaluate) as string[]).length === 3 ? true : null);
    const local = await primary.evaluate(`(() => {
      document.getElementById('grid').click();
      const pane = document.querySelector('[data-session="${original[1]}"]');
      pane.querySelector('button[aria-label="Move left"]').click();
      return [...document.querySelectorAll('#panes .pane')].map(p => p.dataset.session);
    })()`);
    await until(async () => {
      const current = (await api(daemon.port, daemon.token, '/dashboard/layout')).body['windows'] as { sessions: string[] }[];
      return JSON.stringify(current[0]?.sessions) === JSON.stringify(local) ? true : null;
    });
    return { local, expected: [original[2], original[1], original[0]], child: await ids(child.evaluate) };
  });
  expect(state).toMatchObject({ local: (state as { expected: string[] }).expected, child: [] });
}, 240_000);

it('designates one window and hands it to the survivor on close', async (context) => {
  if (!browser) { context.skip(); return; }
  const result = await exercise(0, async (primary, openChild, start) => {
    const child = await openChild();
    expect(await child.evaluate(`!!document.getElementById('designated-window')`)).toBe(true);
    await child.evaluate(`document.getElementById('designated-window').click()`);
    await until(async () => await child.evaluate(`document.getElementById('designated-window').getAttribute('aria-pressed') === 'true'`) ? true : null);
    await until(async () => await primary.evaluate(`document.getElementById('designated-window').getAttribute('aria-pressed') === 'false'`) ? true : null);
    const delegate = await start();
    await until(async () => (await ids(child.evaluate) as string[]).includes(delegate) ? true : null);
    await primary.send('Target.closeTarget', { targetId: child.id }, true);
    await until(async () => await primary.evaluate(`document.getElementById('designated-window').getAttribute('aria-pressed') === 'true'`) ? true : null);
    await until(async () => (await ids(primary.evaluate) as string[]).includes(delegate) ? true : null);
    return { primary: await ids(primary.evaluate), delegate };
  });
  const state = result as { primary: string[]; delegate: string };
  expect(state.primary).toEqual([state.delegate]);
}, 240_000);

it('places a profile launch in its own window regardless of designation', async (context) => {
  if (!browser) { context.skip(); return; }
  const result = await exercise(0, async (primary, openChild) => {
    const child = await openChild();
    await until(async () => await child.evaluate(`!document.getElementById('launcher-toggle').hidden &&
      document.getElementById('profile').value === 'lead' &&
      document.getElementById('start').disabled === false`) ? true : null);
    await child.evaluate(`document.getElementById('launcher-toggle').click(); document.getElementById('start').click()`);
    await until(async () => (await ids(child.evaluate) as string[])[0] ?? null, 30_000);
    return { primary: await ids(primary.evaluate), child: await ids(child.evaluate),
      primaryDesignated: await primary.evaluate(`document.getElementById('designated-window').getAttribute('aria-pressed')`) };
  });
  expect(result).toMatchObject({ primary: [], child: [expect.any(String)], primaryDesignated: 'true' });
}, 240_000);

async function dragPane(source: Primary, target: Page, id: string, selector: string, fraction = 0.5, moveAllowed = true) {
  await source.send('Page.bringToFront');
  await source.send('Input.setInterceptDrags', { enabled: true });
  const start = await source.evaluate(`(() => {
    const box = document.querySelector('.pane[data-session=${JSON.stringify(id)}] .pane-head').getBoundingClientRect();
    return { x: box.left + 3, y: box.top + 3 };
  })()`) as { x: number; y: number };
  let intercepted: { items: { mimeType: string; data: string }[]; dragOperationsMask: number } | undefined;
  const unsubscribe = source.onEvent('Input.dragIntercepted', params => {
    intercepted = params['data'] as typeof intercepted;
  });
  try {
    await source.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...start });
    await source.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...start, button: 'left', buttons: 1, clickCount: 1 });
    await source.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: start.x + 24, y: start.y + 2, buttons: 1, button: 'left' });
    const data = await until(() => intercepted ?? null);
    expect(data.items.find(item => item.mimeType === 'application/x-shellpuppet-pane')?.data).toBeTruthy();
    expect(data.dragOperationsMask, 'operation authorised by the source').toBe(moveAllowed ? 16 : 1);
    await target.send('Page.bringToFront');
    const point = await target.evaluate(`(() => {
      delete window.__acceptedDrop;
      window.addEventListener('dragover', e => {
        window.__acceptedDrop = e.isTrusted && e.defaultPrevented && e.dataTransfer.dropEffect === 'move';
      }, { once: true });
      const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return { x: box.left + box.width * ${fraction}, y: box.top + box.height * ${fraction} };
    })()`) as { x: number; y: number };
    for (const type of ['dragEnter', 'dragOver']) await target.send('Input.dispatchDragEvent', { type, ...point, data });
    expect(await target.evaluate('window.__acceptedDrop'), 'destination accepted a move').toBe(moveAllowed);
    await target.send('Input.dispatchDragEvent', { type: moveAllowed ? 'drop' : 'dragCancel', ...point, data });
  } finally {
    unsubscribe();
    await source.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...start, button: 'left', clickCount: 1 });
    await source.send('Input.setInterceptDrags', { enabled: false });
  }
}

it.for(['toolbar', 'before', 'after'])('drags the last pane from its title to %s', { timeout: 240_000 }, async (placement, context) => {
  if (!browser) { context.skip(); return; }
  await exercise(3, async (primary, openChild) => {
    const child = await openChild();
    const [a, b, c] = await ids(primary.evaluate) as [string, string, string];
    await sendMove(primary, a);
    await sendMove(primary, b);
    await until(async () => JSON.stringify(await ids(child.evaluate)) === JSON.stringify([a,b]) ? true : null);
    await until(async () => JSON.stringify(await ids(primary.evaluate)) === JSON.stringify([c]) ? true : null);
    const target = placement === 'toolbar' ? 'h1' : '.pane[data-session="' + a + '"]';
    await dragPane(primary, child, c, target, placement === 'before' ? 0.25 : 0.75);
    const expected = placement === 'toolbar' ? [a,b,c] : placement === 'before' ? [c,a,b] : [a,c,b];
    await until(async () => JSON.stringify(await ids(child.evaluate)) === JSON.stringify(expected) ? true : null);
    await until(async () => (await ids(primary.evaluate) as string[]).length === 0 ? true : null);
    expect(await primary.evaluate("!document.getElementById('start').disabled")).toBe(true);
    return true;
  });
});

it('refuses a native drag whose source allows only copy', async (context) => {
  if (!browser) { context.skip(); return; }
  await exercise(1, async (primary, openChild) => {
    const child = await openChild();
    const [id] = await ids(primary.evaluate) as [string];
    await primary.evaluate(`document.addEventListener('dragstart', event => {
      event.dataTransfer.effectAllowed = 'copy';
    }, {once: true})`);
    await dragPane(primary, child, id, 'h1', 0.5, false);
    expect(await ids(primary.evaluate)).toEqual([id]);
    expect(await ids(child.evaluate)).toEqual([]);
  });
}, 240_000);

const feedEntry = "window.__dashboardDiagnostics.streams.filter(s => s.url.endsWith('/dashboard/events')).at(-1)";

it('applies a Focus reply that arrives before the first assignment', async (context) => {
  if (!browser) { context.skip(); return; }
  await exercise(0, async (primary) => {
    await eventually(async () => await primary.evaluate("document.getElementById('profile').value === 'lead' && !document.getElementById('start').disabled") === true);
    await primary.evaluate(`(() => {
      const feed = ${feedEntry}.socket;
      const receive = feed.onmessage, held = [];
      feed.onmessage = event => held.push(event);
      window.deliverAssignment = () => {
        feed.onmessage = receive;
        for (const event of held) receive.call(feed, event);
      };
      document.getElementById('grid').click();
      document.getElementById('launcher-toggle').click();
      document.getElementById('start').click();
    })()`);
    const id = await until(async () => await primary.evaluate(`Object.values(${feedEntry}.windowState.assignments).flat()[0]`) as string ?? null);
    // The daemon has placed the pane and the HTTP reply has recorded Restart.
    // The product's feed handler has yet to see the catalogue or assignment.
    const restartKey = JSON.stringify(`shellpuppet.dashboard.launches.${id}`);
    await eventually(async () => await primary.evaluate(`JSON.parse(localStorage.getItem(${restartKey}))?.profile`) === 'lead');
    expect(await ids(primary.evaluate)).toEqual([]);
    await primary.evaluate('window.deliverAssignment()');
    await eventually(async () => (await ids(primary.evaluate) as string[]).includes(id));
    expect(await primary.evaluate("document.getElementById('panes').dataset.layout")).toBe('focus');
  }, 'focus');
}, 240_000);

it.for(['feed re-registration', 'a live move', 'a live round trip'])(
  'keeps Grid when a Focus launch reply arrives after %s', { timeout: 240_000 }, async (ordering, context) => {
  if (!browser) { context.skip(); return; }
  await exercise(0, async (primary, openChild, _start, _daemon, setPhase) => {
    const child = await openChild();
    setPhase('ready profile and Start button');
    const originalWindow = await primary.evaluate(`${feedEntry}.windowState.designated`);
    await eventually(async () => await primary.evaluate("document.getElementById('profile').value === 'lead' && !document.getElementById('start').disabled") === true);
    let reply: { requestId: string; responseStatusCode: number } | undefined;
    const unsubscribe = primary.onEvent('Fetch.requestPaused', params => { reply = params as typeof reply; });
    await primary.send('Fetch.enable', { patterns: [{ urlPattern: '*/v1/supervised/dashboard/launch', requestStage: 'Response' }] });
    try {
      setPhase('pause the launch response');
      await primary.evaluate(`document.getElementById('grid').click();
        document.getElementById('launcher-toggle').click(); document.getElementById('start').click()`);
      const paused = await until(() => reply ?? null);
      setPhase('successful launch response');
      expect(paused.responseStatusCode).toBe(200);
      await primary.evaluate("document.getElementById('launcher-cancel').click()");
      setPhase('first assignment in the launching window');
      const id = await until(async () => (await ids(primary.evaluate) as string[])[0] ?? null);
      setPhase(ordering === 'feed re-registration' ? 'close the feed' : 'intercept the drag from the launching window');
      if (ordering === 'feed re-registration') await primary.evaluate(`${feedEntry}.socket.close()`);
      else await dragPane(primary, child, id, 'h1');
      setPhase('pane arrives in the child');
      await eventually(async () => (await ids(child.evaluate) as string[]).includes(id));
      setPhase('pane leaves the launching window');
      await eventually(async () => (await ids(primary.evaluate) as string[]).length === 0);
      setPhase('registration after the move');
      if (ordering === 'feed re-registration') {
        await eventually(async () => await primary.evaluate(`(() => {
          const state = ${feedEntry}.windowState;
          return state?.windows.length === 2 && !state.windows.includes(${JSON.stringify(originalWindow)}) &&
            !document.getElementById('start').disabled;
        })()`) === true);
      } else {
        expect(await primary.evaluate(`${feedEntry}.windowState.designated`)).toBe(originalWindow);
      }
      const roundTrip = ordering === 'a live round trip';
      if (roundTrip) {
        setPhase('pane returns before the reply');
        await sendMove(primary, id, 1, 0);
        await eventually(async () => (await ids(primary.evaluate) as string[]).includes(id));
      }
      setPhase('release the launch response');
      await primary.send('Fetch.continueResponse', { requestId: paused.requestId });
      setPhase('Restart becomes available');
      const owner = roundTrip ? primary : child;
      await eventually(async () => await owner.evaluate(`document.querySelector('.pane:has([data-action=restart]:not([hidden]))')?.dataset.session`) === id);
      if (!roundTrip) {
        setPhase('pane returns after the reply');
        if (ordering === 'feed re-registration') await sendMove(primary, id);
        else await sendMove(primary, id, 1, 0);
        await eventually(async () => (await ids(primary.evaluate) as string[]).includes(id));
      }
      setPhase('Grid after the return');
      expect(await primary.evaluate("document.getElementById('panes').dataset.layout")).toBe('grid');
    } finally {
      unsubscribe();
      await primary.send('Fetch.disable');
    }
  }, 'focus');
});

it('retains the last real focus of a survivor across its background reconnect', async (context) => {
  if (!browser) { context.skip(); return; }
  await exercise(0, async (primary, openChild, start, { daemon }) => {
    // Headless Chromium reports real focus transitions when these pages share a window.
    const b = await openChild(false, true);
    const c = await openChild(false, true);
    const registration = async (page: Page) => {
      const protocol = 'sp-csrf.' + String(await page.evaluate("document.querySelector('meta[name=sp-csrf]').content"));
      return () => daemon['dashboardWindows']().find(window => window.socket.protocol === protocol);
    };
    const aReg = await registration(primary), bReg = await registration(b), cReg = await registration(c);
    // Bring A forward first so all three focus changes below are real transitions.
    await primary.send('Page.bringToFront');
    for (const [page, current] of [[c, cReg], [b, bReg], [primary, aReg]] as const) {
      const before = current()!.focused;
      await page.send('Page.bringToFront');
      await eventually(() => (current()?.focused ?? 0) > before, 15_000, 50, 'daemon acknowledged real window focus');
    }
    const old = bReg()!;
    old.socket.close();
    await eventually(() => !!bReg() && bReg()!.socket !== old.socket);
    expect(await b.evaluate('document.hasFocus()')).toBe(false);
    const departing = aReg()!;
    departing.socket.close();
    await eventually(() => daemon['dashboardDesignated'] !== departing.pair && daemon['dashboardWindows']().length === 2);
    expect(daemon['dashboardDesignated'], 'survivor most recently focused before the reconnect').toBe(bReg()!.pair);
    const id = await start();
    await eventually(async () => (await ids(b.evaluate) as string[]).includes(id));
  });
}, 240_000);

it.for(['offline', 'online'])('elects the survivor whose focus came last, %s', { timeout: 240_000 }, async (last, context) => {
  if (!browser) { context.skip(); return; }
  await exercise(0, async (primary, openChild, start, { daemon }, setPhase) => {
    // These are deliberately tabs: only the foreground tab should have focus.
    const b = await openChild(false, true), c = await openChild(false, true);
    const [aReg, oldB, cReg] = daemon['dashboardWindows']();
    const pages = [primary, b, c];
    const bringToForeground = async (page: Page) => {
      await page.send('Page.bringToFront');
      await eventually(async () => {
        const states = await Promise.all(pages.map(p => p.evaluate(p === page
          ? 'document.hasFocus() && !document.hidden' : '!document.hasFocus() && document.hidden')));
        return states.every(value => value === true);
      },
      15_000, 50, 'the foreground tab to gain focus and the other two to become hidden and lose focus');
    };
    const waitForClocksAfter = async (page: Page, timestamp: number) => {
      // Focus times come from different documents and are capped by the daemon's clock.
      await eventually(async () => performance.timeOrigin + performance.now() > timestamp &&
        Number(await page.evaluate('performance.timeOrigin + performance.now()')) > timestamp,
      15_000, 50, 'both clocks to have passed the previous focus timestamp');
    };
    const latestReportedFocus = () => Math.max(...daemon['dashboardWindows']().map(w => w.focused));
    const focus = async (page: Page, pair: string) => {
      const before = latestReportedFocus();
      await waitForClocksAfter(page, before);
      await bringToForeground(page);
      await eventually(() => (daemon['dashboardWindows']().find(w => w.pair === pair)?.focused ?? 0) > before,
        15_000, 50, 'daemon acknowledged real tab focus after the previous focus');
    };
    setPhase('bring primary tab forward after opening B and C');
    await bringToForeground(primary);
    setPhase('initial focus of B');
    await focus(b, oldB!.pair);
    setPhase('initial focus of C');
    await focus(c, cReg!.pair);
    setPhase('initial focus of primary');
    await focus(primary, aReg!.pair);
    // Hold the retry until the foreground transitions are complete.
    setPhase('hold B reconnect');
    await b.evaluate(`(() => {
      const socket = ${feedEntry}.socket;
      const close = socket.onclose;
      socket.onclose = event => {
        const schedule = window.setTimeout;
        window.setTimeout = (callback, delay, ...args) => {
          if (delay !== 2000) return schedule(callback, delay, ...args);
          window.resumeFeed = callback;
        };
        try { close.call(socket, event); } finally { window.setTimeout = schedule; }
      };
    })()`);
    oldB!.socket.close();
    await eventually(async () => !daemon['dashboardWindows']().some(w => w.pair === oldB!.pair) &&
      await b.evaluate("typeof window.resumeFeed === 'function' && document.getElementById('connection').textContent === 'Reconnecting'") === true);
    // B has no socket while it is offline. Observe the same trusted event its
    // document will report when it registers again. Keep the latest event, as
    // the page does, until it has actually lost focus again.
    setPhase('focus offline B');
    await b.evaluate(`window.addEventListener('focus', event => {
      if (event.isTrusted) window.offlineFocusAt = performance.timeOrigin + event.timeStamp;
    })`);
    const cFocus = () => daemon['dashboardWindows']().find(w => w.pair === cReg!.pair)?.focused;
    await waitForClocksAfter(b, latestReportedFocus());
    await bringToForeground(b);
    const readOfflineFocus = () => until(async () => await b.evaluate('window.offlineFocusAt ?? null') as number | null);
    const firstOfflineFocus = await readOfflineFocus();
    if (last === 'online') {
      setPhase('focus connected C after offline B');
      await waitForClocksAfter(c, firstOfflineFocus);
      await focus(c, cReg!.pair);
      await expect.poll(cFocus, { timeout: 15_000 }).toBeGreaterThan(firstOfflineFocus);
    }
    setPhase('return focus to primary before reconnect');
    await focus(primary, aReg!.pair);
    const lastOfflineFocus = await readOfflineFocus();
    // Ensure the receipt-time cap cannot change the timestamp under test.
    await waitForClocksAfter(b, lastOfflineFocus);
    setPhase('register B with its last offline focus');
    await b.evaluate('window.resumeFeed()');
    const registeredB = await until(() => daemon['dashboardWindows']().find(w =>
      w.socket.protocol === oldB!.socket.protocol && w.pair !== oldB!.pair) ?? null);
    setPhase(`check focus order (B event ${lastOfflineFocus}, B registered ${registeredB.focused}, C ${cFocus()})`);
    expect(registeredB.focused, 'B registered its offline focus').toBe(lastOfflineFocus);
    if (last === 'offline') expect(cFocus()).toBeLessThan(lastOfflineFocus);
    else expect(cFocus()).toBeGreaterThan(lastOfflineFocus);
    const winnerPair = last === 'offline' ? registeredB.pair : cReg!.pair;
    setPhase('primary disconnect and survivor election');
    aReg!.socket.close();
    await eventually(() => daemon['dashboardDesignated'] === winnerPair, 15_000, 50,
      'the daemon to designate the last focused survivor', () => daemon['dashboardDesignated']);
    const winner = last === 'offline' ? b : c;
    await eventually(async () => await winner.evaluate("document.getElementById('designated-window').getAttribute('aria-pressed')") === 'true',
      5000, 50, 'last focused survivor received designation');
    const id = await start();
    setPhase('render new pane in the elected survivor');
    expect(daemon['dashboardAssignments'].get(winnerPair)).toContain(id);
    await bringToForeground(winner);
    await eventually(async () => (await ids(winner.evaluate) as string[]).includes(id));
  });
});

async function sendMove(primary: Page, session: string, from = 0, to = 1) {
  await primary.evaluate(`(() => {
    const feed = ${feedEntry};
    const source = feed.windowState.windows[${from}], target = feed.windowState.windows[${to}];
    feed.socket.send(JSON.stringify({ type: 'window-move', session: ${JSON.stringify(session)}, source, target }));
  })()`);
}

it('transfers the grid to the final window on an onward move before Auto fit', async (context) => {
  if (!browser) { context.skip(); return; }
  await exercise(1, async (primary, openChild, _start, { daemon }) => {
    const b = await openChild(), c = await openChild();
    const [id] = await ids(primary.evaluate) as [string];
    const [aReg, bReg, cReg] = daemon['dashboardWindows']();
    await primary.evaluate(`document.querySelector('.pane button[aria-label="Fit"]').click()`);
    await eventually(() => daemon['geometryController'].get(id)?.protocol === aReg!.socket.protocol);
    // Forward from B on the first offered geometry, while its Auto fit is still settling.
    await b.evaluate(`(() => {
      window.eventFeed = window.__dashboardDiagnostics.streams.find(s => s.url.endsWith('/dashboard/events')).socket;
      window.WebSocket = new Proxy(WebSocket, { construct(Target, args) {
        const socket = new Target(...args);
        if (socket.url.includes('/stream')) socket.addEventListener('message', e => {
          if (typeof e.data !== 'string') return;
          const frame = JSON.parse(e.data);
          if (frame.type === 'geometry' && frame.dashboardTransferable && !window.forwarded) {
            window.forwarded = frame.control;
            window.eventFeed.send(${JSON.stringify(JSON.stringify({
              type: 'window-move', session: id, source: bReg!.pair, target: cReg!.pair,
            }))});
          }
        });
        return socket;
      } });
    })()`);
    await primary.send('Page.bringToFront');
    await b.send('Page.bringToFront');
    await eventually(async () => await b.evaluate("window.eventFeed?.readyState === WebSocket.OPEN") === true);
    await sendMove(primary, id);
    await eventually(async () => (await ids(c.evaluate) as string[]).includes(id));
    expect(await b.evaluate('window.forwarded')).toBe('adopt');
    await eventually(() => daemon['geometryController'].get(id)?.protocol === cReg!.socket.protocol,
      10_000, 50, 'final window took the offered grid', () => c.evaluate("document.querySelector('.pane-size')?.textContent"));
    await eventually(async () => await c.evaluate("/^\\d+×\\d+$/.test(document.querySelector('.pane-size')?.textContent)") === true);
  });
}, 240_000);

it('takes an assignment made while its tab is hidden after it becomes visible', async (context) => {
  if (!browser) { context.skip(); return; }
  await exercise(0, async (primary, _openChild, start, { daemon }) => {
    await primary.openPage({ url: 'about:blank' });
    await eventually(async () => (await windowFacts(primary.evaluate)).visibility === 'hidden');
    const id = await start();
    await primary.send('Page.bringToFront');
    await eventually(async () => (await ids(primary.evaluate) as string[]).includes(id));
    const protocol = 'sp-csrf.' + String(await primary.evaluate("document.querySelector('meta[name=sp-csrf]').content"));
    await eventually(() => daemon['geometryController'].get(id)?.protocol === protocol, 15_000, 50,
      'the visible dashboard to take its assigned grid');
    expect((await windowFacts(primary.evaluate)).visibilityChanges.map(change => change.state))
      .toEqual(['visible', 'hidden', 'visible']);
  });
}, 240_000);

it.for(['release first', 'recipient first'])('takes an equal-sized grid with %s', { timeout: 240_000 }, async (order, context) => {
  if (!browser) { context.skip(); return; }
  await exercise(1, async (primary, openChild, _start, { daemon }) => {
    const child = await openChild();
    const primaryAfterOpen = await windowFacts(primary.evaluate);
    expect(primaryAfterOpen.visibility, JSON.stringify(primaryAfterOpen.visibilityChanges)).toBe('visible');
    const [id] = await ids(primary.evaluate) as [string];
    expect(await ids(child.evaluate)).toEqual([]);
    const protocol = 'sp-csrf.' + String(await child.evaluate("document.querySelector('meta[name=sp-csrf]').content"));
    for (const page of [primary, child]) await page.send('Emulation.setDeviceMetricsOverride',
      { width: 600, height: 210, deviceScaleFactor: 1, mobile: false });
    const badge = "document.querySelector('.pane-size')?.textContent";
    await primary.evaluate(`document.querySelector('.pane button[aria-label="Fit"]').click()`);
    await eventually(async () => await primary.evaluate(badge) === '80×24', 15_000, 50, 'source controls the floor grid',
      () => primary.evaluate(badge));
    if (order === 'release first') {
      // Queue the real feed events. Debugger.pause only requests a pause at the
      // next statement, so the source can release the grid before it takes effect.
      expect(await child.evaluate(`(() => {
        const feed = ${feedEntry}.socket;
        const receive = feed.onmessage, held = [];
        feed.onmessage = event => held.push(event);
        window.deliverAssignment = () => {
          feed.onmessage = receive;
          for (const event of held) receive.call(feed, event);
        };
        return true;
      })()`)).toBe(true);
      await sendMove(primary, id);
      await eventually(() => daemon['dashboardTransferable'].get(id) === protocol, 15_000, 50,
        'the source to offer the grid to the recipient');
      await eventually(async () => await child.evaluate(`(() => {
        const state = ${feedEntry}.windowState;
        return state.assignments[state.windows[1]]?.includes(${JSON.stringify(id)}) === true;
      })()`) === true, 15_000, 50, 'the recipient to receive the queued assignment');
      expect(await ids(child.evaluate)).toEqual([]);
      await child.evaluate('window.deliverAssignment()');
    } else {
      // Keep the genuine release and close queued until the recipient has seen the existing controller.
      await primary.evaluate(`(() => {
        const socket = window.__dashboardDiagnostics.streams.find(s => s.url.includes('/stream') && s.socket.readyState === 1).socket;
        const send = socket.send.bind(socket), close = socket.close.bind(socket);
        socket.send = data => {
          if (data === JSON.stringify({type:'release-grid'})) window.__releaseGrid = () => { send(data); close(); };
          else send(data);
        };
        socket.close = () => { if (!window.__releaseGrid) close(); };
      })()`);
      await sendMove(primary, id);
      await eventually(async () => await child.evaluate(badge) === '80×24 (following)');
      await primary.evaluate('window.__releaseGrid()');
    }
    await eventually(() => daemon['geometryController'].get(id)?.protocol === protocol, 15_000, 50,
      'recipient acknowledged ownership at equal dimensions', () => child.evaluate(badge));
    await eventually(async () => await child.evaluate(badge) === '80×24');
  });
});

it('removes an enlarged pane from its source and scopes keyboard enlargement to the assignment', async (context) => {
  if (!browser) { context.skip(); return; }
  await exercise(2, async (primary, openChild) => {
    const child = await openChild();
    const [a, b] = await ids(primary.evaluate) as [string, string];
    await primary.evaluate(`document.querySelector('[data-session="${b}"] button[aria-label="Enlarge"]').click()`);
    await sendMove(primary, b);
    await until(async () => (await ids(child.evaluate) as string[]).includes(b) ? true : null);
    await until(async () => JSON.stringify(await ids(primary.evaluate)) === JSON.stringify([a]) ? true : null);
    await child.send('Page.bringToFront');
    await child.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'A',ctrlKey:true,shiftKey:true,bubbles:true}));
      document.dispatchEvent(new KeyboardEvent('keydown',{key:'m',bubbles:true}));`);
    expect(await ids(child.evaluate)).toEqual([b]);
    return true;
  });
}, 240_000);

it('clears local clients and designation before reconnecting the event feed', async (context) => {
  if (!browser) { context.skip(); return; }
  await exercise(1, async (primary, openChild) => {
    const child = await openChild();
    const [session] = await ids(primary.evaluate) as string[];
    const atClose = await primary.evaluate(`new Promise(resolve => {
      const socket = ${feedEntry}.socket;
      socket.addEventListener('close', () => resolve({
        cards: document.querySelectorAll('.pane').length,
        pressed: document.getElementById('designated-window').getAttribute('aria-pressed'),
        streams: window.__dashboardDiagnostics.streams.filter(s => s.url.includes('/stream') && s.socket.readyState === 1).length
      }), {once:true});
      socket.close();
    })`);
    expect(atClose).toEqual({ cards: 0, pressed: 'false', streams: 0 });
    await until(async () => (await ids(child.evaluate) as string[]).includes(session!) ? true : null);
    await until(async () => await primary.evaluate(`document.getElementById('share-count').textContent.includes('2 windows') &&
      !document.getElementById('designated-window').disabled`) ? true : null);
    expect(await ids(primary.evaluate)).toEqual([]);
    return true;
  });
}, 240_000);

it('moves left and right across a gap in the global catalogue', async (context) => {
  if (!browser) { context.skip(); return; }
  await exercise(3, async (primary, openChild) => {
    const child = await openChild();
    const [a, b, c] = await ids(primary.evaluate) as [string, string, string];
    await sendMove(primary, b);
    await until(async () => (await ids(child.evaluate) as string[]).includes(b) ? true : null);
    await primary.send('Page.bringToFront');
    await until(async () => JSON.stringify(await ids(primary.evaluate)) === JSON.stringify([a,c]) ? true : null);
    for (const [label, expected] of [['Move left', [c, a]], ['Move right', [a, c]]] as const) {
      await primary.evaluate(`document.querySelector('[data-session="${c}"] button[aria-label="${label}"]').click()`);
      await until(async () => JSON.stringify(await primary.evaluate(`${feedEntry}.windowState.assignments[${feedEntry}.windowState.designated]`))
        === JSON.stringify(expected) ? true : null);
      await until(async () => JSON.stringify(await ids(primary.evaluate)) === JSON.stringify(expected) ? true : null);
    }
    return true;
  });
}, 240_000);

it('shows local attention and keeps the empty notice after closing Messages', async (context) => {
  if (!browser) { context.skip(); return; }
  await exercise(1, async (primary, openChild) => {
    const child = await openChild();
    const [id] = await ids(primary.evaluate) as string[];
    const readAttention = () => primary.evaluate(`(() => {
      ${feedEntry}.socket.onmessage({ data: JSON.stringify({type:'session-updated',
        session:{id:${JSON.stringify(id)},label:'Waiting elsewhere',waitingOnPrompt:{waitingMs:21000}}}) });
      return document.getElementById('attention-count').textContent;
    })()`);
    expect(await readAttention()).toBe('1 waiting');
    await child.evaluate(`document.getElementById('messages-toggle').click(); document.getElementById('messages-toggle').click()`);
    const empty = await child.evaluate("!document.getElementById('empty').hidden");
    await sendMove(primary, id!);
    await until(async () => (await ids(primary.evaluate) as string[]).length === 0 ? true : null);
    expect({ empty, attention: await readAttention() }).toEqual({ empty: true, attention: '' });
    return true;
  });
}, 240_000);

it('preserves both launcher records and offers Restart to the receiving window', async (context) => {
  if (!browser) { context.skip(); return; }
  await exercise(0, async (primary, openChild) => {
    const child = await openChild();
    const launch = async (page: Page) => {
      await until(async () => await page.evaluate("!document.getElementById('start').disabled") ? true : null);
      await page.evaluate("document.getElementById('launcher-toggle').click(); document.getElementById('start').click()");
      return until(async () => await page.evaluate("document.querySelector('.pane:has([data-action=restart]:not([hidden]))')?.dataset.session") as string ?? null);
    };
    const [a, b] = await Promise.all([launch(primary), launch(child)]);
    const expected = [a, b].sort();
    const restartable = "[...document.querySelectorAll('.pane:has([data-action=restart]:not([hidden]))')].map(p => p.dataset.session).sort()";
    await sendMove(primary, a);
    await expect.poll(() => child.evaluate(restartable), { timeout: 30_000 }).toEqual(expected);
    await primary.send('Target.closeTarget', { targetId: child.id }, true);
    const survivorState = `(() => {
      const state = ${feedEntry}?.windowState;
      const assigned = state?.windows.length === 1 ? state.assignments[state.designated] : [];
      return { assigned: [...(assigned ?? [])].sort(), restartable: ${restartable} };
    })()`;
    const waitForSurvivor = () => expect.poll(() => primary.evaluate(survivorState), { timeout: 30_000 })
      .toEqual({ assigned: expected, restartable: expected });
    await waitForSurvivor();

    // Page.reload can return while Runtime.evaluate still targets the departing document.
    await primary.send('Page.setLifecycleEventsEnabled', { enabled: true });
    const { frameTree: { frame } } = await primary.send('Page.getFrameTree') as {
      frameTree: { frame: { id: string; loaderId: string } } };
    let loaded = false;
    const unsubscribe = primary.onEvent('Page.lifecycleEvent', event => {
      if (event['name'] === 'load' && event['frameId'] === frame.id && event['loaderId'] !== frame.loaderId) loaded = true;
    });
    try {
      await primary.send('Page.reload', { loaderId: frame.loaderId });
      await eventually(() => loaded, 30_000, 50, 'the replacement primary document to load');
    } finally { unsubscribe(); }
    await waitForSurvivor();
    return true;
  });
}, 240_000);

it('pops out into an ordinary window and returns its pane on close', async (context) => {
  if (!browser) { context.skip(); return; }
  const result = await exercise(1, async (primary) => {
    const existing = new Set(((await primary.send('Target.getTargets', {}, true)) as { targetInfos: Target[] }).targetInfos.map(t => t.targetId));
    await primary.send('Runtime.evaluate', { expression: `document.querySelector('.pane [data-action="pop"]').click()`,
      userGesture: true, returnByValue: true });
    const target = await until(async () => ((await primary.send('Target.getTargets', {}, true)) as { targetInfos: Target[] })
      .targetInfos.find(t => !existing.has(t.targetId) && t.url.includes('/dashboard#screen=')) ?? null);
    const { sessionId } = await primary.send('Target.attachToTarget', { targetId: target.targetId, flatten: true }, true) as { sessionId: string };
    const child = async (expression: string): Promise<unknown> => ((await primary.send('Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true }, sessionId)) as { result: { value?: unknown } }).result.value;
    const moved = await until(async () => (await child(`document.querySelector('#panes .pane')?.dataset.session`) as string | undefined) ?? null);
    await until(async () => (await ids(primary.evaluate) as string[]).length === 0 ? true : null);
    const controls = await child(`!!document.getElementById('new-window') && !!document.getElementById('launcher')`);
    await primary.send('Target.closeTarget', { targetId: target.targetId }, true);
    await until(async () => (await ids(primary.evaluate) as string[]).includes(moved) ? true : null);
    return { moved, controls, returned: await ids(primary.evaluate) };
  });
  const state = result as { moved: string; controls: boolean; returned: string[] };
  expect(state.moved).toMatch(/^s\d+$/);
  expect(state.controls).toBe(true);
  expect(state.returned).toEqual([state.moved]);
}, 240_000);
