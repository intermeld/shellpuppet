import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { DashboardLayout, parseDashboardLayout, type DashboardPredecessor, type SavedDashboardLayout } from '../../src/daemon/dashboardLayout.js';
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

it('leaves live resume ties unresolved and supports an explicit slot reference', () => {
  const build = () => {
    const layout = new DashboardLayout(old);
    layout.register('w-one', 1);
    layout.syncSessions(['s1', 's2']);
    const next = new DashboardLayout(randomUUID());
    next.restore(layout.save(true, id => predecessor(id, null, 'same-resume'), 0));
    next.register('w-one', 1);
    return next;
  };
  const explicit = build();
  expect(explicit.match('s3', predecessor('s3', null))).toBeUndefined();
  expect(explicit.match('s3', predecessor('s3', null), { id: 's2', instance: old })?.previousSessionId).toBe('s2');
  expect(explicit.entries('w-one')).toEqual(['s3']);
  const replacement = build();
  replacement.add('s4');
  expect(replacement.replaceSlot('s4', 'w-one', 's1', old)).toBe(true);
  expect(replacement.read().windows[0]?.entries).toEqual([
    { sessionId: 's4' }, expect.objectContaining({ previousSessionId: 's2', label: 'worker' }),
  ]);
  const conversation = build();
  expect(conversation.match('s3', predecessor('s3', null, 'same-resume'))).toBeUndefined();
  expect(conversation.entries('w-one')).toEqual([]);
  expect(conversation.read().windows[0]?.entries).toHaveLength(2);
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
    const session = { id, label: requested, labelExplicit: true, cwd: '/work', launchProfile: { profile: 'review' }, agent: 'codex',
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
    for (const [saved, launch] of [[automatic.predecessor, explicit.predecessor], [explicit.predecessor, automatic.predecessor]] as const) {
      const single = new DashboardLayout(later());
      single.restore(savedRecord(saved.fromInstanceId, [{ id: 'w-one', entries: [saved] }]));
      expect(single.match('s6', launch)).toBeUndefined();
    }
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

const later = () => randomUUID();

const savedPlace = (previousSessionId: string, fromInstanceId: string, overrides: Partial<DashboardPredecessor> = {}): DashboardPredecessor => ({
  previousSessionId, fromInstanceId, name: null, label: 'alpha', labelExplicit: true,
  profile: 'worker', agent: 'codex', folder: '/work', resumeId: null, wasLive: false, ...overrides,
});

const savedRecord = (outgoingInstanceId: string, windows: { id: string; entries: DashboardPredecessor[] }[], parked: DashboardPredecessor[] = [], newSessionsWindow: string | null = windows[0]?.id ?? null) => ({
  version: 1 as const, outgoingInstanceId, savedAt: new Date(0).toISOString(), restorePending: true, newSessionsWindow,
  windows: windows.map(window => ({ ...window, placement: null })), parked,
});

it('matches a place saved after the session ended, by resume id', () => {
  const newer = later();
  const slot = savedPlace('s1', old, { resumeId: 'conversation-1' });
  const layout = new DashboardLayout(newer);
  layout.restore(parseDashboardLayout(JSON.stringify(savedRecord(old, [{ id: 'w-one', entries: [slot] }]))));
  layout.register('w-one', 1);
  expect(layout.match('s9', savedPlace('s9', newer, { resumeId: 'conversation-1', label: 'renamed' }))).toEqual(slot);
  expect(layout.entries('w-one')).toEqual(['s9']);
});

it('matches a place saved after the session ended, by name', () => {
  const newer = later();
  const slot = savedPlace('s1', old, { name: 'beta', label: 'other', labelExplicit: false });
  const layout = new DashboardLayout(newer);
  layout.restore(parseDashboardLayout(JSON.stringify(savedRecord(old, [{ id: 'w-one', entries: [slot] }]))));
  layout.register('w-one', 1);
  expect(layout.match('s9', savedPlace('s9', newer, { name: 'beta', label: 'worker', labelExplicit: false }))).toEqual(slot);
});

it('matches a place saved after the session ended, by explicit label', () => {
  const newer = later();
  const slot = savedPlace('s1', old, { label: 'review' });
  const layout = new DashboardLayout(newer);
  layout.restore(parseDashboardLayout(JSON.stringify(savedRecord(old, [{ id: 'w-one', entries: [slot] }]))));
  layout.register('w-one', 1);
  expect(layout.match('s9', savedPlace('s9', newer, { label: 'review' }))).toEqual(slot);
});

it('matches by label when only one resume id is known, and refuses contradicting resume ids', () => {
  const newer = later();
  const slot = savedPlace('s1', old, { label: 'review', resumeId: 'conversation-1' });
  const layout = new DashboardLayout(newer);
  layout.restore(parseDashboardLayout(JSON.stringify(savedRecord(old, [{ id: 'w-one', entries: [slot] }]))));
  layout.register('w-one', 1);
  expect(layout.match('s9', savedPlace('s9', newer, { label: 'review', resumeId: 'conversation-2' }))).toBeUndefined();
  expect(layout.match('s9', savedPlace('s9', newer, { label: 'review', resumeId: null }))).toEqual(slot);
});

it('matches a place saved after the session ended by its explicit instance and session id', () => {
  const newer = later();
  const slot = savedPlace('s1', old, { label: 'alpha' });
  const layout = new DashboardLayout(newer);
  layout.restore(parseDashboardLayout(JSON.stringify(savedRecord(old, [{ id: 'w-one', entries: [slot] }]))));
  layout.register('w-one', 1);
  expect(layout.match('s9', savedPlace('s9', newer, { label: 'other', name: 'other', resumeId: 'other' }), { id: 's1', instance: old })).toEqual(slot);
});

it('uses an explicit label, a unique profile default label, and never a program default label', () => {
  const newer = later();
  const defaultProfileLabel = savedPlace('s1', old, { label: 'worker', labelExplicit: false });
  const legacyDefaultLabel = savedPlace('s1', old, { label: 'worker', labelExplicit: undefined });
  const programLabel = savedPlace('s1', old, { label: process.execPath, profile: null, labelExplicit: false });
  const explicit = savedPlace('s1', old, { label: 'alpha', labelExplicit: true });
  for (const slot of [defaultProfileLabel, legacyDefaultLabel]) {
    const layout = new DashboardLayout(newer);
    layout.restore(parseDashboardLayout(JSON.stringify(savedRecord(old, [{ id: 'w-one', entries: [slot] }]))));
    layout.register('w-one', 1);
    expect(layout.match('s9', { ...slot, previousSessionId: 's9', fromInstanceId: newer })).toEqual(slot);
  }
  const program = new DashboardLayout(newer);
  program.restore(parseDashboardLayout(JSON.stringify(savedRecord(old, [{ id: 'w-one', entries: [programLabel] }]))));
  program.register('w-one', 1);
  expect(program.match('s9', { ...programLabel, previousSessionId: 's9', fromInstanceId: newer })).toBeUndefined();
  const layout = new DashboardLayout(newer);
  layout.restore(parseDashboardLayout(JSON.stringify(savedRecord(old, [{ id: 'w-one', entries: [explicit] }]))));
  layout.register('w-one', 1);
  expect(layout.match('s9', savedPlace('s9', newer, { label: 'alpha', labelExplicit: true }))).toEqual(explicit);
});

it('cleans duplicate places from earlier restarts on read, keeping the place saved by the outgoing instance', () => {
  const newer = later();
  const oldPlace = savedPlace('s1', old, { name: 'alpha', label: 'alpha', resumeId: null });
  const newPlace = savedPlace('s2', newer, { name: 'alpha', label: 'alpha', resumeId: null });
  const other = savedPlace('s3', old, { label: 'other' });
  const parkedOld = savedPlace('s4', old, { label: 'parked', resumeId: 'parked-conversation' });
  const parkedNew = savedPlace('s5', newer, { label: 'parked', resumeId: 'parked-conversation' });
  const saved = parseDashboardLayout(JSON.stringify(savedRecord(newer,
    [{ id: 'w-one', entries: [oldPlace, newPlace, other] }], [parkedOld, parkedNew], 'w-one')));
  expect(saved.windows[0]?.entries).toEqual([newPlace, other]);
  expect(saved.parked).toEqual([parkedNew]);
});

it('keeps two places from the same instance that cannot be told apart as a tie', () => {
  const newer = later();
  const first = savedPlace('s1', newer, { label: 'alpha', wasLive: false });
  const second = savedPlace('s2', newer, { label: 'alpha', wasLive: false });
  const saved = parseDashboardLayout(JSON.stringify(savedRecord(newer, [{ id: 'w-one', entries: [first, second] }], [], 'w-one')));
  expect(saved.windows[0]?.entries).toEqual([first, second]);
  const layout = new DashboardLayout(later());
  layout.restore(saved);
  layout.register('w-one', 1);
  layout.register('w-two', 2);
  layout.designate('w-two');
  expect(layout.match('s9', savedPlace('s9', layout.instanceId, { label: 'alpha' }))).toBeUndefined();
  layout.add('s9');
  expect(layout.entries('w-one')).toEqual([]);
  expect(layout.entries('w-two')).toEqual(['s9']);
  expect(layout.read().windows[0]?.entries).toHaveLength(2);
});

it('keeps ambiguous reminders while hiding a single match in any window', () => {
  const newer = later();
  const duplicate = savedPlace('s2', newer, { label: 'alpha', resumeId: 'R' });
  const alpha = savedPlace('s1', newer, { label: 'alpha', resumeId: 'R' });
  const beta = savedPlace('s3', newer, { label: 'beta', name: 'beta' });
  const gamma = savedPlace('s4', newer, { label: 'gamma' });
  const layout = new DashboardLayout(later());
  layout.restore(parseDashboardLayout(JSON.stringify(savedRecord(newer,
    [{ id: 'w-one', entries: [alpha, duplicate, beta] }, { id: 'w-two', entries: [gamma] }], [], 'w-two'))));
  layout.register('w-one', 1);
  layout.register('w-two', 2);
  const identities = new Map<string, DashboardPredecessor>();
  const identityOf = (id: string) => identities.get(id);
  expect(layout.read(identityOf).windows[0]?.awaitingRelaunch).toEqual(['alpha', 'alpha', 'beta']);
  layout.add('s10', 'w-two');
  identities.set('s10', savedPlace('s10', layout.instanceId, { wasLive: true, label: 'alpha', resumeId: 'R' }));
  expect(layout.read(identityOf).windows[0]?.awaitingRelaunch).toEqual(['alpha', 'alpha', 'beta']);
  layout.add('s11', 'w-one');
  identities.set('s11', savedPlace('s11', layout.instanceId, { wasLive: true, label: 'beta', name: 'beta' }));
  expect(layout.read(identityOf).windows[0]?.awaitingRelaunch).toEqual(['alpha', 'alpha']);
});

it('dismisses awaiting relaunch names for one window, keeping the places and the other window', () => {
  const newer = later();
  const alpha = savedPlace('s1', newer, { label: 'alpha' });
  const beta = savedPlace('s2', newer, { label: 'beta' });
  const saved = parseDashboardLayout(JSON.stringify(savedRecord(newer,
    [{ id: 'w-one', entries: [alpha] }, { id: 'w-two', entries: [beta] }], [], 'w-two')));
  const layout = new DashboardLayout(later());
  layout.restore(saved);
  layout.register('w-one', 1);
  layout.register('w-two', 2);
  expect(layout.dismissRecovery('w-one', [newer + '/s1'])).toBe(1);
  expect(layout.read().windows[0]?.awaitingRelaunch).toEqual([]);
  expect(layout.read().windows[1]?.awaitingRelaunch).toEqual(['beta']);
  expect(layout.read().windows[0]?.entries).toEqual([expect.objectContaining({ previousSessionId: 's1', label: 'alpha' })]);
  const next = new DashboardLayout(later());
  next.restore(parseDashboardLayout(JSON.stringify(layout.save(true, () => undefined, 0))));
  next.register('w-one', 3);
  next.register('w-two', 4);
  expect(next.read().windows[0]?.awaitingRelaunch).toEqual([]);
  expect(next.read().windows[1]?.awaitingRelaunch).toEqual(['beta']);
});

it('keeps older places that share only a label even in the same window', () => {
  const firstInstance = later();
  const secondInstance = later();
  const outgoing = later();
  const first = savedPlace('s1', firstInstance, { label: 'alpha' });
  const second = savedPlace('s2', secondInstance, { label: 'alpha' });
  const other = savedPlace('s3', secondInstance, { label: 'other' });
  const sameWindow = parseDashboardLayout(JSON.stringify(savedRecord(outgoing,
    [{ id: 'w-one', entries: [first, other, second] }], [], 'w-one')));
  expect(sameWindow.windows[0]?.entries).toEqual([first, other, second]);
  const acrossWindows = parseDashboardLayout(JSON.stringify(savedRecord(outgoing,
    [{ id: 'w-one', entries: [first] }, { id: 'w-two', entries: [second] }], [], 'w-one')));
  expect(acrossWindows.windows[0]?.entries).toEqual([first]);
  expect(acrossWindows.windows[1]?.entries).toEqual([second]);
  const layout = new DashboardLayout(later());
  layout.restore(acrossWindows);
  layout.register('w-one', 1);
  layout.register('w-two', 2);
  expect(layout.match('s9', savedPlace('s9', layout.instanceId, { label: 'alpha' }))).toBeUndefined();
});

it('matches a unique default profile label, keeps two such places as a tie, and never matches a program default label', () => {
  const newer = later();
  const profileDefault = savedPlace('s1', old, { label: 'worker', profile: 'worker', labelExplicit: false });
  const layout = new DashboardLayout(newer);
  layout.restore(parseDashboardLayout(JSON.stringify(savedRecord(old, [{ id: 'w-one', entries: [profileDefault] }]))));
  layout.register('w-one', 1);
  expect(layout.match('s9', savedPlace('s9', newer, { label: 'worker', profile: 'worker', labelExplicit: false }))).toEqual(profileDefault);
  const tied = new DashboardLayout(newer);
  tied.restore(parseDashboardLayout(JSON.stringify(savedRecord(old, [{ id: 'w-one', entries: [
    profileDefault, savedPlace('s2', old, { label: 'worker', profile: 'worker', labelExplicit: false }),
  ] }]))));
  tied.register('w-one', 1);
  expect(tied.match('s9', savedPlace('s9', newer, { label: 'worker', profile: 'worker', labelExplicit: false }))).toBeUndefined();
  const programDefault = savedPlace('s3', old, { label: process.execPath, profile: null, labelExplicit: false });
  const program = new DashboardLayout(newer);
  program.restore(parseDashboardLayout(JSON.stringify(savedRecord(old, [{ id: 'w-one', entries: [programDefault] }]))));
  program.register('w-one', 1);
  expect(program.match('s9', savedPlace('s9', newer, { label: process.execPath, profile: null, labelExplicit: false }))).toBeUndefined();
});

it('keeps both ended places with the same resume id and label in one generation', () => {
  const instance = later();
  const ended = savedPlace('s5', instance, { resumeId: 'conversation-r', name: null, label: 'alpha' });
  const reopened = savedPlace('s9', instance, { resumeId: 'conversation-r', name: null, label: 'alpha' });
  const record = savedRecord(instance, [{ id: 'w-one', entries: [ended, reopened] }], [], 'w-one');
  const cleaned = parseDashboardLayout(JSON.stringify(record));
  expect(cleaned.windows[0]?.entries).toEqual([ended, reopened]);
  const layout = restoreRecord(cleaned);
  const identity = savedPlace('s12', layout.instanceId, { resumeId: 'conversation-r', name: 'alpha', label: 'alpha', wasLive: true });
  expect(layout.read().windows[0]?.awaitingRelaunch).toEqual(['alpha', 'alpha']);
  expect(layout.match('s12', identity)).toBeUndefined();
  expect(layout.match('s12', identity, { id: 's9', instance })).toEqual(reopened);
  expect(layout.read(() => identity).windows[0]?.awaitingRelaunch).toEqual(['alpha']);
  expect(layout.match('s13', identity)).toEqual(ended);
});

it('keeps a live place even if an ended place has a higher session number', () => {
  const instance = later();
  const live = savedPlace('s5', instance, { resumeId: 'conversation-r', wasLive: true });
  const ended = savedPlace('s9', instance, { resumeId: 'conversation-r', wasLive: false });
  const record = savedRecord(instance, [{ id: 'w-one', entries: [live, ended] }], [], 'w-one');
  expect(parseDashboardLayout(JSON.stringify(record)).windows[0]?.entries).toContainEqual(live);
  const layout = new DashboardLayout(later());
  layout.restore(record);
  layout.register('w-one', 1);
  expect(layout.match('s12', savedPlace('s12', layout.instanceId, { resumeId: 'conversation-r' }))?.previousSessionId).toBe('s5');
  expect(layout.entries('w-one')).toEqual(['s12']);
});

it('leaves two ended places tied by name in one generation', () => {
  const instance = later();
  const first = savedPlace('s5', instance, { name: 'alpha', label: 'alpha', resumeId: null });
  const last = savedPlace('s9', instance, { name: 'alpha', label: 'alpha', resumeId: null });
  const record = savedRecord(instance, [{ id: 'w-one', entries: [first, last] }], [], 'w-one');
  expect(parseDashboardLayout(JSON.stringify(record)).windows[0]?.entries).toEqual([first, last]);
  const layout = restoreRecord(record);
  const identity = predecessor('s12', 'alpha');
  expect(layout.match('s12', identity)).toBeUndefined();
  expect(layout.entries('w-one')).toEqual([]);
});

it('checks explicit labels only among ended places', () => {
  const instance = later();
  const first = savedPlace('s5', instance, { label: 'alpha', wasLive: false });
  const last = savedPlace('s9', instance, { label: 'alpha', wasLive: false });
  const tieRecord = savedRecord(instance, [{ id: 'w-one', entries: [first, last] }], [], 'w-one');
  expect(parseDashboardLayout(JSON.stringify(tieRecord)).windows[0]?.entries).toEqual([first, last]);
  const tied = new DashboardLayout(later());
  tied.restore(tieRecord);
  tied.register('w-one', 1);
  expect(tied.match('s12', savedPlace('s12', tied.instanceId, { label: 'alpha' }))).toBeUndefined();
  const livePlace = savedPlace('s9', instance, { label: 'alpha', wasLive: true });
  const liveRecord = savedRecord(instance, [{ id: 'w-one', entries: [first, livePlace] }], [], 'w-one');
  expect(parseDashboardLayout(JSON.stringify(liveRecord)).windows[0]?.entries).toEqual([first, livePlace]);
  const live = new DashboardLayout(later());
  live.restore(liveRecord);
  live.register('w-one', 1);
  expect(live.match('s12', savedPlace('s12', live.instanceId, { label: 'alpha' }))).toEqual(first);
  expect(live.read().windows[0]?.entries).toMatchObject([{ sessionId: 's12' }, { previousSessionId: 's9' }]);
});

it('reads a 0.5.25 record with two instances and matches every place with a resume id or a name', () => {
  const older = later();
  const newer = later();
  const legacy = (previousSessionId: string, fromInstanceId: string, overrides: Partial<DashboardPredecessor>) => {
    const place = savedPlace(previousSessionId, fromInstanceId, overrides);
    delete place.labelExplicit;
    return place;
  };
  const raw = {
    version: 1 as const, outgoingInstanceId: newer, savedAt: new Date(0).toISOString(), restorePending: true,
    newSessionsWindow: 'w-one',
    windows: [{ id: 'w-one', entries: [
      legacy('s1', older, { resumeId: 'resume-a', label: 'alpha', wasLive: false }),
      legacy('s2', newer, { resumeId: 'resume-a', label: 'alpha', wasLive: false }),
      legacy('s3', older, { name: 'beta', label: 'beta', resumeId: null, wasLive: false }),
      legacy('s4', newer, { name: 'beta', label: 'beta', resumeId: null, wasLive: false }),
    ], placement: null }, { id: 'w-two', entries: [
      legacy('s5', older, { resumeId: 'resume-c', label: 'gamma', wasLive: false }),
    ], placement: null }],
    parked: [],
  };
  const saved = parseDashboardLayout(JSON.stringify(raw));
  expect(saved.windows[0]?.entries.map(entry => entry.previousSessionId)).toEqual(['s2', 's4']);
  expect(saved.windows[1]?.entries.map(entry => entry.previousSessionId)).toEqual(['s5']);
  const layout = new DashboardLayout(later());
  layout.restore(saved);
  layout.register('w-one', 1);
  layout.register('w-two', 2);
  expect(layout.match('s10', savedPlace('s10', layout.instanceId, { resumeId: 'resume-a', label: 'alpha' }))?.previousSessionId).toBe('s2');
  expect(layout.match('s11', savedPlace('s11', layout.instanceId, { name: 'beta', label: 'beta', resumeId: null }))?.previousSessionId).toBe('s4');
  expect(layout.match('s12', savedPlace('s12', layout.instanceId, { resumeId: 'resume-c', label: 'gamma' }))?.previousSessionId).toBe('s5');
});

it('an explicit previous id takes one default-label place and leaves the other session place', () => {
  const instance = later();
  const first = savedPlace('s5', instance, { label: 'worker', profile: 'worker', labelExplicit: false });
  const second = savedPlace('s9', instance, { label: 'worker', profile: 'worker', labelExplicit: false });
  const record = savedRecord(instance, [{ id: 'w-one', entries: [first, second] }], [], 'w-one');
  const layout = new DashboardLayout(later());
  layout.restore(record);
  layout.register('w-one', 1);
  expect(layout.match('s12', savedPlace('s12', layout.instanceId, { label: 'other', labelExplicit: true }), { id: 's5', instance })?.previousSessionId).toBe('s5');
  expect(layout.read().windows[0]?.entries).toEqual([
    { sessionId: 's12' }, expect.objectContaining({ previousSessionId: 's9', label: 'worker' }),
  ]);
  const identities = new Map<string, DashboardPredecessor>([[ 's12', savedPlace('s12', layout.instanceId, { label: 'other', labelExplicit: true }) ]]);
  expect(layout.read(id => identities.get(id)).windows[0]?.awaitingRelaunch).toEqual(['worker']);
});

it('different known names with one shared default label keep their own places and awaiting names', () => {
  const instance = later();
  const a = savedPlace('s5', instance, { name: 'a', label: 'worker', profile: 'worker', labelExplicit: false });
  const b = savedPlace('s9', instance, { name: 'b', label: 'worker', profile: 'worker', labelExplicit: false });
  const saved = parseDashboardLayout(JSON.stringify(savedRecord(instance, [{ id: 'w-one', entries: [a, b] }], [], 'w-one')));
  expect(saved.windows[0]?.entries).toEqual([a, b]);
  const layout = new DashboardLayout(later());
  layout.restore(saved);
  layout.register('w-one', 1);
  const identityA = savedPlace('s12', layout.instanceId, { name: 'a', label: 'worker', profile: 'worker', labelExplicit: false });
  const identityB = savedPlace('s13', layout.instanceId, { name: 'b', label: 'worker', profile: 'worker', labelExplicit: false });
  expect(layout.match('s12', identityA)?.previousSessionId).toBe('s5');
  const identities = new Map<string, DashboardPredecessor>([['s12', identityA]]);
  expect(layout.read(id => identities.get(id)).windows[0]?.awaitingRelaunch).toEqual(['b']);
  expect(layout.read().windows[0]?.entries).toEqual([{ sessionId: 's12' }, expect.objectContaining({ previousSessionId: 's9', name: 'b' })]);
  expect(layout.match('s13', identityB)?.previousSessionId).toBe('s9');
  expect(layout.read().windows[0]?.entries).toEqual([{ sessionId: 's12' }, { sessionId: 's13' }]);
});

function restoreRecord(raw: SavedDashboardLayout): DashboardLayout {
  const layout = new DashboardLayout(later());
  layout.restore(parseDashboardLayout(JSON.stringify(raw)));
  for (const { id } of raw.windows) layout.register(id, 1);
  return layout;
}

it('keeps distinct conversations when a third place lacks the resume id, in any order', () => {
  const a = predecessor('s1', 'same', 'R1');
  const b = { ...predecessor('s2', 'same', 'R2'), fromInstanceId: later() };
  const unknown = { ...predecessor('s3', 'same'), fromInstanceId: later() };
  for (const entries of [[a, b, unknown], [unknown, b, a], [b, unknown, a]]) {
    const layout = restoreRecord(savedRecord(later(), [{ id: 'w-one', entries }]));
    expect(layout.read().windows[0]?.entries).toHaveLength(3);
    expect(layout.match('s4', unknown)).toBeUndefined();
    expect(layout.match('s5', b)).toEqual(b);
    expect(layout.match('s6', a)).toEqual(a);
  }
});

it('does not treat the highest number in unrelated older instances as the newest', () => {
  const a = predecessor('s97', 'same', 'R');
  const b = { ...predecessor('s3', 'same', 'R'), fromInstanceId: later() };
  const layout = restoreRecord(savedRecord(later(), [{ id: 'w-one', entries: [a, b] }]));
  expect(layout.match('s10', a)).toBeUndefined();
  expect(layout.match('s11', b, { id: 's3', instance: b.fromInstanceId })).toEqual(b);
  expect(layout.match('s12', a, { id: 's97', instance: old })).toEqual(a);
});

it('tries ended places after a live tie and checks reminders per generation', () => {
  const a = predecessor('s1', 'a', 'R');
  const b = predecessor('s2', 'b', 'R');
  const c = { ...predecessor('s3', null, 'R'), label: 'c', wasLive: false };
  const unknown = { ...c, label: 'x-2', wasLive: true };
  for (const entries of [[a, b, c], [b, a]]) {
    const layout = restoreRecord(savedRecord(old, [{ id: 'w-one', entries }]));
    expect(layout.match('s4', unknown)).toEqual(entries.includes(c) ? c : undefined);
    if (!entries.includes(c)) layout.add('s4');
    expect(layout.read(() => unknown).windows[0]?.awaitingRelaunch).toEqual(entries.filter(s => s.wasLive).map(s => s.name));
    expect(layout.match('s5', b)).toEqual(b);
    expect(layout.match('s6', a)).toEqual(a);
  }
  const other = { ...a, fromInstanceId: later(), resumeId: 'T' };
  const layout = restoreRecord(savedRecord(old, [{ id: 'w-one', entries: [a, other] }]));
  const noId = { ...a, resumeId: null };
  expect(layout.match('s7', noId)).toBeUndefined();
  layout.add('s7');
  expect(layout.read(() => noId).windows[0]?.awaitingRelaunch).toEqual([]);
  expect(layout.read().windows[0]?.awaitingRelaunch).toEqual(['a', 'a']);
  expect(layout.match('s8', other)).toEqual(other);
  expect(layout.match('s9', a)).toEqual(a);
});

it('preserves an exact address even with an unnamed live place for the same resume id', () => {
  const a = predecessor('s1', 'x', 'R');
  const b = { ...predecessor('s2', null, 'R'), label: 'x-2' };
  const layout = restoreRecord(savedRecord(old, [{ id: 'w-one', entries: [a, b] }]));
  expect(layout.match('s3', a, { id: 's1', instance: old })).toEqual(a);
  expect(layout.match('s4', b, { id: 's2', instance: old })).toEqual(b);
});

it('keeps every other reminder in the generation of a live match', () => {
  const live = predecessor('s1', 'same', 'R');
  const copy = { ...live, previousSessionId: 's2', wasLive: false };
  const other = { ...live, previousSessionId: 's3', resumeId: 'T' };
  for (const entries of [[live, copy, other], [other, copy, live]]) {
    const layout = restoreRecord(savedRecord(old, [{ id: 'w-one', entries }]));
    expect(layout.read().windows[0]?.awaitingRelaunch).toEqual(['same', 'same', 'same']);
    expect(layout.match('s4', live)).toEqual(live);
    expect(layout.read(() => live).windows[0]?.awaitingRelaunch).toEqual(['same', 'same']);
    expect(layout.match('s5', other)).toEqual(other);
  }
});

it('requires proof that a suffix was chosen before using an unnamed profile label', () => {
  const ended = savedPlace('s1', old, { label: 'x-2' });
  const start = { ...ended, name: 'x-2', wasLive: true };
  const layout = (slot: DashboardPredecessor) => restoreRecord(savedRecord(old, [{ id: 'w-one', entries: [slot] }]));
  expect(layout(ended).match('s2', start)).toBeUndefined();
  expect(layout({ ...ended, labelGenerated: true }).match('s2', start)).toBeUndefined();
  expect(layout({ ...ended, labelGenerated: false }).match('s2', start)?.previousSessionId).toBe('s1');
});

it('tries an outgoing chosen or default label before older conversations without erasing them', () => {
  const newer = later();
  for (const labelExplicit of [true, false]) {
    const a = savedPlace('s1', old, { label: 'worker', labelExplicit, resumeId: 'R1' });
    const b = { ...a, previousSessionId: 's2', resumeId: 'R2' };
    const weak = { ...a, previousSessionId: 's3', resumeId: null, fromInstanceId: newer };
    for (const entries of [[weak, a, b], [a, b, weak]]) {
      const layout = restoreRecord(savedRecord(newer, [{ id: 'w-one', entries }]));
      expect(layout.read().windows[0]?.awaitingRelaunch).toHaveLength(3);
      expect(layout.match('s4', weak)).toEqual(weak);
      expect(layout.read(() => ({ ...weak, wasLive: true })).windows[0]?.awaitingRelaunch).toEqual(['worker', 'worker']);
      expect(layout.match('s5', { ...a, wasLive: true })).toEqual(a);
    }
    const layout = restoreRecord(savedRecord(old, [{ id: 'w-one', entries: [a, b] }]));
    const opened = { ...weak, name: 'worker', wasLive: true };
    expect(layout.match('s3', opened, { id: 's1', instance: old })).toEqual(a);
    expect(layout.read(() => opened).windows[0]?.awaitingRelaunch).toEqual(['worker']);
    const restored = restoreRecord(layout.save(true, () => opened, 0));
    expect(restored.match('s4', b)).toEqual(b);
  }
});

it('counts parked and live places in the same generation before trusting a default', () => {
  const first = savedPlace('s1', old, { labelExplicit: false, label: 'worker' });
  const second = predecessor('s2', 'another');
  const layout = restoreRecord(savedRecord(old, [{ id: 'w-one', entries: [first] }], [second]));
  expect(layout.match('s3', first)).toBeUndefined();
  expect(layout.match('s4', second)).toEqual(second);
  expect(layout.match('s5', first)).toBeUndefined();
});

it('tries the outgoing ended generation first and stops on a tie there', () => {
  const outgoing = later();
  const older = savedPlace('s1', old, { label: 'notes', resumeId: 'R' });
  const recent = savedPlace('s2', outgoing, { label: 'notes' });
  const start = { ...older, name: 'notes', wasLive: true };
  for (const tie of [false, true]) {
    const entries = tie ? [recent, { ...recent, previousSessionId: 's3' }] : [recent];
    const layout = restoreRecord(savedRecord(outgoing, [
      { id: 'w-one', entries: [older] }, { id: 'w-two', entries },
    ]));
    expect(layout.match('s4', start)).toEqual(tie ? undefined : recent);
    expect(layout.read().windows[0]?.entries).toMatchObject([{ previousSessionId: 's1' }]);
  }
});

it('narrows ended resume matches by name before label and keeps ties among older generations', () => {
  const named = savedPlace('s1', old, { resumeId: 'R', name: 'review', label: 'other' });
  const labelled = savedPlace('s2', old, { resumeId: 'R', label: 'review' });
  const start = { ...labelled, wasLive: true, name: 'review' };
  const layout = restoreRecord(savedRecord(old, [{ id: 'w-one', entries: [labelled, named] }]));
  expect(layout.match('s3', start)).toEqual(named);
  const duplicate = { ...labelled, fromInstanceId: later() };
  const tied = restoreRecord(savedRecord(later(), [{ id: 'w-one', entries: [labelled, duplicate] }]));
  expect(tied.match('s4', start)).toBeUndefined();
  expect(tied.read().windows[0]?.entries).toHaveLength(2);
});

it('uses a configured profile default only for a unique place, including on the line', () => {
  const slot = savedPlace('s1', old, { label: 'review the changes', labelExplicit: false });
  const layout = restoreRecord(savedRecord(old, [{ id: 'w-one', entries: [slot] }]));
  layout.add('s2');
  const open = { ...slot, wasLive: true };
  expect(layout.read(() => open).windows[0]?.awaitingRelaunch).toEqual([]);
  expect(layout.read(() => slot).windows[0]?.awaitingRelaunch).toEqual([slot.label]);
  expect(layout.match('s3', open)).toEqual(slot);
});

it('tries compatible ended names before labels when the resume id points to a different profile', () => {
  const name = savedPlace('s1', old, { name: 'alpha', label: 'old' });
  const other = savedPlace('s2', old, { resumeId: 'R', profile: 'other' });
  const label = savedPlace('s3', old, { label: 'alpha' });
  const layout = restoreRecord(savedRecord(old, [{ id: 'w-one', entries: [name, other, label] }]));
  expect(layout.match('s4', { ...label, name: 'alpha', resumeId: 'R' })).toEqual(name);
});

it('carries dismissal through parking, offline moves and restart without applying it to a new session', () => {
  for (const close of [false, true]) {
    const alpha = predecessor('s1', 'alpha');
    const layout = restoreRecord(savedRecord(old, [{ id: 'w-one', entries: [alpha] }, { id: 'w-two', entries: [] }]));
    expect(layout.dismissRecovery('w-one', [old + '/s1'])).toBe(1);
    if (close) { layout.close('w-one'); layout.close('w-two'); }
    const saved = layout.save(true, () => undefined, 0);
    if (!close) saved.windows[1]!.entries.push(saved.windows[0]!.entries.pop()!);
    const next = restoreRecord(saved);
    if (close) next.register('w-two', 1);
    const row = next.read().windows.find(w => w.id === 'w-two')!;
    expect(row.entries).toHaveLength(1);
    expect(row.awaitingRelaunch).toEqual([]);
    expect(next.match('s1', alpha)).toMatchObject({ previousSessionId: 's1' });
    const after = restoreRecord(next.save(true, () => savedPlace('s1', next.instanceId, { name: 'beta' }), 0));
    expect(after.read().windows.flatMap(w => w.awaitingRelaunch)).toEqual(['beta']);
  }
});

it('keeps unresolved places over three restarts and fills closed sessions in reverse order', () => {
  const entries = ['alpha', 'beta', 'gamma'].map((label, i) => savedPlace('s' + String(i + 1), old, { label }));
  let layout = restoreRecord(savedRecord(old, [{ id: 'w-one', entries }]));
  for (let i = 0; i < 2; i++) {
    const last = { ...entries[2]!, fromInstanceId: layout.instanceId, previousSessionId: 's9' };
    expect(layout.match('s9', last)).toBeDefined();
    expect(layout.read().windows[0]?.awaitingRelaunch).toEqual(['alpha', 'beta']);
    layout = restoreRecord(layout.save(true, () => last, 0));
  }
  expect(layout.match('s10', entries[2]!)).toBeDefined();
  layout.add('s11');
  expect(layout.match('s12', entries[1]!)).toBeDefined();
  expect(layout.match('s13', entries[0]!)).toBeDefined();
  expect(layout.entries('w-one')).toEqual(['s13', 's12', 's10', 's11']);
  expect(layout.read().windows[0]?.awaitingRelaunch).toEqual([]);
});

// The 0.5.25 matcher used only live places and required one answer at the chosen level.
function releasedMatch(places: DashboardPredecessor[], start: DashboardPredecessor) {
  const live = places.filter(s => s.wasLive);
  const resumed = live.filter(s => start.resumeId !== null && s.agent === start.agent && s.resumeId === start.resumeId);
  const matches = resumed.length ? resumed.filter(s => (['profile', 'folder', 'name'] as const)
    .every(k => s[k] === null || start[k] === null || s[k] === start[k])) :
    live.filter(s => start.name !== null && s.name === start.name && s.profile === start.profile &&
      s.agent === start.agent && s.folder === start.folder &&
      (s.resumeId === null || start.resumeId === null || s.resumeId === start.resumeId));
  return matches.length === 1 ? matches[0] : undefined;
}

it('preserves each released match, including six windows with 69 places from two instances', () => {
  const newer = later();
  const a = predecessor('s1', 'a', 'R');
  const b = predecessor('s2', 'b', 'R');
  const ended = { ...predecessor('s3', null, 'R'), wasLive: false, label: 'c' };
  const byName = predecessor('s4', 'alpha');
  const legacy = Array.from({ length: 69 }, (_, index) => {
    const i = index + 1;
    return { ...predecessor('s' + String(i), i % 2 ? 'task' + String(i) : null, i % 2 ? null : 'R' + String(i)),
      fromInstanceId: i <= 35 ? old : newer, folder: 'D:\\work', label: 'task' + String(i), wasLive: i % 2 === 1 };
  });
  const cases = [
    { places: legacy, starts: [...legacy].reverse(), count: 35 },
    { places: [a, b, ended], starts: [b, a], count: 2 },
    { places: [byName, { ...ended, profile: 'other' }], starts: [{ ...byName, resumeId: 'R' }], count: 1 },
    { places: [a, { ...ended, fromInstanceId: newer, label: 'a', resumeId: null }], starts: [a], count: 1 },
    { places: [byName, ended], starts: [{ ...byName, resumeId: 'R' }], count: 1 },
    { places: [a, { ...b, profile: 'other' }], starts: [a, { ...b, profile: 'other' }], count: 2 },
    { places: [a], starts: [{ ...a, name: null, profile: null, folder: null }], count: 1 },
    { places: [a, { ...a, previousSessionId: 's2', resumeId: null }], starts: [a], count: 1 },
    { places: [a, { ...a, previousSessionId: 's2', wasLive: false }], starts: [a], count: 1 },
  ];
  for (const { places, starts, count } of cases) {
    const windows = Array.from({ length: 6 }, (_, index) => ({
      id: 'w-' + String(index + 1), entries: places.filter((_, i) => i % 6 === index),
    }));
    const layout = restoreRecord(savedRecord(newer, windows, [], 'w-6'));
    const remaining = [...places];
    let restored = 0;
    for (const [index, start] of starts.entries()) {
      const prior = releasedMatch(remaining, start);
      const id = 's' + String(index + 100);
      const matched = layout.match(id, { ...start, wasLive: true });
      if (prior) { restored++; remaining.splice(remaining.indexOf(prior), 1); }
      if (prior || places === legacy) {
        expect(matched).toEqual(prior ?? start);
        expect(layout.entries(windows.find(w => w.entries.includes(prior ?? start))!.id)).toContain(id);
      }
    }
    expect(restored).toBe(count);
    if (places === legacy) expect(layout.read().windows.flatMap(w => w.awaitingRelaunch)).toEqual([]);
  }
});

it('does not let a same-name launch without a resume id take a live resume place', () => {
  const outgoing = later();
  for (const plainLabel of ['beta', 'worker']) {
    const resumePlace = savedPlace('s3', outgoing, { name: 'worker', label: 'worker', resumeId: 'R', wasLive: true });
    const plainPlace = savedPlace('s5', old, { name: 'worker', label: plainLabel, resumeId: null, wasLive: true });
    const layout = restoreRecord(savedRecord(outgoing, [
      { id: 'w-one', entries: [resumePlace] }, { id: 'w-two', entries: [plainPlace] }, { id: 'w-three', entries: [] },
    ], [], 'w-three'));
    expect(layout.read().windows.map(window => window.awaitingRelaunch)).toEqual([['worker'], ['worker'], []]);
    const noResume = savedPlace('s6', layout.instanceId, { name: 'worker', label: 'worker', resumeId: null, wasLive: true });
    expect(layout.match('s6', noResume)).toBeUndefined();
    layout.add('s6', 'w-three');
    const withResume = savedPlace('s7', layout.instanceId, { name: 'worker', label: 'worker', resumeId: 'R', wasLive: true });
    expect(layout.match('s7', withResume)).toEqual(resumePlace);
    expect(layout.entries('w-one')).toEqual(['s7']);
    expect(layout.entries('w-two')).toEqual([]);
  }
});

it('keeps cleanly closed places that share a resume id and have different labels', () => {
  const a = savedPlace('s1', old, { name: null, label: 'a', resumeId: 'R', wasLive: false });
  const b = savedPlace('s2', old, { name: null, label: 'b', resumeId: 'R', wasLive: false });
  const c = savedPlace('s3', old, { name: null, label: 'c', resumeId: 'R', wasLive: false });
  const saved = parseDashboardLayout(JSON.stringify(savedRecord(old, [
    { id: 'w-one', entries: [a] }, { id: 'w-two', entries: [b] }, { id: 'w-three', entries: [c] }, { id: 'w-four', entries: [] },
  ], [], 'w-four')));
  expect(saved.windows.flatMap(window => window.entries)).toEqual([a, b, c]);
  const layout = restoreRecord(saved);
  expect(layout.read().windows.map(window => window.awaitingRelaunch)).toEqual([['a'], ['b'], ['c'], []]);
  expect(layout.match('s4', savedPlace('s4', layout.instanceId, { name: 'c', label: 'c', resumeId: 'R', wasLive: true }))).toEqual(c);
  expect(layout.match('s5', savedPlace('s5', layout.instanceId, { name: 'b', label: 'b', resumeId: 'R', wasLive: true }))).toEqual(b);
  expect(layout.match('s6', savedPlace('s6', layout.instanceId, { name: 'a', label: 'a', resumeId: 'R', wasLive: true }))).toEqual(a);
  expect(layout.entries('w-one')).toEqual(['s6']);
  expect(layout.entries('w-two')).toEqual(['s5']);
  expect(layout.entries('w-three')).toEqual(['s4']);
});

it('keeps a shared resume place on the line when another session with that resume is open', () => {
  const ended = savedPlace('s3', old, { name: null, label: 'c', resumeId: 'R', wasLive: false });
  const layout = restoreRecord(savedRecord(old, [
    { id: 'w-one', entries: [] }, { id: 'w-two', entries: [] }, { id: 'w-three', entries: [ended] },
  ], [], 'w-one'));
  layout.add('s10', 'w-one');
  const open = savedPlace('s10', layout.instanceId, { name: 'a', label: 'a', resumeId: 'R', wasLive: true });
  expect(layout.read(id => id === 's10' ? open : undefined).windows[2]?.awaitingRelaunch).toEqual(['c']);
});

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function pick<T>(random: () => number, items: T[]): T {
  return items[Math.floor(random() * items.length)]!;
}

function orders<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, index) => orders(items.filter((_, other) => other !== index)).map(tail => [item, ...tail]));
}

