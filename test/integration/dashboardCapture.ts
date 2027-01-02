/** Test-only diagnostics for a dashboard whose renderer stalls on CI. */
import { captureViewer, type TestCaptureOptions } from './browserCapture.js';

export const dashboardDiagnosticsScript = `(() => {
  const state = window.__dashboardDiagnostics = {
    arrangements: 0, visibilityPasses: 0, pendingFrames: 0,
    pendingAnimationFrames: 0, arrangeTriggers: [], longTasks: 0, longestTaskMs: 0,
    visibilityChanges: [{ at: performance.now(), state: document.visibilityState }],
    streams: [], paneCounts: [], scriptErrors: 0, resourceErrors: 0, unhandledRejections: 0,
    cspViolations: 0, inlineCspViolations: 0, cspLines: []
  };
  document.addEventListener('visibilitychange', () => {
    state.visibilityChanges.push({ at: performance.now(), state: document.visibilityState });
  });
  window.addEventListener('securitypolicyviolation', event => {
    state.cspViolations++;
    if (event.blockedURI === 'inline') state.inlineCspViolations++;
    if (Number.isInteger(event.lineNumber)) state.cspLines.push(event.lineNumber);
  });
  window.addEventListener('error', event => {
    if (event instanceof ErrorEvent) state.scriptErrors++;
    else state.resourceErrors++;
  }, true);
  window.addEventListener('unhandledrejection', () => { state.unhandledRejections++; });
  document.addEventListener('DOMContentLoaded', () => {
    const root = document.getElementById('panes');
    if (!root) return;
    const record = () => {
      const count = root.querySelectorAll('.pane').length;
      if (count > 0 && state.paneCounts.at(-1) !== count) state.paneCounts.push(count);
    };
    new MutationObserver(record).observe(root, { childList: true, subtree: true });
    record();
  });
  const nativeFrame = window.requestAnimationFrame.bind(window);
  const nativeCancel = window.cancelAnimationFrame.bind(window);
  const outstanding = new Set();
  window.requestAnimationFrame = (callback) => {
    let id;
    id = nativeFrame((time) => { outstanding.delete(id); state.pendingAnimationFrames = outstanding.size; callback(time); });
    outstanding.add(id);
    state.pendingAnimationFrames = outstanding.size;
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    outstanding.delete(id); state.pendingAnimationFrames = outstanding.size;
    return nativeCancel(id);
  };
  // A synthetic catalogue and its assignment are separate daemon frames.
  state.snapshot = (socket, sessions) => {
    const entry = state.streams.find(s => s.socket === socket);
    const roster = entry.windowState;
    if (!roster || roster.windows.length !== 1) throw new Error('Expected an acknowledged single window');
    socket.onmessage({ data: JSON.stringify({ type: 'snapshot', sessions }) });
    socket.onmessage({ data: JSON.stringify({ ...roster, assignments: {
      [roster.designated]: sessions.map(session => session.id)
    } }) });
  };
  const NativeSocket = window.WebSocket;
  const nativeSend = NativeSocket.prototype.send;
  NativeSocket.prototype.send = function(data) {
    if (typeof data === 'string') {
      try {
        const frame = JSON.parse(data);
        if (frame.type === 'resize') state.streams.find(entry => entry.socket === this)
          ?.resizes.push({ at: performance.now(), ...frame });
      } catch { /* Terminal input is not a control frame. */ }
    }
    return nativeSend.call(this, data);
  };
  window.WebSocket = new Proxy(NativeSocket, {
    construct(Target, args) {
      const socket = new Target(...args);
      const entry = { url: String(args[0]), socket, createdAt: performance.now(),
        openedAt: null, closedAt: null, geometry: [], resizes: [], binaryFrames: 0,
        snapshotIds: null, gone: [] };
      socket.addEventListener('open', () => { entry.openedAt = performance.now(); });
      socket.addEventListener('close', () => { entry.closedAt = performance.now(); });
      socket.addEventListener('message', event => {
        if (typeof event.data !== 'string') { entry.binaryFrames++; return; }
        try {
          const frame = JSON.parse(event.data);
          if (frame.type === 'geometry') entry.geometry.push({ at: performance.now(), ...frame });
          if (frame.type === 'window-state') entry.windowState = frame;
          if (frame.type === 'snapshot') entry.snapshotIds = frame.sessions.map(session => session.id);
          if (frame.type === 'window-gone') entry.gone.push({ at: performance.now(), ...frame });
        } catch { /* Only protocol frames contribute to these diagnostics. */ }
      });
      state.streams.push(entry);
      return socket;
    }
  });
  try {
    new PerformanceObserver((list) => {
      for (const task of list.getEntries()) {
        state.longTasks++;
        state.longestTaskMs = Math.max(state.longestTaskMs, Math.round(task.duration));
      }
    }).observe({ entryTypes: ['longtask'] });
  } catch { /* Browser without long-task entries. */ }
})()`;

