import { afterEach, beforeAll, expect, it } from 'vitest';
import { captureDashboard } from './dashboardCapture.js';
import { reloadDashboard } from './dashboardReload.js';
import { findBrowser } from '../../src/daemon/viewerLauncher.js';
import { api, startTestDaemon } from './helpers.js';
import type { TestDaemon } from './helpers.js';

let browser: string | null = null;
let daemon: TestDaemon | null = null;
beforeAll(async () => { browser = await findBrowser(); }, 60_000);
afterEach(async () => { await daemon?.stop(); daemon = null; }, 120_000);

/** Wait for both Focus panes to acknowledge their takes and for resize traffic to go quiet. */
async function settleFocusGrid(evaluate: (expression: string) => Promise<unknown>, quietMs = 700, limitMs = 20_000) {
  const deadline = Date.now() + limitMs;
  let previous = '';
  let quietSince = Date.now();
  while (Date.now() < deadline) {
    const state = await evaluate(`(() => {
      const panes = [...document.querySelectorAll('#panes .pane')].map(pane => ({
        id: pane.dataset.session, label: pane.querySelector('.pane-size')?.textContent,
      }));
      const frames = window.__resizes.map(({ url, frame }) => ({ url, frame }));
      return { layout: document.getElementById('panes').dataset.layout,
        mainId: document.querySelector('#main-pane .pane')?.dataset.session, panes, frames };
    })()`) as { layout: string; mainId?: string; panes: { id: string; label?: string }[];
      frames: { url: string; frame: { cols: number; rows: number; take?: boolean } }[] };
    const signature = JSON.stringify(state);
    if (signature !== previous) { previous = signature; quietSince = Date.now(); }
    const settled = state.layout === 'focus' && state.panes.length === 2 &&
      state.panes.some(pane => pane.id === state.mainId) &&
      state.panes.every(pane => {
        const latest = state.frames.filter(({ url, frame }) => frame.take === true &&
          url.includes(`/sessions/${encodeURIComponent(pane.id)}/stream`)).at(-1);
        return latest !== undefined && pane.label === `${latest.frame.cols}×${latest.frame.rows}`;
      });
    if (settled && Date.now() - quietSince >= quietMs) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Focus pane grids did not settle within ${String(limitMs)} ms: ${previous}`);
}

/** Let the initial five pane takes finish before measuring traffic caused by a drag. */
async function settleGrid(evaluate: (expression: string) => Promise<unknown>, limitMs = 20_000) {
  const deadline = Date.now() + limitMs;
  let last: unknown;
  while (Date.now() < deadline) {
    const state = await evaluate(`(() => {
      const d = window.__dashboardDiagnostics;
      const panes = [...document.querySelectorAll('#panes .pane')].map(pane => {
        const stream = d.streams.filter(entry => entry.url.includes('/sessions/' + pane.dataset.session + '/stream')).at(-1);
        const geometry = stream?.geometry.at(-1);
        return { label: pane.querySelector('.pane-size')?.textContent, geometry };
      });
      return { layout: document.getElementById('panes').dataset.layout, panes,
        pendingFrames: d.pendingFrames, pendingAnimationFrames: d.pendingAnimationFrames };
    })()`) as { layout: string; panes: { label?: string; geometry?: { cols: number; rows: number; control: string } }[];
      pendingFrames: number; pendingAnimationFrames: number };
    last = state;
    if (state.layout === 'grid' && state.panes.length === 5 && state.pendingFrames === 0 &&
        state.pendingAnimationFrames === 0 && state.panes.every(pane => pane.geometry?.control === 'yours' &&
          pane.label === `${pane.geometry.cols}×${pane.geometry.rows}`)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Grid pane fits did not settle within ${String(limitMs)} ms: ${JSON.stringify(last)}`);
}

type Interaction = NonNullable<Parameters<typeof captureDashboard>[0]['interact']>;
type InteractionFacts = { step: string; error?: string; lostContext?: boolean };