it('preserves both live copies of R so a plain start cannot take T before its relaunch', () => {
  const outgoing = later();
  const t = predecessor('s1', 'alpha', 'T');
  const r = { ...predecessor('s2', 'alpha', 'R'), fromInstanceId: later() };
  const copy = { ...r, previousSessionId: 's3', fromInstanceId: outgoing };
  const layout = restoreRecord(savedRecord(outgoing, [
    { id: 'w-one', entries: [t] }, { id: 'w-two', entries: [r, copy] }, { id: 'w-three', entries: [] },
  ], [], 'w-three'));
  // Each of the first two launches is renamed before the next one, freeing the name alpha.
  for (const [id, start] of [['s4', r], ['s5', predecessor('s5', 'alpha')], ['s6', t]] as const) {
    if (!layout.match(id, start)) layout.add(id);
  }
  expect(layout.entries('w-one')).toEqual(['s6']);
  expect(layout.entries('w-three')).toEqual(['s4', 's5']);
  expect(layout.read().windows[1]?.entries).toMatchObject([{ previousSessionId: 's2' }, { previousSessionId: 's3' }]);
  expect(layout.match('s7', r, { id: 's2', instance: r.fromInstanceId })).toEqual(r);
});

it('keeps a live 0.5.25 place for a renamed resume after a profile default launch', () => {
  const x = { ...predecessor('s2', null, 'X'), label: 'Desk work' };
  const layout = restoreRecord(savedRecord(old, [
    { id: 'w-one', entries: [predecessor('s1', 'alpha')] }, { id: 'w-two', entries: [x] }, { id: 'w-three', entries: [] },
  ], [], 'w-three'));
  const plain = { ...predecessor('s3', 'worker'), label: 'Desk work', labelExplicit: false };
  if (!layout.match('s3', plain)) layout.add('s3');
  expect(layout.match('s4', predecessor('s4', 'fresh', 'X'))).toEqual(x);
  expect(layout.entries('w-two')).toEqual(['s4']);
  expect(layout.entries('w-three')).toEqual(['s3']);
});

