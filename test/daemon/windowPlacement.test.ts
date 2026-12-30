import type WebSocket from 'ws';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { DashboardLayout, parseDashboardLayout } from '../../src/daemon/dashboardLayout.js';
import { DashboardPlacementBatch, hasPlacementTarget } from '../../src/daemon/dashboardPlacement.js';
import type { DashboardPlacement, WindowBounds } from '../../src/daemon/dashboardLayout.js';
import { closeBounds, fitWindow, provedWindow, targetArea, type WindowEvidence } from '../../src/daemon/windowPlacement.js';
import { WindowsPlacement } from '../../src/daemon/windowsPlacement.js';

const main = { x: 0, y: 40, width: 1600, height: 860 };
const left = { x: -1280, y: -300, width: 1280, height: 960 };
const first = { x: 50, y: 90, width: 900, height: 500 };
const target = { x: -1120, y: -220, width: 800, height: 600 };
function placement(b: WindowBounds, a: WindowBounds): DashboardPlacement {
  return { position: { x: b.x, y: b.y }, size: { width: b.width, height: b.height }, state: 'normal',
    display: { width: a.width, height: a.height, availWidth: a.width, availHeight: a.height, availLeft: a.x, availTop: a.y } };
}
const saved = placement(target, left);
const browser = { pid: 17, executable: 'C:\\Chrome\\chrome.exe', profile: 'D:\\Home path\\viewer-profile' };
const title = 'ShellPuppet-' + 'e'.repeat(32);
const evidence: WindowEvidence = { ...browser, title, handle: '10001', topLevel: true, maximised: false, bounds: first };

it('requires one top-level document, a live child, its executable and its exact parsed profile', () => {
  expect(provedWindow([evidence], [browser], title)).toBe(evidence);
  expect(provedWindow([evidence, evidence], [browser], title)).toBeUndefined();
  expect(provedWindow([evidence], [], title)).toBeUndefined();
  expect(provedWindow([{ ...evidence, title: 'Dashboard' }], [browser], 'Dashboard')).toBeUndefined();
  for (const change of [{ pid: 18 }, { title: title + 'x' }, { topLevel: false }, { executable: 'chrome.exe' },
    { profile: browser.profile + '-other' }, { profile: 'D:\\other' }, { executable: 'C:\\Edge\\msedge.exe' }]) {
    expect(provedWindow([{ ...evidence, ...change }], [browser], title)).toBeUndefined();
  }
});

it('maps negative origins and scale changes proportionally, with a reachable title on the nearest remaining screen', () => {
  expect(targetArea(saved, [main, left])).toEqual(left);
  expect(targetArea(saved, [])).toBeUndefined();
  expect(targetArea(saved, [main, { ...main, x: 1600 }])).toEqual(main);
  expect(fitWindow(saved, first, left)).toEqual(target);
  expect(fitWindow(saved, first, main)).toEqual({ x: 200, y: 112, width: 1000, height: 538 });
  expect(fitWindow({ ...saved, state: 'maximised', normalBounds: target }, first, left)).toEqual(target);
  expect(fitWindow({ position: { x: 5000, y: -900 }, display: null }, first, main)).toEqual({ ...first, x: 700, y: 40 });
  expect(fitWindow(placement({ ...target, width: 5000, height: 5000 }, left), first, main)).toEqual(main);
  expect(closeBounds(target, { ...target, height: 603 })).toBe(true);
  expect(closeBounds(target, { ...target, height: 605 })).toBe(false);
});