async function exercise(count: number, interact: Interaction, facts?: InteractionFacts) {
  const urls: string[] = [];
  daemon = await startTestDaemon({
    launcher: (url) => { urls.push(url); return Promise.resolve({ launched: true, mode: 'isolated-app', browser: 'mock' }); },
    idleCheckIntervalMs: 600_000,
  });
  for (let index = 0; index < count; index++) {
    expect((await api(daemon.port, daemon.token, '/sessions', { body: {
      command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], shell: false,
      openViewer: false, cols: 100, rows: 30,
    } })).status).toBe(200);
  }
  expect((await api(daemon.port, daemon.token, '/dashboard/open', { method: 'POST', body: {} })).status).toBe(200);
  return captureDashboard({ browser: browser!, viewerUrl: urls.at(-1)!, width: 2200, height: 1300,
    drive: true, timeoutMs: 120_000, probeOnly: true,
    beforeNavigateScript: `(() => {
      window.__resizes = [];
      window.__delayFocusMainTake = false;
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function(data) {
        if (typeof data === 'string' && data.includes('"type":"resize"')) {
          const frame = JSON.parse(data);
          const mainId = document.querySelector('#main-pane .pane')?.dataset.session;
          if (window.__delayFocusMainTake && frame.take && mainId &&
              this.url.includes('/sessions/' + encodeURIComponent(mainId) + '/stream')) {
            window.__delayFocusMainTake = false;
            setTimeout(() => {
              window.__resizes.push({ url: this.url, frame });
              send.call(this, data);
            }, 1100);
            return;
          }
          if (window.__delayDragTake && frame.take &&
              this.url.includes('/sessions/' + encodeURIComponent(window.__delayDragTake) + '/stream')) {
            window.__delayDragTake = null;
            setTimeout(() => {
              window.__resizes.push({ url: this.url, frame });
              send.call(this, data);
            }, 1200);
            return;
          }
          window.__resizes.push({ url: this.url, frame });
        }
        return send.call(this, data);
      };
    })()`,
    probe: `(() => document.getElementById('connection')?.textContent === 'Connected' &&
      document.querySelectorAll('.pane-size').length === ${count} &&
      [...document.querySelectorAll('.pane-size')].every(x => x.textContent.includes('×')) ? true : null)()`,
    failureFacts: facts && (() => facts),
    interact: facts ? async page => {
      try {
        return await interact(page);
      } catch (error) {
        if (error instanceof Error) {
          // Keep the fixture's failure reason without logging URLs or page data.
          const protocolError = /^[\w.]+ returned a DevTools error after \d+ ms \(\d+ ms remaining, code (?:-?\d+|null)\)\./;
          const fixtureError = ['Focus pane grids did not settle', 'Focus drag take did not settle',
            'Replacement dashboard document did not load', 'the reloaded Focus dashboard did not become ready',
            'The browser did not complete the page evaluation'].find(reason => error.message.startsWith(reason));
          facts.error = protocolError.exec(error.message)?.[0] ?? fixtureError ?? 'Unexpected interaction error';
          if ('lostContext' in error && typeof error.lostContext === 'boolean') facts.lostContext = error.lostContext;
        }
        throw error;
      }
    } : interact,
  });
}