it('leaves a live name available after a conflicting resume is refused', () => {
  const alpha = predecessor('s1', 'alpha');
  const layout = restoreRecord(savedRecord(old, [
    { id: 'w-one', entries: [alpha] }, { id: 'w-two', entries: [predecessor('s2', 'bravo', 'B')] },
    { id: 'w-three', entries: [] },
  ], [], 'w-three'));
  // The first session is renamed to bravo before alpha starts again.
  if (!layout.match('s3', predecessor('s3', 'alpha', 'B'))) layout.add('s3');
  expect(layout.match('s4', predecessor('s4', 'alpha'))).toEqual(alpha);
  expect(layout.entries('w-three')).toEqual(['s3']);
});

it('keeps the other shared label visible after filling one exact address in its generation', () => {
  const a = savedPlace('s1', old, { label: 'shared', labelExplicit: undefined });
  const b = { ...a, previousSessionId: 's2' };
  for (const replace of [false, true]) {
    const layout = restoreRecord(savedRecord(old, [{ id: 'w-one', entries: [a] }, { id: 'w-two', entries: [b] }]));
    const open = predecessor('s3', 'shared');
    if (replace) {
      layout.add('s3', 'w-two');
      expect(layout.replaceSlot('s3', 'w-one', 's1', old)).toBe(true);
    } else {
      expect(layout.match('s3', open, { id: 's1', instance: old })).toEqual(a);
    }
    expect(layout.read(() => open).windows.map(w => w.awaitingRelaunch)).toEqual([[], ['shared']]);
    expect(layout.read().windows[0]?.entries).toEqual([{ sessionId: 's3' }]);
    layout.move('s3', 'w-two');
    layout.close('w-one');
    layout.close('w-two');
    layout.register('w-new', 1);
    expect(layout.read(() => open).windows[0]?.awaitingRelaunch).toEqual(['shared']);
  }
});