type Mode = 'native' | 'slow' | 'changed' | 'unproved' | 'failed' | 'scale' | 'ignored' | 'max' | 'background' | 'browser' | 'peer';
function fixture(mode: Mode, options: {
  missing?: number; peerMissing?: number; observation?: DashboardPlacement; silent?: string; unavailableFor?: number;
  moveReply?: object | null; areas?: WindowBounds[];
} = {}) {
  const steps: string[] = [];
  const titles: string[] = [];
  const requests: Record<string, unknown>[] = [];
  const helper = {
    warm() { steps.push('warm'); },
    async request(request: { op: string; [key: string]: unknown }) {
      requests.push(request);
      steps.push(request.op);
      if (request.op === 'prove') {
        if (mode === 'slow') await new Promise(resolve => setTimeout(resolve, 20_000));
        return { live: true };
      }
      if (request.op === 'peer') {
        if (options.peerMissing && options.peerMissing-- > 0) return { waiting: true };
        return { matched: true };
      }
      if (request.op === 'probe') {
        if (options.missing && options.missing-- > 0) return { waiting: true };
        const token = String(request['title']);
        titles.push(token);
        return { windows: [{ ...evidence, title: token, handle: String(10000 + titles.length),
          ...(mode === 'scale' ? { bounds: { ...first, width: 1800 } } : {}),
          ...(mode === 'unproved' ? { pid: 42 } : {}) }], areas: options.areas ?? [main, left],
          foreground: mode === 'peer' ? evidence.handle : '42' };
      }
      if (options.moveReply !== undefined) return options.moveReply;
      if (mode === 'ignored') return { status: 'unchanged' };
      return { status: mode === 'failed' ? 'unavailable' : mode === 'background' ? 'filled' : 'placed' };
    },
    stop() { steps.push('stop'); },
  };
  const batch = new DashboardPlacementBatch({ live: () => [browser] }, mode === 'browser' ? null : helper);
  const document = () => {
    let fitted: WindowBounds | undefined;
    const socket = { readyState: 1, OPEN: 1, send(data: string) {
      const msg = JSON.parse(data) as { op: string; operationId: string; bounds?: WindowBounds };
      steps.push(msg.op);
      if (msg.op === 'end' || msg.op === 'release' || msg.op === options.silent) return;
      if (msg.op === 'fit') fitted = msg.bounds;
      const measured = msg.op === 'observe' && options.observation ? options.observation :
        msg.op === 'observe' && fitted ? placement(fitted, main) :
        msg.op === 'observe' && mode === 'background' ? placement(left, left) :
        msg.op === 'observe' && (mode === 'max' || (mode === 'peer' && titles.length > 1))
          ? { ...placement(left, left), state: 'maximised' } :
        msg.op === 'observe' && mode !== 'ignored' ? saved : placement(first, main);
      const response = { operationId: msg.operationId, outcome: mode === 'changed' && msg.op === 'confirm' ? 'changed' : 'ready',
        placement: measured };
      batch.receive({} as WebSocket, { ...response, outcome: 'changed' });
      batch.receive(socket, { ...response, operationId: 'old', outcome: 'changed' });
      if (msg.op === 'identify' && options.unavailableFor !== undefined) {
        batch.receive(socket, { operationId: msg.operationId, outcome: 'unavailable', placement: null });
        setTimeout(() => batch.receive(socket, response), options.unavailableFor);
      } else batch.receive(socket, response);
    } } as unknown as WebSocket;
    return socket;
  };
  return { batch, socket: document(), document, steps, titles, requests };
}

it('overlaps a slow first proof with registration and never queries the shared PID again', async () => {
  vi.useFakeTimers();
  const { batch, socket, document, steps, titles, requests } = fixture('slow');
  try {
    batch.warm();
    batch.prime(browser.pid);
    const result = batch.place(socket, saved);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(steps).toEqual(['warm', 'prove', 'identify']);
    await vi.advanceTimersByTimeAsync(351);
    expect(await result).toBeUndefined();
    batch.prime(99); // A later Chromium forwarder, not the window owner.
    const second = batch.place(document(), saved);
    await vi.advanceTimersByTimeAsync(350);
    expect(await second).toBeUndefined();
    expect(new Set(titles).size).toBe(2);
    expect(requests[2]).toMatchObject({ handle: evidence.handle, bounds: target, maximise: false });
    const sequence = ['identify', 'probe', 'confirm', 'place', 'observe', 'end'];
    expect(steps).toEqual(['warm', 'prove', ...sequence, ...sequence]);
  } finally { batch.stop(); vi.useRealTimers(); }
});

it.each(['identify', 'confirm', 'fit', 'observe'])('reports a missing %s reply without claiming a window change', async silent => {
  vi.useFakeTimers();
  const { batch, socket, steps } = fixture(silent === 'fit' ? 'browser' : 'native', { silent });
  try {
    const observed = vi.fn();
    const outcome = batch.place(socket, saved, observed);
    await vi.advanceTimersByTimeAsync(3_350);
    expect(await outcome).toBe('The dashboard did not answer the placement request.');
    expect(steps.at(-1)).toBe('end');
    expect(observed).not.toHaveBeenCalled();
    if (silent !== 'observe') expect(steps).not.toContain('place');
  } finally { batch.stop(); vi.useRealTimers(); }
});

it('reports cancellation if replay stops before the reply deadline', async () => {
  const { batch, socket, steps } = fixture('native', { silent: 'identify' });
  const outcome = batch.place(socket, saved);
  batch.stop();
  expect(await outcome).toBe('Dashboard placement was cancelled.');
  expect(steps).toEqual(['prove', 'identify', 'stop', 'end']);
});