it('drags the Focus boundary, fits the grown pane on release, and retains its width until Auto', async (context) => {
  if (!browser) { context.skip(); return; }
  const facts: InteractionFacts = { step: 'enter Focus' };
  const shot = await exercise(2, async page => {
    const { evaluate, send } = page;
    // Delay the main take past the old quiet interval to exercise a late resize.
    await evaluate(`(() => { window.__resizes.length = 0; window.__delayFocusMainTake = true;
      document.getElementById('focus').click(); })()`);
    facts.step = 'settle Focus grids';
    await settleFocusGrid(evaluate);
    facts.step = 'measure Focus divider';
    const before = await evaluate(`(() => {
      const divider = document.querySelector('.pane-divider[data-axis="focus"]');
      const main = document.getElementById('main-pane').getBoundingClientRect();
      const strip = document.getElementById('strip').getBoundingClientRect();
      window.__resizes.length = 0;
      return { divider: divider?.getBoundingClientRect().toJSON(), main: main.toJSON(), strip: strip.toJSON(),
        mainSize: document.querySelector('#main-pane .pane-size')?.textContent,
        stripId: document.querySelector('#strip .pane')?.dataset.session };
    })()`) as { divider?: { x: number; y: number; width: number; height: number }; main: { width: number }; strip: { width: number }; stripId: string };
    expect(before.divider).toBeTruthy();
    facts.step = 'drag and release Focus divider';
    const x = before.divider!.x + before.divider!.width / 2;
    const y = before.divider!.y + before.divider!.height / 2;
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x - 500, y, button: 'left', buttons: 1 });
    const during = await evaluate(`({ width: document.getElementById('strip').getBoundingClientRect().width, frames: window.__resizes.length, sizes: [...document.querySelectorAll('.pane-size')].map(x => x.textContent) })`);
    await evaluate(`window.__delayDragTake = ${JSON.stringify(before.stripId)}`);
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x - 500, y, button: 'left', clickCount: 1 });
    facts.step = 'settle the drag resize';
    const readAfter = () => evaluate(`(() => ({ width: document.getElementById('strip').getBoundingClientRect().width,
      frames: window.__resizes.slice(), stored: sessionStorage.getItem('shellpuppet.dashboard.tracks'),
      mainSize: document.querySelector('#main-pane .pane-size')?.textContent,
      sizes: [...document.querySelectorAll('.pane-size')].map(x => x.textContent) }))()`);
    let after: unknown;
    let quietSince = Date.now();
    let previous = '';
    const takeDeadline = Date.now() + 20_000;
    while (Date.now() < takeDeadline) {
      after = await readAfter();
      const state = after as { frames: { url: string; frame: { cols: number; rows: number; take: boolean } }[];
        sizes: string[]; stored: string | null };
      const signature = JSON.stringify(state);
      if (signature !== previous) { previous = signature; quietSince = Date.now(); }
      const take = state.frames.find(entry => entry.frame.take && entry.url.includes(`/sessions/${before.stripId}/stream`));
      if (take && state.stored && state.sizes.includes(`${take.frame.cols}×${take.frame.rows}`) &&
          Date.now() - quietSince >= 500) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (Date.now() >= takeDeadline) throw new Error(`Focus drag take did not settle: ${JSON.stringify(after)}`);
    facts.step = 'load the replacement dashboard';
    const reloadDeadline = Date.now() + 20_000;
    await reloadDashboard(page, reloadDeadline);
    facts.step = 'read the restored Focus width';
    let reloaded: unknown;
    while (!reloaded && Date.now() < reloadDeadline) {
      reloaded = await evaluate(`(() => {
        const strip = document.getElementById('strip');
        const divider = document.querySelector('.pane-divider[data-axis="focus"]');
        if (performance.getEntriesByType('navigation')[0]?.type !== 'reload' ||
            document.getElementById('connection')?.textContent !== 'Connected' ||
            document.querySelectorAll('.pane-size').length !== 2 || !strip || !divider) return null;
        const width = strip.getBoundingClientRect().width;
        return width > 0 ? { width, divider: true } : null;
      })()`);
      if (!reloaded) await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(reloaded, 'the reloaded Focus dashboard did not become ready').toBeTruthy();
    facts.step = 'narrow and reset the Focus layout';
    const narrowed = await evaluate(`(() => { const root = document.getElementById('panes');
      root.style.width = '1300px'; window.dispatchEvent(new Event('resize'));
      return { main: document.getElementById('main-pane').getBoundingClientRect().width,
        strip: document.getElementById('strip').getBoundingClientRect().width }; })()`);
    await evaluate(`document.getElementById('auto').click()`);
    const reset = await evaluate(`sessionStorage.getItem('shellpuppet.dashboard.tracks')`);
    return { before, during, after, reloaded, narrowed, reset };
  }, facts);
  const result = shot.probe as { before: { strip: { width: number }; mainSize: string; stripId: string }; during: { width: number; frames: number };
    after: { width: number; mainSize: string; frames: { url: string; frame: { take: boolean } }[] };
    reloaded: { width: number; divider: boolean }; narrowed: { main: number; strip: number }; reset: string | null };
  expect(result.during.width).toBeGreaterThan(result.before.strip.width + 100);
  expect(result.during.frames).toBe(0);
  expect(result.after.frames, JSON.stringify(result)).toHaveLength(1);
  expect(result.after.frames[0]!.frame.take).toBe(true);
  expect(result.after.frames[0]!.url).toContain(result.before.stripId);
  expect(result.after.mainSize).toBe(result.before.mainSize);
  expect(result.reloaded.width).toBeCloseTo(result.after.width, 0);
  expect(result.reloaded.divider).toBe(true);
  expect(result.narrowed.main).toBeGreaterThanOrEqual(652);
  expect(result.narrowed.strip).toBeGreaterThanOrEqual(300);
  expect(result.reset).toBeNull();
}, 150_000);

