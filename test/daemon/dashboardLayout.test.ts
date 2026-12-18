import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { DashboardLayout, parseDashboardLayout, type DashboardPredecessor } from '../../src/daemon/dashboardLayout.js';

const old = randomUUID();
const predecessor = (id: string, name: string | null, resumeId: string | null = null): DashboardPredecessor => ({
  previousSessionId: id, fromInstanceId: old, name, label: name ?? 'worker', profile: 'worker',
  agent: 'codex', folder: '/work', resumeId, wasLive: true,
});

it('keeps one ordered assignment, returning removed and closed panes to the designated window', () => {
  const layout = new DashboardLayout(old);
  layout.register('w-one', 1);
  layout.register('w-two', 2);
  layout.syncSessions(['s1', 's2', 's3']);
  expect(layout.move('s2', 'w-two')).toBe(true);
  expect(layout.move('s3', 'w-two', 's2')).toBe(true);
  expect(layout.entries('w-two')).toEqual(['s3', 's2']);
  expect(layout.move('s3', 'w-two', 's999')).toBe(false);
  expect(layout.move('s3', 'w-one', undefined, 'w-two')).toBe(true);
  expect(layout.entries('w-one')).toEqual(['s1', 's3']);
  layout.designate('w-two');
  layout.close('w-two');
  expect(layout.read().newSessionsWindow).toBe('w-one');
  expect(layout.entries('w-one')).toEqual(['s1', 's3', 's2']);
  layout.close('w-one');
  layout.register('w-new', 3);
  expect(layout.entries('w-new')).toEqual(['s1', 's3', 's2']);
});

it('restores empty windows, ordered slots and designation, even when sessions relaunch in reverse order', () => {
  const layout = new DashboardLayout(old);
  layout.register('w-one', 1);
  layout.register('w-two', 2);
  layout.syncSessions(['s1', 's2']);
  layout.designate('w-two');
  const saved = parseDashboardLayout(JSON.stringify(layout.save(true, id => predecessor(id, id === 's1' ? 'first' : 'second'), 0)));
  const next = new DashboardLayout(randomUUID());
  next.restore(saved);
  next.register('w-one', 10);
  next.register('w-two', 9);
  expect(next.entries('w-one')).toEqual([]);
  expect(next.read().newSessionsWindow).toBe('w-two');
  expect(next.match('s3', predecessor('s3', 'second'))?.previousSessionId).toBe('s2');
  expect(next.match('s4', predecessor('s4', 'first'))?.previousSessionId).toBe('s1');
  expect(next.entries('w-one')).toEqual(['s4', 's3']);
  expect(next.entries('w-two')).toEqual([]);
  expect(next.match('s5', predecessor('s5', 'first'))).toBeUndefined();
});

it('refuses ambiguous conversation and generated names, and supports an explicit slot reference', () => {
  const layout = new DashboardLayout(old);
  layout.register('w-one', 1);
  layout.syncSessions(['s1', 's2']);
  const next = new DashboardLayout(randomUUID());
  next.restore(layout.save(true, id => predecessor(id, null, 'same-resume'), 0));
  next.register('w-one', 1);
  expect(next.match('s3', predecessor('s3', null, 'same-resume'))).toBeUndefined();
  expect(next.match('s3', predecessor('s3', null))).toBeUndefined();
  expect(next.match('s3', predecessor('s3', null), { id: 's2', instance: old })?.previousSessionId).toBe('s2');
  next.add('s4');
  expect(next.replaceSlot('s4', 'w-one', 's1', old)).toBe(true);
  expect(next.entries('w-one')).toEqual(['s4', 's3']);
});

it('rejects duplicate saved windows and an invalid designation', () => {
  const layout = new DashboardLayout(old);
  layout.register('w-one', 1);
  const saved = layout.save(true, () => undefined, 0);
  expect(() => parseDashboardLayout(JSON.stringify({ ...saved, windows: [...saved.windows, ...saved.windows] }))).toThrow();
  expect(() => parseDashboardLayout(JSON.stringify({ ...saved, newSessionsWindow: 'w-other' }))).toThrow();
});

it('an explicitly dismissed ended pane is absent from the layout until the terminal is reaped', () => {
  const layout = new DashboardLayout(old);
  layout.register('w-one', 1);
  layout.syncSessions(['s1', 's2']);
  expect(layout.dismissEnded('s1')).toBe(true);
  layout.syncSessions(['s1', 's2']);
  expect(layout.entries('w-one')).toEqual(['s2']);
  layout.syncSessions(['s2']);
  expect(layout.entries('w-one')).toEqual(['s2']);
});