it('keeps the saved place when the first frame is still unusable at three seconds', async () => {
  vi.useFakeTimers();
  const { batch, socket, steps } = fixture('native', { unavailableFor: 3_001 });
  try {
    const layout = new DashboardLayout(randomUUID());
    layout.register('w-one', 1);
    layout.observe('w-one', saved, 2);
    const before = layout.save(true, () => undefined, 3).windows;
    const outcome = batch.place(socket, saved, observed => layout.observe('w-one', observed, 4));
    await vi.advanceTimersByTimeAsync(2_999);
    expect(batch.busy(socket)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toBe('The dashboard could not report its initial position and size. Its saved place is kept for the next restart.');
    await vi.advanceTimersByTimeAsync(1);
    expect(steps).toEqual(['prove', 'identify', 'end']);
    expect(layout.save(true, () => undefined, 5).windows).toEqual(before);
  } finally { batch.stop(); vi.useRealTimers(); }
});

it('continues once if the first usable frame arrives just inside the original deadline', async () => {
  vi.useFakeTimers();
  const { batch, socket, steps } = fixture('native', { unavailableFor: 2_999 });
  try {
    const outcome = batch.place(socket, saved);
    await vi.advanceTimersByTimeAsync(2_998);
    expect(steps).toEqual(['prove', 'identify']);
    await vi.advanceTimersByTimeAsync(351);
    expect(await outcome).toBeUndefined();
    expect(steps).toEqual(['prove', 'identify', 'probe', 'confirm', 'place', 'observe', 'end']);
  } finally { batch.stop(); vi.useRealTimers(); }
});

it('never sends a move after a manual change, including the browser fallback', async () => {
  const { batch, socket, steps } = fixture('changed');
  expect(await batch.place(socket, saved)).toBe('Placement cancelled because the window changed.');
  expect(steps).toEqual(['prove', 'identify', 'probe', 'confirm', 'end']);
});

it('reports current-screen fallback for a missing desktop, failed proof, scale mismatch or ignored placement', async () => {
  for (const mode of ['browser', 'unproved', 'scale', 'failed', 'ignored'] as const) {
    const { batch, socket, steps } = fixture(mode);
    expect(await batch.place(socket, saved)).toMatch(/current display/);
    expect(steps.filter(step => step === 'fit')).toHaveLength(1);
    if (mode === 'unproved' || mode === 'scale') expect(steps).not.toContain('place');
  }
});

const maximised = { ...placement(left, left), state: 'maximised' as const, normalBounds: target };

it.runIf(process.platform === 'win32').each(['changed', 'unverified'])(
  'fits a usable window on its saved display before a maximise that returns %s', async status => {
    const { batch, socket, requests, steps } = fixture('max', { moveReply: { status } });
    const record = vi.fn();
    const result = await batch.place(socket, {
      ...maximised, normalBounds: { x: -25600, y: -25600, width: 160, height: 28 },
    }, record);
    expect(requests.at(-1)).toMatchObject({ op: 'place', maximise: true,
      bounds: { x: -1090, y: -70, width: first.width, height: first.height } });
    expect(result).toMatch(status === 'changed' ? /cancelled/ : /verify/);
    expect(steps).toEqual(['prove', 'identify', 'probe', 'confirm', 'place', 'end']);
    expect(record).not.toHaveBeenCalled();
  });

it('keeps a deliberately small window in place across a save, read and restore', () => {
  const bounds = { ...target, width: 500, height: 300 };
  const normal = { ...placement(bounds, left), normalBounds: bounds };
  const layout = new DashboardLayout(randomUUID());
  layout.register('w-one', 1);
  const record = layout.save(true, () => undefined, 2);
  record.windows[0]!.placement = normal;
  const parsed = parseDashboardLayout(JSON.stringify(record)).windows[0]!.placement!;
  expect(parsed).toStrictEqual(normal);
  expect(fitWindow(parsed, first, left)).toEqual(bounds);
  expect(fitWindow({ ...maximised, normalBounds: bounds }, first, left)).toEqual(bounds);
  expect(layout.observe('w-one', normal, 3)).toBe(true);
  expect(layout.save(true, () => undefined, 4).windows[0]!.placement).toEqual(normal);
});

it('fits a saved frame with no display origin onto the current display', () => {
  for (const display of [null, { width: 1280, height: 960, availWidth: 1280, availHeight: 960 }]) {
    expect(fitWindow({ ...saved, display }, first, left)).toEqual(target);
    expect(fitWindow({ ...maximised, display }, first, main)).toEqual({ ...target, x: main.x, y: main.y });
  }
});

it('fits normal bounds from a different display before maximising', () => {
  const moved = { ...placement(main, main), state: 'maximised' as const, normalBounds: target };
  expect(fitWindow(moved, first, main)).toEqual({ ...target, x: main.x, y: main.y });
});

it.runIf(process.platform === 'win32').each([null, { width: 1280, height: 960, availWidth: 1280, availHeight: 960 }])(
  'attempts maximisation on the opening display without saved rectangles or an origin (%j)', async display => {
    const repaired = { position: null, display, state: 'maximised' as const };
    expect.soft(hasPlacementTarget(repaired)).toBe(true);
    expect(hasPlacementTarget({ ...repaired, state: 'normal' })).toBe(false);
    const observation = { ...placement(main, main), state: 'maximised' as const };
    const { batch, socket, requests, steps } = fixture('max', { observation, areas: [left, main] });
    const record = vi.fn();
    const result = await batch.place(socket, repaired, record);
    const bounds = { ...first, x: 350, y: 220 };
    expect(requests.at(-1)).toMatchObject({ op: 'place', bounds, maximise: true });
    expect(steps).toEqual(['prove', 'identify', 'probe', 'confirm', 'place', 'observe', 'end']);
    expect(result).toBeUndefined();
    expect(record.mock.calls[0]).toMatchObject([observation, { area: main, normalBounds: bounds }]);
  });

it.runIf(process.platform === 'win32')('uses the saved display after removing the frame of a minimised normal window', () => {
  const repaired = { position: null, display: saved.display, state: 'normal' as const };
  expect(hasPlacementTarget(repaired)).toBe(true);
  expect(targetArea(repaired, [main, left])).toEqual(left);
  expect(fitWindow(repaired, first, left)).toEqual({ ...first, x: -1090, y: -70 });
  expect(fitWindow({ ...repaired, normalBounds: target }, first, left)).toEqual(target);
});

it.runIf(process.platform === 'win32')('uses the pane minimum only when a saved size is unavailable', () => {
  const small = { x: -900, y: 50, width: 900, height: 600 };
  const tiny = { x: 0, y: 40, width: 177, height: 38 };
  expect(fitWindow(maximised, first, small)).toMatchObject({ width: 563, height: 375 });
  expect(fitWindow({ ...maximised, normalBounds: undefined }, tiny, small)).toEqual({
    x: -776, y: 127, width: 652, height: 446,
  });
  const narrow = { ...small, width: 600, height: 400 };
  expect(fitWindow(placement(tiny, main), tiny, narrow)).toEqual(narrow);
});

it.each([null, {}, { status: 'unverified' }])('does not risk a second move after a native reply of %j', async moveReply => {
  vi.useFakeTimers();
  const { batch, socket, steps } = fixture('max', { moveReply });
  try {
    const record = vi.fn();
    const result = batch.place(socket, maximised, record);
    await vi.advanceTimersByTimeAsync(1_050);
    expect(steps).toEqual(['prove', 'identify', 'probe', 'confirm', 'place', 'end']);
    expect(await result).toMatch(/Could not verify/);
    expect(record).not.toHaveBeenCalled();
  } finally { batch.stop(); vi.useRealTimers(); }
});

it.each([
  ['a normal window reporting maximised', 'native', saved, { ...saved, state: 'maximised' }],
  ['a maximised window reporting normal', 'max', maximised, placement(left, left)],
  ['a maximised frame short of the right edge', 'max', maximised,
    { ...maximised, size: { width: left.width - 4, height: left.height } }],
  ['a partial work area fill', 'background', maximised, saved],
  ['a fill for a normal window', 'background', saved, placement(left, left)],
  ['an ignored move of a saved maximised window', 'ignored', maximised, placement(first, main)],
  ['a change of state alone', 'ignored', saved, { ...placement(first, main), state: 'maximised' }],
  ['a change of work area alone', 'ignored', saved, placement(first, { ...main, width: main.width - 4 })],
  ['a missing work area', 'ignored', saved, { ...placement(first, main), display: null }],
  ['a one-pixel window move', 'ignored', saved, placement({ ...first, x: first.x + 1 }, main)],
] as const)('neither records nor retries %s', async (_, mode, wanted, observation) => {
  vi.useFakeTimers();
  const { batch, socket, steps } = fixture(mode, { observation });
  try {
    const record = vi.fn();
    const result = batch.place(socket, wanted, record);
    await vi.advanceTimersByTimeAsync(1_050);
    expect(steps).toEqual(['prove', 'identify', 'probe', 'confirm', 'place', 'observe', 'observe', 'end']);
    expect(await result).toMatch(/Could not verify/);
    expect(record).not.toHaveBeenCalled();
  } finally { batch.stop(); vi.useRealTimers(); }
});

it('waits for each native title before confirmation, without repeating a proof, challenge or move', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  const { batch, socket, document, steps, requests } = fixture('peer', { missing: 2, peerMissing: 3 });
  try {
    const one = batch.place(socket, saved);
    await vi.advanceTimersByTimeAsync(199);
    expect(steps).toEqual(['prove', 'identify', 'probe', 'probe']);
    await vi.advanceTimersByTimeAsync(351);
    expect(await one).toBeUndefined();
    const two = batch.place(document(), maximised);
    await vi.advanceTimersByTimeAsync(299);
    expect(steps.slice(-6)).toEqual(['identify', 'probe', 'foreground', 'peer', 'peer', 'peer']);
    await vi.advanceTimersByTimeAsync(351);
    expect(await two).toBeUndefined();
    expect(steps.slice(-6)).toEqual(['peer', 'confirm', 'place', 'observe', 'release', 'end']);
    expect(steps.filter(op => op === 'prove')).toHaveLength(1);
    expect(steps.filter(op => op === 'place')).toHaveLength(2);
    expect(requests.at(-1)!['peer']).toMatchObject({ handle: evidence.handle, pid: browser.pid });
  } finally { batch.stop(); vi.useRealTimers(); }
});