it('drags uneven Grid columns and rows with minimums and keyboard steps, then resets on Grid', async (context) => {
  if (!browser) { context.skip(); return; }
  const shot = await exercise(5, async ({ evaluate, send }) => {
    await evaluate(`document.getElementById('grid').click()`);
    await settleGrid(evaluate);
    const first = await evaluate(`(() => {
      const d = document.querySelector('.pane-divider[data-axis="column"]');
      window.__resizes.length = 0;
      return { box: d?.getBoundingClientRect().toJSON(), width: document.querySelector('.pane').getBoundingClientRect().width,
        template: getComputedStyle(document.getElementById('panes')).gridTemplateColumns };
    })()`) as { box?: { x: number; y: number; width: number; height: number }; width: number; template: string };
    expect(first.box).toBeTruthy();
    const x = first.box!.x + first.box!.width / 2;
    const y = first.box!.y + first.box!.height / 4;
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x + 300, y, button: 'left', buttons: 1 });
    const during = await evaluate(`({ frames: window.__resizes.length, widths: [...document.querySelectorAll('.pane')].map(x => x.getBoundingClientRect().width), style: document.getElementById('panes').style.getPropertyValue('--grid-columns') })`);
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x + 300, y, button: 'left', clickCount: 1 });
    await new Promise(resolve => setTimeout(resolve, 500));
    const moved = await evaluate(`(() => ({ widths: [...document.querySelectorAll('.pane')].map(x => x.getBoundingClientRect().width),
      frames: window.__resizes.slice(), style: document.getElementById('panes').style.getPropertyValue('--grid-columns') }))()`);
    const second = await evaluate(`document.querySelector('.pane-divider[data-axis="column"]').getBoundingClientRect().toJSON()`) as { x: number; y: number; width: number; height: number };
    const nextX = second.x + second.width / 2;
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: nextX, y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: nextX + 1000, y, button: 'left', buttons: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: nextX + 1000, y, button: 'left', clickCount: 1 });
    const minimum = await evaluate(`Math.min(...[...document.querySelectorAll('.pane')].map(x => x.getBoundingClientRect().width))`);
    const rowBox = await evaluate(`document.querySelector('.pane-divider[data-axis="row"]').getBoundingClientRect().toJSON()`) as { x: number; y: number; width: number; height: number };
    const rowX = rowBox.x + rowBox.width / 4;
    const rowY = rowBox.y + rowBox.height / 2;
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rowX, y: rowY, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rowX, y: rowY + 300, button: 'left', buttons: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rowX, y: rowY + 300, button: 'left', clickCount: 1 });
    const row = await evaluate(`(() => ({ heights: [...document.querySelectorAll('.pane')].map(x => x.getBoundingClientRect().height),
      columns: document.querySelectorAll('.pane-divider[data-axis="column"]').length,
      rows: document.querySelectorAll('.pane-divider[data-axis="row"]').length,
      template: getComputedStyle(document.getElementById('panes')).gridTemplateRows }))()`);
    await evaluate(`(() => { const d = document.querySelector('.pane-divider[data-axis="row"]'); d.focus();
      d.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })); })()`);
    const key = await evaluate(`getComputedStyle(document.getElementById('panes')).gridTemplateRows`);
    await evaluate(`(() => { const d = document.querySelector('.pane-divider[data-axis="row"]');
      d.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true })); })()`);
    const home = await evaluate(`getComputedStyle(document.getElementById('panes')).gridTemplateRows`);
    // A fractional viewport can leave less space for the tracks than clientWidth reports.
    const narrower = await evaluate(`(() => {
      const root = document.getElementById('panes');
      root.style.width = '2198.75px';
      window.dispatchEvent(new Event('resize'));
      const widths = [...root.querySelectorAll('.pane')].map(pane => pane.getBoundingClientRect().width);
      root.style.width = '';
      window.dispatchEvent(new Event('resize'));
      return widths;
    })()`);
    await evaluate(`document.getElementById('grid').click()`);
    const reset = await evaluate(`getComputedStyle(document.getElementById('panes')).gridTemplateColumns`);
    return { first, during, moved, minimum, row, key, home, narrower, reset };
  });
  const result = shot.probe as { first: { width: number; template: string }; during: { frames: number; widths: number[]; style: string };
    narrower: number[];
    moved: { widths: number[]; frames: unknown[] }; minimum: number;
    row: { heights: number[]; columns: number; rows: number; template: string }; key: string; home: string; reset: string };
  expect(result.during.frames).toBe(0);
  expect(result.moved.widths[0], JSON.stringify(result)).toBeGreaterThan(result.first.width + 50);
  expect(Math.min(...result.narrower)).toBeGreaterThanOrEqual(652);
  expect(result.moved.widths[1]).toBeGreaterThanOrEqual(652);
  expect(result.moved.frames).toHaveLength(2);
  expect(result.minimum).toBeGreaterThanOrEqual(652);
  expect(result.minimum).toBeLessThan(654);
  expect(result.row.columns).toBe(2);
  expect(result.row.rows).toBe(1);
  expect(result.row.heights).toHaveLength(5);
  expect(result.row.heights[0]!).toBeGreaterThan(result.row.heights[3]!);
  expect(result.row.heights[3]!).toBeGreaterThanOrEqual(446);
  expect(result.row.heights[4]!).toBeCloseTo(result.row.heights[3]!, 0);
  expect(result.key).not.toBe(result.home);
  expect(result.reset).toBe(result.first.template);
}, 150_000);

