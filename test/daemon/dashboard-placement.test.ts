import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import type WebSocket from 'ws';
import type { DashboardPlacement } from '../../src/daemon/dashboardLayout.js';
import { DashboardPlacementBatch, FILLED_RESULT, hasPlacementTarget } from '../../src/daemon/dashboardPlacement.js';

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
  const screen = { availLeft: -32000, availTop: -32000, availWidth: 1280, availHeight: 720 };
  const remote = { ...view, screenX: screen.availLeft, screenY: screen.availTop, screen, navigator: { platform: 'Win32' } };
  expect(frameBounds(remote)).toEqual({ x: -32000, y: -32000, width: 800, height: 500 });
  expect(frameBounds({ ...remote, screenX: -32800 })).toBeNull();
  for (const navigator of [{ platform: 'Linux' }, { platform: '' }, undefined]) {
    expect(frameBounds({ ...view, screen, outerWidth: 180, navigator })).toEqual({
      x: 0, y: 0, width: 180, height: 500,
    });
  }
});

it('uses just the title bar minimum when a Windows display has no known origin', () => {
  const context: Record<string, unknown> = {};
  runInNewContext(readFileSync('src/viewer/dashboard-layout.js', 'utf8'), context);
  const { frameBounds } = context['ShellPuppetDashboardLayout'] as { frameBounds: (view: object) => object | null };
  for (const screen of [null, { availWidth: 1280, availHeight: 750 }]) {
    const view = { screen, navigator: { platform: 'Win32' }, screenX: -900, screenY: 40, outerWidth: 200, outerHeight: 100 };
    expect(frameBounds(view)).toEqual({ x: -900, y: 40, width: 200, height: 100 });
    expect(frameBounds({ ...view, outerWidth: 199 })).toBeNull();
    expect(frameBounds({ ...view, outerHeight: 99 })).toBeNull();
  }
});