it('stops after two seconds without a title and never authorises an absent peer', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  const targetMissing = fixture('native', { missing: 100 });
  const peerMissing = fixture('peer', { peerMissing: 100 });
  try {
    const firstAttempt = targetMissing.batch.place(targetMissing.socket, saved);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(targetMissing.steps).not.toContain('fit');
    await vi.advanceTimersByTimeAsync(351);
    expect(await firstAttempt).toMatch(/current display/);
    expect(targetMissing.steps).not.toContain('place');
    expect(targetMissing.steps.filter(op => op === 'probe')).toHaveLength(21);
    const seed = peerMissing.batch.place(peerMissing.socket, saved);
    await vi.advanceTimersByTimeAsync(350);
    await seed;
    const secondAttempt = peerMissing.batch.place(peerMissing.document(), maximised);
    await vi.advanceTimersByTimeAsync(2_350);
    await secondAttempt;
    expect(peerMissing.steps.filter(op => op === 'peer')).toHaveLength(21);
    expect(peerMissing.requests.at(-1)).toMatchObject({ op: 'place', peer: undefined });
    expect(peerMissing.steps.slice(-2)).toEqual(['release', 'end']);
  } finally { targetMissing.batch.stop(); peerMissing.batch.stop(); vi.useRealTimers(); }
});

