import { win32 } from 'node:path';
import type { DashboardPlacement, WindowBounds } from './dashboardLayout.js';

type Rect = WindowBounds;
export type BrowserProcess = { pid: number; executable: string; profile: string };
export type WindowEvidence = BrowserProcess & {
  handle: string; title: string; topLevel: boolean; bounds: Rect; maximised: boolean;
};

/** Identity comes from a still-live child and the registered document, never from saved data. */
export function provedWindow(windows: WindowEvidence[], children: BrowserProcess[], title: string): WindowEvidence | undefined {
  const matches = windows.filter(window => window.title === title && window.topLevel);
  const match = matches[0];
  if (!match || matches.length !== 1 || !/^ShellPuppet-[a-f0-9]{32}$/.test(title)) return;
  const same = (a: string, b: string) => win32.isAbsolute(a) && win32.isAbsolute(b) &&
    win32.resolve(a).toLowerCase() === win32.resolve(b).toLowerCase();
  return children.some(child => child.pid === match.pid && same(child.executable, match.executable) &&
    same(child.profile, match.profile)) ? match : undefined;
}

export function workArea(placement: DashboardPlacement): Rect | undefined {
  const d = placement.display;
  if (d?.availLeft === undefined || d.availTop === undefined) return;
  return { x: d.availLeft, y: d.availTop, width: d.availWidth, height: d.availHeight };
}

export function measured(placement: DashboardPlacement): Rect | undefined {
  return placement.position && placement.size ? { ...placement.position, ...placement.size } : undefined;
}

function contains(area: Rect, x: number, y: number): boolean {
  return x >= area.x && x < area.x + area.width && y >= area.y && y < area.y + area.height;
}

/** Prefer the saved work area, then the display nearest the old title bar. */
export function targetArea(saved: DashboardPlacement, areas: Rect[]): Rect | undefined {
  const old = workArea(saved);
  const point = saved.position ?? old;
  if (!point) return;
  const exact = old && areas.find(a => a.x === old.x && a.y === old.y);
  if (exact) return exact;
  const distance = (a: Rect) => Math.hypot(Math.max(a.x - point.x, 0, point.x - a.x - a.width + 1),
    Math.max(a.y - point.y, 0, point.y - a.y - a.height + 1));
  return [...areas].sort((a, b) => distance(a) - distance(b))[0];
}

/** All rectangles use logical desktop coordinates. Fit the entire frame, including its title bar. */
export function fitWindow(saved: DashboardPlacement, current: Rect, area: Rect): Rect {
  const old = workArea(saved);
  const normal = saved.state === 'maximised' ? saved.normalBounds : measured(saved);
  const size = normal ?? current;
  const position = normal ?? (saved.state === 'maximised' ? null : saved.position);
  const relative = old && position && contains(old, position.x, position.y);
  const sx = relative ? area.width / old.width : 1;
  const sy = relative ? area.height / old.height : 1;
  const width = Math.min(area.width, Math.max(1, Math.round(size.width * sx)));
  const height = Math.min(area.height, Math.max(1, Math.round(size.height * sy)));
  const x = relative ? area.x + (position.x - old.x) * sx : position?.x ?? area.x + (area.width - width) / 2;
  const y = relative ? area.y + (position.y - old.y) * sy : position?.y ?? area.y + (area.height - height) / 2;
  return { x: Math.max(area.x, Math.min(area.x + area.width - width, Math.round(x))),
    y: Math.max(area.y, Math.min(area.y + area.height - height, Math.round(y))), width, height };
}

export function closeBounds(a: Rect, b: Rect, tolerance = 3): boolean {
  return Math.abs(a.x - b.x) <= tolerance && Math.abs(a.y - b.y) <= tolerance &&
    Math.abs(a.width - b.width) <= tolerance && Math.abs(a.height - b.height) <= tolerance;
}