export const dashboardTimeoutProbe = `(() => {
  const d = window.__dashboardDiagnostics;
  if (!d) return { loaded: false };
  const sheetLoaded = href => {
    try { return document.querySelector('link[href="' + href + '"]')?.sheet?.cssRules.length > 0; }
    catch { return false; }
  };
  const cards = [...document.querySelectorAll('#panes .pane')];
  return {
    connected: document.getElementById('connection')?.textContent === 'Connected',
    reloaded: performance.getEntriesByType('navigation')[0]?.type === 'reload',
    layout: document.getElementById('panes')?.dataset.layout,
    share: document.getElementById('share-count')?.textContent,
    documentVisibility: document.visibilityState,
    visibilityChanges: d.visibilityChanges,
    readyState: document.readyState, scriptErrors: d.scriptErrors, resourceErrors: d.resourceErrors,
    cspViolations: d.cspViolations, inlineCspViolations: d.inlineCspViolations,
    cspLines: d.cspLines,
    missingAssets: [
      [typeof window.Terminal !== 'function', '/vendor/xterm.js'],
      [typeof window.ShellPuppetPane?.create !== 'function', '/viewer/pane.js'],
      [typeof window.ShellPuppetDashboardLayout?.MIN_PANE_WIDTH !== 'number', '/viewer/dashboard-layout.js'],
      [typeof window.ShellPuppetDashboardFolders?.order !== 'function', '/viewer/dashboard-folders.js'],
      [typeof window.ShellPuppetDashboardLauncher?.create !== 'function', '/viewer/dashboard-launcher.js'],
      [!sheetLoaded('/vendor/xterm.css'), '/vendor/xterm.css'],
      [!sheetLoaded('/viewer/dashboard.css'), '/viewer/dashboard.css']
    ].filter(([missing]) => missing).map(([, path]) => path),
    assetsReady: window.__shellpuppetAssetsReady === true,
    dashboardStarted: window.__shellpuppetDashboardStarted === true,
    assetErrorVisible: document.getElementById('error')?.hidden === false,
    unhandledRejections: d.unhandledRejections, paneScript: typeof window.ShellPuppetPane,
    terminalScript: typeof window.Terminal, fonts: document.fonts.status,
    panes: cards.map(card => ({ id: card.dataset.session, size: card.querySelector('.pane-size')?.textContent,
      textarea: !!card.querySelector('.xterm textarea'), box: card.getBoundingClientRect().toJSON() })),
    arrangements: d.arrangements, visibilityPasses: d.visibilityPasses,
    pendingFrames: d.pendingFrames, pendingAnimationFrames: d.pendingAnimationFrames,
    paneCount: cards.length,
    paneCounts: d.paneCounts,
    visiblePanes: cards.filter(card => {
      const box = card.getBoundingClientRect();
      const parent = card.parentElement?.id === 'strip' ? card.parentElement : document.getElementById('panes');
      const viewport = parent?.getBoundingClientRect();
      return viewport && box.width > 0 && box.height > 0 &&
        box.bottom > viewport.top && box.top < viewport.bottom &&
        box.right > viewport.left && box.left < viewport.right;
    }).map(card => card.dataset.session),
    openStreams: d.streams.filter(entry => entry.socket.readyState === 1).map(entry => entry.url),
    openPaneStreams: d.streams.filter(entry => entry.socket.readyState === 1 && entry.url.includes('/stream'))
      .map(entry => entry.url),
    streamCount: d.streams.length, arrangeTriggers: d.arrangeTriggers,
    streams: d.streams.map(({ socket, ...entry }) => ({ ...entry, readyState: socket.readyState })),
    longTasks: d.longTasks, longestTaskMs: d.longestTaskMs,
    trace: window.__dashboardTrace || null,
    feedProbe: window.__feedProbe || null, loopProbe: window.__loopProbe || null,
    restoreProbe: window.__restoreProbe || null, doubleClickProbe: window.__doubleClickProbe || null,
    childCloseProbe: window.__childCloseProbe || null
  };
})()`;

export function captureDashboard(options: TestCaptureOptions): ReturnType<typeof captureViewer> {
  const rate = Number(process.env['SP_DASHBOARD_CPU_RATE'] || '1');
  return captureViewer({
    ...options,
    captureNetwork: true,
    beforeNavigateScript: `${dashboardDiagnosticsScript};\n${options.beforeNavigateScript || ''}`,
    timeoutProbe: dashboardTimeoutProbe,
    ...(rate > 1 ? { cpuThrottlingRate: rate } : {}),
  });
}