it('rechecks the foreground dashboard with a fresh proof before sharing focus', async () => {
  const { batch, socket, document, steps, titles, requests } = fixture('peer');
  expect(await batch.place(socket, saved)).toBeUndefined();
  expect(await batch.place(document(), maximised)).toBeUndefined();
  expect(steps).toContain('foreground');
  expect(steps).toContain('release');
  const peer = requests.at(-1)!['peer'] as { title: string };
  expect(peer).toMatchObject({ handle: evidence.handle, pid: browser.pid });
  expect(peer.title).toMatch(/^ShellPuppet-[a-f0-9]{32}$/);
  expect(titles).not.toContain(peer.title);
});

it('restores normal bounds before maximising a foreground target', async () => {
  const { batch, socket, requests } = fixture('max');
  expect(await batch.place(socket, maximised)).toBeUndefined();
  expect(requests.at(-1)).toMatchObject({ bounds: target, maximise: true, peer: undefined });
});

it('keeps the normal rectangle through a work-area fill, a normal page report and another clean stop', async () => {
  const { batch, socket, requests } = fixture('background');
  const layout = new DashboardLayout(randomUUID());
  layout.register('w-one', 1);
  layout.observe('w-one', saved, 1);
  const outcome = await batch.place(socket, maximised, (observed, check) => layout.observe('w-one', observed, 2, check));
  expect(outcome).toBe('Fills the screen. Not maximised, to keep the keyboard where you are working.');
  expect(requests.at(-1)!['peer']).toBeUndefined();
  // The browser can explicitly say normal, even for a frame filling the work area.
  layout.observe('w-one', placement(left, left), 3);
  const record = parseDashboardLayout(JSON.stringify(layout.save(true, () => undefined, 4)));
  expect(record.windows[0]?.placement).toMatchObject({ state: 'maximised', normalBounds: target });
  layout.observe('w-one', placement(first, main), 5);
  expect(layout.save(true, () => undefined, 6).windows[0]?.placement).toMatchObject({ state: 'normal', normalBounds: first });
});