it('hides one matching place in each older generation and leaves an ambiguous pair listed', () => {
  const outgoing = later();
  const a = savedPlace('s1', old, { label: 'notes', labelExplicit: undefined });
  const b = { ...a, previousSessionId: 's2', fromInstanceId: later() };
  const c = { ...a, previousSessionId: 's3', fromInstanceId: outgoing };
  for (const pair of [false, true]) {
    const older = pair ? [a, { ...a, previousSessionId: 's4' }] : [a];
    const layout = restoreRecord(savedRecord(outgoing, [
      { id: 'w-one', entries: older }, { id: 'w-two', entries: [b] }, { id: 'w-three', entries: [c] },
    ]));
    const open = predecessor('s5', 'notes');
    expect(layout.match('s5', open)).toEqual(c);
    expect(layout.read(() => open).windows.map(w => w.awaitingRelaunch)).toEqual([pair ? ['notes', 'notes'] : [], [], []]);
  }
});

function compareLiveMatches(seed: number, layouts: number) {
  const random = seeded(seed);
  let hits = 0;
  let misses = 0;
  let ended = 0;
  for (let n = 0; n < layouts; n++) {
    const outgoing = later();
    const count = 2 + Math.floor(random() * 3);
    const places = Array.from({ length: count }, (_, index) => savedPlace('s' + String(index + 1), random() < 0.5 ? old : outgoing, {
      name: pick(random, [null, 'worker', 'alpha', 'beta']),
      label: pick(random, ['worker', 'alpha', 'beta', 'gamma']),
      resumeId: pick(random, [null, 'R', 'T']),
      wasLive: random() < 0.7,
      labelExplicit: undefined,
    }));
    const raw = savedRecord(outgoing, [
      { id: 'w-one', entries: places.filter((_, i) => i % 2 === 0) },
      { id: 'w-two', entries: places.filter((_, i) => i % 2 === 1) },
    ], [], 'w-two');
    const saved = parseDashboardLayout(JSON.stringify(raw));
    for (const [i, window] of raw.windows.entries()) {
      expect(saved.windows[i]?.entries.filter(p => p.wasLive)).toEqual(window.entries.filter(p => p.wasLive));
    }
    const live = places.filter(place => place.wasLive);
    const sample = places[n % count]!;
    const renamed = { ...sample, name: 'renamed', label: 'renamed' };
    const plain = { ...sample, resumeId: null };
    const mismatch = { ...sample, folder: '/elsewhere' };
    const sequences = orders(live);
    sequences.push([renamed, plain, mismatch, ...places], [mismatch, plain, renamed, ...places.slice().reverse()]);
    for (const sequence of sequences) {
      // The reference must see the original file, including every live address removed by a faulty reader.
      const remaining = raw.windows.flatMap(window => window.entries);
      const layout = new DashboardLayout(later());
      layout.restore(saved);
      for (const [index, start] of sequence.entries()) {
        const previousSessionId = 's' + String(index + 20);
        const identity = { ...start, previousSessionId, fromInstanceId: layout.instanceId, wasLive: true };
        const prior = releasedMatch(remaining, identity);
        const actual = layout.match(previousSessionId, identity);
        if (prior) {
          hits++;
          remaining.splice(remaining.indexOf(prior), 1);
        } else {
          misses++;
          if (actual && !actual.wasLive) ended++;
        }
        const current = actual?.wasLive ? actual : undefined;
        if (current?.previousSessionId !== prior?.previousSessionId || current?.fromInstanceId !== prior?.fromInstanceId) {
          expect(current, JSON.stringify({ seed, n, sequence, index, places })).toEqual(prior);
        }
      }
    }
  }
  return { hits, misses, ended };
}

