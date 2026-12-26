import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

it('uses explicit display state first and otherwise tests all four work area edges', () => {
  const context: Record<string, unknown> = {};
  runInNewContext(readFileSync('src/viewer/dashboard-layout.js', 'utf8'), context);
  const { displayState } = context['ShellPuppetDashboardLayout'] as {
    displayState: (b: object, area: object | null, matches: (s: string) => boolean) => string;
  };
  const area = { availLeft: -1500, availTop: 40, availWidth: 1500, availHeight: 900 };
  const full = { x: -1501, y: 39, width: 1502, height: 902 };
  expect(displayState(full, area, () => false)).toBe('maximised');
  expect(displayState(full, area, s => s === 'normal')).toBe('normal');
  expect(displayState(full, area, s => s === 'fullscreen')).toBe('unknown');
  expect(displayState(full, null, () => false)).toBe('unknown');
  expect(displayState(full, null, s => s === 'maximized')).toBe('maximised');
  for (const field of [{ x: -1499 }, { y: 41 }, { width: 1500 }, { height: 900 }]) {
    expect(displayState({ ...full, ...field }, area, () => false)).toBe('normal');
  }
});

it('measures a whole frame at the origin and ignores incomplete or minimised frames', () => {
  const context: Record<string, unknown> = {};
  runInNewContext(readFileSync('src/viewer/dashboard-layout.js', 'utf8'), context);
  const { frameBounds } = context['ShellPuppetDashboardLayout'] as { frameBounds: (view: object) => object | null };
  const view = { screenX: 0, screenY: 0, outerWidth: 800, outerHeight: 500 };
  expect(frameBounds(view)).toEqual({ x: 0, y: 0, width: 800, height: 500 });
  for (const partial of [{ screenX: undefined }, { screenY: NaN }, { outerWidth: 0 }, { outerHeight: 0 },
    { screenX: -32000, screenY: -32000 }, { matchMedia: (q: string) => ({ matches: q.includes('minimized') }) }]) {
    expect(frameBounds({ ...view, ...partial })).toBeNull();
  }
});

// Exercise the actual dashboard socket handlers without launching a browser.
// Leave the interval idle to model a covered document with throttled timers.
function coveredPage() {
  const sent: { type: string; outcome?: string; placement?: object | null }[] = [];
  const document = { hidden: true, title: 'Dashboard' };
  const screen = { width: 1600, height: 900, availLeft: 0, availTop: 0, availWidth: 1600, availHeight: 840 };
  const window = { screen, screenX: 50, screenY: 70, outerWidth: 800, outerHeight: 500,
    moveTo: vi.fn(), resizeTo: vi.fn() };
  const context = {
    document, window, WebSocket: { OPEN: 1 }, screenDetails: null, receivedWindowState: true,
    placementAttempt: null, lastPlacement: '', foregroundProof: null, reservedWindowId: 'w-two',
    updateAttention() { document.title = 'Dashboard'; },
    feed: { readyState: 1, send(data: string) { sent.push(JSON.parse(data) as (typeof sent)[number]); } },
    setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {},
  };
  runInNewContext(readFileSync('src/viewer/dashboard-layout.js', 'utf8'), context);
  const script = readFileSync('src/viewer/dashboard.js', 'utf8');
  const placement = script.slice(script.indexOf('  function measurePlacement()'), script.indexOf('  async function observeScreens()'));
  const page = runInNewContext(placement + '\n({ beginPlacement, placementCommand, reportPlacement, watchPlacement })', context) as {
    beginPlacement(): void; placementCommand(frame: object): void; reportPlacement(): void; watchPlacement(): void;
  };
  const command = (op: string) => page.placementCommand({ op, operationId: op, title: 'challenge',
    bounds: { x: 100, y: 200, width: 800, height: 500 } });
  return { ...page, sent, document, window, command };
}

it('answers an active observation while covered and withholds passive defaults in either event order', () => {
  const page = coveredPage();
  page.beginPlacement();
  page.command('identify');
  page.window.outerHeight = 0;
  page.watchPlacement();
  page.window.outerHeight = 500;
  page.command('confirm');
  expect(page.sent.at(-1)?.outcome).toBe('ready');
  page.window.screenX = 100;
  page.window.screenY = 200;
  page.command('observe');
  expect(page.sent.at(-1)).toMatchObject({ outcome: 'ready', placement: { position: { x: 100, y: 200 },
    size: { width: 800, height: 500 }, state: 'normal' } });
  page.command('end');
  page.window.screenX = page.window.screenY = 0;
  page.reportPlacement();
  page.window.outerWidth = 0;
  page.reportPlacement();
  page.window.screenX = 100;
  page.window.screenY = 200;
  page.reportPlacement();
  page.document.hidden = false;
  page.reportPlacement();
  expect(page.sent).toHaveLength(3);
  page.window.outerWidth = 800;
  page.reportPlacement();
  expect(page.sent.at(-1)).toMatchObject({ type: 'window-placement', placement: { position: { x: 100, y: 200 } } });
});

it.each(['confirm', 'fit'])('cancels %s for a move with no visible page or interval tick', op => {
  const page = coveredPage();
  page.beginPlacement();
  page.command('identify');
  page.window.screenX += 10;
  page.command(op);
  expect(page.sent.at(-1)?.outcome).toBe('changed');
  expect(page.document.title).toBe('Dashboard');
  expect(page.window.resizeTo).not.toHaveBeenCalled();
  expect(page.window.moveTo).not.toHaveBeenCalled();
});

it('reports an initially minimised frame once and checks for changes from the first usable frame', () => {
  const page = coveredPage();
  page.window.screenX = page.window.screenY = -32000;
  page.beginPlacement();
  page.command('identify');
  page.watchPlacement();
  expect(page.sent).toEqual([{ type: 'window-place-result', operationId: 'identify', outcome: 'unavailable', placement: null }]);
  page.window.screenX = 50;
  page.window.screenY = 70;
  page.watchPlacement();
  page.watchPlacement();
  expect(page.sent).toHaveLength(2);
  expect(page.sent[1]).toMatchObject({ operationId: 'identify', outcome: 'ready', placement: { position: { x: 50, y: 70 } } });
  page.window.outerWidth += 10;
  page.command('confirm');
  expect(page.sent.at(-1)?.outcome).toBe('changed');
});

it('drops the pending first measurement when the daemon ends placement', () => {
  const page = coveredPage();
  page.window.outerHeight = 0;
  page.beginPlacement();
  page.command('identify');
  page.command('end');
  page.window.outerHeight = 500;
  page.watchPlacement();
  expect(page.sent).toHaveLength(1);
  expect(page.sent[0]?.outcome).toBe('unavailable');
  expect(page.document.title).toBe('Dashboard');
});