it.each(['native', 'max', 'background'] as const)('records a covered %s window across two successive restarts', async mode => {
  const start = new DashboardLayout(randomUUID());
  start.register('w-two', 1);
  start.observe('w-two', saved, 1);
  if (mode !== 'native') start.observe('w-two', maximised, 2);
  let record = start.save(true, () => undefined, 3);
  const rounded = { ...target, width: target.width + 2, height: target.height + 1 };
  for (const now of [10_110, 20_220]) {
    const layout = new DashboardLayout(randomUUID());
    layout.restore(parseDashboardLayout(JSON.stringify(record)));
    layout.register('w-two', now);
    const before = layout.read().windows[0]!.placement!;
    const { batch, socket, requests } = fixture(mode, mode === 'native' ? { observation: placement(rounded, left) } : {});
    const outcome = await batch.place(socket, before, (observed, check) => layout.observe('w-two', observed, now, check));
    expect(outcome).toBe(mode === 'background' ? 'Fills the screen. Not maximised, to keep the keyboard where you are working.' : undefined);
    expect(requests.at(-1)).toMatchObject({ op: 'place', bounds: before.normalBounds, maximise: mode !== 'native' });
    batch.stop();
    // There is no visible page report. Only the checked result can refresh the timestamp.
    const actual = mode === 'native' ? { ...placement(rounded, left), normalBounds: target } : maximised;
    expect(layout.read().windows[0]).toMatchObject({ placement: actual, placementObservedAt: new Date(now).toISOString() });
    layout.observe('w-two', { position: { x: 0, y: 0 }, display: null }, now + 1);
    record = parseDashboardLayout(JSON.stringify(layout.save(true, () => undefined, now + 2)));
    expect(record.windows[0]).toMatchObject({ placement: before, placementObservedAt: new Date(now).toISOString() });
  }
});

it.each(['native', 'browser', 'max', 'background'] as const)(
  'keeps the %s target through ten rounded restores and accepts a two-pixel edit', async mode => {
    vi.useFakeTimers();
    try {
      const area = mode === 'browser' ? main : left;
      const normal = mode === 'browser' ? { ...first, x: 200 } : target;
      const full = mode === 'max' || mode === 'background';
      const wanted = full ? area : normal;
      const original = full ? maximised : { ...placement(normal, area), normalBounds: normal };
      const start = new DashboardLayout(randomUUID());
      start.register('w-one', 0);
      start.observe('w-one', original, 0);
      let record = start.save(true, () => undefined, 1);
      for (let cycle = 0; cycle < 10; cycle++) {
        const layout = new DashboardLayout(randomUUID());
        layout.restore(parseDashboardLayout(JSON.stringify(record)));
        layout.register('w-one', 1);
        const before = layout.read().windows[0]!.placement!;
        const extra = cycle % 3 + 1;
        const rounded = { x: wanted.x - extra, y: wanted.y - extra,
          width: wanted.width + extra, height: wanted.height + extra };
        const observation = placement(rounded, area);
        if (mode === 'max') observation.state = 'maximised';
        const { batch, socket, requests, steps } = fixture(mode, { observation });
        const placing = batch.place(socket, before, (value, check) => layout.observe('w-one', value, 2, check));
        await vi.advanceTimersByTimeAsync(350);
        expect(await placing).toBe(mode === 'browser' ? 'Used browser placement on the current display.' :
          mode === 'background' ? 'Fills the screen. Not maximised, to keep the keyboard where you are working.' : undefined);
        if (mode === 'browser') expect(steps).toContain('fit');
        else expect(requests.at(-1)).toMatchObject({ op: 'place', bounds: normal, maximise: full });
        batch.stop();

        // The visible page sends the same physical frame again on completion.
        layout.observe('w-one', observation, 3);
        expect(layout.read().windows[0]).toMatchObject({ placementObservedAt: new Date(3).toISOString(),
          placement: { ...observation, state: original.state, normalBounds: normal } });
        // At 125% the same work area can be rounded differently by the two page readings.
        const display = { ...observation.display!, availLeft: area.x - 1, availTop: area.y + 1,
          availWidth: area.width + 1, availHeight: area.height - 1 };
        layout.observe('w-one', { ...observation, display }, 4);
        record = layout.save(true, () => undefined, 4);
        expect(record.windows[0]!.placement).toEqual(original);

        if (cycle === 9) {
          // A resize alone or a move alone is enough, even within the initial tolerance.
          const edited = mode === 'native' ? { ...rounded, width: rounded.width - 2 } :
            mode === 'browser' ? { ...rounded, x: rounded.x + 2 } :
              { x: rounded.x + 2, y: rounded.y + 2, width: rounded.width - 2, height: rounded.height - 2 };
          layout.observe('w-one', placement(edited, area), 5);
          const next = parseDashboardLayout(JSON.stringify(layout.save(true, () => undefined, 6)));
          expect(next.windows[0]!.placement).toEqual({ ...placement(edited, area), normalBounds: edited });
          expect(fitWindow(next.windows[0]!.placement!, first, area)).toEqual(edited);
        }
      }
    } finally { vi.useRealTimers(); }
  });