it('matches every live hit and refusal of 0.5.25 on the original records in different launch orders', () => {
  const { hits, misses, ended } = compareLiveMatches(588, 300);
  expect(hits).toBeGreaterThan(0);
  expect(misses).toBeGreaterThan(ended);
  expect(ended).toBeGreaterThan(0);
});

it('restores chosen names after clean closes across three restarts, with and without resume ids', () => {
  for (const resume of [false, true]) {
    const names = ['alpha', 'beta', 'gamma'] as const;
    let places = names.map((name, index) => savedPlace('s' + String(index + 1), old, {
      name, label: name, resumeId: resume ? (index === 2 ? 'R' : 'R') : null, wasLive: true,
    }));
    // Shared resume ids with distinct names stay distinct after a clean close, when names become unknown.
    let layout = restoreRecord(savedRecord(old, [
      { id: 'w-one', entries: [places[0]!, places[2]!] }, { id: 'w-two', entries: [places[1]!] }, { id: 'w-three', entries: [] },
    ], [], 'w-three'));
    const ordersForRounds: (typeof names[number])[][] = [['gamma', 'beta', 'alpha'], ['beta', 'alpha', 'gamma'], ['alpha', 'gamma', 'beta']];
    for (const order of ordersForRounds) {
      const closed = places.map(place => ({ ...place, name: null, wasLive: false, fromInstanceId: layout.instanceId }));
      layout = restoreRecord(savedRecord(layout.instanceId, [
        { id: 'w-one', entries: [closed[0]!, closed[2]!] }, { id: 'w-two', entries: [closed[1]!] }, { id: 'w-three', entries: [] },
      ], [], 'w-three'));
      expect(layout.read().windows.map(window => window.awaitingRelaunch)).toEqual([['alpha', 'gamma'], ['beta'], []]);
      const next: DashboardPredecessor[] = [];
      for (const [index, name] of order.entries()) {
        const start = savedPlace('s' + String(index + 10), layout.instanceId, {
          name, label: name, resumeId: resume ? 'R' : null, wasLive: true,
        });
        const matched = layout.match(start.previousSessionId, start);
        expect(matched?.label).toBe(name);
        const slot = closed.find(place => place.label === name)!;
        next[names.indexOf(name)] = { ...slot, previousSessionId: start.previousSessionId, fromInstanceId: layout.instanceId,
          name, wasLive: true };
      }
      places = next;
      expect(layout.entries('w-one')).toHaveLength(2);
      expect(layout.entries('w-two')).toHaveLength(1);
      expect(layout.entries('w-three')).toEqual([]);
    }
  }
});

