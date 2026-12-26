import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';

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