it('keeps a Focus drag alive through relayout and announces its pixel value', async (context) => {
  if (!browser) { context.skip(); return; }
  const shot = await exercise(2, async ({ evaluate, send }) => {
    await evaluate(`document.getElementById('focus').click()`);
    const first = await evaluate(`(() => { const d = document.querySelector('.pane-divider[data-axis="focus"]');
      const b = d.getBoundingClientRect(); window.__dragDivider = d; window.__resizes.length = 0;
      return { x: b.x + b.width / 2, y: b.y + b.height / 2, value: d.getAttribute('aria-valuenow') }; })()`) as { x: number; y: number; value: string | null };
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: first.x, y: first.y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: first.x - 220, y: first.y, button: 'left', buttons: 1 });
    const moved = await evaluate(`(() => { const root = document.getElementById('panes');
      const d = document.querySelector('.pane-divider[data-axis="focus"]');
      let listenerAdds = 0;
      const add = d.addEventListener;
      d.addEventListener = function(...args) { listenerAdds++; return add.apply(this, args); };
      d.focus();
      for (const width of [2050, 2040, 2030, 2020, 2010]) {
        root.style.width = width + 'px'; window.dispatchEvent(new Event('resize'));
      }
      return { same: d === window.__dragDivider, dragging: d.classList.contains('dragging'),
        focused: document.activeElement === d, listenerAdds,
        value: d.getAttribute('aria-valuenow'), min: d.getAttribute('aria-valuemin'),
        max: d.getAttribute('aria-valuemax'), text: d.getAttribute('aria-valuetext') }; })()`);
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: first.x - 220, y: first.y, button: 'left', clickCount: 1 });
    await evaluate(`(async () => {
      const deadline = performance.now() + 5000;
      while (performance.now() < deadline) {
        const divider = document.querySelector('.pane-divider[data-axis="focus"]');
        if (!divider.classList.contains('dragging') &&
            sessionStorage.getItem('shellpuppet.dashboard.tracks')?.includes('focusStrip') &&
            window.__resizes.length > 0) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error('The Focus drag did not settle after release');
    })()`);
    const released = await evaluate(`(() => ({ stored: sessionStorage.getItem('shellpuppet.dashboard.tracks'),
      dragging: document.querySelector('.pane-divider[data-axis="focus"]').classList.contains('dragging'),
      frames: window.__resizes.length }))()`);
    await evaluate(`(() => { const d = document.querySelector('.pane-divider[data-axis="focus"]'); d.focus();
      d.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true })); })()`);
    const key = await evaluate(`(() => { const d = document.querySelector('.pane-divider[data-axis="focus"]');
      return { value: d.getAttribute('aria-valuenow'), text: d.getAttribute('aria-valuetext') }; })()`);
    return { first, moved, released, key };
  });
  const result = shot.probe as { first: { value: string | null }; moved: { same: boolean; dragging: boolean;
    focused: boolean; listenerAdds: number;
    value: string | null; min: string | null; max: string | null; text: string | null };
    released: { stored: string | null; dragging: boolean; frames: number }; key: { value: string | null; text: string | null } };
  expect(result.moved.same).toBe(true);
  expect(result.moved.dragging).toBe(true);
  expect(result.moved.focused).toBe(true);
  expect(result.moved.listenerAdds).toBe(0);
  expect(Number(result.moved.value)).toBeGreaterThan(Number(result.moved.min));
  expect(Number(result.moved.value)).toBeLessThan(Number(result.moved.max));
  expect(result.moved.text).toMatch(/Focus pane \d+ pixels wide/);
  expect(result.released.stored).toContain('focusStrip');
  expect(result.released.dragging).toBe(false);
  expect(result.released.frames).toBeGreaterThan(0);
  expect(result.key.value).not.toBe(result.moved.value);
  expect(result.key.text).toMatch(/Focus pane \d+ pixels wide/);
}, 150_000);

it('ends a held Focus drag before Home resets its width', async (context) => {
  if (!browser) { context.skip(); return; }
  const shot = await exercise(2, async ({ evaluate, send }) => {
    const first = await evaluate(`(() => {
      document.getElementById('focus').click();
      const d = document.querySelector('.pane-divider[data-axis="focus"]');
      const box = d.getBoundingClientRect();
      const listeners = new Map();
      const add = document.addEventListener;
      const remove = document.removeEventListener;
      document.addEventListener = function(type, listener, options) {
        if (['pointermove', 'pointerup', 'pointercancel'].includes(type))
          listeners.set(listener, type);
        return add.call(this, type, listener, options);
      };
      document.removeEventListener = function(type, listener, options) {
        if (listeners.get(listener) === type) listeners.delete(listener);
        return remove.call(this, type, listener, options);
      };
      window.__dragListeners = listeners;
      window.__trackSaves = 0;
      const save = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (key === 'shellpuppet.dashboard.tracks') window.__trackSaves++;
        return save.call(this, key, value);
      };
      document.addEventListener('pointerdown', e => window.__dragPointer = e.pointerId, true);
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    })()`) as { x: number; y: number };
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: first.x, y: first.y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: first.x - 180, y: first.y, button: 'left', buttons: 1 });
    const during = await evaluate(`(() => { const d = document.querySelector('.pane-divider[data-axis="focus"]');
      return { width: document.getElementById('strip').getBoundingClientRect().width,
        dragging: d.classList.contains('dragging'), listeners: window.__dragListeners.size,
        captured: d.hasPointerCapture(window.__dragPointer) }; })()`);
    const home = await evaluate(`(() => { const d = document.querySelector('.pane-divider[data-axis="focus"]');
      d.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
      return { width: document.getElementById('strip').getBoundingClientRect().width,
        dragging: d.classList.contains('dragging'), listeners: window.__dragListeners.size,
        captured: d.hasPointerCapture(window.__dragPointer), saves: window.__trackSaves }; })()`);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: first.x - 250, y: first.y, button: 'left', buttons: 1 });
    const afterMove = await evaluate(`(() => ({ width: document.getElementById('strip').getBoundingClientRect().width,
      listeners: window.__dragListeners.size, saves: window.__trackSaves }))()`);
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: first.x - 250, y: first.y, button: 'left', clickCount: 1 });
    const next = await evaluate(`document.querySelector('.pane-divider[data-axis="focus"]').getBoundingClientRect().toJSON()`) as { x: number; y: number; width: number; height: number };
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: next.x + next.width / 2, y: first.y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: next.x + next.width / 2 - 120, y: first.y, button: 'left', buttons: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: next.x + next.width / 2 - 120, y: first.y, button: 'left', clickCount: 1 });
    const second = await evaluate(`(() => { const d = document.querySelector('.pane-divider[data-axis="focus"]');
      return { width: document.getElementById('strip').getBoundingClientRect().width,
        dragging: d.classList.contains('dragging'), listeners: window.__dragListeners.size,
        captured: d.hasPointerCapture(window.__dragPointer), saves: window.__trackSaves }; })()`);
    return { during, home, afterMove, second };
  });
  const result = shot.probe as { during: { width: number; dragging: boolean; listeners: number; captured: boolean };
    home: { width: number; dragging: boolean; listeners: number; captured: boolean; saves: number };
    afterMove: { width: number; listeners: number; saves: number };
    second: { width: number; dragging: boolean; listeners: number; captured: boolean; saves: number } };
  expect(result.during.width).toBeGreaterThan(300);
  expect(result.during.dragging).toBe(true);
  expect(result.during.listeners).toBe(3);
  expect(result.during.captured).toBe(true);
  expect(result.home.width).toBeCloseTo(300, 0);
  expect(result.home.dragging).toBe(false);
  expect(result.home.listeners).toBe(0);
  expect(result.home.captured).toBe(false);
  expect(result.afterMove.width).toBeCloseTo(result.home.width, 0);
  expect(result.afterMove.listeners).toBe(0);
  expect(result.afterMove.saves).toBe(result.home.saves);
  expect(result.second.width).toBeGreaterThan(result.home.width + 50);
  expect(result.second.dragging).toBe(false);
  expect(result.second.listeners).toBe(0);
  expect(result.second.captured).toBe(false);
  expect(result.second.saves).toBe(result.home.saves + 1);
}, 150_000);

