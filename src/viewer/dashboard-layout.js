/** Readable pane dimensions for dashboard layout and divider controls. */
globalThis.ShellPuppetDashboardLayout = Object.freeze({
  // Read position and outer size together. A minimised frame can also have
  // a positive size at the Windows parking position.
  frameBounds(view) {
    const { screenX: x, screenY: y, outerWidth: width, outerHeight: height } = view;
    if (![x, y, width, height].every(Number.isSafeInteger) || width <= 0 || height <= 0 ||
        (x === -32000 && y === -32000) || view.matchMedia?.('(display-state: minimized)').matches) return null;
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