it('restores a 0.5.25 record with two generations, resume ids and a changed profile, in either order', () => {
  const older = later();
  const newer = later();
  const legacy = (previousSessionId: string, fromInstanceId: string, overrides: Partial<DashboardPredecessor>) => {
    const place = savedPlace(previousSessionId, fromInstanceId, { name: null, wasLive: false, ...overrides });
    delete place.labelExplicit;
    return place;
  };
  const raw = {
    version: 1 as const, outgoingInstanceId: newer, savedAt: new Date(0).toISOString(), restorePending: true,
    newSessionsWindow: 'w-one',
    windows: [
      { id: 'w-one', placement: null, entries: [
        legacy('s1', older, { label: 'notes', profile: 'worker', agent: 'codex', folder: '/notes' }),
        legacy('s3', older, { label: 'chat', profile: 'alpha', agent: 'claude', folder: '/chat', resumeId: 'resume-chat' }),
        legacy('s5', newer, { label: 'notes', profile: 'worker', agent: 'codex', folder: '/notes' }),
        legacy('s7', newer, { label: 'chat', profile: 'alpha', agent: 'claude', folder: '/chat', resumeId: 'resume-chat' }),
      ] },
      { id: 'w-two', placement: null, entries: [
        legacy('s2', older, { label: 'worker', profile: 'worker', agent: 'codex', folder: '/desk' }),
        legacy('s4', older, { label: 'moved', profile: 'oldp', agent: 'claude', folder: '/moved', resumeId: 'resume-moved' }),
        legacy('s6', newer, { label: 'worker', profile: 'worker', agent: 'codex', folder: '/desk' }),
        legacy('s8', newer, { label: 'moved', profile: 'newp', agent: 'claude', folder: '/moved', resumeId: 'resume-moved' }),
      ] },
    ],
    parked: [],
  };
  const saved = parseDashboardLayout(JSON.stringify(raw));
  expect(saved.windows.flatMap(window => window.entries).map(entry => entry.previousSessionId).sort()).toEqual(
    ['s1', 's2', 's4', 's5', 's6', 's7', 's8']);
  const newest = saved.windows.flatMap(window => window.entries.filter(entry => entry.fromInstanceId === newer)
    .map(entry => ({ entry, window: window.id })));
  for (const order of [newest, [...newest].reverse()]) {
    for (const labelExplicit of [true, undefined] as const) {
      const layout = restoreRecord(saved);
      const open = new Map<string, DashboardPredecessor>();
      for (const [index, { entry, window }] of order.entries()) {
        const id = 's' + String(index + 20);
        const start = { ...entry, previousSessionId: id, fromInstanceId: layout.instanceId, name: entry.label,
          wasLive: true, labelGenerated: false, labelExplicit };
        expect(layout.match(id, start)?.previousSessionId).toBe(entry.previousSessionId);
        expect(layout.read().windows.find(row => row.sessions.includes(id))?.id).toBe(window);
        open.set(id, start);
        expect(layout.read(session => open.get(session)).windows.flatMap(row => row.awaitingRelaunch)
          .filter(label => openHas(open, label))).toEqual([]);
      }
      expect(layout.read(session => open.get(session)).windows.flatMap(row => row.awaitingRelaunch)).toEqual([]);
    }
  }
});