// Exercise the actual dashboard socket handlers without launching a browser.
// Leave the interval idle to model a covered document with throttled timers.
function coveredPage() {
  const sent: { type: string; outcome?: string; placement?: object | null }[] = [];
  const document = { hidden: true, title: 'Dashboard' };
  const screen = { width: 1600, height: 900, availLeft: 0, availTop: 0, availWidth: 1600, availHeight: 840 };
  const window = { screen, screenX: 50, screenY: 70, outerWidth: 800, outerHeight: 500, devicePixelRatio: 1,
    navigator: { platform: 'Win32' },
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

function replay(page: ReturnType<typeof coveredPage>, status: 'placed' | 'filled' | 'unchanged', displayOnly = false) {
  const owner = { pid: 31, executable: 'C:\\Browser\\app.exe', profile: 'D:\\isolated' };
  const here = { x: 0, y: 0, width: 1600, height: 840 };
  const there = { x: -1280, y: -100, width: 1280, height: 960 };
  const normal = { x: -1200, y: 0, width: 850, height: 550 };
  const fill = status === 'filled';
  const target = fill ? there : normal;
  const moves = vi.fn();
  const batch = new DashboardPlacementBatch({ live: () => [owner] }, {
    warm() {}, stop() {},
    request(request) {
      if (request.op === 'probe') return Promise.resolve({ areas: [here, there], windows: [
        { ...owner, handle: '101', title: request['title'], topLevel: true, maximised: false,
          bounds: { x: 50, y: 70, width: 800, height: 500 } },
      ] });
      if (request.op === 'place') moves(request['bounds']);
      return Promise.resolve({ status });
    },
  });
  const commands: string[] = [];
  const socket = { readyState: 1, OPEN: 1, send(text: string) {
    const frame = JSON.parse(text) as { op: string; operationId: string };
    commands.push(frame.op);
    page.placementCommand(frame);
    if (frame.op === 'end') return;
    batch.receive(socket, { ...page.sent.at(-1)!, operationId: frame.operationId });
  } } as unknown as WebSocket;
  const move = () => Object.assign(page.window, { screenX: target.x, screenY: target.y,
    outerWidth: target.width, outerHeight: target.height });
  function showTarget() {
    move();
    Object.assign(page.window.screen, { availLeft: there.x, availTop: there.y,
      availWidth: there.width, availHeight: there.height, width: there.width, height: there.height });
    page.window.devicePixelRatio = 1.25;
    page.watchPlacement();
  }
  page.beginPlacement();
  const record = vi.fn();
  const saved: DashboardPlacement = {
    position: displayOnly ? null : { x: target.x, y: target.y }, size: { width: target.width, height: target.height },
    state: fill ? 'maximised' : 'normal', normalBounds: displayOnly ? undefined : normal,
    display: { width: there.width, height: there.height, availWidth: there.width,
      availHeight: there.height, availLeft: there.x, availTop: there.y },
  };
  const result = batch.place(socket, saved, record);
  return { batch, result, record, commands, moves, normal, target, there, move, showTarget, saved };
}

it.each(['normal', 'filled', 'display', 'manual', 'back', 'incomplete', 'minimised'] as const)(
  'checks a late native move without moving twice (%s)', async scenario => {
    vi.useFakeTimers();
    const page = coveredPage();
    const fill = scenario === 'filled';
    const { batch, result, record, commands, moves, normal, target, there, move, showTarget } =
      replay(page, fill ? 'filled' : scenario === 'back' || scenario === 'minimised' ? 'unchanged' : 'placed');
    try {
      await vi.advanceTimersByTimeAsync(100);
      if (scenario === 'display') move();
      if (scenario === 'back') page.window.screenX += 40;
      if (scenario === 'incomplete' || scenario === 'minimised') page.window.outerWidth = 0;
      await vi.advanceTimersByTimeAsync(250);
      expect(record).not.toHaveBeenCalled();
      if (scenario === 'back') page.window.screenX -= 40;
      else if (scenario === 'minimised') page.window.outerWidth = 800;
      else showTarget();
      if (scenario === 'manual') page.window.screenX += 40;
      await vi.advanceTimersByTimeAsync(350);
      expect(moves).toHaveBeenCalledExactlyOnceWith(normal);
      expect(commands).toEqual(['identify', 'confirm', 'observe', 'observe', 'end']);
      expect(page.window.moveTo).not.toHaveBeenCalled();
      expect(page.window.resizeTo).not.toHaveBeenCalled();
      if (scenario === 'manual' || scenario === 'back' || scenario === 'minimised') {
        expect(await result).toMatch(/verify|changed/);
        expect(record).not.toHaveBeenCalled();
      } else {
        expect(await result).toBe(fill ? FILLED_RESULT : undefined);
        expect(record).toHaveBeenCalledOnce();
        expect(record.mock.calls[0]).toMatchObject([
          { display: { devicePixelRatio: 1.25 } }, { frame: target, normalBounds: normal, area: there, filled: fill },
        ]);
      }
    } finally { batch.stop(); vi.useRealTimers(); }
  });

it.runIf(process.platform === 'win32')('checks again when a maximised window with only a saved display settles late', async () => {
  vi.useFakeTimers();
  const page = coveredPage();
  const { batch, result, record, commands, moves, there, showTarget, saved } = replay(page, 'filled', true);
  try {
    expect(hasPlacementTarget(saved)).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    page.window.screenX = page.window.screenY = -25600;
    await vi.advanceTimersByTimeAsync(250);
    expect(record).not.toHaveBeenCalled();
    showTarget();
    await vi.advanceTimersByTimeAsync(350);
    const fitted = { x: -1040, y: 130, width: 800, height: 500 };
    expect(moves).toHaveBeenCalledExactlyOnceWith(fitted);
    expect(commands).toEqual(['identify', 'confirm', 'observe', 'observe', 'end']);
    expect(await result).toBe(FILLED_RESULT);
    expect(record.mock.calls[0]).toMatchObject([{}, { frame: there, normalBounds: fitted }]);
  } finally { batch.stop(); vi.useRealTimers(); }
});

it.each([['before the first reading', 100], ['between readings', 450]] as const)(
  'leaves a window put back %s where the person left it', async (_, at) => {
    vi.useFakeTimers();
    const page = coveredPage();
    const start = { ...page.window, screen: { ...page.window.screen } };
    const { batch, result, record, commands, moves, normal, showTarget } = replay(page, 'placed');
    try {
      await vi.advanceTimersByTimeAsync(at);
      expect(moves).toHaveBeenCalledExactlyOnceWith(normal);
      showTarget();
      Object.assign(page.window, start);
      page.watchPlacement();
      await vi.advanceTimersByTimeAsync(1_050 - at);
      expect(commands).toEqual(['identify', 'confirm', 'observe', 'observe', 'end']);
      expect(await result).toMatch(/Could not verify/);
      expect(record).not.toHaveBeenCalled();
      expect(page.window.moveTo).not.toHaveBeenCalled();
      expect(page.window.resizeTo).not.toHaveBeenCalled();
    } finally { batch.stop(); vi.useRealTimers(); }
  });

it('allows one browser fit after an ignored move when the work area rounds by a pixel at 125%', async () => {
  vi.useFakeTimers();
  const page = coveredPage();
  page.window.devicePixelRatio = 1.25;
  page.window.resizeTo.mockImplementation((width: number, height: number) =>
    Object.assign(page.window, { outerWidth: width, outerHeight: height }));
  page.window.moveTo.mockImplementation((x: number, y: number) =>
    Object.assign(page.window, { screenX: x, screenY: y }));
  const { batch, result, record, commands, moves, normal } = replay(page, 'unchanged');
  try {
    await vi.advanceTimersByTimeAsync(100);
    expect(moves).toHaveBeenCalledExactlyOnceWith(normal);
    page.window.screen.availWidth--;
    await vi.advanceTimersByTimeAsync(950);
    expect(commands).toEqual(['identify', 'confirm', 'observe', 'observe', 'fit', 'observe', 'end']);
    expect(await result).toMatch(/current display/);
    expect(page.window.moveTo).toHaveBeenCalledOnce();
    expect(page.window.resizeTo).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledOnce();
  } finally { batch.stop(); vi.useRealTimers(); }
});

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

it('leaves a window alone when a person resizes it below one pane during startup', () => {
  const page = coveredPage();
  page.beginPlacement();
  page.command('identify');
  page.window.outerWidth = 600;
  page.watchPlacement();
  page.window.outerWidth = 800;
  page.command('fit');
  expect(page.sent.at(-1)?.outcome).toBe('changed');
  expect(page.window.resizeTo).not.toHaveBeenCalled();
  expect(page.window.moveTo).not.toHaveBeenCalled();
});

it('reports a complete Windows frame when the screen has no origin or is missing', () => {
  const page = coveredPage();
  page.document.hidden = false;
  Object.assign(page.window.screen, { availLeft: undefined, availTop: undefined });
  page.reportPlacement();
  expect(page.sent[0]).toMatchObject({ placement: { size: { width: 800, height: 500 }, display: { width: 1600 } } });
  Object.assign(page.window, { screen: null });
  page.reportPlacement();
  expect(page.sent[1]).toMatchObject({ placement: { size: { width: 800, height: 500 }, display: null } });
});

it('reports the whole work area on a short display at 225% scaling', () => {
  const page = coveredPage();
  page.document.hidden = false;
  Object.assign(page.window.screen, { width: 853, height: 480, availWidth: 853, availHeight: 440 });
  Object.assign(page.window, { screenX: 0, screenY: 0, outerWidth: 853, outerHeight: 440, devicePixelRatio: 2.25 });
  page.reportPlacement();
  expect(page.sent[0]).toMatchObject({ type: 'window-placement', placement: {
    state: 'maximised', size: { width: 853, height: 440 },
  } });
});

it('answers the foreground challenge from a deliberately small dashboard', () => {
  const page = coveredPage();
  Object.assign(page.window, { outerWidth: 500, outerHeight: 300 });
  page.command('foreground');
  expect(page.sent[0]).toMatchObject({ outcome: 'ready', placement: {
    position: { x: 50, y: 70 }, size: { width: 500, height: 300 },
  } });
  page.command('release');
  expect(page.document.title).toBe('Dashboard');
});

it('withholds minimised readings even when the page reports a normal window', () => {
  const page = coveredPage();
  page.document.hidden = false;
  Object.assign(page.window, { screenX: -25600, screenY: -25600, outerWidth: 160, outerHeight: 28,
    devicePixelRatio: 1.25, matchMedia: (q: string) => ({ matches: q.includes('normal') }) });
  page.reportPlacement();
  Object.assign(page.window, { screenX: 0, screenY: 0, outerWidth: 177, outerHeight: 38 });
  page.reportPlacement();
  expect(page.sent).toEqual([]);
  Object.assign(page.window, { screenX: -100, outerWidth: 652, outerHeight: 446 });
  page.reportPlacement();
  expect(page.sent).toHaveLength(1);
});

it.each([-32000, -25600, -21333])('waits for the first usable frame after starting minimised at %i', coordinate => {
  const page = coveredPage();
  page.window.screenX = page.window.screenY = coordinate;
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