it('takes normal bounds from a restored window that returns to normal at the same size', () => {
  const layout = new DashboardLayout(randomUUID());
  layout.register('w-one', 1);
  layout.observe('w-one', maximised, 1);
  layout.observe('w-one', { ...placement(left, left), state: 'maximised' }, 2,
    { frame: left, normalBounds: target, area: left });
  layout.observe('w-one', placement(left, left), 3);
  const record = parseDashboardLayout(JSON.stringify(layout.save(true, () => undefined, 4)));
  expect(record.windows[0]!.placement).toEqual({ ...placement(left, left), normalBounds: left });
});

it('compares the original page state of a filled window even after identical reports', () => {
  const layout = new DashboardLayout(randomUUID());
  layout.register('w-one', 1);
  const rounded = { ...left, width: left.width + 2 };
  const report = placement(rounded, left);
  layout.observe('w-one', report, 2, { frame: left, normalBounds: target, area: left, filled: true });
  for (let at = 3; at <= 5; at++) {
    layout.observe('w-one', report, at);
    expect(layout.save(true, () => undefined, at).windows[0]!.placement).toEqual(maximised);
  }
  layout.observe('w-one', { ...report, state: 'maximised' }, 6);
  expect(layout.save(true, () => undefined, 7).windows[0]!.placement).toEqual({
    ...report, state: 'maximised', normalBounds: target,
  });
});

it.each([
  { availLeft: 1600 }, { availTop: -260 }, { availWidth: 1220 }, { availHeight: 918 },
  { left: -1200 }, { top: -270 }, { width: 1370 }, { height: 1000 },
])('remeasures the same frame when the display changes by %j', change => {
  const layout = new DashboardLayout(randomUUID());
  layout.register('w-one', 1);
  layout.observe('w-one', saved, 1);
  const rounded = { ...target, width: target.width + 2 };
  const display = { ...saved.display!, left: left.x, top: left.y };
  const report = { ...placement(rounded, left), display };
  layout.observe('w-one', report, 2, { frame: target, normalBounds: target, area: left });
  const moved = { ...report, display: { ...display, ...change } };
  layout.observe('w-one', moved, 3);
  const record = parseDashboardLayout(JSON.stringify(layout.save(true, () => undefined, 4)));
  expect(record.windows[0]!.placement).toEqual({ ...moved, normalBounds: rounded });
});

it('learns a display origin reported after permission without discarding the checked frame', () => {
  const layout = new DashboardLayout(randomUUID());
  layout.register('w-one', 1);
  const rounded = { ...target, width: target.width + 2 };
  const report = placement(rounded, left);
  layout.observe('w-one', report, 2, { frame: target, normalBounds: target, area: left });
  const display = { ...report.display!, left: left.x, top: left.y };
  layout.observe('w-one', { ...report, display }, 3);
  layout.observe('w-one', report, 4);
  expect(layout.save(true, () => undefined, 5).windows[0]!.placement).toEqual({ ...saved, normalBounds: target });
  layout.observe('w-one', { ...report, display: { ...display, top: 0 } }, 6);
  expect(layout.save(true, () => undefined, 7).windows[0]!.placement!.normalBounds).toEqual(rounded);
});