function openHas(open: Map<string, DashboardPredecessor>, label: string): boolean {
  return [...open.values()].some(session => session.label === label);
}

it('keeps two same-label sessions in one folder from taking each other, and lists both until they can be told apart', () => {
  const older = later();
  const newer = later();
  const legacy = (previousSessionId: string, fromInstanceId: string, overrides: Partial<DashboardPredecessor>) => {
    const place = savedPlace(previousSessionId, fromInstanceId, { name: null, wasLive: false, label: 'shared',
      profile: 'worker', agent: 'codex', folder: '/work', ...overrides });
    delete place.labelExplicit;
    return place;
  };
  const first = legacy('s1', newer, { resumeId: 'resume-one' });
  const second = legacy('s2', newer, { resumeId: 'resume-two' });
  const olderFirst = legacy('s3', older, { resumeId: 'resume-one' });
  const unique = legacy('s4', newer, { label: 'notes', resumeId: null });
  const saved = parseDashboardLayout(JSON.stringify({
    version: 1 as const, outgoingInstanceId: newer, savedAt: new Date(0).toISOString(), restorePending: true,
    newSessionsWindow: 'w-one',
    windows: [
      { id: 'w-one', placement: null, entries: [olderFirst, first, unique] },
      { id: 'w-two', placement: null, entries: [second] },
    ],
    parked: [],
  }));
  expect(saved.windows.flatMap(window => window.entries)).toEqual([first, unique, second]);
  const layout = restoreRecord(saved);
  expect(layout.read().windows.map(window => window.awaitingRelaunch)).toEqual([['shared', 'notes'], ['shared']]);
  const unnamed = { ...first, previousSessionId: 's9', fromInstanceId: layout.instanceId, name: 'shared',
    resumeId: null, wasLive: true, labelExplicit: true };
  expect(layout.match('s9', unnamed)).toBeUndefined();
  layout.add('s9', 'w-one');
  expect(layout.read(id => id === 's9' ? unnamed : undefined).windows.flatMap(window => window.awaitingRelaunch))
    .toEqual(['shared', 'notes', 'shared']);
  const notes = { ...unique, previousSessionId: 's10', fromInstanceId: layout.instanceId, name: 'notes',
    wasLive: true, labelExplicit: true };
  expect(layout.match('s10', notes)?.previousSessionId).toBe('s4');
  expect(layout.entries('w-one')).toContain('s10');
  expect(layout.read(id => id === 's9' ? unnamed : id === 's10' ? notes : undefined).windows
    .flatMap(window => window.awaitingRelaunch)).toEqual(['shared', 'shared']);
  const one = { ...first, previousSessionId: 's11', fromInstanceId: layout.instanceId, name: 'shared',
    wasLive: true, labelExplicit: true };
  expect(layout.match('s11', one)?.previousSessionId).toBe('s1');
  expect(layout.read(id => id === 's11' ? one : undefined).windows.map(window => window.awaitingRelaunch))
    .toEqual([[], ['shared']]);
});

it('preserves 30 places in five windows across staggered exits and reverse relaunches', () => {
  const layout = new DashboardLayout(old);
  const ids = Array.from({ length: 30 }, (_, i) => 's' + String(i + 1));
  for (let i = 0; i < 5; i++) layout.register('w-' + String(i), i);
  ids.forEach((id, i) => layout.add(id, 'w-' + String(i % 5)));
  const order = layout.read().windows.map(window => window.sessions);
  layout.prepareRestart(0);
  ids.forEach((id, i) => {
    const now = i * 65_000;
    expect(layout.expirePreparation(now)).toBe(false);
    layout.retainExit({ ...predecessor(id, null, 'thread-' + id), wasLive: false });
    layout.syncSessions(ids.slice(Math.max(0, i - 13)));
  });
  layout.syncSessions([]);
  expect(layout.read().windows.flatMap(w => w.entries)).toEqual([]);
  expect(layout.match('s90', predecessor('s90', null, 'thread-s1'))).toBeUndefined();
  const next = new DashboardLayout(randomUUID());
  next.restore(parseDashboardLayout(JSON.stringify(layout.save(true, () => undefined, 31 * 60_000))));
  for (const id of [...ids].reverse()) expect(next.match(id, predecessor(id, null, 'thread-' + id))).toBeDefined();
  expect(next.read().windows.map(w => w.sessions)).toEqual(order);
});

it('bounds parked reservations in exit order, renews, cancels and expires without clearing ordinary panes', () => {
  const layout = new DashboardLayout(old);
  layout.prepareRestart(0);
  for (let i = 201; i > 0; i--) {
    const id = 's' + String(i);
    layout.add(id);
    expect(layout.retainExit({ ...predecessor(id, id), wasLive: false })).toBe(i === 1 ? 's201' : undefined);
    layout.syncSessions([]);
  }
  layout.prepareRestart(60_000);
  expect(layout.expirePreparation(7_200_000)).toBe(false);
  expect(layout.preparation?.count).toBe(200);
  expect(layout.save(true, () => undefined, 0).parked[0]?.previousSessionId).toBe('s200');
  layout.register('w-one', 1);
  layout.add('s202');
  expect(layout.expirePreparation(7_260_000)).toBe(true);
  expect(layout.save(true, () => undefined, 0).windows[0]?.entries).toEqual([]);
  expect(layout.entries('w-one')).toEqual(['s202']);
  layout.prepareRestart(8_000_000);
  layout.retainExit({ ...predecessor('s202', null), wasLive: false });
  layout.dismissEnded('s202');
  expect(layout.preparation?.count).toBe(0);
  layout.add('s203');
  layout.retainExit({ ...predecessor('s203', null), wasLive: false });
  layout.syncSessions([]);
  layout.cancelPreparation();
  expect(layout.save(true, () => undefined, 0).windows[0]?.entries).toEqual([]);
});

