/** Readable pane dimensions for dashboard layout and divider controls. */
globalThis.ShellPuppetDashboardLayout = Object.freeze({
  isWindows(view) {
    const platform = view.navigator?.userAgentData?.platform || view.navigator?.platform;
    return platform?.startsWith('Win') === true;
  },
  // Read position and outer size together. The Windows parking position
  // varies with display scaling and can arrive before the state changes.
  frameBounds(view, { screen = view.screen } = {}) {
    const { screenX: x, screenY: y, outerWidth: width, outerHeight: height } = view;
    if (![x, y, width, height].every(Number.isSafeInteger) || width <= 0 || height <= 0 ||
        view.matchMedia?.('(display-state: minimized)').matches) return null;
    if (globalThis.ShellPuppetDashboardLayout.isWindows(view)) {
      if (width < 200 || height < 100) return null;
      const full = Number.isSafeInteger(screen?.left) && Number.isSafeInteger(screen?.top);
      const left = full ? screen.left : screen?.availLeft;
      const top = full ? screen.top : screen?.availTop;
      if (Number.isSafeInteger(left) && Number.isSafeInteger(top) &&
          (x + width <= left || x >= left + (full ? screen.width : screen.availWidth) ||
           y + height <= top || y >= top + (full ? screen.height : screen.availHeight))) return null;
    } else if (x === -32000 && y === -32000) return null;
    return { x, y, width, height };
  },
  // Compare edges, including negative monitor origins and taskbar offsets.
  displayState(bounds, area, matches) {
    if (matches('maximized')) return 'maximised';
    if (matches('normal')) return 'normal';
    if (matches('minimized') || matches('fullscreen')) return 'unknown';
    if (!area || !Number.isSafeInteger(area.availLeft) || !Number.isSafeInteger(area.availTop)) return 'unknown';
    return bounds.x <= area.availLeft && bounds.y <= area.availTop &&
      bounds.x + bounds.width >= area.availLeft + area.availWidth &&
      bounds.y + bounds.height >= area.availTop + area.availHeight ? 'maximised' : 'normal';
  },
  MIN_PANE_WIDTH: 652,
  MIN_PANE_HEIGHT: 446,
  MIN_STRIP_WIDTH: 300,
});