for (const eventType of ['pagehide', 'beforeunload'] as const) {
  it(`commits a held Focus drag on ${eventType} exactly once`, async (context) => {
    if (!browser) { context.skip(); return; }
    const shot = await exercise(2, async ({ evaluate, send }) => {
      const start = await evaluate(`(() => {
        document.getElementById('focus').click();
        const divider = document.querySelector('.pane-divider[data-axis="focus"]');
        const box = divider.getBoundingClientRect();
        const listeners = new Map();
        const add = document.addEventListener;
        const remove = document.removeEventListener;
        document.addEventListener = function(type, listener, options) {
          if (['pointermove', 'pointerup', 'pointercancel'].includes(type)) listeners.set(listener, type);
          return add.call(this, type, listener, options);
        };
        document.removeEventListener = function(type, listener, options) {
          if (listeners.get(listener) === type) listeners.delete(listener);
          return remove.call(this, type, listener, options);
        };
        window.__dragListeners = listeners;
        window.__trackSaves = 0;
        const save = Storage.prototype.setItem;
        Storage.prototype.setItem = function(key, value) {
          if (key === 'shellpuppet.dashboard.tracks') window.__trackSaves++;
          return save.call(this, key, value);
        };
        document.addEventListener('pointerdown', event => window.__dragPointer = event.pointerId, true);
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      })()`) as { x: number; y: number };
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: start.x, y: start.y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: start.x - 180, y: start.y, button: 'left', buttons: 1 });
      const during = await evaluate(`(() => ({ width: document.getElementById('strip').getBoundingClientRect().width,
        listeners: window.__dragListeners.size, saves: window.__trackSaves }))()`);
      const ended = await evaluate(`(() => {
        window.dispatchEvent(new Event('${eventType}'));
        const divider = document.querySelector('.pane-divider[data-axis="focus"]');
        return { width: document.getElementById('strip').getBoundingClientRect().width,
          stored: JSON.parse(sessionStorage.getItem('shellpuppet.dashboard.tracks') || 'null')?.focusStrip,
          dragging: divider.classList.contains('dragging'), listeners: window.__dragListeners.size,
          captured: divider.hasPointerCapture(window.__dragPointer), saves: window.__trackSaves };
      })()`);
      const repeated = await evaluate(`(() => {
        window.dispatchEvent(new Event('${eventType === 'pagehide' ? 'beforeunload' : 'pagehide'}'));
        return { saves: window.__trackSaves, listeners: window.__dragListeners.size };
      })()`);
      if (eventType === 'beforeunload') {
        const targets = await send('Target.getTargets', {}, true) as { targetInfos: { targetId: string; url: string }[] };
        const targetId = targets.targetInfos.find(target => target.url.includes('/dashboard'))?.targetId;
        if (!targetId) throw new Error('The dashboard target was not found after beforeunload');
        await send('Target.closeTarget', { targetId }, true);
      }
      return { during, ended, repeated };
    });
    const result = shot.probe as { during: { width: number; listeners: number; saves: number };
      ended: { width: number; stored: number | null; dragging: boolean; listeners: number; captured: boolean; saves: number };
      repeated: { saves: number; listeners: number } };
    expect(result.during.width).toBeGreaterThan(300);
    expect(result.during.listeners).toBe(3);
    expect(result.during.saves).toBe(0);
    expect(result.ended.width).toBeCloseTo(result.during.width, 0);
    expect(result.ended.stored).toBeCloseTo(result.during.width, 0);
    expect(result.ended.dragging).toBe(false);
    expect(result.ended.listeners).toBe(0);
    expect(result.ended.captured).toBe(false);
    expect(result.ended.saves).toBe(1);
    expect(result.repeated.saves).toBe(1);
    expect(result.repeated.listeners).toBe(0);
  }, 150_000);
}