const leftDisplay = { width: 1280, height: 800, availLeft: -1280, availTop: 0, availWidth: 1280, availHeight: 750 };
const fullFrame = { position: { x: -1280, y: 0 }, display: leftDisplay,
  size: { width: 1280, height: 750 }, state: 'maximised' as const };
const minimised = { x: -25600, y: -25600, width: 160, height: 28 };

it('saves v2 outer geometry, preserving normal bounds while maximised and reading legacy places', () => {
  const layout = new DashboardLayout(old);
  layout.register('w-one', 1);
  layout.add('s1');
  const normal = { position: { x: -1000, y: 50 }, display: leftDisplay, size: { width: 810, height: 553 }, state: 'normal' as const };
  layout.observe('w-one', normal, 1);
  layout.observe('w-one', fullFrame, 2);
  const saved = layout.save(true, id => predecessor(id, 'worker'), 2);
  const parse = (value: unknown) => parseDashboardLayout(JSON.stringify(value));
  expect(parse(saved)).toMatchObject({ version: 2, windows: [{ placement: {
    state: 'maximised', normalBounds: { ...normal.position, ...normal.size },
  } }] });
  expect(parse({ ...saved, version: 1 }).windows[0]?.placement).toEqual({ position: { x: -1280, y: 0 }, display: leftDisplay });
  expect(() => parse({ ...saved, version: 3 })).toThrow();
  for (const width of [-1, 0, 1e12, 1.1]) {
    const bad = { ...normal, size: { width, height: 500 } };
    const window = parse({ ...saved, windows: [{ ...saved.windows[0], placement: bad }] }).windows[0]!;
    expect(window.placement).toBeNull();
    expect(window.entries[0]?.previousSessionId).toBe('s1');
  }
});

it.runIf(process.platform === 'win32')('keeps the last usable frame and time while a window is minimised', () => {
  const layout = new DashboardLayout(old);
  layout.register('w-one', 1);
  // A window can straddle the edge of a display with a negative origin.
  const normal = { position: { x: -1400, y: 20 }, display: leftDisplay,
    size: { width: 200, height: 100 }, state: 'normal' as const };
  expect(layout.observe('w-one', normal, 1)).toBe(true);
  const before = layout.save(true, () => undefined, 1).windows;
  for (const state of ['normal', 'maximised', 'unknown'] as const) {
    for (const { x, y, width, height } of [minimised, { x: -21333, y: -21333, width: 800, height: 500 },
      { x: -1000, y: 0, width: 199, height: 500 }, { x: -1000, y: 0, width: 800, height: 99 }]) {
      expect(layout.observe('w-one', { position: { x, y }, display: leftDisplay, size: { width, height }, state }, 2)).toBe(false);
      expect(layout.save(true, () => undefined, 2).windows).toEqual(before);
    }
  }
  layout.observe('w-one', { ...fullFrame, normalBounds: minimised }, 3);
  expect(layout.save(true, () => undefined, 4).windows[0]?.placement).toEqual({
    ...fullFrame, normalBounds: { ...normal.position, ...normal.size },
  });
  layout.register('w-two', 5);
  layout.observe('w-two', { ...fullFrame, normalBounds: minimised }, 6);
  expect(layout.read().windows[1]?.placement).toStrictEqual(fullFrame);
});

it('keeps the normal frame when a maximised window moves to a different display', () => {
  const layout = new DashboardLayout(old);
  layout.register('w-one', 1);
  const position = { x: 60, y: 30 }, size = { width: 500, height: 300 };
  layout.observe('w-one', { position, size, display: { ...leftDisplay, availLeft: 0 }, state: 'normal' }, 2);
  layout.observe('w-one', fullFrame, 3);
  expect(layout.save(true, () => undefined, 4).windows[0]?.placement).toStrictEqual({
    ...fullFrame, normalBounds: { ...position, ...size },
  });
});

it.runIf(process.platform === 'win32')('checks the saved frame against its display and the normal bounds by size alone', () => {
  const layout = new DashboardLayout(old);
  layout.register('w-one', 1);
  const saved = layout.save(true, () => undefined, 2);
  const normalBounds = { x: 60, y: 30, width: 200, height: 100 };
  saved.windows[0]!.placement = { ...fullFrame, position: { x: 20, y: 0 }, normalBounds };
  expect(parseDashboardLayout(JSON.stringify(saved)).windows[0]?.placement).toStrictEqual({
    position: null, display: leftDisplay, state: 'maximised', normalBounds,
  });
});

it.runIf(process.platform === 'win32')('discards only unusable normal bounds on reading a maximised window', () => {
  const layout = new DashboardLayout(old);
  layout.register('w-one', 1);
  layout.register('w-two', 2);
  layout.syncSessions(['s2', 's1']);
  layout.designate('w-two');
  layout.observe('w-one', fullFrame, 3);
  const saved = layout.save(true, id => predecessor(id, id), 4);
  const expected = JSON.stringify(saved);
  for (const normalBounds of [minimised, { ...minimised, height: 0 }, { x: -17067, y: -17067, width: 199, height: 500 },
    { x: -1200, y: 20, width: 177, height: 38 }]) {
    saved.windows[0]!.placement = { ...fullFrame, normalBounds };
    expect(parseDashboardLayout(JSON.stringify(saved))).toStrictEqual(JSON.parse(expected));
  }
});

it.runIf(process.platform === 'win32')('removes a minimised position and size from a saved normal window before replay', () => {
  const layout = new DashboardLayout(old);
  layout.register('w-one', 1);
  layout.register('w-two', 2);
  layout.syncSessions(['s2', 's1']);
  layout.designate('w-two');
  const saved = layout.save(true, id => predecessor(id, id), 3);
  const repaired = { position: null, display: leftDisplay, state: 'normal' as const };
  saved.windows[0]!.placement = repaired;
  const expected = JSON.stringify(saved);
  const { x, y, width, height } = minimised;
  saved.windows[0]!.placement = { ...repaired, position: { x, y }, size: { width, height }, normalBounds: minimised };
  const parsed = parseDashboardLayout(JSON.stringify(saved));
  expect(parsed).toStrictEqual(JSON.parse(expected));
  const next = new DashboardLayout(randomUUID());
  next.restore(parsed);
  expect(next.save(true, () => undefined, 4).windows[0]?.placement).toStrictEqual(repaired);
});

it.runIf(process.platform === 'win32')('records a checked window filling a short work area at 225% scaling', () => {
  const layout = new DashboardLayout(old);
  layout.register('w-one', 1);
  const area = { x: 0, y: 0, width: 853, height: 440 };
  const display = { width: 853, height: 480, availLeft: 0, availTop: 0, availWidth: 853, availHeight: 440, devicePixelRatio: 2.25 };
  const frame = { position: { x: 0, y: 0 }, size: { width: 853, height: 440 }, display, state: 'maximised' as const };
  expect(layout.observe('w-one', frame, 2, { frame: area, normalBounds: area, area })).toBe(true);
  expect(layout.save(true, () => undefined, 3).windows[0]?.placement).toEqual({ ...frame, normalBounds: area });
});

it.each([null, { width: 1280, height: 800, availWidth: 1280, availHeight: 750 }])(
  'retains usable bounds without a known display origin (%j)', display => {
    const layout = new DashboardLayout(old);
    layout.register('w-one', 1);
    const frame = { position: { x: -1000, y: 20 }, size: { width: 800, height: 500 }, display, state: 'normal' as const };
    expect(layout.observe('w-one', frame, 2)).toBe(true);
    const saved = layout.save(true, () => undefined, 3);
    expect(parseDashboardLayout(JSON.stringify(saved)).windows[0]?.placement).toEqual({
      ...frame, normalBounds: { ...frame.position, ...frame.size },
    });
  });

it('keeps the entire previous observation through incomplete position, size, display and state reports', () => {
  const layout = new DashboardLayout(old);
  layout.register('w-one', 1);
  layout.observe('w-one', fullFrame, 2);
  const before = layout.save(true, () => undefined, 2).windows;
  for (const partial of [{ position: { x: 0, y: 0 }, display: leftDisplay }, { ...fullFrame, position: null },
    { ...fullFrame, display: null }, { ...fullFrame, display: { ...leftDisplay, availLeft: undefined } },
    { ...fullFrame, state: 'unknown' as const }, { ...fullFrame, state: undefined }]) {
    expect(layout.observe('w-one', partial, 3)).toBe(false);
    expect(layout.save(true, () => undefined, 4).windows).toEqual(before);
  }
});