it('bounds display rounding from the check and ignores changes in descriptive fields', () => {
  const layout = new DashboardLayout(randomUUID());
  layout.register('w-one', 1);
  const rounded = { ...target, width: target.width + 2 };
  const display = { ...saved.display!, left: left.x, top: left.y, devicePixelRatio: 1.25 };
  const report = { ...placement(rounded, left), display };
  layout.observe('w-one', report, 2, { frame: target, normalBounds: target, area: left });
  const details = { ...display, left: left.x - 1, top: left.y + 1, width: left.width + 1, height: left.height - 1,
    availLeft: left.x + 1, availTop: left.y - 1, availWidth: left.width - 1, availHeight: left.height + 1,
    label: 'Desk', isPrimary: true, isInternal: false, devicePixelRatio: 1.5 };
  layout.observe('w-one', { ...report, display: details, normalBounds: first }, 3);
  expect(layout.save(true, () => undefined, 4).windows[0]!.placement).toEqual({
    ...saved, normalBounds: target, display: { ...details, ...saved.display!, width: details.width, height: details.height },
  });
  const changed = { ...report, display: { ...details, availWidth: left.width - 2 } };
  layout.observe('w-one', changed, 5);
  expect(layout.save(true, () => undefined, 6).windows[0]!.placement).toEqual({ ...changed, normalBounds: rounded });
});

it('keeps the fitting area when the page rounds the display and preserves normal bounds on maximisation', async () => {
  const layout = new DashboardLayout(randomUUID());
  layout.register('w-one', 1);
  layout.observe('w-one', saved, 1);
  const observation = placement({ ...target, width: target.width + 2 }, left);
  observation.display!.availWidth -= 2;
  const { batch, socket } = fixture('native', { observation });
  await batch.place(socket, saved, (value, check) => layout.observe('w-one', value, 2, check));
  batch.stop();
  layout.observe('w-one', observation, 3);
  expect(layout.read().windows[0]!.placement).toMatchObject(observation);
  const next = layout.save(true, () => undefined, 4).windows[0]!.placement!;
  expect(next).toEqual({ ...saved, normalBounds: target });
  expect(fitWindow(next, first, left)).toEqual(target);

  layout.observe('w-one', { ...placement(left, left), state: 'maximised' }, 5);
  expect(layout.save(true, () => undefined, 6).windows[0]!.placement).toEqual(maximised);
});

it('keeps a covered fallback target for the next restart until a visible report confirms the change', async () => {
  for (const wanted of [saved, maximised]) {
    const layout = new DashboardLayout(randomUUID());
    layout.register('w-two', 1);
    layout.observe('w-two', wanted, 1);
    const before = layout.save(true, () => undefined, 1);
    const { batch, socket } = fixture('browser');
    await batch.place(socket, wanted, (observed, check) => layout.observe('w-two', observed, 2, check));
    const actual = placement(fitWindow(wanted, first, main), main);
    expect(layout.read().windows[0]).toMatchObject({ placement: actual, placementObservedAt: new Date(2).toISOString() });
    layout.observe('w-two', { position: null, display: null }, 3);
    expect(layout.save(true, () => undefined, 4).windows).toEqual(before.windows);
    layout.observe('w-two', actual, 5);
    expect(layout.save(true, () => undefined, 6).windows[0]).toMatchObject({
      placement: actual, placementObservedAt: new Date(5).toISOString(),
    });
  }
});

it('does not record an incomplete or mismatched answer as a verified move', async () => {
  for (const observation of [{ position: null, display: null }, { ...saved, display: placement(first, main).display },
    placement({ ...target, x: 0 }, left), { ...saved, size: { width: 0, height: 0 } }]) {
    const { batch, socket } = fixture('native', { observation });
    const record = vi.fn();
    expect(await batch.place(socket, saved, record)).toMatch(/verify/);
    expect(record).not.toHaveBeenCalled();
  }
});

it.runIf(process.platform === 'win32')('pins a real child through the first query, caches it and rejects the exited process', async () => {
  const helper = new WindowsPlacement();
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()', '--', '--user-data-dir=' + process.cwd()],
    { windowsHide: true, shell: false });
  try {
    const proof = { op: 'prove', pid: child.pid };
    expect(await helper.request(proof)).toEqual({ live: true, cached: false });
    expect(await helper.request(proof)).toEqual({ live: true, cached: true });
    expect(await helper.request({ op: 'probe', title, pids: [child.pid] })).toEqual({ waiting: true });
    expect(await helper.request({ op: 'peer', title, handle: evidence.handle })).toEqual({ waiting: true });
    const exit = once(child, 'exit');
    child.stdin.end();
    await exit;
    expect(await helper.request(proof)).toEqual({ live: false, cached: true });
  } finally {
    helper.stop();
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}, 55_000);
