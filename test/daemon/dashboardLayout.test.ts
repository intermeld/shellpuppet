import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { DashboardLayout, parseDashboardLayout, type DashboardPredecessor } from '../../src/daemon/dashboardLayout.js';
import { Daemon } from '../../src/daemon/server.js';
import type { Session } from '../../src/core/session.js';
import { NULL_LOGGER } from '../../src/core/types.js';
import { makeTempHome, removeTempHome } from '../integration/helpers.js';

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

it('hands disconnected panes to the most recently focused live survivor and keeps a sole window until reconnect', () => {
  const layout = new DashboardLayout(old);
  layout.register('w-one', 1);
  layout.register('w-two', 2);
  layout.register('w-three', 3);
  layout.syncSessions(['s1', 's2']);
  layout.focus('w-two', 4);
  layout.disconnect('w-one');
  expect(layout.read().newSessionsWindow).toBe('w-two');
  expect(layout.entries('w-two')).toEqual(['s1', 's2']);
  layout.register('w-one', 1);
  expect(layout.entries('w-one')).toEqual([]);
  expect(layout.read().newSessionsWindow).toBe('w-two');
  layout.close('w-one');
  layout.close('w-three');
  layout.disconnect('w-two');
  expect(layout.entries('w-two')).toEqual(['s1', 's2']);
  layout.register('w-new', 5);
  expect(layout.read().newSessionsWindow).toBe('w-new');
  expect(layout.entries('w-new')).toEqual(['s1', 's2']);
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

it('leaves a unique resume slot untouched when its known launch identity contradicts the new session', () => {
  const layout = new DashboardLayout(old);
  layout.register('w-one', 1);
  layout.add('s1');
  const slot = predecessor('s1', 'review', 'conversation');
  const saved = layout.save(true, () => slot, 0);
  const next = new DashboardLayout(randomUUID());
  next.restore(saved);
  const identity = predecessor('s2', 'review', 'conversation');
  expect(next.match('s2', { ...identity, profile: 'other', folder: '/other' })).toBeUndefined();
  expect(next.match('s2', { ...identity, name: 'different' })).toBeUndefined();
  expect(next.save(true, () => undefined, 0).windows[0]?.entries).toEqual([slot]);
  expect(next.match('s2', { ...identity, profile: null, folder: null, name: null })).toEqual(slot);
});

it('records auto-suffixed names as unknown in both matching directions, retaining explicitly requested suffixes', () => {
  const home = makeTempHome();
  const daemon = new Daemon({ home, logger: NULL_LOGGER });
  const manager = daemon['manager'];
  const identity = (id: string, requested: string) => {
    const session = { id, label: requested, cwd: '/work', launchProfile: { profile: 'review' }, agent: 'codex',
      resumeId: null, exited: false, onExit: () => {} } as unknown as Session;
    const reserved = daemon['reserveMailboxName'](session, requested);
    manager['sessions'].set(id, session);
    daemon['registerMailboxSession'](session, reserved);
    reserved.release();
    return { reservation: reserved, predecessor: daemon['dashboardPredecessor'](id)! };
  };
  try {
    identity('s1', 'review');
    const automatic = identity('s2', 'review');
    expect(automatic.reservation.name).toBe('review-2');
    expect(automatic.predecessor.name).toBeNull();
    daemon['mailbox'].end('s2');
    const explicit = identity('s3', 'review-2');
    expect(explicit.reservation.name).toBe('review-2');
    expect(explicit.predecessor.name).toBe('review-2');
    const layout = new DashboardLayout(old);
    layout.register('w-one', 1);
    layout.add('s2');
    layout.add('s3');
    const next = new DashboardLayout(randomUUID());
    next.restore(layout.save(true, id => id === 's2' ? automatic.predecessor : explicit.predecessor, 0));
    expect(next.match('s4', { ...automatic.predecessor, previousSessionId: 's4' })).toBeUndefined();
    expect(next.match('s5', { ...explicit.predecessor, previousSessionId: 's5' })?.previousSessionId).toBe('s3');
    expect(next.read().windows[0]?.entries).toMatchObject([{ previousSessionId: 's2', name: null }, { sessionId: 's5' }]);
  } finally {
    daemon['notices']?.stop();
    removeTempHome(home);
  }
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