it('commits a cancelled drag and a release outside the window', async (context) => {
  if (!browser) { context.skip(); return; }
  const shot = await exercise(2, async ({ evaluate, send }) => {
    await evaluate(`(() => { document.getElementById('focus').click(); window.__resizes.length = 0;
      const listeners = new Map();
      const add = document.addEventListener;
      const remove = document.removeEventListener;
      document.addEventListener = function(type, listener, options) {
        if (['pointermove', 'pointerup', 'pointercancel'].includes(type)) listeners.set(listener, type);
        return add.call(this, type, listener, options);
      };
      document.removeEventListener = function(type, listener, options) {
        if (listeners.get(listener) === type) listeners.delete(listener);
        return remove.call(this, type, listener, options);
      };
      window.__dragListeners = listeners;
      document.addEventListener('pointerdown', e => window.__dragPointer = e.pointerId, true); })()`);
    const box = await evaluate(`document.querySelector('.pane-divider[data-axis="focus"]').getBoundingClientRect().toJSON()`) as { x: number; y: number; width: number; height: number };
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x - 180, y, button: 'left', buttons: 1 });
    const during = await evaluate(`document.getElementById('strip').getBoundingClientRect().width`);
    await evaluate(`(() => { const d = document.querySelector('.pane-divider[data-axis="focus"]');
      d.dispatchEvent(new PointerEvent('pointercancel', { pointerId: window.__dragPointer, bubbles: true })); })()`);
    const cancelled = await evaluate(`(() => ({ stored: sessionStorage.getItem('shellpuppet.dashboard.tracks'),
      dragging: document.querySelector('.pane-divider[data-axis="focus"]').classList.contains('dragging'),
      width: document.getElementById('strip').getBoundingClientRect().width, frames: window.__resizes.length }))()`);
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x - 180, y, button: 'left', clickCount: 1 });
    const next = await evaluate(`document.querySelector('.pane-divider[data-axis="focus"]').getBoundingClientRect().toJSON()`) as { x: number; y: number; width: number; height: number };
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: next.x + next.width / 2, y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: next.x + next.width / 2 - 120, y, button: 'left', buttons: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: -30, y: -30, button: 'left', clickCount: 1 });
    const outside = await evaluate(`(() => ({ stored: sessionStorage.getItem('shellpuppet.dashboard.tracks'),
      dragging: document.querySelector('.pane-divider[data-axis="focus"]').classList.contains('dragging') }))()`);
    const final = await evaluate(`document.querySelector('.pane-divider[data-axis="focus"]').getBoundingClientRect().toJSON()`) as { x: number; y: number; width: number; height: number };
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: final.x + final.width / 2, y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: final.x + final.width / 2 - 80, y, button: 'left', buttons: 1 });
    await evaluate(`(() => { const d = document.querySelector('.pane-divider[data-axis="focus"]');
      const width = document.getElementById('strip').getBoundingClientRect().width;
      const events = [];
      const observe = target => event => events.push({ type: event.type, at: performance.now(), target,
        actualTarget: event.target === d ? 'divider' : 'other', captured: d.hasPointerCapture(window.__dragPointer) });
      for (const type of ['lostpointercapture', 'pointermove', 'pointerup']) {
        d.addEventListener(type, observe('divider'), true);
        window.addEventListener(type, observe('window'), true);
      }
      const capturedBefore = d.hasPointerCapture(window.__dragPointer);
      const releasedAt = performance.now();
      window.__lostSaves = 0;
      const save = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (key === 'shellpuppet.dashboard.tracks') window.__lostSaves++;
        return save.call(this, key, value);
      };
      d.releasePointerCapture(window.__dragPointer);
      const immediately = d.classList.contains('dragging');
      window.__lostCapture = { width, events, capturedBefore, releasedAt, immediately };
      return { capturedBefore, immediately }; })()`);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 30, y: 30, button: 'left', buttons: 1 });
    const lost = await evaluate(`(() => { const d = document.querySelector('.pane-divider[data-axis="focus"]');
      const { width, events, capturedBefore, releasedAt, immediately } = window.__lostCapture;
      const afterMove = d.classList.contains('dragging');
      return { width, after: document.getElementById('strip').getBoundingClientRect().width,
        dragging: d.classList.contains('dragging'), stored: sessionStorage.getItem('shellpuppet.dashboard.tracks'),
        capturedBefore, capturedAfter: d.hasPointerCapture(window.__dragPointer), immediately, afterMove,
        listeners: window.__dragListeners.size, saves: window.__lostSaves,
        releasedAt, events }; })()`);
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: -30, y: -30, button: 'left', clickCount: 1 });
    const lostAfterUp = await evaluate(`window.__lostSaves`);
    const last = await evaluate(`document.querySelector('.pane-divider[data-axis="focus"]').getBoundingClientRect().toJSON()`) as { x: number; y: number; width: number; height: number };
    await evaluate(`(() => { window.__trackSaves = 0;
      const save = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (key === 'shellpuppet.dashboard.tracks') window.__trackSaves++;
        return save.call(this, key, value);
      }; })()`);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: last.x + last.width / 2, y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: last.x + last.width / 2 - 90, y, button: 'left', buttons: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: last.x + last.width / 2 - 90, y, button: 'left', clickCount: 1 });
    const doubleEnd = await evaluate(`(() => { const d = document.querySelector('.pane-divider[data-axis="focus"]');
      const first = { saves: window.__trackSaves, frames: window.__resizes.length };
      d.dispatchEvent(new PointerEvent('lostpointercapture', { pointerId: window.__dragPointer, bubbles: true }));
      return { first, after: { saves: window.__trackSaves, frames: window.__resizes.length },
        dragging: d.classList.contains('dragging') }; })()`);
    return { during, cancelled, outside, lost, lostAfterUp, doubleEnd };
  });
  const result = shot.probe as { during: number; cancelled: { stored: string | null; dragging: boolean; width: number; frames: number };
    outside: { stored: string | null; dragging: boolean };
    lost: { width: number; after: number; dragging: boolean; stored: string | null;
      capturedBefore: boolean; capturedAfter: boolean; immediately: boolean; afterMove: boolean;
      listeners: number; saves: number;
      releasedAt: number; events: { type: string; at: number; target: string; actualTarget: string; captured: boolean }[] };
    lostAfterUp: number;
    doubleEnd: { first: { saves: number; frames: number }; after: { saves: number; frames: number }; dragging: boolean } };
  expect(result.cancelled.width).toBeCloseTo(result.during, 0);
  expect(result.cancelled.stored).toContain('focusStrip');
  expect(result.cancelled.dragging).toBe(false);
  expect(result.cancelled.frames).toBeGreaterThan(0);
  expect(result.outside.stored).toContain('focusStrip');
  expect(result.outside.dragging).toBe(false);
  expect(result.lost.after).toBeCloseTo(result.lost.width, 0);
  expect(result.lost.capturedBefore, JSON.stringify(result)).toBe(true);
  expect(result.lost.afterMove, JSON.stringify(result)).toBe(false);
  expect(result.lost.events.some(event => event.type === 'pointermove' && event.target === 'window' &&
    event.actualTarget === 'other' && !event.captured && event.at >= result.lost.releasedAt), JSON.stringify(result)).toBe(true);
  expect(result.lost.dragging, JSON.stringify(result)).toBe(false);
  expect(result.lost.stored).toContain('focusStrip');
  expect(result.lost.listeners).toBe(0);
  expect(result.lost.saves).toBe(1);
  expect(result.lostAfterUp).toBe(1);
  expect(result.doubleEnd.first.saves).toBe(1);
  expect(result.doubleEnd.after).toEqual(result.doubleEnd.first);
  expect(result.doubleEnd.dragging).toBe(false);
}, 150_000);

it('does not fit with Auto fit off after a pen drag, but Fit still takes the grid', async (context) => {
  if (!browser) { context.skip(); return; }
  const shot = await exercise(2, async ({ evaluate, send }) => {
    await evaluate(`(() => { document.getElementById('focus').click(); document.getElementById('auto-fit').click();
      window.__pointerTypes = []; document.addEventListener('pointerdown', e => window.__pointerTypes.push(e.pointerType), true);
      window.__resizes.length = 0; })()`);
    await new Promise(resolve => setTimeout(resolve, 350));
    await evaluate(`window.__resizes.length = 0`);
    const box = await evaluate(`document.querySelector('.pane-divider[data-axis="focus"]').getBoundingClientRect().toJSON()`) as { x: number; y: number; width: number; height: number };
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1, pointerType: 'pen' });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x - 240, y, button: 'left', buttons: 1, pointerType: 'pen' });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x - 240, y, button: 'left', clickCount: 1, pointerType: 'pen' });
    const dragged = await evaluate(`({ width: document.getElementById('strip').getBoundingClientRect().width,
      pointerTypes: window.__pointerTypes, frames: window.__resizes.length })`);
    await evaluate(`document.querySelector('#strip .pane button[aria-label="Fit"]').click()`);
    const fitted = await evaluate(`window.__resizes.length`);
    return { dragged, fitted };
  });
  const result = shot.probe as { dragged: { width: number; pointerTypes: string[]; frames: number }; fitted: number };
  expect(result.dragged.pointerTypes).toContain('pen');
  expect(result.dragged.width).toBeGreaterThan(450);
  expect(result.dragged.frames).toBe(0);
  expect(result.fitted).toBeGreaterThan(0);
}, 150_000);
